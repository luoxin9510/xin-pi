// The three web tools of `builtin:web`: `web_search`, `web_fetch` and `web_read` (spec 01, section 3). They hold the
// presentation only: where text is cut, which hint follows it, what structured data scripts get. Searching, fetching,
// the network rules and the result store are xpi-web's.

import { type Static, type TSchema, Type } from "typebox";
import type { AgentToolResult } from "xpi-agent-core";
import type { JsonValue } from "xpi-ai";
import { Text } from "xpi-tui";
import {
	type ChainSearchOptions,
	type ExtractedContent,
	expandQueryString,
	type FindMode,
	fetchAllContent,
	findContent,
	generateId,
	normalizeQueryList,
	type QueryResultData,
	type RecencyFilter,
	type ResultStore,
	type SearchContext,
	type SearchResult,
	type StoredSearchData,
	searchQueries,
} from "xpi-web";
import type { ExtensionAPI, ExtensionToolContext, ToolDefinition } from "../../core/extensions/types.ts";
import { formatToolCallWithArgs, getTextOutput } from "../../core/tools/render-utils.ts";

/** Longest text one tool result carries; stored content is read on with `web_read`. */
export const MAX_INLINE_CHARS = 30_000;
const MAX_PAGE_LIMIT = 200_000;

/** What a tool call needs of the session: the stored results, the journal and the resolved web configuration. */
export interface WebToolsHost {
	store: ResultStore;
	/** Writes a stored result into the session as a custom entry, so it survives `/resume`. */
	appendEntry(data: StoredSearchData): void;
	/** The search context (configuration and checked dispatcher) for this session. */
	context(ctx: ExtensionToolContext): SearchContext;
}

const DOMAIN_FILTER_NOTE = "Prefix a domain with - to exclude it";

// Models sometimes send a list as a JSON string; a string that parses as an array is the array.
function unstringify(args: unknown, keys: readonly string[]): never {
	if (typeof args !== "object" || args === null) return args as never;
	const out: Record<string, unknown> = { ...args };
	for (const key of keys) {
		const value = out[key];
		if (typeof value === "string" && value.trim().startsWith("[")) {
			try {
				out[key] = JSON.parse(value);
			} catch {
				// Not JSON: validation reports it.
			}
		}
	}
	return out as never;
}

function literals<const T extends string>(values: readonly T[]) {
	return Type.Union(values.map((value) => Type.Literal(value)));
}

const searchParameters = Type.Object({
	query: Type.Optional(Type.String({ description: "One query. Use `queries` for several." })),
	queries: Type.Optional(
		Type.Array(Type.String(), { description: "Run concurrently (three at a time); vary the angle" }),
	),
	numResults: Type.Optional(Type.Integer({ minimum: 1, maximum: 20, description: "Per query, default 5" })),
	includeContent: Type.Optional(Type.Boolean({ description: "Also fetch the full page of each result" })),
	recencyFilter: Type.Optional(literals(["day", "week", "month", "year"])),
	domainFilter: Type.Optional(Type.Array(Type.String(), { description: DOMAIN_FILTER_NOTE })),
	provider: Type.Optional(
		Type.String({ description: "One search provider of this session, instead of the default order" }),
	),
	objective: Type.Optional(Type.String({ description: "Exa only: what the search is for" })),
	category: Type.Optional(Type.String({ description: "Exa only, for example news or company" })),
});

const queryResultSchema = Type.Object({
	query: Type.String(),
	answer: Type.String(),
	error: Type.Union([Type.String(), Type.Null()]),
	provider: Type.Optional(
		Type.String({ description: "The provider that answered; `none` when all returned nothing" }),
	),
	providers: Type.Optional(Type.Array(Type.String(), { description: "Providers asked, in order" })),
	results: Type.Array(Type.Object({ title: Type.String(), url: Type.String(), snippet: Type.String() })),
});

