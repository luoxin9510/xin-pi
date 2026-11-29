/**
 * Page fetch and extraction. Ported from pi-web-access (extract.ts), trimmed to a local HTTP fetch (defuddle,
 * readability, linkedom, turndown), local PDF text, and a Jina Reader fallback. Settings arrive in `WebConfig`.
 */

import { join } from "node:path";
import { Readability } from "@mozilla/readability";
import { Defuddle } from "defuddle/node";
import { parseHTML } from "linkedom";
import pLimit from "p-limit";
import TurndownService from "turndown";
import type { EnvHttpProxyAgent } from "undici";
import type { WebConfig } from "./config.ts";
import { sanitizeInlineDataUris } from "./data-uri-sanitize.ts";
import { appendDeclaredWebLinks, type DeclaredWebLink, discoverDeclaredWebLinks } from "./declared-web-links.ts";
import type { DomDocument } from "./dom.ts";
import type { GitHubClones } from "./github-extract.ts";
import type { CommandRuntime } from "./github-run.ts";
import { extractPDFToMarkdown, isPDF, PDF_MAX_SIZE_MB } from "./pdf-extract.ts";
import { extractRSCContent } from "./rsc-extract.ts";
import {
	dispatcherInit,
	fetchRemoteUrl,
	isNetworkRuleMessage,
	type Lookup,
	networkRuleCause,
	validateRemoteUrl,
} from "./ssrf-protection.ts";
import { PDF_CACHE_DIR } from "./storage.ts";

const DEFAULT_TIMEOUT_MS = 30000;
const CONCURRENT_LIMIT = 3;
const MAX_TEXT_RESPONSE_MB = 5;
const MIN_USEFUL_CONTENT = 500;
const JINA_READER_BASE = "https://r.jina.ai/";
const USER_AGENT = "Mozilla/5.0 (compatible; xpi-web)";

// Errors that end routing: no other route (Jina Reader included) may be tried after them.
const NON_RECOVERABLE_ERRORS = ["Unsupported content type", "Response too large", "PDF exceeds"];

export interface ExtractedContent {
	url: string;
	title: string;
	content: string;
	error: string | null;
	mimeType?: string;
	status?: number;
}

type HttpExtractedContent = ExtractedContent & { declaredLinks?: DeclaredWebLink[] };

export interface ExtractOptions {
	config: WebConfig;
	timeoutMs?: number;
	/** Dispatcher from `createWebDispatcher`; direct connections then use the checked address. */
	dispatcher?: EnvHttpProxyAgent;
	/** Custom DNS resolver used for the network rules. A test seam. */
	lookup?: Lookup;
	/** Replacement for undici's `fetch`. A test seam. */
	fetch?: typeof fetch;
	/** The session's GitHub reader. Without it a GitHub URL is fetched as a page. */
	github?: GitHubClones;
	/** Clone a repository above the size threshold too (`web_fetch`'s `forceClone`). */
	forceClone?: boolean;
	/** A GitHub repository, directory or file is read through the API, never cloned (`web_search` content, `web_check`). */
	apiOnly?: boolean;
	/** Replacements for `spawn` and the process kill of `git` and `gh`. A test seam. */
	runtime?: CommandRuntime;
}

function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

function isAbortError(err: unknown): boolean {
	return errorMessage(err).toLowerCase().includes("abort");
}

function isNonRecoverable(error: string | null): boolean {
	return !!error && (NON_RECOVERABLE_ERRORS.some((prefix) => error.startsWith(prefix)) || isNetworkRuleMessage(error));
}

/**
 * The message to report for a failed fetch. When the connect-time address check refuses an address, undici throws
 * `TypeError("fetch failed")` and the refusal is in the `cause` chain; the refusal is reported, so the failure counts
 * as a network rule and the URL is not sent to Jina Reader.
 */
function fetchFailureMessage(err: unknown): string {
	return networkRuleCause(err)?.message ?? errorMessage(err);
}

function abortedResult(url: string): ExtractedContent {
	return { url, title: "", content: "", error: "Aborted" };
}

function isDefuddleConsoleError(args: Parameters<typeof console.error>): boolean {
	const prefix = args[0];
	return prefix === "Defuddle" || (typeof prefix === "string" && /^Defuddle(?:\s|:)/.test(prefix));
}

