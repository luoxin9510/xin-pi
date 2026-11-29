/**
 * Exa search. Without a key it uses Exa's hosted MCP endpoint (raw JSON-RPC over fetch); with `web.exa.apiKey` it uses
 * the REST API. Ported from pi-web-access (exa.ts); the contents fetcher is not kept.
 */
import type { ExtractedContent } from "../extract.ts";
import { normalizeBaseUrl, redactCredential, requestSignal, rethrowRedacted, searchFetch } from "./http.ts";
import type { SearchContext, SearchOptions, SearchResponse } from "./types.ts";

const EXA_API_BASE_URL = "https://api.exa.ai";
const EXA_MCP_URL = "https://mcp.exa.ai/mcp";
const EXA_MCP_ADVANCED_TOOL = "web_search_advanced_exa";
const EXA_MCP_BASIC_TOOL = "web_search_exa";
const SEARCH_TIMEOUT_MS = 60_000;
const MAX_EXA_OBJECTIVE_LENGTH = 4096;
const MAX_LISTED_AUTHORS = 3;

interface ExaSearchResult {
	title?: string;
	url?: string;
	publishedDate?: string;
	author?: string;
	text?: string;
	highlights?: unknown;
	entities?: unknown;
}

interface ExaSearchResponse {
	results?: ExaSearchResult[];
}

interface ExaMcpRpcResponse {
	result?: {
		_meta?: Record<string, unknown>;
		content?: Array<{ type?: string; text?: string }>;
		isError?: boolean;
	};
	error?: { code?: number; message?: string };
}

type McpParsedResult = { title: string; url: string; content: string; publishedDate?: string; author?: string };

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function recencyToStartDate(filter: string): string {
	const offsets: Record<string, number> = { day: 1, week: 7, month: 30, year: 365 };
	const days = offsets[filter] ?? 0;
	return new Date(Date.now() - days * 86400000).toISOString();
}

function mapDomainFilter(domainFilter: string[] | undefined): { includeDomains?: string[]; excludeDomains?: string[] } {
	if (!domainFilter?.length) return {};
	const includeDomains = domainFilter.filter((d) => !d.startsWith("-") && d.trim().length > 0).map((d) => d.trim());
	const excludeDomains = domainFilter
		.filter((d) => d.startsWith("-"))
		.map((d) => d.slice(1).trim())
		.filter(Boolean);
	return {
		...(includeDomains.length ? { includeDomains } : {}),
		...(excludeDomains.length ? { excludeDomains } : {}),
	};
}

function exaSearchArgs(query: string, options: SearchOptions): Record<string, unknown> {
	const startDate = options.recencyFilter ? recencyToStartDate(options.recencyFilter) : null;
	return {
		query,
		type: "auto",
		numResults: options.numResults ?? 5,
		...mapDomainFilter(options.domainFilter),
		...(options.category ? { category: options.category } : {}),
		...(startDate ? { startPublishedDate: startDate } : {}),
	};
}

