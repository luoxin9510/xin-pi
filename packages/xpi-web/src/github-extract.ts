/**
 * GitHub URLs in `web_fetch`: a repository, directory or file is shallow-cloned and shown from the clone, an issue or pull
 * request is read through `gh`. Ported from pi-web-access (github-extract.ts), trimmed to `WebConfig`: no config file, no
 * home directory, no temporary-directory default. Clones live under `<cacheDir>/github/runtime-*`, one directory per
 * `GitHubClones` (one per session); a runtime directory whose owner process is gone is removed by the next one.
 *
 * Rules: `git` and `gh` are spawned with argument arrays (`github-run.ts`), owner, repository and ref are validated first
 * (`github-url.ts`), clones come from `github.com` only, and API calls go through `gh` or `fetchRemoteUrl`. When neither
 * `git` nor `gh` is installed, or `gh` is missing for an issue, the result carries a note and the caller fetches the page.
 */
import { createHash } from "node:crypto";
import {
	closeSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	realpathSync,
	rmSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, extname, join, resolve, sep } from "node:path";
import type { ExtractedContent, ExtractOptions } from "./extract.ts";
import {
	fetchRepoInfo,
	fetchViaApi,
	type GitHubApiContext,
	MAX_INLINE_FILE_CHARS,
	MAX_TREE_ENTRIES,
} from "./github-api.ts";
import { extractGitHubIssuePr } from "./github-issue-pr.ts";
import { type CommandRuntime, runCommand } from "./github-run.ts";
import { type GitHubUrlInfo, parseGitHubIssuePrUrl, parseGitHubUrl } from "./github-url.ts";

export { parseGitHubIssuePrUrl, parseGitHubUrl } from "./github-url.ts";

/** Directory under the cache directory that holds the clones. */
export const GITHUB_CLONE_DIR = "github";
const MAX_REPO_SIZE_MB = 350;
const CLONE_TIMEOUT_MS = 30_000;
const PROBE_TIMEOUT_MS = 5_000;
const OWNER_FILE = ".owner.json";
const RUNTIME_PREFIX = "runtime-";

const BINARY_EXTENSIONS = new Set([
	...[".png", ".jpg", ".jpeg", ".gif", ".bmp", ".ico", ".webp", ".svg", ".tiff", ".tif"],
	...[".mp3", ".mp4", ".avi", ".mov", ".mkv", ".flv", ".wmv", ".wav", ".ogg", ".webm", ".flac", ".aac"],
	...[".zip", ".tar", ".gz", ".bz2", ".xz", ".7z", ".rar", ".zst"],
	...[".exe", ".dll", ".so", ".dylib", ".bin", ".o", ".a", ".lib"],
	...[".woff", ".woff2", ".ttf", ".otf", ".eot"],
	...[".pdf", ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx"],
	...[".sqlite", ".db", ".sqlite3", ".pyc", ".pyo", ".class", ".jar", ".war", ".iso", ".img", ".dmg"],
]);

const NOISE_DIRS = new Set([
	...["node_modules", "vendor", ".next", "dist", "build", "__pycache__"],
	...[".venv", "venv", ".tox", ".mypy_cache", ".pytest_cache", "target", ".gradle", ".idea", ".vscode"],
]);

/** What a GitHub URL gave: the content, or null (fetch the page) with the reason to tell the model. */
export interface GitHubResult {
	content: ExtractedContent | null;
	note?: string;
}

interface Owner {
	version: 1;
	pid: number;
	platform: string;
	bootId?: string;
	startTime?: string;
}

function linuxBootId(): string | undefined {
	try {
		return readFileSync("/proc/sys/kernel/random/boot_id", "utf-8").trim() || undefined;
	} catch {
		return undefined;
	}
}

/** Start time (clock ticks since boot) of a Linux process, the second half of "this pid is still that process". */
function linuxStartTime(pid: number): string | undefined {
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf-8");
		return stat
			.slice(stat.lastIndexOf(") ") + 2)
			.trim()
			.split(/\s+/)[19];
	} catch {
		return undefined;
	}
}