async function extractWithDefuddle(text: string, url: string): Promise<{ title: string; content: string } | null> {
	const { document } = parseHTML(text);
	Object.defineProperty(document, "location", {
		value: new URL(url),
		configurable: true,
	});
	let processingError: unknown;
	const originalConsoleError = console.error;
	console.error = (...args) => {
		if (isDefuddleConsoleError(args)) {
			if (args[0] === "Defuddle" && args[1] === "Error processing document:") {
				processingError = args[2];
			}
			return;
		}
		originalConsoleError(...args);
	};

	let resultPromise: ReturnType<typeof Defuddle>;
	try {
		// With useAsync:false, Defuddle parses synchronously before returning its promise.
		// Keep the console interception limited to that call so unrelated output is never routed through this handler.
		resultPromise = Defuddle(document, url, { markdown: true, useAsync: false });
	} finally {
		console.error = originalConsoleError;
	}

	const result = await resultPromise;
	if (processingError !== undefined) {
		throw new Error(`Defuddle failed to process document: ${errorMessage(processingError)}`);
	}
	return { title: result.title, content: result.content };
}

let turndownInstance: TurndownService | undefined;
function getTurndown(): TurndownService {
	turndownInstance ??= new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced" });
	return turndownInstance;
}

const fetchLimit = pLimit(CONCURRENT_LIMIT);

/** Fetch budget of one request, with a per-call override taking precedence. */
export function resolveFetchTimeoutMs(options?: Pick<ExtractOptions, "timeoutMs">): number {
	return options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
}

async function extractWithJinaReader(
	url: string,
	timeoutMs: number,
	signal: AbortSignal | undefined,
	options: ExtractOptions,
): Promise<ExtractedContent | null> {
	const init: RequestInit = {
		headers: { Accept: "text/markdown", "X-No-Cache": "true" },
		signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]),
		...dispatcherInit(options.dispatcher),
	};
	try {
		// Through the network rules like every request: a redirect from the reader to a private address is refused.
		const res = await fetchRemoteUrl(JINA_READER_BASE + url, init, {
			rules: options.config,
			...(options.fetch ? { fetch: options.fetch } : {}),
			...(options.lookup ? { lookup: options.lookup } : {}),
		});
		if (!res.ok) return null;

		const content = await res.text();
		const contentStart = content.indexOf("Markdown Content:");
		if (contentStart < 0) return null;

		const markdownPart = content.slice(contentStart + "Markdown Content:".length).trim();

		// Failed JS rendering or minimal content
		if (
			markdownPart.length < 100 ||
			markdownPart.startsWith("Loading...") ||
			markdownPart.startsWith("Please enable JavaScript")
		) {
			return null;
		}

		const title = extractHeadingTitle(markdownPart) ?? (new URL(url).pathname.split("/").pop() || url);
		return { url, title, content: markdownPart, error: null };
	} catch {
		return null;
	}
}

/**
 * Fetch one URL. A GitHub URL is read through `git` or `gh` when the session has a `GitHubClones` and they are installed
 * (a note says why when not); everything else, and the fallback for a GitHub URL, is `extractPage`.
 */
export async function extractContent(
	url: string,
	signal: AbortSignal | undefined,
	options: ExtractOptions,
): Promise<ExtractedContent> {
	if (signal?.aborted) return abortedResult(url);
	let note: string | undefined;
	if (options.github) {
		const github = await options.github.extract(url, signal, options);
		if (github.content) return github.content;
		if (signal?.aborted) return abortedResult(url);
		note = github.note;
	}
	const page = await extractPage(url, signal, options);
	if (!note) return page;
	return page.error
		? { ...page, error: `${page.error}\n${note}` }
		: { ...page, content: `${page.content}\n\n---\nNote: ${note}` };
}

/**
 * Fetch one page. The network rules are checked first; a URL they refuse is never fetched and never sent to Jina Reader.
 * The local fetch comes next; when it fails, or extracts nothing, the URL goes to Jina Reader (when enabled).
 */