const searchOutputSchema = Type.Object({
	responseId: Type.String({ description: "Handle for web_read" }),
	fetchId: Type.Union([Type.String(), Type.Null()], { description: "Handle of the fetched pages (includeContent)" }),
	queries: Type.Array(queryResultSchema),
});

const fetchParameters = Type.Object({
	url: Type.Optional(Type.String()),
	urls: Type.Optional(Type.Array(Type.String(), { description: "Fetched in parallel (three at a time)" })),
});

const fetchOutputSchema = Type.Object({
	responseId: Type.Union([Type.String(), Type.Null()], { description: "Handle for web_read" }),
	urls: Type.Array(
		Type.Object({
			url: Type.String(),
			title: Type.String(),
			content: Type.String({ description: "The whole page as markdown (PDF as text)" }),
			error: Type.Union([Type.String(), Type.Null()]),
			mimeType: Type.Optional(Type.String()),
			status: Type.Optional(Type.Integer()),
		}),
	),
});

const readParameters = Type.Object({
	responseId: Type.String({ description: "From web_search or web_fetch" }),
	query: Type.Optional(Type.String({ description: "Which query of a search" })),
	queryIndex: Type.Optional(Type.Integer({ minimum: 0 })),
	url: Type.Optional(Type.String({ description: "Which page of a fetch" })),
	urlIndex: Type.Optional(Type.Integer({ minimum: 0 })),
	offset: Type.Optional(Type.Integer({ minimum: 0, description: "First character, default 0" })),
	limit: Type.Optional(
		Type.Integer({ minimum: 1, maximum: MAX_PAGE_LIMIT, description: "Characters, default 30000" }),
	),
	findText: Type.Optional(
		Type.Union(
			[
				Type.String({ minLength: 1, maxLength: 500 }),
				Type.Array(Type.String({ minLength: 1, maxLength: 500 }), { minItems: 1, maxItems: 10 }),
			],
			{ description: "Find passages instead of paging" },
		),
	),
	findMode: Type.Optional(literals(["exact", "case-insensitive", "fuzzy"])),
});

const readOutputSchema = Type.Object({
	text: Type.String({ description: "The slice or the passages, as shown to the model" }),
	contentLength: Type.Integer(),
	offset: Type.Optional(Type.Integer()),
	nextOffset: Type.Optional(Type.Union([Type.Integer(), Type.Null()], { description: "null at the end" })),
	matchCount: Type.Optional(Type.Integer({ description: "With findText" })),
});

export interface WebDetails {
	/** One line for the collapsed view. */
	summary: string;
}

function asJson(value: unknown): JsonValue {
	return value as JsonValue;
}

function renderers<T extends TSchema>(
	title: string,
): Pick<ToolDefinition<T, WebDetails>, "renderCall" | "renderResult"> {
	return {
		renderCall(args, theme, context) {
			const component = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
			component.setText(formatToolCallWithArgs(title, args, theme, context.expanded));
			return component;
		},
		renderResult(result, options, theme, context) {
			const component = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
			const color = context.isError ? "error" : "muted";
			const summary = result.details?.summary ?? "";
			const body = options.expanded ? getTextOutput(result, context.showImages).trim() : summary;
			component.setText(body ? `\n${theme.fg(color, body)}` : "");
			return component;
		},
	};
}