function currentOwner(): Owner {
	const owner: Owner = { version: 1, pid: process.pid, platform: process.platform };
	if (process.platform === "linux") {
		const bootId = linuxBootId();
		const startTime = linuxStartTime(process.pid);
		if (bootId && startTime) Object.assign(owner, { bootId, startTime });
	}
	return owner;
}

function parseOwner(text: string): Owner | null {
	try {
		const raw = JSON.parse(text) as Partial<Owner>;
		if (raw.version !== 1 || !Number.isSafeInteger(raw.pid) || (raw.pid ?? 0) <= 0) return null;
		if (typeof raw.platform !== "string") return null;
		return raw as Owner;
	} catch {
		return null;
	}
}

/** True only when the owner is provably gone; anything unclear keeps the directory. */
function ownerIsDead(owner: Owner): boolean {
	if (owner.platform !== process.platform) return false;
	if (process.platform !== "linux") {
		try {
			process.kill(owner.pid, 0);
			return false;
		} catch (err) {
			return (err as NodeJS.ErrnoException).code === "ESRCH";
		}
	}
	// Linux pids are reused: the boot id and the process start time must both say it is another process.
	if (!owner.bootId || !owner.startTime) return false;
	const now = linuxStartTime(owner.pid);
	if (now === undefined) return !existsSync(`/proc/${owner.pid}`);
	return now !== owner.startTime || linuxBootId() !== owner.bootId;
}

function removeDirectory(parent: string, path: string, prefix: string): void {
	const target = resolve(path);
	if (dirname(target) !== resolve(parent) || !basename(target).startsWith(prefix)) return;
	try {
		if (lstatSync(target).isSymbolicLink()) unlinkSync(target);
		else rmSync(target, { recursive: true, force: true });
	} catch {
		// Already gone.
	}
}

/** Removes the runtime directories of processes that are gone. Best effort: a changing directory ends the sweep quietly. */
function sweepStaleRuntimes(parent: string): void {
	try {
		for (const entry of readdirSync(parent, { withFileTypes: true })) {
			if (!entry.name.startsWith(RUNTIME_PREFIX) || !entry.isDirectory() || entry.isSymbolicLink()) continue;
			const path = join(parent, entry.name);
			try {
				const owner = parseOwner(readFileSync(join(path, OWNER_FILE), "utf-8"));
				if (owner && ownerIsDead(owner)) removeDirectory(parent, path, RUNTIME_PREFIX);
			} catch {
				// No readable owner file: not ours to judge, keep it.
			}
		}
	} catch {
		// The directory may not exist yet.
	}
}

function isBinaryFile(path: string): boolean {
	if (BINARY_EXTENSIONS.has(extname(path).toLowerCase())) return true;
	let fd: number;
	try {
		fd = openSync(path, "r");
	} catch {
		return false;
	}
	try {
		const buf = Buffer.alloc(512);
		const read = readSync(fd, buf, 0, 512, 0);
		return buf.subarray(0, read).includes(0);
	} catch {
		return false;
	} finally {
		closeSync(fd);
	}
}