async function extractPage(
	url: string,
	signal: AbortSignal | undefined,
	options: ExtractOptions,
): Promise<ExtractedContent> {
	if (signal?.aborted) return abortedResult(url);

	try {
		await validateRemoteUrl(url, {
			rules: options.config,
			...(options.lookup ? { lookup: options.lookup } : {}),
		});
	} catch (err) {
		return { url, title: "", content: "", error: errorMessage(err) };
	}

	const timeoutMs = resolveFetchTimeoutMs(options);
	const { declaredLinks = [], ...local } = await extractViaHttp(url, timeoutMs, signal, options);
	if (signal?.aborted) return abortedResult(url);

	if (!local.error && local.content.trim()) return local;

	const definitive = local.status === 404 || local.status === 410;
	if (options.config.jinaReader && !definitive && !isNonRecoverable(local.error)) {
		const jina = await extractWithJinaReader(url, timeoutMs, signal, options);
		if (signal?.aborted) return abortedResult(url);
		if (jina) return { ...jina, content: appendDeclaredWebLinks(jina.content, declaredLinks) };
	}

	// A page that declares links (an API description, a sitemap) is still useful to the model when its text is empty.
	if (local.error && declaredLinks.length > 0 && local.content.trim()) return { ...local, error: null };
	if (!local.error) return { ...local, error: "No content could be extracted from this page" };
	return local;
}

// Cloudflare interstitials served with HTTP 200. The header is authoritative for
// any text response; the body check is HTML-only and needs both challenge-platform
// markers so a generic "Just a moment..." page never matches.
function isCloudflareChallenge(response: Response, text: string, isHTML: boolean): boolean {
	if (response.status !== 200) return false;
	if (response.headers.get("cf-mitigated") === "challenge") return true;
	return (
		isHTML &&
		/<title>\s*Just a moment\.\.\.\s*<\/title>/i.test(text) &&
		text.includes("window._cf_chl_opt") &&
		text.includes("/cdn-cgi/challenge-platform/")
	);
}

// The HTML spec's JavaScript MIME type essences; any other type (JSON-LD,
// text/template, ...) is a data block that never runs.
const JAVASCRIPT_MIME_TYPES = new Set([
	"application/ecmascript",
	"application/javascript",
	"application/x-ecmascript",
	"application/x-javascript",
	"text/ecmascript",
	"text/javascript",
	"text/javascript1.0",
	"text/javascript1.1",
	"text/javascript1.2",
	"text/javascript1.3",
	"text/javascript1.4",
	"text/javascript1.5",
	"text/jscript",
	"text/livescript",
	"text/x-ecmascript",
	"text/x-javascript",
]);

function isExecutableScriptType(type: string | null): boolean {
	const mime = (type ?? "").split(";")[0].trim().toLowerCase();
	return mime === "" || mime === "module" || JAVASCRIPT_MIME_TYPES.has(mime);
}

/** Removes non-rendered nodes, so pass a fresh parse. */
function visibleTextLength(document: DomDocument): number {
	for (const node of document.querySelectorAll("script, style, noscript, template")) node.remove();
	return (document.body?.textContent ?? "").replace(/\s+/g, " ").trim().length;
}

/** Markdown length as text, without images and link targets, which would
 * otherwise count long URLs as content. Each pattern always matches once
 * started, which keeps the scan linear on unbalanced brackets. */
function markdownTextLength(markdown: string): number {
	return markdown
		.replace(/\]\([^)\s]*\)?/g, "]")
		.replace(/!\[[^\]]*\]?/g, "")
		.replace(/\s+/g, " ")
		.trim().length;
}

