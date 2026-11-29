/** Jina Search (`s.jina.ai`, `web.jina.apiKey`). Ported from pi-web-access (jina-search.ts). */
import type { ExtractedContent } from "../extract.ts";
import {
	type DomainFilters,
	formatSearchResultsAsAnswer,
	matchesDomainFilters,
	normalizeBaseUrl,
	normalizeDomainFilters,
	normalizeSearchResultCount,
	redactCredential,
	requestSignal,
	rethrowRedacted,
	searchFetch,
} from "./http.ts";
import type { SearchContext, SearchOptions, SearchResponse } from "./types.ts";

const JINA_SEARCH_BASE_URL = "https://s.jina.ai/";
const SEARCH_TIMEOUT_MS = 60_000;

interface JinaSearchItem {
	title?: unknown;
	url?: unknown;
	description?: unknown;
	content?: unknown;
}

function buildSearchRequest(
	query: string,
	options: SearchOptions,
	numResults: number,
	baseUrl: string,
): { url: string; filters: DomainFilters } {
	const filters = normalizeDomainFilters(options.domainFilter);
	const recency = options.recencyFilter ? ` published in the past ${options.recencyFilter}` : "";
	const exclusions = filters.blocked.map((domain) => ` -site:${domain}`).join("");
	const constrainedQuery = `${query.trim()}${exclusions}${recency}`.trim();
	if (/^\.{1,2}$/.test(constrainedQuery)) throw new Error("Jina Search query must not be a dot path segment");
	const url = new URL(encodeURIComponent(constrainedQuery), baseUrl);
	url.searchParams.set("count", String(numResults));
	for (const domain of filters.allowed) url.searchParams.append("site", domain);
	return { url: url.toString(), filters };
}

function parseItems(value: unknown): JinaSearchItem[] {
	if (Array.isArray(value)) return value as JinaSearchItem[];
	if (!value || typeof value !== "object") {
		throw new Error("Jina Search API returned invalid response: expected an object or array");
	}
	const envelope = value as { code?: unknown; data?: unknown };
	if (typeof envelope.code === "number" && envelope.code !== 200) {
		throw new Error(`Jina Search API error ${envelope.code}: response envelope reported failure`);
	}
	if (!Array.isArray(envelope.data)) throw new Error("Jina Search API returned invalid response: expected data array");
	return envelope.data as JinaSearchItem[];
}

function mapItems(
	items: JinaSearchItem[],
	numResults: number,
	filters: DomainFilters,
): { results: SearchResponse["results"]; content: ExtractedContent[] } {
	const results: SearchResponse["results"] = [];
	const content: ExtractedContent[] = [];
	const seen = new Set<string>();
	for (const item of items) {
		const url = typeof item?.url === "string" ? item.url.trim() : "";
		if (!url || seen.has(url) || !matchesDomainFilters(url, filters)) continue;
		seen.add(url);
		const title =
			typeof item.title === "string" && item.title.trim() ? item.title.trim() : `Source ${results.length + 1}`;
		const snippet = typeof item.description === "string" ? item.description.replace(/\s+/g, " ").trim() : "";
		results.push({ title, url, snippet });
		if (typeof item.content === "string" && item.content.trim()) {
			content.push({ url, title, content: item.content.trim(), error: null });
		}
		if (results.length >= numResults) break;
	}
	return { results, content };
}

export function isJinaSearchAvailable(ctx: SearchContext): boolean {
	return !!ctx.config.search.jina?.apiKey;
}

export async function searchWithJina(
	ctx: SearchContext,
	query: string,
	options: SearchOptions = {},
): Promise<SearchResponse> {
	const settings = ctx.config.search.jina;
	const apiKey = settings?.apiKey;
	if (!apiKey) throw new Error("Jina Search API key not found: set web.jina.apiKey in the global settings");
	const baseUrl = settings.baseUrl
		? `${normalizeBaseUrl(settings.baseUrl, "web.jina.baseUrl")}/`
		: JINA_SEARCH_BASE_URL;
	const numResults = normalizeSearchResultCount(options.numResults);
	const { url, filters } = buildSearchRequest(query, options, numResults, baseUrl);
	const signal = requestSignal(SEARCH_TIMEOUT_MS, options.signal);

	try {
		const response = await searchFetch(
			ctx,
			url,
			{
				headers: {
					Accept: "application/json",
					Authorization: `Bearer ${apiKey}`,
					"User-Agent": "xpi-web",
					"X-Respond-With": options.includeContent ? "content" : "no-content",
					"X-Retain-Images": "none",
				},
				signal,
			},
			["Authorization"],
		);
		if (!response.ok) {
			const body = redactCredential(await response.text(), apiKey);
			throw new Error(`Jina Search API error ${response.status}: ${body.slice(0, 300)}`);
		}
		let raw: unknown;
		try {
			raw = await response.json();
		} catch (err) {
			if (!(err instanceof SyntaxError)) throw err;
			throw new Error("Jina Search API returned invalid JSON");
		}
		const mapped = mapItems(parseItems(raw), numResults, filters);
		const result: SearchResponse = { answer: formatSearchResultsAsAnswer(mapped.results), results: mapped.results };
		if (options.includeContent && mapped.content.length > 0) result.inlineContent = mapped.content;
		return result;
	} catch (err) {
		// A passed deadline is reported as a timeout, not as the caller's abort, so the chain moves on.
		if (signal.aborted && !options.signal?.aborted) throw new Error("Jina Search API error 408: request timed out");
		return rethrowRedacted(err, apiKey);
	}
}