function formatFileSize(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** `relative` inside `root`, symbolic links included: null when it would leave the clone. */
function resolveWithinRepo(root: string, relative: string): string | null {
	const base = resolve(root);
	const candidate = resolve(base, relative);
	if (candidate !== base && !candidate.startsWith(base.endsWith(sep) ? base : base + sep)) return null;
	if (!existsSync(candidate)) return candidate;
	try {
		const realRoot = realpathSync(base);
		const real = realpathSync(candidate);
		if (real === realRoot) return candidate;
		return real.startsWith(realRoot.endsWith(sep) ? realRoot : realRoot + sep) ? candidate : null;
	} catch {
		return null;
	}
}

function buildTree(root: string): string {
	const entries: string[] = [];
	const walk = (dir: string, prefix: string): void => {
		let items: string[];
		try {
			items = readdirSync(dir).sort();
		} catch {
			return;
		}
		for (const item of items) {
			if (entries.length >= MAX_TREE_ENTRIES) return;
			if (item === ".git") continue;
			const rel = prefix ? `${prefix}/${item}` : item;
			const safe = resolveWithinRepo(root, rel);
			if (!safe) {
				entries.push(`${rel}  [outside repo skipped]`);
				continue;
			}
			try {
				if (!statSync(safe).isDirectory()) {
					entries.push(rel);
				} else if (NOISE_DIRS.has(item)) {
					entries.push(`${rel}/  [skipped]`);
				} else {
					entries.push(`${rel}/`);
					walk(safe, rel);
				}
			} catch {
				// Unreadable entry: leave it out.
			}
		}
	};
	walk(root, "");
	if (entries.length >= MAX_TREE_ENTRIES) entries.push(`... (truncated at ${MAX_TREE_ENTRIES} entries)`);
	return entries.join("\n");
}

function buildDirListing(root: string, subPath: string): string {
	const target = resolveWithinRepo(root, subPath);
	if (!target) return "(path escapes repository root)";
	let items: string[];
	try {
		items = readdirSync(target).sort();
	} catch {
		return "(directory not readable)";
	}
	const lines: string[] = [];
	for (const item of items) {
		if (item === ".git") continue;
		const safe = resolveWithinRepo(root, subPath ? `${subPath}/${item}` : item);
		if (!safe) {
			lines.push(`  ${item}  (outside repo)`);
			continue;
		}
		try {
			const stat = statSync(safe);
			lines.push(stat.isDirectory() ? `  ${item}/` : `  ${item}  (${formatFileSize(stat.size)})`);
		} catch {
			lines.push(`  ${item}  (unreadable)`);
		}
	}
	return lines.join("\n");
}

/**
 * The text of a regular file inside the clone, or null. The name is resolved through `resolveWithinRepo` and read through
 * its real path, so a symbolic link out of the clone (a README linked to `../../auth.json`) is never read. A link that
 * stays inside the clone is followed, as it is for the tree and a file view.
 */
function readRepoFile(root: string, relative: string): { path: string; content: string } | null {
	const safe = resolveWithinRepo(root, relative);
	if (!safe) return null;
	try {
		const real = realpathSync(safe);
		if (!statSync(real).isFile()) return null;
		return { path: safe, content: readFileSync(real, "utf-8") };
	} catch {
		return null;
	}
}

function readReadme(localPath: string): string | null {
	for (const name of ["README.md", "readme.md", "README", "README.txt", "README.rst"]) {
		const file = readRepoFile(localPath, name);
		if (!file) continue;
		return file.content.length > MAX_INLINE_FILE_CHARS
			? `${file.content.slice(0, MAX_INLINE_FILE_CHARS)}\n\n[README truncated at 100K chars. Full file: ${file.path}]`
			: file.content;
	}
	return null;
}

const EXPLORE_HINT = "Use the `read` and `bash` tools at the path above to explore further.";

/** The text shown for a clone: the structure and README, a directory listing, or a file. Exported for tests. */
export function generateContent(localPath: string, info: GitHubUrlInfo): string {
	const lines = [`Repository cloned to: ${localPath}`, ""];
	const structure = (): void => {
		lines.push("## Structure", buildTree(localPath), "");
	};
	if (info.type === "root") {
		structure();
		const readme = readReadme(localPath);
		if (readme) lines.push("## README.md", readme, "");
		lines.push(EXPLORE_HINT);
		return lines.join("\n");
	}

	const path = info.path ?? "";
	const full = resolveWithinRepo(localPath, path);
	if (!full || !existsSync(full)) {
		lines.push(`Path \`${path}\` not found in clone. Showing repository root instead.`, "");
		structure();
		lines.push(EXPLORE_HINT);
		return lines.join("\n");
	}
	let size: number;
	let isDirectory: boolean;
	try {
		const stat = statSync(full);
		size = stat.size;
		isDirectory = stat.isDirectory();
		if (!isDirectory && !stat.isFile()) {
			lines.push(`\`${path}\` is not a regular file.`, "", EXPLORE_HINT);
			return lines.join("\n");
		}
	} catch (err) {
		lines.push(
			`Could not inspect \`${path}\`: ${err instanceof Error ? err.message : String(err)}`,
			"",
			EXPLORE_HINT,
		);
		return lines.join("\n");
	}
	if (isDirectory) {
		lines.push(`## ${path || "/"}`, buildDirListing(localPath, path), "", EXPLORE_HINT);
		return lines.join("\n");
	}
	if (isBinaryFile(full)) {
		lines.push(
			`## ${path}`,
			`Binary file (${extname(path).replace(".", "")}, ${formatFileSize(size)}). Use \`read\` or \`bash\` at the path above to inspect.`,
		);
		return lines.join("\n");
	}
	const file = readRepoFile(localPath, path);
	const content = file?.content;
	if (content === undefined) {
		lines.push(`Could not read \`${path}\` as UTF-8 text.`, "", EXPLORE_HINT);
		return lines.join("\n");
	}
	lines.push(`## ${path}`);
	if (content.length > MAX_INLINE_FILE_CHARS) {
		lines.push(content.slice(0, MAX_INLINE_FILE_CHARS), "", `[File truncated at 100K chars. Full file: ${full}]`);
	} else {
		lines.push(content);
	}
	lines.push("", EXPLORE_HINT);
	return lines.join("\n");
}

interface CachedClone {
	localPath: string;
	promise: Promise<string | null>;
	/** The clone's own signal: callers do not cancel it one by one, see `waitFor`. */
	controller: AbortController;
	/** Callers still waiting for this clone. */
	waiters: number;
}

/** Clones and GitHub reads of one session. */
export class GitHubClones {
	private readonly parent: string;
	private runtime: string | null = null;
	private readonly clones = new Map<string, CachedClone>();
	/** Makes each clone's directory unique: an aborted clone still closing must not delete its successor's directory. */
	private cloneCount = 0;
	private tools: { gh: boolean; git: boolean } | undefined;
	private readonly hooks: Pick<CommandRuntime, "trackChild" | "untrackChild">;

	/**
	 * `cacheDir` is `WebConfig.cacheDir`; clones go under `<cacheDir>/github`. `hooks` register each `git` and `gh` child
	 * with the host (its pid when spawned, and again when closed).
	 */
	constructor(cacheDir: string, hooks: Pick<CommandRuntime, "trackChild" | "untrackChild"> = {}) {
		this.parent = join(cacheDir, GITHUB_CLONE_DIR);
		this.hooks = hooks;
	}

	/** The command runtime of one call: the caller's test seams plus this session's tracking hooks. */
	private commandRuntime(runtime: CommandRuntime | undefined): CommandRuntime | undefined {
		const { trackChild, untrackChild } = this.hooks;
		if (!trackChild && !untrackChild) return runtime;
		return { ...runtime, ...(trackChild ? { trackChild } : {}), ...(untrackChild ? { untrackChild } : {}) };
	}

	private async probe(runtime: CommandRuntime | undefined, signal: AbortSignal | undefined) {
		if (this.tools) return this.tools;
		const check = async (command: string) =>
			(
				await runCommand(command, ["--version"], {
					timeoutMs: PROBE_TIMEOUT_MS,
					...(signal ? { signal } : {}),
					...(runtime ? { runtime } : {}),
				})
			).ok;
		const [gh, git] = await Promise.all([check("gh"), check("git")]);
		// An aborted probe says nothing about what is installed.
		if (signal?.aborted) return { gh: false, git: false };
		this.tools = { gh, git };
		return this.tools;
	}

	/** The directory of this session's clones, created on first use. Null when it cannot be made. */
	private runtimeRoot(): string | null {
		if (this.runtime) return this.runtime;
		try {
			mkdirSync(this.parent, { recursive: true });
			const parent = realpathSync(this.parent);
			sweepStaleRuntimes(parent);
			const path = mkdtempSync(join(parent, RUNTIME_PREFIX));
			const root = realpathSync(path);
			if (dirname(root) !== parent) {
				removeDirectory(parent, path, RUNTIME_PREFIX);
				return null;
			}
			writeFileSync(join(root, OWNER_FILE), JSON.stringify(currentOwner()), { flag: "wx", mode: 0o600 });
			this.runtime = root;
			return root;
		} catch {
			return null;
		}
	}

	private destination(info: GitHubUrlInfo): string | null {
		const root = this.runtimeRoot();
		if (!root) return null;
		const digest = createHash("sha256")
			.update(JSON.stringify([info.owner, info.repo, info.ref ?? null]))
			.digest("hex");
		return join(root, `${digest}-${this.cloneCount++}`);
	}

	private removeClone(localPath: string): void {
		if (this.runtime) removeDirectory(this.runtime, localPath, "");
	}

	/** The argument lists of the clone commands. Exported through the class for tests. */
	static cloneCommand(info: GitHubUrlInfo, localPath: string, gh: boolean): { command: string; args: string[] } {
		const branch = info.ref ? [`--branch=${info.ref}`] : [];
		if (gh) {
			return {
				command: "gh",
				args: [
					"repo",
					"clone",
					`${info.owner}/${info.repo}`,
					localPath,
					"--no-upstream",
					"--",
					"--depth",
					"1",
					"--single-branch",
					...branch,
				],
			};
		}
		return {
			command: "git",
			args: [
				...["-c", "protocol.allow=never", "-c", "protocol.https.allow=always"],
				...["clone", "--depth", "1", "--single-branch", ...branch],
				...["--", `https://github.com/${info.owner}/${info.repo}.git`, localPath],
			],
		};
	}

	private async clone(
		info: GitHubUrlInfo,
		localPath: string,
		tools: { gh: boolean; git: boolean },
		signal: AbortSignal,
		runtime: CommandRuntime | undefined,
	): Promise<string | null> {
		// `gh` may be installed but not logged in, or too old: its failure falls back to `git` (public repositories).
		for (const useGh of tools.gh && tools.git ? [true, false] : [tools.gh]) {
			this.removeClone(localPath);
			const { command, args } = GitHubClones.cloneCommand(info, localPath, useGh);
			const result = await runCommand(command, args, {
				timeoutMs: CLONE_TIMEOUT_MS,
				signal,
				...(runtime ? { runtime } : {}),
			});
			if (result.ok) return localPath;
			this.removeClone(localPath);
			if (result.aborted || result.timedOut || signal.aborted) return null;
		}
		return null;
	}

	/** The clone under `key` unless it was cancelled. */
	private liveClone(key: string): CachedClone | undefined {
		const entry = this.clones.get(key);
		if (entry?.controller.signal.aborted) {
			this.clones.delete(key);
			return undefined;
		}
		return entry;
	}

	/**
	 * Reads one GitHub URL. A URL that is not a repository, directory, file, issue or pull request, or that GitHub cannot
	 * give, comes back with `content: null`; a `note` says why when the reason is a missing tool.
	 */
	async extract(url: string, signal: AbortSignal | undefined, options: ExtractOptions): Promise<GitHubResult> {
		const issue = parseGitHubIssuePrUrl(url);
		const info = issue ? null : parseGitHubUrl(url);
		if (!issue && !info) return { content: null };
		if (signal?.aborted) return { content: null };

		const runtime = this.commandRuntime(options.runtime);
		const { gh, git } = await this.probe(runtime, signal);
		if (signal?.aborted) return { content: null };
		if (!gh && !git) {
			return {
				content: null,
				note: "git and gh are not installed, so this GitHub URL was fetched as a web page. Install gh to read repositories, issues and pull requests directly.",
			};
		}
		const api: GitHubApiContext = { options, gh, ...(signal ? { signal } : {}), ...(runtime ? { runtime } : {}) };

		if (issue) {
			if (!gh) {
				return {
					content: null,
					note: "gh is not installed, so this issue or pull request was fetched as a web page. Install gh to read it with its comments, checks and reviews.",
				};
			}
			const content = await extractGitHubIssuePr(api, url, issue);
			return content
				? { content }
				: { content: null, note: "gh could not read this issue or pull request; it was fetched as a web page." };
		}
		if (!info) return { content: null };

		const key = `${info.owner}/${info.repo}@${info.ref ?? ""}`;
		const cached = this.liveClone(key);
		if (cached) return this.fromClone(cached, url, info, api);

		// A commit URL names no branch to clone: the API gives the file or tree at that commit.
		if (info.refIsFullSha) {
			const content = await fetchViaApi(
				api,
				url,
				info,
				"Note: Commit SHA URLs use the GitHub API instead of cloning.",
			);
			return { content };
		}
		// Search and source checks read many pages: they take the API view and never start a clone.
		if (options.apiOnly) return { content: await fetchViaApi(api, url, info) };

		if (!options.forceClone) {
			const sizeKB = (await fetchRepoInfo(api, info.owner, info.repo))?.size;
			if (signal?.aborted) return { content: null };
			if (sizeKB !== undefined && sizeKB / 1024 > MAX_REPO_SIZE_MB) {
				const note =
					`Note: Repository is ${Math.round(sizeKB / 1024)}MB (threshold: ${MAX_REPO_SIZE_MB}MB). ` +
					"Showing API-fetched content instead of a full clone. Ask the user if they would like the full clone; " +
					"if yes, call web_fetch again with the same URL and forceClone: true.";
				return { content: await fetchViaApi(api, url, info, note) };
			}
			// Another call may have started this clone while the size was read.
			const started = this.liveClone(key);
			if (started) return this.fromClone(started, url, info, api);
		}

		const localPath = this.destination(info);
		if (!localPath) return { content: await fetchViaApi(api, url, info) };
		const controller = new AbortController();
		const entry: CachedClone = {
			localPath,
			promise: this.clone(info, localPath, { gh, git }, controller.signal, runtime),
			controller,
			waiters: 0,
		};
		this.clones.set(key, entry);
		return this.fromClone(entry, url, info, api);
	}

	private async fromClone(
		entry: CachedClone,
		url: string,
		info: GitHubUrlInfo,
		api: GitHubApiContext,
	): Promise<GitHubResult> {
		const key = `${info.owner}/${info.repo}@${info.ref ?? ""}`;
		// A caller that is already aborted must not touch the shared clone: it takes no part in the waiter count.
		if (api.signal?.aborted) return { content: null };
		const path = await this.waitFor(entry, api.signal);
		if (api.signal?.aborted) {
			if (!path && this.clones.get(key) === entry) this.clones.delete(key);
			return { content: null };
		}
		if (!path) {
			if (this.clones.get(key) === entry) this.clones.delete(key);
			return { content: await fetchViaApi(api, url, info) };
		}
		const title = info.path ? `${info.owner}/${info.repo} - ${info.path}` : `${info.owner}/${info.repo}`;
		return { content: { url, title, content: generateContent(path, info), error: null } };
	}

	/**
	 * Waits for a clone on behalf of one caller. A clone may be shared by several calls; one caller's abort must not cancel
	 * it for the others, so the clone is aborted only when its last waiting caller has aborted.
	 */
	private waitFor(entry: CachedClone, signal: AbortSignal | undefined): Promise<string | null> {
		entry.waiters++;
		return new Promise((resolve) => {
			let released = false;
			const release = () => {
				if (released) return;
				released = true;
				signal?.removeEventListener("abort", onAbort);
				entry.waiters--;
			};
			const onAbort = () => {
				release();
				// The last caller stops the clone and still waits until its process has closed; another caller leaves at once.
				if (entry.waiters === 0) entry.controller.abort();
				else resolve(null);
			};
			if (signal?.aborted) onAbort();
			else signal?.addEventListener("abort", onAbort, { once: true });
			void entry.promise.then((path) => {
				release();
				resolve(path);
			});
		});
	}

	/** Stops clones still running, then removes this session's clones and runtime directory. Call from `session_shutdown`. */
	dispose(): void {
		for (const entry of this.clones.values()) entry.controller.abort();
		this.clones.clear();
		const runtime = this.runtime;
		this.runtime = null;
		if (runtime) removeDirectory(dirname(runtime), runtime, RUNTIME_PREFIX);
	}
}