function isLikelyJSRendered(html: string): boolean {
	const bodyMatch = html.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
	if (!bodyMatch) return false;

	const bodyHtml = bodyMatch[1];

	const textContent = bodyHtml
		.replace(/<script[\s\S]*?<\/script>/gi, "")
		.replace(/<style[\s\S]*?<\/style>/gi, "")
		.replace(/<[^>]+>/g, "")
		.replace(/\s+/g, " ")
		.trim();

	const scriptCount = [...html.matchAll(/<script\b([^>]*)>/gi)].filter(([, attrs]) =>
		isExecutableScriptType(attrs.match(/\btype\s*=\s*["']?([^"'\s>]+)/i)?.[1] ?? null),
	).length;

	return textContent.length < 500 && scriptCount > 3;
}

async function readTextResponseWithLimit(response: Response, maxBytes: number): Promise<string> {
	const buffer = await readResponseBufferWithLimit(response, maxBytes, () => responseSizeLimitError(maxBytes));
	const charset = response.headers.get("content-type")?.match(/charset\s*=\s*["']?([^;"'\s]+)/i)?.[1];
	try {
		return new TextDecoder(charset || "utf-8").decode(buffer);
	} catch {
		return new TextDecoder("utf-8").decode(buffer);
	}
}

async function readResponseBufferWithLimit(
	response: Response,
	maxBytes: number,
	buildError: () => Error,
): Promise<ArrayBuffer> {
	const reader = response.body?.getReader();
	if (!reader) {
		const buffer = await response.arrayBuffer();
		if (buffer.byteLength > maxBytes) throw buildError();
		return buffer;
	}

	const chunks: Uint8Array[] = [];
	let totalBytes = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value) continue;
			totalBytes += value.byteLength;
			if (totalBytes > maxBytes) {
				await reader.cancel();
				throw buildError();
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}

	const combined = new Uint8Array(totalBytes);
	let offset = 0;
	for (const chunk of chunks) {
		combined.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return combined.buffer;
}

function pdfSizeLimitError(): Error {
	return new Error(`PDF exceeds the ${PDF_MAX_SIZE_MB} MB limit`);
}

function responseSizeLimitError(maxBytes: number): Error {
	return new Error(`Response too large (${Math.round(maxBytes / 1024 / 1024)}MB)`);
}

const BROWSER_ACCEPT =
	"text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8";
// Servers that support markdown content negotiation (Cloudflare Markdown for
// Agents, Mintlify, Vercel) return markdown directly; others see the same
// relative preferences as BROWSER_ACCEPT.
const MARKDOWN_FIRST_ACCEPT =
	"text/markdown,text/html;q=0.9,application/xhtml+xml;q=0.9,application/xml;q=0.8,image/avif;q=0.9,image/webp;q=0.9,image/apng;q=0.9,*/*;q=0.7";

function extractTextTitle(text: string, url: string): string {
	return extractHeadingTitle(text) ?? (new URL(url).pathname.split("/").pop() || url);
}

async function extractViaHttp(
	url: string,
	timeoutMs: number,
	signal: AbortSignal | undefined,
	options: ExtractOptions,
	preferMarkdown = true,
): Promise<HttpExtractedContent> {
	const controller = new AbortController();
	const startedAt = Date.now();
	const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

	const onAbort = () => controller.abort();
	signal?.addEventListener("abort", onAbort);

	let result: HttpExtractedContent;
	try {
		result = await readViaHttp(url, timeoutMs, signal, options, preferMarkdown, controller, startedAt);
	} catch (err) {
		result = { url, title: "", content: "", error: fetchFailureMessage(err) };
	} finally {
		clearTimeout(timeoutId);
		signal?.removeEventListener("abort", onAbort);
	}
	// Imports and CPU-bound processing need not observe the fetch signal, and can finish before an expired timer gets a
	// turn. Guard every exit, with caller cancellation taking precedence over the internal deadline.
	if (signal?.aborted) return abortedResult(url);
	if (controller.signal.aborted || Date.now() - startedAt >= timeoutMs) {
		return { url, title: "", content: "", error: "The operation was aborted." };
	}
	return result;
}

async function readViaHttp(
	url: string,
	timeoutMs: number,
	signal: AbortSignal | undefined,
	options: ExtractOptions,
	preferMarkdown: boolean,
	controller: AbortController,
	startedAt: number,
): Promise<HttpExtractedContent> {
	const requestInit: RequestInit = {
		signal: controller.signal,
		...dispatcherInit(options.dispatcher),
		headers: {
			"User-Agent": USER_AGENT,
			Accept: preferMarkdown ? MARKDOWN_FIRST_ACCEPT : BROWSER_ACCEPT,
			"Accept-Language": "en-US,en;q=0.9",
			"Cache-Control": "no-cache",
			"Sec-Fetch-Dest": "document",
			"Sec-Fetch-Mode": "navigate",
			"Sec-Fetch-Site": "none",
			"Sec-Fetch-User": "?1",
			"Upgrade-Insecure-Requests": "1",
		},
	};
	const response = await fetchRemoteUrl(url, requestInit, {
		rules: options.config,
		...(options.fetch ? { fetch: options.fetch } : {}),
		...(options.lookup ? { lookup: options.lookup } : {}),
	});

	if (!response.ok) {
		return {
			url,
			title: "",
			content: "",
			error: `HTTP ${response.status}: ${response.statusText}`,
			status: response.status,
		};
	}

	const contentLengthHeader = response.headers.get("content-length");
	const contentType = (response.headers.get("content-type") || "").toLowerCase();
	const mimeType = contentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
	const isPDFContent = isPDF(url, contentType);
	const maxResponseSize = (isPDFContent ? PDF_MAX_SIZE_MB : MAX_TEXT_RESPONSE_MB) * 1024 * 1024;
	if (contentLengthHeader) {
		const contentLength = Number.parseInt(contentLengthHeader, 10);
		if (Number.isFinite(contentLength) && contentLength > maxResponseSize) {
			return {
				url,
				title: "",
				content: "",
				error: isPDFContent
					? pdfSizeLimitError().message
					: `Response too large (${Math.round(contentLength / 1024 / 1024)}MB)`,
			};
		}
	}

	if (isPDFContent) {
		try {
			const buffer = await readResponseBufferWithLimit(response, maxResponseSize, pdfSizeLimitError);
			if (signal?.aborted) return abortedResult(url);
			const result = await extractPDFToMarkdown(buffer, url, {
				outputDir: join(options.config.cacheDir, PDF_CACHE_DIR),
			});
			return {
				url,
				title: result.title,
				content: `PDF extracted and saved to: ${result.outputPath}\n\n${result.content}`,
				error: null,
			};
		} catch (err) {
			const message = errorMessage(err);
			if (message.startsWith("PDF exceeds")) return { url, title: "", content: "", error: message };
			return { url, title: "", content: "", error: `PDF extraction failed: ${message}` };
		}
	}

	if (
		contentType.includes("application/octet-stream") ||
		contentType.includes("image/") ||
		contentType.includes("audio/") ||
		contentType.includes("video/") ||
		contentType.includes("application/zip")
	) {
		return {
			url,
			title: "",
			content: "",
			error: `Unsupported content type: ${contentType.split(";")[0]}`,
		};
	}

	const text = await readTextResponseWithLimit(response, maxResponseSize);
	const isHTML = contentType.includes("text/html") || contentType.includes("application/xhtml+xml");

	if (isCloudflareChallenge(response, text, isHTML)) {
		return {
			url,
			title: "",
			content: "",
			error: `HTTP ${response.status}: Blocked by Cloudflare challenge page`,
			status: response.status,
		};
	}

	if (!isHTML) {
		const title = extractTextTitle(text, url);
		if (mimeType !== "text/markdown" && mimeType !== "text/x-markdown") {
			return { url, title, content: text, error: null };
		}
		const declaredLinks = discoverDeclaredWebLinks(null, response.headers.get("link"), response.url || url);
		const markdown = {
			url,
			title,
			content: appendDeclaredWebLinks(text, declaredLinks),
			error: null,
			declaredLinks,
		};
		if (!preferMarkdown || text.trim().length >= MIN_USEFUL_CONTENT) return markdown;
		// Short negotiated markdown is re-requested with the browser Accept header.
		// That response stays authoritative for rule refusals, not-found status, cancellation, and any content it
		// has. This markdown only fills a recoverable empty response, marked incomplete with its status and error.
		const normal = await extractViaHttp(
			url,
			Math.max(1, timeoutMs - (Date.now() - startedAt)),
			signal,
			options,
			false,
		);
		if (
			signal?.aborted ||
			isNonRecoverable(normal.error) ||
			normal.status === 404 ||
			normal.status === 410 ||
			isAbortError(normal.error)
		) {
			return normal;
		}
		const normalHasBody = normal.content.trim() !== appendDeclaredWebLinks("", normal.declaredLinks ?? []).trim();
		if (normalHasBody || !markdown.content.trim()) return normal;
		return {
			...normal,
			...markdown,
			error: `Extracted content appears incomplete${normal.error ? `\nBrowser retry failed: ${normal.error}` : ""}`,
		};
	}

	const { document } = parseHTML(text);
	const documentTitle = document.title?.trim() ?? "";
	const declaredLinks = discoverDeclaredWebLinks(document, response.headers.get("link"), response.url || url);
	const reader = new Readability(document);
	const article = reader.parse();

	if (!article) {
		const rscResult = extractRSCContent(text);
		if (rscResult && rscResult.content.length >= MIN_USEFUL_CONTENT) {
			return {
				url,
				title: rscResult.title,
				content: appendDeclaredWebLinks(rscResult.content, declaredLinks),
				error: null,
				declaredLinks,
			};
		}
		controller.signal.throwIfAborted();
		const defuddleResult = await extractWithDefuddle(text, response.url || url);
		controller.signal.throwIfAborted();
		if (defuddleResult && defuddleResult.content.length >= MIN_USEFUL_CONTENT) {
			return {
				url,
				title: documentTitle || defuddleResult.title,
				content: appendDeclaredWebLinks(defuddleResult.content, declaredLinks),
				error: null,
				declaredLinks,
			};
		}

		const jsRendered = isLikelyJSRendered(text);
		const errorMsg = jsRendered
			? "Page appears to be JavaScript-rendered (content loads dynamically)"
			: "Could not extract readable content from HTML structure";

		return {
			url,
			title: documentTitle,
			content: appendDeclaredWebLinks("", declaredLinks),
			error: errorMsg,
			declaredLinks,
		};
	}

	const markdown = getTurndown().turndown(article.content ?? "");

	if (markdown.length < MIN_USEFUL_CONTENT) {
		const rscResult = extractRSCContent(text);
		if (rscResult && rscResult.content.length >= MIN_USEFUL_CONTENT) {
			return {
				url,
				title: rscResult.title,
				content: appendDeclaredWebLinks(rscResult.content, declaredLinks),
				error: null,
				declaredLinks,
			};
		}
		controller.signal.throwIfAborted();
		const defuddleResult = await extractWithDefuddle(text, response.url || url);
		controller.signal.throwIfAborted();
		if (defuddleResult && defuddleResult.content.length >= MIN_USEFUL_CONTENT) {
			return {
				url,
				title: article.title || documentTitle || defuddleResult.title,
				content: appendDeclaredWebLinks(defuddleResult.content, declaredLinks),
				error: null,
				declaredLinks,
			};
		}
		let error: string | null = "Page appears to be JavaScript-rendered (content loads dynamically)";
		if (!isLikelyJSRendered(text)) {
			// Readability mutated `document`, so measure the page's own visible text
			// from a fresh parse. A static page whose whole body is under the floor
			// is complete once something was extracted from it; any executable
			// script means the text may be a placeholder for client rendering.
			const { document: original } = parseHTML(text);
			const hasExecutableScript = [...original.querySelectorAll("script")].some((script) =>
				isExecutableScriptType(script.getAttribute("type")),
			);
			const visibleChars = visibleTextLength(original);
			const extractedChars = markdown.trim().length;
			const counts = `Extracted content appears incomplete: extracted ${extractedChars} characters from a page with ${visibleChars} characters of visible text`;
			if (visibleChars >= MIN_USEFUL_CONTENT) error = counts;
			else if (hasExecutableScript)
				error = `Extracted content appears incomplete: the page has only ${visibleChars} characters of visible text and runs scripts, so content may load dynamically`;
			else error = extractedChars > 0 ? null : counts;
		}
		return {
			url,
			title: article.title || documentTitle,
			content: appendDeclaredWebLinks(markdown, declaredLinks),
			error,
			declaredLinks,
		};
	}

	// Readability can keep one block of a page (one section of a guide, a product page's cart drawer) and still
	// clear the length floor. The thresholds were measured on ordinary articles and docs (coverage >= 0.55, gain
	// <= 1.2x) against partial extractions (coverage <= 0.25, gain >= 1.9x). Readability's result already stands,
	// so a Defuddle failure keeps it.
	const extractedText = markdownTextLength(markdown);
	if (extractedText < visibleTextLength(parseHTML(text).document) * 0.5) {
		controller.signal.throwIfAborted();
		const defuddleResult = await extractWithDefuddle(text, response.url || url).catch(() => null);
		controller.signal.throwIfAborted();
		if (
			defuddleResult &&
			defuddleResult.content.length >= MIN_USEFUL_CONTENT &&
			markdownTextLength(defuddleResult.content) >= extractedText * 1.5
		) {
			return {
				url,
				title: article.title || documentTitle || defuddleResult.title,
				content: appendDeclaredWebLinks(defuddleResult.content, declaredLinks),
				error: null,
				declaredLinks,
			};
		}
	}

	return {
		url,
		title: article.title || documentTitle,
		content: appendDeclaredWebLinks(markdown, declaredLinks),
		error: null,
		declaredLinks,
	};
}

export function extractHeadingTitle(text: string): string | null {
	const match = text.match(/^#{1,2}\s+(.+)/m);
	if (!match) return null;
	const cleaned = match[1].replace(/\*+/g, "").trim();
	return cleaned || null;
}

export async function fetchAllContent(
	urls: string[],
	signal: AbortSignal | undefined,
	options: ExtractOptions,
): Promise<ExtractedContent[]> {
	const results = await Promise.all(urls.map((url) => fetchLimit(() => extractContent(url, signal, options))));
	// Inline data: URIs in extracted markdown would otherwise flow into tool results and the fetch cache as opaque base64.
	return results.map((result, index) => {
		if (!result.content) return result;
		const sanitized = sanitizeInlineDataUris(result.content, `urls[${index}].content`);
		return sanitized.omissions.length > 0 ? { ...result, content: sanitized.text } : result;
	});
}