function plural(count: number, noun: string): string {
	return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/** The end of a slice that starts at `offset`: it never splits a surrogate pair. */
function sliceEnd(content: string, offset: number, limit: number): number {
	const end = Math.min(offset + limit, content.length);
	if (end >= content.length || end <= offset) return end;
	const high = content.charCodeAt(end - 1);
	const low = content.charCodeAt(end);
	const split = high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff;
	return split ? (end - 1 > offset ? end - 1 : end + 1) : end;
}

/** The first page of stored text: it ends at a line break when one is near the end. */
function firstSlice(content: string): number {
	let end = sliceEnd(content, 0, MAX_INLINE_CHARS);
	if (end < content.length) {
		const lineBreak = content.lastIndexOf("\n", end);
		if (lineBreak >= Math.floor(MAX_INLINE_CHARS * 0.8)) end = lineBreak + 1;
	}
	return end;
}

function failure(text: string): AgentToolResult<WebDetails> {
	return { content: [{ type: "text", text: `Error: ${text}` }], details: { summary: text }, isError: true };
}

function formatSearchSummary(results: SearchResult[], answer: string): string {
	if (results.length === 0)
		return answer ? `${answer}\n\n---\n\n**Sources:**\nNo sources returned.` : "No results found.";
	const sources = results.map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}`).join("\n\n");
	return answer ? `${answer}\n\n---\n\n**Sources:**\n${sources}` : sources;
}

function formatFullResults(data: QueryResultData): string {
	let output = `## Results for: "${data.query}"\n\n`;
	const providers = data.providers ?? (data.provider ? [data.provider] : []);
	if (providers.length > 0) output += `**Provider${providers.length === 1 ? "" : "s"}:** ${providers.join(", ")}\n\n`;
	if (data.answer) output += `${data.answer}\n\n---\n\n`;
	for (const r of data.results) output += `### ${r.title}\n${r.url}${r.snippet ? `\n\n${r.snippet}` : ""}\n\n`;
	return output;
}

function fetchStructured(responseId: string | null, pages: ExtractedContent[]) {
	return {
		responseId,
		urls: pages.map(({ url, title, content, error, mimeType, status }) => ({
			url,
			title,
			content,
			error,
			...(mimeType ? { mimeType } : {}),
			...(status !== undefined ? { status } : {}),
		})),
	};
}