function normalizeHighlights(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

function fallbackSourceLabel(url: string | undefined, index: number): string {
	const hostname = url ? URL.parse(url)?.hostname : undefined;
	return hostname || `Source ${index + 1}`;
}

function nonEmptyString(value: unknown): string | null {
	return typeof value === "string" && value.trim().length > 0 && value.trim() !== "N/A" ? value.trim() : null;
}

function publicationProperties(entities: unknown): Record<string, unknown> | null {
	const entity: unknown = Array.isArray(entities)
		? entities.find((item) => isRecord(item) && item.type === "publication")
		: undefined;
	return isRecord(entity) && isRecord(entity.properties) ? entity.properties : null;
}

function listAuthors(names: string[]): string | null {
	if (names.length === 0) return null;
	const listed = names.slice(0, MAX_LISTED_AUTHORS).join(", ");
	return names.length > MAX_LISTED_AUTHORS ? `${listed} et al.` : listed;
}

/** One line of the date, authors and, for Exa's `publication` category, the citation count and DOI. */
function formatResultMetadata(item: { publishedDate?: string; author?: string; entities?: unknown }): string {
	const paper = publicationProperties(item.entities);
	const parts: string[] = [];
	const date =
		(nonEmptyString(item.publishedDate) ?? nonEmptyString(paper?.date))?.slice(0, 10) ??
		(typeof paper?.year === "number" ? String(paper.year) : null);
	if (date) parts.push(`Published: ${date}`);
	const paperAuthors = Array.isArray(paper?.authors)
		? paper.authors.flatMap((author: unknown) => nonEmptyString(isRecord(author) ? author.name : null) ?? [])
		: [];
	// Exa's top-level `author` joins every paper author with ", ".
	const authors =
		listAuthors(paperAuthors) ??
		listAuthors(
			nonEmptyString(item.author)
				?.split(", ")
				.map((name) => name.trim())
				.filter(Boolean) ?? [],
		);
	if (authors) parts.push(`Authors: ${authors}`);
	if (typeof paper?.citationCount === "number") parts.push(`Citations: ${paper.citationCount}`);
	const doi = nonEmptyString(paper?.doi);
	if (doi) parts.push(`DOI: ${doi}`);
	return parts.length > 0 ? `\n${parts.join(" | ")}` : "";
}

function buildAnswerFromSearchResults(results: ExaSearchResult[] | undefined): string {
	if (!results?.length) return "";
	const parts: string[] = [];
	for (let i = 0; i < results.length; i++) {
		const item = results[i];
		if (!item?.url) continue;
		const highlights = normalizeHighlights(item.highlights);
		const content =
			highlights.length > 0
				? highlights.join(" ")
				: typeof item.text === "string"
					? item.text.trim().slice(0, 1000)
					: "";
		if (!content) continue;
		const sourceTitle = item.title || fallbackSourceLabel(item.url, i);
		parts.push(`${content}\nSource: ${sourceTitle} (${item.url})${formatResultMetadata(item)}`);
	}
	return parts.join("\n\n");
}

function mapResults(results: ExaSearchResult[] | McpParsedResult[] | undefined): SearchResponse["results"] {
	if (!Array.isArray(results)) return [];
	const mapped: SearchResponse["results"] = [];
	for (let i = 0; i < results.length; i++) {
		const item = results[i];
		if (!item?.url) continue;
		mapped.push({ title: item.title || fallbackSourceLabel(item.url, i), url: item.url, snippet: "" });
	}
	return mapped;
}

function mapInlineContent(results: ExaSearchResult[] | undefined): ExtractedContent[] {
	if (!results?.length) return [];
	return results.flatMap((r, i) =>
		r?.url && typeof r.text === "string" && r.text.length > 0
			? [{ url: r.url, title: r.title || fallbackSourceLabel(r.url, i), content: r.text, error: null }]
			: [],
	);
}

function toSearchResponse(
	answer: string,
	results: SearchResponse["results"],
	inlineContent: ExtractedContent[] | null,
): SearchResponse {
	const response: SearchResponse = { answer, results };
	if (inlineContent?.length) response.inlineContent = inlineContent;
	return response;
}

function parseRpcPayload(body: string): ExaMcpRpcResponse | null {
	const candidates = body
		.split("\n")
		.filter((line) => line.startsWith("data:"))
		.map((line) => line.slice(5).trim())
		.filter(Boolean);
	for (const payload of candidates.length > 0 ? candidates : [body]) {
		try {
			const candidate = JSON.parse(payload) as ExaMcpRpcResponse;
			if (candidate?.result || candidate?.error) return candidate;
		} catch {
			// Not a JSON-RPC payload; try the next line.
		}
	}
	return null;
}

export async function callExaMcp(
	ctx: SearchContext,
	toolName: string,
	args: Record<string, unknown>,
	signal?: AbortSignal,
): Promise<string> {
	const response = await searchFetch(ctx, `${EXA_MCP_URL}?tools=${toolName}`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
			"x-exa-source": "xpi-web",
		},
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: { name: toolName, arguments: args },
		}),
		signal: requestSignal(SEARCH_TIMEOUT_MS, signal),
	});

	if (!response.ok) {
		const errorText = await response.text();
		if (response.status === 429) {
			throw new Error(
				`Exa MCP rate limit reached (429). Set web.exa.apiKey in settings for unthrottled Exa search: ${errorText.slice(0, 200)}`,
			);
		}
		throw new Error(`Exa MCP error ${response.status}: ${errorText.slice(0, 300)}`);
	}

	const parsed = parseRpcPayload(await response.text());
	if (!parsed) throw new Error("Exa MCP returned an empty response");

	if (parsed.error) {
		const code = typeof parsed.error.code === "number" ? ` ${parsed.error.code}` : "";
		throw new Error(`Exa MCP error${code}: ${parsed.error.message || "Unknown error"}`);
	}

	// The free endpoint answers a rate limit with HTTP 200 and this flag, not a 429.
	if (parsed.result?._meta?.["ai.exa/rateLimited"] === true) {
		throw new Error(
			"Exa's free MCP search hit its rate limit. Set web.exa.apiKey in settings for unthrottled Exa search.",
		);
	}

	if (parsed.result?.isError) {
		const message = parsed.result.content
			?.find((item) => item.type === "text" && typeof item.text === "string")
			?.text?.trim();
		throw new Error(message || "Exa MCP returned an error");
	}

	const text = parsed.result?.content?.find(
		(item) => item.type === "text" && typeof item.text === "string" && item.text.trim().length > 0,
	)?.text;
	if (!text) throw new Error("Exa MCP returned empty content");
	return text;
}

