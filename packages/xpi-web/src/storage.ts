import { randomBytes } from "node:crypto";
import {
	closeSync,
	constants,
	fchmodSync,
	fstatSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	type Stats,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { ExtractedContent } from "./extract.ts";
import type { QueryResultData } from "./search/types.ts";

const CACHE_TTL_MS = 60 * 60 * 1000;
const FETCH_CACHE_DIR = "web-search-cache";
const FETCH_CACHE_VERSION = 1;
export const PDF_CACHE_DIR = "pdf";
const CACHE_KEY_PATTERN = /^[A-Za-z0-9_-]+\.json$/;
const CACHE_TMP_PATTERN = /^[A-Za-z0-9_-]+\.json\.\d+\.\d+(?:\.[a-f0-9]{32})?\.tmp$/;
const CACHE_ID_PATTERN = /^[A-Za-z0-9_-]+$/;
const MAX_METADATA_TEXT = 8192;
const DEFAULT_CACHE_LIMITS = { maxEntries: 128, maxBytes: 128 * 1024 * 1024 };
const O_DIRECTORY = process.platform === "win32" ? 0 : (constants.O_DIRECTORY ?? 0);
const O_NOFOLLOW = process.platform === "win32" ? 0 : (constants.O_NOFOLLOW ?? 0);

interface FetchCacheLimits {
	maxEntries: number;
	maxBytes: number;
}

interface CacheFile {
	name: string;
	size: number;
	mtimeMs: number;
	dev: number;
	ino: number;
}

interface FetchCacheRef {
	version: typeof FETCH_CACHE_VERSION;
	key: string;
	storedAt: number;
}

interface StoredFetchUrlMetadata {
	url: string;
	title: string;
	error: string | null;
	contentLength: number;
	mimeType?: string;
	status?: number;
}

export interface StoredSearchData {
	id: string;
	type: "search" | "fetch" | "research";
	timestamp: number;
	queries?: QueryResultData[];
	urls?: ExtractedContent[];
	artifact?: unknown;
	fetchCache?: FetchCacheRef;
	urlMetadata?: StoredFetchUrlMetadata[];
	fetchCacheError?: string;
}

export function generateId(): string {
	return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

/** The directory of the stored-result files under a cache root. The root is always extended with our own folder: pruning
 * deletes stale *.json files, so it must never point at a directory that holds other files. */
export function getFetchCacheDir(cacheRoot: string): string {
	return join(cacheRoot, FETCH_CACHE_DIR);
}

function fetchCachePath(cacheRoot: string, key: string): string | null {
	if (!CACHE_KEY_PATTERN.test(key)) return null;
	return join(getFetchCacheDir(cacheRoot), key);
}

function cacheKeyForId(id: string): string {
	if (!CACHE_ID_PATTERN.test(id)) {
		throw new Error(`Invalid fetched content cache id: ${id}`);
	}
	return `${id}.json`;
}

function truncateMetadataText(value: string | undefined): string {
	if (!value) return "";
	return value.length > MAX_METADATA_TEXT ? `${value.slice(0, MAX_METADATA_TEXT)}...` : value;
}

function metadataForUrls(urls: ExtractedContent[]): StoredFetchUrlMetadata[] {
	return urls.map((url) => ({
		url: truncateMetadataText(url.url),
		title: truncateMetadataText(url.title),
		error: url.error ? truncateMetadataText(url.error) : null,
		contentLength: url.content.length,
		...(url.mimeType ? { mimeType: truncateMetadataText(url.mimeType) } : {}),
		...(typeof url.status === "number" ? { status: url.status } : {}),
	}));
}

function isFetchCacheRef(value: unknown): value is FetchCacheRef {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const ref = value as Record<string, unknown>;
	return (
		ref.version === FETCH_CACHE_VERSION &&
		typeof ref.key === "string" &&
		CACHE_KEY_PATTERN.test(ref.key) &&
		typeof ref.storedAt === "number" &&
		Number.isFinite(ref.storedAt)
	);
}

function isStoredFetchUrlMetadata(value: unknown): value is StoredFetchUrlMetadata {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const meta = value as Record<string, unknown>;
	return (
		typeof meta.url === "string" &&
		typeof meta.title === "string" &&
		(meta.error === null || typeof meta.error === "string") &&
		typeof meta.contentLength === "number" &&
		Number.isFinite(meta.contentLength) &&
		meta.contentLength >= 0 &&
		(meta.mimeType === undefined || typeof meta.mimeType === "string") &&
		(meta.status === undefined || typeof meta.status === "number")
	);
}

function isInlineFetchedUrl(value: unknown): value is ExtractedContent {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const url = value as Record<string, unknown>;
	return (
		typeof url.url === "string" &&
		typeof url.title === "string" &&
		typeof url.content === "string" &&
		(url.error === null || typeof url.error === "string")
	);
}

function isInlineFetchData(data: StoredSearchData): data is StoredSearchData & { urls: ExtractedContent[] } {
	return data.type === "fetch" && Array.isArray(data.urls) && data.urls.every(isInlineFetchedUrl);
}

function cacheLimits(limits?: Partial<FetchCacheLimits>): FetchCacheLimits {
	const resolved = {
		maxEntries: limits?.maxEntries ?? DEFAULT_CACHE_LIMITS.maxEntries,
		maxBytes: limits?.maxBytes ?? DEFAULT_CACHE_LIMITS.maxBytes,
	};
	if (
		!Number.isFinite(resolved.maxEntries) ||
		!Number.isInteger(resolved.maxEntries) ||
		resolved.maxEntries <= 0 ||
		!Number.isFinite(resolved.maxBytes) ||
		!Number.isInteger(resolved.maxBytes) ||
		resolved.maxBytes <= 0
	) {
		throw new Error("Fetched content cache limits must be finite positive integers");
	}
	return resolved;
}

function enforceMode(fd: number, mode: number): void {
	try {
		fchmodSync(fd, mode);
	} catch (err) {
		if (process.platform !== "win32") throw err;
	}
}

function safeFetchCacheDir(cacheRoot: string, create: true): string;
function safeFetchCacheDir(cacheRoot: string, create: false): string | null;
function safeFetchCacheDir(cacheRoot: string, create: boolean): string | null {
	const dir = getFetchCacheDir(cacheRoot);
	if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
	let before: Stats;
	try {
		before = lstatSync(dir);
	} catch (err) {
		if (!create && (err as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw err;
	}
	if (before.isSymbolicLink() || !before.isDirectory()) {
		throw new Error("Fetched content cache path is not a safe directory");
	}
	if (process.platform !== "win32") {
		const fd = openSync(dir, constants.O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
		try {
			const opened = fstatSync(fd);
			if (!opened.isDirectory() || opened.dev !== before.dev || opened.ino !== before.ino) {
				throw new Error("Fetched content cache directory changed while opening");
			}
			enforceMode(fd, 0o700);
		} finally {
			closeSync(fd);
		}
	}
	const after = lstatSync(dir);
	if (after.isSymbolicLink() || !after.isDirectory() || after.dev !== before.dev || after.ino !== before.ino) {
		throw new Error("Fetched content cache directory changed while securing it");
	}
	return dir;
}

function openRegularFile(path: string): { fd: number; info: Stats } {
	const before = lstatSync(path);
	if (before.isSymbolicLink() || !before.isFile())
		throw new Error("Fetched content cache entry is not a regular file");
	const fd = openSync(path, constants.O_RDONLY | O_NOFOLLOW);
	try {
		const info = fstatSync(fd);
		if (!info.isFile() || info.dev !== before.dev || info.ino !== before.ino) {
			throw new Error("Fetched content cache entry changed while opening");
		}
		return { fd, info };
	} catch (err) {
		closeSync(fd);
		throw err;
	}
}

// True once the entry is gone; false when the directory or entry changed underneath us or could not be removed.
function unlinkCacheFile(dir: string, file: CacheFile): boolean {
	try {
		const root = lstatSync(dir);
		if (root.isSymbolicLink() || !root.isDirectory()) return false;
	} catch {
		return false;
	}
	try {
		const path = join(dir, file.name);
		const current = lstatSync(path);
		if (current.isSymbolicLink() || !current.isFile() || current.dev !== file.dev || current.ino !== file.ino)
			return false;
		unlinkSync(path);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === "ENOENT";
	}
}

/** Deletes the extracted PDF texts (`<cacheRoot>/pdf/*.md`, written by extractPDFToMarkdown) older than the store's time to live. */
function prunePdfDir(cacheRoot: string, now: number): void {
	const dir = join(cacheRoot, PDF_CACHE_DIR);
	try {
		for (const entry of readdirSync(dir)) {
			const path = join(dir, entry);
			try {
				const info = lstatSync(path);
				if (info.isFile() && !info.isSymbolicLink() && now - info.mtimeMs >= CACHE_TTL_MS) unlinkSync(path);
			} catch {}
		}
	} catch {}
}

function pruneFetchCache(
	cacheRoot: string,
	now: number,
	limits: FetchCacheLimits,
	preferredKey?: string,
	reservation?: { key: string; bytes: number },
): boolean {
	let dir: string | null;
	try {
		dir = safeFetchCacheDir(cacheRoot, false);
	} catch {
		return false;
	}
	if (!dir) return true;

	let entries: string[];
	try {
		entries = readdirSync(dir);
	} catch {
		return false;
	}

	const files: CacheFile[] = [];
	for (const entry of entries) {
		if (!CACHE_KEY_PATTERN.test(entry) && !CACHE_TMP_PATTERN.test(entry)) continue;
		let info: Stats;
		try {
			const opened = openRegularFile(join(dir, entry));
			info = opened.info;
			try {
				enforceMode(opened.fd, 0o600);
			} finally {
				closeSync(opened.fd);
			}
		} catch {
			continue;
		}
		const file = { name: entry, size: info.size, mtimeMs: info.mtimeMs, dev: info.dev, ino: info.ino };
		if (now - file.mtimeMs >= CACHE_TTL_MS) {
			if (!unlinkCacheFile(dir, file)) return false;
			continue;
		}
		if (CACHE_KEY_PATTERN.test(entry)) files.push(file);
	}

	files.sort((a, b) => a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name));
	const projectedUsage = () => {
		const replaced = reservation ? files.find((file) => file.name === reservation.key) : undefined;
		return {
			entries: files.length + (reservation && !replaced ? 1 : 0),
			bytes:
				files.reduce((total, file) => total + file.size, 0) +
				(reservation ? reservation.bytes - (replaced?.size ?? 0) : 0),
		};
	};
	const attempted = new Set<string>();
	let usage = projectedUsage();
	while (usage.entries > limits.maxEntries || usage.bytes > limits.maxBytes) {
		const index = files.findIndex((file) => file.name !== preferredKey && !attempted.has(file.name));
		if (index < 0) break;
		const file = files[index];
		attempted.add(file.name);
		if (unlinkCacheFile(dir, file)) files.splice(index, 1);
		usage = projectedUsage();
	}
	return usage.entries <= limits.maxEntries && usage.bytes <= limits.maxBytes;
}

function writeFetchCache(cacheRoot: string, data: StoredSearchData & { urls: ExtractedContent[] }): FetchCacheRef {
	const limits = DEFAULT_CACHE_LIMITS;
	const serialized = JSON.stringify(data);
	const size = Buffer.byteLength(serialized);
	if (size > limits.maxBytes) throw new Error(`Fetched content cache entry exceeds ${limits.maxBytes} bytes`);

	const dir = safeFetchCacheDir(cacheRoot, true);
	const key = cacheKeyForId(data.id);
	if (!pruneFetchCache(cacheRoot, Date.now(), limits, key, { key, bytes: size })) {
		throw new Error("Fetched content cache could not reserve space for a new entry");
	}
	const finalPath = join(dir, key);
	const tmpName = `${key}.${process.pid}.${Date.now()}.${randomBytes(16).toString("hex")}.tmp`;
	const tmpPath = join(dir, tmpName);
	let fd: number | null = null;
	let tmpFile: CacheFile | null = null;
	let renamed = false;
	try {
		fd = openSync(tmpPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | O_NOFOLLOW, 0o600);
		const tmpInfo = fstatSync(fd);
		tmpFile = { name: tmpName, size: tmpInfo.size, mtimeMs: tmpInfo.mtimeMs, dev: tmpInfo.dev, ino: tmpInfo.ino };
		enforceMode(fd, 0o600);
		writeFileSync(fd, serialized, "utf8");
		fsyncSync(fd);
		closeSync(fd);
		fd = null;
		safeFetchCacheDir(cacheRoot, false);
		renameSync(tmpPath, finalPath);
		renamed = true;
		const written = lstatSync(finalPath);
		if (!written.isFile() || written.dev !== tmpFile.dev || written.ino !== tmpFile.ino) {
			throw new Error("Fetched content cache entry changed after writing");
		}
		if (!pruneFetchCache(cacheRoot, Date.now(), limits, key)) {
			throw new Error("Fetched content cache could not meet its limits after writing");
		}
	} catch (err) {
		if (fd !== null)
			try {
				closeSync(fd);
			} catch {}
		if (tmpFile) unlinkCacheFile(dir, { ...tmpFile, name: renamed ? key : tmpName });
		throw err;
	}
	return { version: FETCH_CACHE_VERSION, key, storedAt: Date.now() };
}

function createFetchSessionData(
	data: StoredSearchData & { urls: ExtractedContent[] },
	ref: FetchCacheRef | null,
	cacheError?: string,
): StoredSearchData {
	return {
		id: data.id,
		type: "fetch",
		timestamp: data.timestamp,
		urlMetadata: metadataForUrls(data.urls),
		...(ref ? { fetchCache: ref } : {}),
		...(cacheError ? { fetchCacheError: truncateMetadataText(cacheError) } : {}),
	};
}

function fetchUrlMetadata(data: StoredSearchData): StoredFetchUrlMetadata[] {
	if (data.urlMetadata) return data.urlMetadata;
	return isInlineFetchData(data) ? metadataForUrls(data.urls) : [];
}

function unavailableFetchData(data: StoredSearchData, reason: string): StoredSearchData {
	return {
		...data,
		urls: fetchUrlMetadata(data).map((meta) => ({
			url: meta.url,
			title: meta.title,
			content: "",
			error: reason,
			...(meta.mimeType ? { mimeType: meta.mimeType } : {}),
			...(typeof meta.status === "number" ? { status: meta.status } : {}),
		})),
	};
}

function readCachedFetchData(cacheRoot: string, data: StoredSearchData): StoredSearchData {
	if (data.type !== "fetch") return data;
	if (Date.now() - data.timestamp >= CACHE_TTL_MS) {
		return unavailableFetchData(data, "Cached fetched content is missing or expired");
	}
	if (isInlineFetchData(data)) return data;
	if (!data.fetchCache) {
		return unavailableFetchData(data, data.fetchCacheError ?? "Cached fetched content is unavailable");
	}
	const path = fetchCachePath(cacheRoot, data.fetchCache.key);
	if (!path) return unavailableFetchData(data, "Cached fetched content is missing or expired");
	let fd: number | null = null;
	try {
		if (!safeFetchCacheDir(cacheRoot, false))
			return unavailableFetchData(data, "Cached fetched content is missing or expired");
		const opened = openRegularFile(path);
		fd = opened.fd;
		enforceMode(fd, 0o600);
		const parsed: unknown = JSON.parse(readFileSync(fd, "utf8"));
		if (
			!isValidStoredData(parsed) ||
			parsed.type !== "fetch" ||
			parsed.id !== data.id ||
			!isInlineFetchData(parsed)
		) {
			return unavailableFetchData(data, "Cached fetched content is invalid");
		}
		return { ...parsed, fetchCache: data.fetchCache, urlMetadata: data.urlMetadata };
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") {
			return unavailableFetchData(data, "Cached fetched content is missing or expired");
		}
		const message = err instanceof Error ? err.message : String(err);
		return unavailableFetchData(data, `Cached fetched content could not be read: ${message}`);
	} finally {
		if (fd !== null)
			try {
				closeSync(fd);
			} catch {}
	}
}

function isValidStoredData(data: unknown): data is StoredSearchData {
	if (!data || typeof data !== "object") return false;
	const d = data as Record<string, unknown>;
	if (typeof d.id !== "string" || !d.id) return false;
	if (d.type !== "search" && d.type !== "fetch" && d.type !== "research") return false;
	if (typeof d.timestamp !== "number") return false;
	if (d.type === "search" && !Array.isArray(d.queries)) return false;
	if (d.type === "fetch") {
		if (Array.isArray(d.urls)) return d.urls.every(isInlineFetchedUrl);
		if (!Array.isArray(d.urlMetadata) || !d.urlMetadata.every(isStoredFetchUrlMetadata)) return false;
		return d.fetchCache === undefined
			? d.fetchCacheError === undefined || typeof d.fetchCacheError === "string"
			: isFetchCacheRef(d.fetchCache);
	}
	if (d.type === "research" && (!d.artifact || typeof d.artifact !== "object")) return false;
	return true;
}

/** The custom journal entry type that carries a stored result in a session. The caller reads the entries from its session. */
export const RESULT_ENTRY_TYPE = "web-search-results";

export interface SessionResultEntry {
	type: string;
	customType?: string;
	data?: unknown;
}

/**
 * Stored search and fetch results of the sessions in one process. Fetched page content lives in files under `cacheDir`
 * (time to live one hour, 128 entries, 128 MB); the session journal keeps only metadata and a reference.
 */
export class ResultStore {
	private readonly cacheDir: string;
	private readonly storedResults = new Map<string, StoredSearchData>();
	/** How many live sessions hold each result. Sessions forked from one history hold the same ids. */
	private readonly resultHolders = new Map<string, number>();

	constructor(cacheDir: string) {
		this.cacheDir = cacheDir;
	}

	getFetchCacheDir(): string {
		return getFetchCacheDir(this.cacheDir);
	}

	private pruneExpiredFetchedResults(now: number): void {
		for (const [id, data] of this.storedResults) {
			if (data.type === "fetch" && now - data.timestamp >= CACHE_TTL_MS) {
				this.storedResults.set(id, unavailableFetchData(data, "Cached fetched content is missing or expired"));
			}
		}
	}

	pruneExpiredFetchCache(now = Date.now(), requestedLimits?: Partial<FetchCacheLimits>): void {
		const limits = cacheLimits(requestedLimits);
		this.pruneExpiredFetchedResults(now);
		try {
			pruneFetchCache(this.cacheDir, now, limits);
		} catch {}
		prunePdfDir(this.cacheDir, now);
	}

	storeResult(id: string, data: StoredSearchData): void {
		this.storedResults.set(id, data);
	}

	storeFetchedContentResult(
		id: string,
		data: StoredSearchData & { type: "fetch"; urls: ExtractedContent[] },
	): StoredSearchData {
		this.pruneExpiredFetchedResults(Date.now());
		let ref: FetchCacheRef | null = null;
		let cacheError: string | undefined;
		try {
			ref = writeFetchCache(this.cacheDir, data);
		} catch (err) {
			cacheError = `Failed to write fetched content cache: ${err instanceof Error ? err.message : String(err)}`;
		}
		const sessionData = createFetchSessionData(data, ref, cacheError);
		// Content written to the disk cache is read back from there, so memory stays within the cache's limits.
		// Only a failed write keeps it in memory, where it has nowhere else to live.
		this.storedResults.set(id, ref ? sessionData : { ...data, fetchCacheError: cacheError });
		return sessionData;
	}

	getResult(id: string): StoredSearchData | null {
		const data = this.storedResults.get(id);
		if (!data) return null;
		const loaded = readCachedFetchData(this.cacheDir, data);
		// Content read from the disk cache is not kept, so a file the cache evicted reads as missing.
		if (loaded !== data && !data.fetchCache) this.storedResults.set(id, loaded);
		return loaded;
	}

	getAllResults(): StoredSearchData[] {
		return Array.from(this.storedResults.values());
	}

	deleteResult(id: string): boolean {
		const data = this.storedResults.get(id);
		if (data?.fetchCache) {
			try {
				const dir = safeFetchCacheDir(this.cacheDir, false);
				const path = fetchCachePath(this.cacheDir, data.fetchCache.key);
				if (dir && path) {
					const info = lstatSync(path);
					if (!info.isSymbolicLink() && info.isFile()) {
						unlinkCacheFile(dir, {
							name: data.fetchCache.key,
							size: info.size,
							mtimeMs: info.mtimeMs,
							dev: info.dev,
							ino: info.ino,
						});
					}
				}
			} catch {}
		}
		this.resultHolders.delete(id);
		return this.storedResults.delete(id);
	}

	clearResults(): void {
		this.storedResults.clear();
		this.resultHolders.clear();
	}

	/** Record that one more live session holds each of these results. */
	holdResults(ids: Iterable<string>): void {
		for (const id of ids) this.resultHolders.set(id, (this.resultHolders.get(id) ?? 0) + 1);
	}

	/** Release one session's hold on each result, and drop a result from memory once no live
	 * session holds it. Unlike deleteResult, the fetch cache files stay: the session journal
	 * still references them, and a later restore reads them back. */
	releaseResults(ids: Iterable<string>): void {
		for (const id of ids) {
			const holders = (this.resultHolders.get(id) ?? 0) - 1;
			if (holders > 0) {
				this.resultHolders.set(id, holders);
				continue;
			}
			this.resultHolders.delete(id);
			this.storedResults.delete(id);
		}
	}

	/** Delete a result for one session that holds it. Other live sessions holding the same
	 * result keep it and its fetch cache file; the last holder deletes both. */
	deleteHeldResult(id: string): void {
		if ((this.resultHolders.get(id) ?? 0) > 1) this.releaseResults([id]);
		else this.deleteResult(id);
	}

	/** Replace everything in memory with one session's stored results. */
	restoreFromSession(entries: Iterable<SessionResultEntry>): void {
		this.storedResults.clear();
		this.loadSessionResults(entries);
	}

	/** Add one session's stored results to memory, leaving other sessions' results in place,
	 * and return the results it loaded. A host that runs several sessions at once (one extension
	 * instance per session) restores each with this, holds their ids with holdResults, and
	 * releases them with releaseResults. */
	loadSessionResults(entries: Iterable<SessionResultEntry>): StoredSearchData[] {
		const now = Date.now();
		this.pruneExpiredFetchCache(now);

		const loaded: StoredSearchData[] = [];
		for (const entry of entries) {
			if (entry.type === "custom" && entry.customType === RESULT_ENTRY_TYPE) {
				const data = entry.data;
				if (isValidStoredData(data) && now - data.timestamp < CACHE_TTL_MS) {
					// Another live session may hold this result with its fetched content in memory after a
					// failed cache write; the journal copy holds only metadata.
					const live = this.storedResults.get(data.id);
					if (live) {
						loaded.push(live);
						continue;
					}
					this.storedResults.set(data.id, data);
					loaded.push(data);
				}
			}
		}
		return loaded;
	}
}