function webSearchTool(host: WebToolsHost): ToolDefinition<typeof searchParameters, WebDetails> {
	return {
		name: "web_search",
		label: "Web Search",
		description:
			"Search the web for sources or answers. Full results are stored: read them again with web_read by responseId. Prefer 2-4 varied queries.",
		promptSnippet:
			"Web research. Prefer {queries:[...]} with 2-4 varied angles; omit provider unless overriding the default.",
		parameters: searchParameters,
		prepareArguments: (args) => unstringify(args, ["queries", "domainFilter"]),
		outputSchema: searchOutputSchema,
		effect: "read",
		...renderers<typeof searchParameters>("web_search"),
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const queries = normalizeQueryList(
				params.queries !== undefined ? params.queries : expandQueryString(params.query ?? ""),
			);
			if (queries.length === 0) return failure("No query provided. Use `query` or `queries`.");
			const search = host.context(ctx);
			const options: ChainSearchOptions = {
				...(params.numResults !== undefined ? { numResults: params.numResults } : {}),
				...(params.recencyFilter ? { recencyFilter: params.recencyFilter satisfies RecencyFilter } : {}),
				...(params.domainFilter ? { domainFilter: params.domainFilter } : {}),
				...(params.includeContent ? { includeContent: true } : {}),
				...(params.objective ? { objective: params.objective } : {}),
				...(params.category ? { category: params.category } : {}),
				...(params.provider ? { provider: params.provider } : {}),
				...(signal ? { signal } : {}),
			};
			onUpdate?.({
				content: [{ type: "text", text: `Searching ${plural(queries.length, "query")}...` }],
				details: { summary: "searching" },
			});
			const outcomes = await searchQueries(search, queries, options);
			const results = outcomes.map((outcome) => outcome.result);
			if (results.every((result) => result.error)) {
				return failure(results.map((result) => `"${result.query}": ${result.error}`).join("\n"));
			}

			let fetchId: string | null = null;
			if (params.includeContent) {
				const inline = outcomes.flatMap((outcome) => outcome.inlineContent ?? []);
				const covered = new Set(inline.map((page) => page.url));
				const urls = [...new Set(results.flatMap((result) => result.results.map((r) => r.url)))];
				const missing = urls.filter((url) => !covered.has(url));
				onUpdate?.({
					content: [{ type: "text", text: `Fetching ${plural(missing.length, "page")}...` }],
					details: { summary: "fetching" },
				});
				const fetched = missing.length > 0 ? await fetchAllContent(missing, signal, search) : [];
				const pages = [...inline, ...fetched].sort((a, b) => urls.indexOf(a.url) - urls.indexOf(b.url));
				if (pages.length > 0) {
					fetchId = generateId();
					host.appendEntry(
						host.store.storeFetchedContentResult(fetchId, {
							id: fetchId,
							type: "fetch",
							timestamp: Date.now(),
							urls: pages,
						}),
					);
				}
			}

			const responseId = generateId();
			const stored: StoredSearchData = { id: responseId, type: "search", timestamp: Date.now(), queries: results };
			host.store.storeResult(responseId, stored);
			host.appendEntry(stored);

			const names = results.map((result) =>
				(result.providers ?? (result.provider ? [result.provider] : [])).join(", "),
			);
			let text =
				results.length === 1
					? `**Provider:** ${names[0] || "unknown"}\n\n`
					: `**Providers used:** ${names.map((name, i) => `Query ${i + 1}: ${name || "unknown"}`).join("; ")}\n\n`;
			for (const { query, answer, results: found, error } of results) {
				if (queries.length > 1) text += `## Query: "${query}"\n\n`;
				text += error ? `Error: ${error}\n\n` : `${formatSearchSummary(found, answer)}\n\n`;
			}
			const hint = [
				`Stored as responseId "${responseId}": web_read({ responseId: "${responseId}", queryIndex: 0 }) lists a query's results in full.`,
				...(fetchId
					? [
							`Page content is stored as responseId "${fetchId}": web_read({ responseId: "${fetchId}", urlIndex: 0 }).`,
						]
					: []),
			].join("\n");
			const marker = "\n\n---\n[Output truncated.]";
			const body = text.trim();
			const shown =
				body.length + hint.length + 5 > MAX_INLINE_CHARS
					? body.slice(0, MAX_INLINE_CHARS - hint.length - marker.length - 5) + marker
					: body;
			const total = results.reduce((sum, result) => sum + result.results.length, 0);
			return {
				content: [{ type: "text", text: `${shown}\n\n---\n${hint}` }],
				details: { summary: `${plural(total, "result")} from ${plural(queries.length, "query")}` },
				structuredContent: asJson({
					responseId,
					fetchId,
					queries: results.map(({ query, answer, error, provider, providers, results: found }) => ({
						query,
						answer,
						error,
						...(provider ? { provider } : {}),
						...(providers ? { providers } : {}),
						results: found.map(({ title, url, snippet }) => ({ title, url, snippet })),
					})),
				}),
			};
		},
	};
}