function parseMcpResults(text: string): McpParsedResult[] | null {
	const blocks = text.split(/(?=^Title: )/m).filter((block) => block.trim().length > 0);
	const parsed = blocks
		.map((block) => {
			const title = block.match(/^Title: (.+)/m)?.[1]?.trim() ?? "";
			const url = block.match(/^URL: (.+)/m)?.[1]?.trim() ?? "";
			let content = "";
			let contentStart = block.length;
			const textStart = block.indexOf("\nText: ");
			if (textStart >= 0) {
				content = block.slice(textStart + 7).trim();
				contentStart = textStart;
			} else {
				const hlMatch = block.match(/\nHighlights:\s*\n/);
				if (hlMatch?.index != null) {
					content = block.slice(hlMatch.index + hlMatch[0].length).trim();
					contentStart = hlMatch.index;
				}
			}
			content = content.replace(/\n---\s*$/, "").trim();
			// Read metadata from the header only, so a quoted "Author:" line in the page text is not taken as the source's.
			const header = block.slice(0, contentStart);
			const publishedDate = header.match(/^Published: (.+)/m)?.[1]?.trim();
			const author = header.match(/^Author: (.+)/m)?.[1]?.trim();
			return {
				title,
				url,
				content,
				...(publishedDate ? { publishedDate } : {}),
				...(author ? { author } : {}),
			};
		})
		.filter((result) => result.url.length > 0);
	return parsed.length > 0 ? parsed : null;
}

function buildAnswerFromMcpResults(results: McpParsedResult[]): string {
	const parts: string[] = [];
	for (let i = 0; i < results.length; i++) {
		const result = results[i];
		const snippet = result.content.replace(/\s+/g, " ").trim().slice(0, 500);
		if (!snippet) continue;
		const sourceTitle = result.title || fallbackSourceLabel(result.url, i);
		parts.push(`${snippet}\nSource: ${sourceTitle} (${result.url})${formatResultMetadata(result)}`);
	}
	return parts.join("\n\n");
}

function mapMcpInlineContent(results: McpParsedResult[]): ExtractedContent[] {
	return results.flatMap((result, i) =>
		result.content.length > 0
			? [
					{
						url: result.url,
						title: result.title || fallbackSourceLabel(result.url, i),
						content: result.content,
						error: null,
					},
				]
			: [],
	);
}

function buildMcpQuery(query: string, options: SearchOptions): string {
	const parts = [query];
	for (const d of options.domainFilter ?? []) parts.push(d.startsWith("-") ? `-site:${d.slice(1)}` : `site:${d}`);
	if (options.recencyFilter) {
		const now = new Date();
		switch (options.recencyFilter) {
			case "day":
				parts.push("past 24 hours");
				break;
			case "week":
				parts.push("past week");
				break;
			case "month":
				parts.push(`${now.toLocaleString("en", { month: "long" })} ${now.getFullYear()}`);
				break;
			case "year":
				parts.push(String(now.getFullYear()));
				break;
		}
	}
	if (options.category) parts.push(options.category);
	return parts.join(" ");
}

function parseJsonMcpResults(text: string): ExaSearchResult[] | null {
	try {
		const results = (JSON.parse(text) as ExaSearchResponse).results;
		return Array.isArray(results) ? results : null;
	} catch {
		return null;
	}
}

/**
 * Normalizes one Exa MCP search tool's payload. `web_search_advanced_exa` returns the raw Exa search JSON;
 * `web_search_exa` returns a formatted text block.
 */