function webFetchTool(host: WebToolsHost): ToolDefinition<typeof fetchParameters, WebDetails> {
	return {
		name: "web_fetch",
		label: "Web Fetch",
		description:
			"Fetch web pages (as markdown) and PDFs (as text). Long content is stored: the result shows the start and a responseId for web_read.",
		promptSnippet: "Use to read the content of a URL: a page, a PDF.",
		parameters: fetchParameters,
		prepareArguments: (args) => unstringify(args, ["urls"]),
		outputSchema: fetchOutputSchema,
		effect: "read",
		...renderers<typeof fetchParameters>("web_fetch"),
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const urls = [
				...new Set([...(params.url ? [params.url] : []), ...(params.urls ?? [])].map((u) => u.trim())),
			].filter(Boolean);
			if (urls.length === 0) return failure("No URL provided. Use `url`, or `urls` for several.");
			onUpdate?.({
				content: [{ type: "text", text: `Fetching ${plural(urls.length, "URL")}...` }],
				details: { summary: "fetching" },
			});
			const pages = await fetchAllContent(urls, signal, host.context(ctx));
			const responseId = generateId();
			host.appendEntry(
				host.store.storeFetchedContentResult(responseId, {
					id: responseId,
					type: "fetch",
					timestamp: Date.now(),
					urls: pages,
				}),
			);
			const structuredContent = asJson(fetchStructured(responseId, pages));
			const ok = pages.filter((page) => !page.error);
			if (ok.length === 0) {
				return {
					...failure(
						pages.map((page) => (urls.length > 1 ? `${page.url}: ${page.error}` : (page.error ?? ""))).join("\n"),
					),
					structuredContent,
				};
			}

			if (pages.length === 1) {
				const page = pages[0];
				const end = firstSlice(page.content);
				let text = page.content.slice(0, end);
				if (end < page.content.length) {
					text += `\n\n---\nShowing ${end} of ${page.content.length} chars. web_read({ responseId: "${responseId}", urlIndex: 0, offset: ${end} }) reads the next slice; findText finds passages.`;
				} else {
					text += `\n\n---\nStored as responseId "${responseId}" (web_read).`;
				}
				return {
					content: [{ type: "text", text }],
					details: { summary: `${page.title || page.url}, ${page.content.length} chars` },
					structuredContent,
				};
			}

			let text = "## Fetched URLs\n\n";
			for (const page of pages) {
				text += page.error
					? `- ${page.url}: Error - ${page.error}\n`
					: `- ${page.title || page.url} (${page.content.length} chars)\n`;
			}
			text += `\n---\nweb_read({ responseId: "${responseId}", urlIndex: 0 }) reads a page (urlIndex follows the order above).`;
			return {
				content: [{ type: "text", text }],
				details: { summary: `${ok.length} of ${plural(pages.length, "page")} fetched` },
				structuredContent,
			};
		},
	};
}

type ReadParams = Static<typeof readParameters>;

interface ReadResult {
	text: string;
	contentLength: number;
	offset?: number;
	nextOffset?: number | null;
	matchCount?: number;
	label: string;
}

function findQueries(findText: string | string[]): string[] {
	const queries = (Array.isArray(findText) ? findText : [findText]).map((q) => q.trim()).filter(Boolean);
	if (queries.length === 0) throw new Error("findText must contain at least one non-empty string");
	return queries;
}

/** One stored text, read as a page or searched. `next` builds the hint for the slice after `end`. */
function readText(
	content: string,
	title: string,
	params: ReadParams,
	next: (end: number, limit: number) => string,
	label: string,
): ReadResult {
	if (params.findText !== undefined) {
		const mode: FindMode = params.findMode ?? "case-insensitive";
		const found = findContent(content, findQueries(params.findText), mode);
		return {
			text: title ? `# ${title}\n\n${found.text}` : found.text,
			contentLength: content.length,
			matchCount: found.matchCount,
			label,
		};
	}
	const offset = params.offset ?? 0;
	const limit = params.limit ?? MAX_INLINE_CHARS;
	if (offset > content.length) {
		throw new Error(`Offset ${offset} is out of range for ${label}: valid range is 0-${content.length}`);
	}
	const end = sliceEnd(content, offset, limit);
	const hasMore = end < content.length;
	let text = `${title ? `# ${title}\n\n` : ""}${content.slice(offset, end)}`;
	if (hasMore || offset > 0) {
		text += `\n\n---\nShowing chars ${offset}-${end} of ${content.length}.`;
		if (hasMore) text += ` ${next(end, limit)}`;
	}
	return { text, contentLength: content.length, offset, nextOffset: hasMore ? end : null, label };
}

function webReadTool(host: WebToolsHost): ToolDefinition<typeof readParameters, WebDetails> {
	return {
		name: "web_read",
		label: "Web Read",
		description:
			"Read stored content from web_search and web_fetch by responseId: page through it with offset and limit, or find passages with findText. A responseId from a subagent's own call can be read only in that subagent's session.",
		promptSnippet:
			"Use after web_search or web_fetch to read stored content; findText finds passages without paging.",
		parameters: readParameters,
		prepareArguments: (args) => unstringify(args, ["findText"]),
		outputSchema: readOutputSchema,
		effect: "read",
		...renderers<typeof readParameters>("web_read"),
		async execute(_toolCallId, params) {
			if (params.findMode !== undefined && params.findText === undefined) {
				return failure("findMode needs findText; give findText or omit findMode.");
			}
			if (params.limit !== undefined && params.limit > MAX_PAGE_LIMIT) {
				return failure(`limit must be from 1 to ${MAX_PAGE_LIMIT}.`);
			}
			const data = host.store.getResult(params.responseId);
			if (!data) {
				return failure(
					`No stored result for responseId ${JSON.stringify(params.responseId)}. It may be expired (one hour), from another session, or from a subagent's own call: a subagent's results live in its session, not in yours. Use a responseId returned by web_search or web_fetch in this session.`,
				);
			}
			let read: ReadResult;
			try {
				if (data.type === "search" && data.queries) {
					const index =
						params.query !== undefined
							? data.queries.findIndex((q) => q.query === params.query)
							: (params.queryIndex ?? -1);
					const queryData = data.queries[index];
					const available = data.queries.map((q, i) => `${i}: "${q.query}"`).join(", ");
					if (!queryData) {
						throw new Error(
							index === -1 && params.query === undefined && params.queryIndex === undefined
								? `Specify query or queryIndex. Available queries: ${available}.`
								: `Query not found. Available queries: ${available}.`,
						);
					}
					if (queryData.error)
						throw new Error(`Query ${JSON.stringify(queryData.query)} failed: ${queryData.error}`);
					read = readText(
						formatFullResults(queryData),
						"",
						params,
						(end, limit) =>
							`web_read({ responseId: "${params.responseId}", queryIndex: ${index}, offset: ${end}, limit: ${limit} }) reads the next slice.`,
						`query ${JSON.stringify(queryData.query)}`,
					);
				} else if (data.type === "fetch" && data.urls) {
					const index =
						params.url !== undefined
							? data.urls.findIndex((u) => u.url === params.url)
							: (params.urlIndex ?? (data.urls.length === 1 ? 0 : -1));
					const page = data.urls[index];
					if (!page) {
						const available = data.urls.map((u, i) => `${i}: ${u.url}`).join("\n  ");
						throw new Error(`Specify a url or urlIndex that exists. Available URLs:\n  ${available}`);
					}
					if (page.error) throw new Error(`${page.url}: ${page.error}`);
					read = readText(
						page.content,
						page.title || page.url,
						params,
						(end, limit) =>
							`web_read({ responseId: "${params.responseId}", urlIndex: ${index}, offset: ${end}, limit: ${limit} }) reads the next slice.`,
						page.url,
					);
				} else {
					throw new Error(`The stored data for responseId ${JSON.stringify(params.responseId)} is not readable.`);
				}
			} catch (err) {
				return failure(err instanceof Error ? err.message : String(err));
			}
			const { text, label, ...structured } = read;
			return {
				content: [{ type: "text", text }],
				details: {
					summary:
						read.matchCount !== undefined
							? `${plural(read.matchCount, "match")} in ${label}`
							: `${label}, ${read.contentLength} chars${read.nextOffset ? `, more at ${read.nextOffset}` : ""}`,
				},
				structuredContent: asJson({ text, ...structured }),
			};
		},
	};
}

export function registerWebTools(pi: Pick<ExtensionAPI, "registerTool">, host: WebToolsHost): void {
	pi.registerTool(webSearchTool(host));
	pi.registerTool(webFetchTool(host));
	pi.registerTool(webReadTool(host));
}