function toMcpSearchResponse(text: string, options: SearchOptions): SearchResponse {
	const jsonResults = parseJsonMcpResults(text);
	if (jsonResults) {
		return toSearchResponse(
			buildAnswerFromSearchResults(jsonResults),
			mapResults(jsonResults),
			options.includeContent ? mapInlineContent(jsonResults) : null,
		);
	}
	const textResults = parseMcpResults(text);
	if (!textResults) throw new Error(`Exa MCP returned no parseable results: ${text.trim().slice(0, 200)}`);
	return toSearchResponse(
		buildAnswerFromMcpResults(textResults),
		mapResults(textResults),
		options.includeContent ? mapMcpInlineContent(textResults) : null,
	);
}

/** Filtered searches need the advanced tool, which not every deployment exposes. */
async function searchWithFilteredExaMcp(
	ctx: SearchContext,
	query: string,
	options: SearchOptions,
	basicArgs: Record<string, unknown>,
): Promise<SearchResponse> {
	let text: string;
	try {
		text = await callExaMcp(
			ctx,
			EXA_MCP_ADVANCED_TOOL,
			{
				...exaSearchArgs(query, options),
				enableHighlights: true,
				textMaxCharacters: options.includeContent ? 50000 : 3000,
			},
			options.signal,
		);
	} catch (err) {
		if (options.signal?.aborted) throw err;
		// The basic tool ignores every argument except query/numResults, so the filters degrade into the query text.
		return toMcpSearchResponse(await callExaMcp(ctx, EXA_MCP_BASIC_TOOL, basicArgs, options.signal), options);
	}
	// An unreadable advanced reply is not retried on the basic tool, which would drop the filters.
	return toMcpSearchResponse(text, options);
}

async function searchWithExaMcp(ctx: SearchContext, query: string, options: SearchOptions): Promise<SearchResponse> {
	const basicArgs = { query: buildMcpQuery(query, options), numResults: options.numResults ?? 5 };
	const filtered =
		!!options.includeContent || !!options.recencyFilter || !!options.domainFilter?.length || !!options.category;
	return filtered
		? searchWithFilteredExaMcp(ctx, query, options, basicArgs)
		: toMcpSearchResponse(await callExaMcp(ctx, EXA_MCP_BASIC_TOOL, basicArgs, options.signal), options);
}

/** Always available: the hosted endpoint needs no key. */
export function isExaAvailable(): boolean {
	return true;
}

export async function searchWithExa(
	ctx: SearchContext,
	query: string,
	options: SearchOptions = {},
): Promise<SearchResponse> {
	const settings = ctx.config.search.exa;
	const apiKey = settings?.apiKey;
	if (!apiKey) return searchWithExaMcp(ctx, query, options);
	if (options.objective !== undefined && [...options.objective].length > MAX_EXA_OBJECTIVE_LENGTH) {
		throw new Error(`Exa objective must be ${MAX_EXA_OBJECTIVE_LENGTH} characters or fewer`);
	}

	const apiBaseUrl = settings.baseUrl ? normalizeBaseUrl(settings.baseUrl, "web.exa.baseUrl") : EXA_API_BASE_URL;
	try {
		const response = await searchFetch(
			ctx,
			`${apiBaseUrl}/search`,
			{
				method: "POST",
				headers: { "x-api-key": apiKey, "Content-Type": "application/json", "x-exa-integration": "xpi-web" },
				body: JSON.stringify({
					...exaSearchArgs(query, options),
					...(options.objective !== undefined ? { objective: options.objective } : {}),
					contents: options.includeContent ? { text: true, highlights: true } : { highlights: true },
				}),
				signal: requestSignal(SEARCH_TIMEOUT_MS, options.signal),
			},
			["x-api-key"],
		);
		if (!response.ok) {
			const errorText = redactCredential(await response.text(), apiKey);
			throw new Error(`Exa API error ${response.status}: ${errorText.slice(0, 300)}`);
		}
		const data = (await response.json()) as ExaSearchResponse;
		return toSearchResponse(
			buildAnswerFromSearchResults(data.results),
			mapResults(data.results),
			options.includeContent ? mapInlineContent(data.results) : null,
		);
	} catch (err) {
		return rethrowRedacted(err, apiKey);
	}
}
