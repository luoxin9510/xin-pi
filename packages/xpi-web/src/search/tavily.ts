/** Tavily search API (`web.tavily.apiKey`). Ported from pi-web-access (tavily.ts); the numbered key pool is not kept. */
import type { ExtractedContent } from "../extract.ts";
import {
	errorMessage,
	normalizeBaseUrl,
	normalizeDomain,
	normalizeSearchResultCount,
	redactCredential,
	requestSignal,
	rethrowRedacted,
	searchFetch,
} from "./http.ts";
import type { SearchContext, SearchOptions, SearchResponse } from "./types.ts";

const TAVILY_API_BASE_URL = "https://api.tavily.com";
const SEARCH_TIMEOUT_MS = 60_000;

interface TavilyResult {
	title?: string;
	url?: string;
	content?: string;
	raw_content?: string | null;
}

interface TavilyResponse {
	answer?: string;
	results?: TavilyResult[];
}

function mapDomainFilter(domainFilter: string[] | undefined): {
	include_domains?: string[];
	exclude_domains?: string[];
} {
	if (!domainFilter?.length) return {};
	const include_domains: string[] = [];
	const exclude_domains: string[] = [];
	for (const raw of domainFilter) {
		const domain = normalizeDomain(raw);
		if (!domain) continue;
		const target = raw.trim().startsWith("-") ? exclude_domains : include_domains;
		if (!target.includes(domain)) target.push(domain);
	}
	return {
		...(include_domains.length > 0 ? { include_domains } : {}),
		...(exclude_domains.length > 0 ? { exclude_domains } : {}),
	};
}

function mapResults(results: TavilyResult[] | undefined, numResults: number): SearchResponse["results"] {
	if (!Array.isArray(results)) return [];
	const mapped: SearchResponse["results"] = [];
	for (const item of results) {
		if (!item?.url) continue;
		mapped.push({
			title: item.title || `Source ${mapped.length + 1}`,
			url: item.url,
			snippet: typeof item.content === "string" ? item.content.replace(/\s+/g, " ").trim() : "",
		});
		if (mapped.length >= numResults) break;
	}
	return mapped;
}

function mapInlineContent(results: TavilyResult[] | undefined): ExtractedContent[] {
	if (!Array.isArray(results)) return [];
	return results.flatMap((item) =>
		item?.url && typeof item.raw_content === "string" && item.raw_content.trim().length > 0
			? [{ url: item.url, title: item.title || "", content: item.raw_content, error: null }]
			: [],
	);
}

export function isTavilyAvailable(ctx: SearchContext): boolean {
	return !!ctx.config.search.tavily?.apiKey;
}

export async function searchWithTavily(
	ctx: SearchContext,
	query: string,
	options: SearchOptions = {},
): Promise<SearchResponse> {
	const settings = ctx.config.search.tavily;
	const apiKey = settings?.apiKey;
	if (!apiKey) throw new Error("Tavily API key not found: set web.tavily.apiKey in the global settings");
	const baseUrl = settings.baseUrl ? normalizeBaseUrl(settings.baseUrl, "web.tavily.baseUrl") : TAVILY_API_BASE_URL;
	const numResults = normalizeSearchResultCount(options.numResults);
	const body: Record<string, unknown> = {
		query,
		search_depth: "basic",
		max_results: numResults,
		include_answer: "basic",
		include_raw_content: options.includeContent ? "markdown" : false,
		...(options.recencyFilter ? { time_range: options.recencyFilter } : {}),
		...mapDomainFilter(options.domainFilter),
	};

	let data: TavilyResponse;
	try {
		const response = await searchFetch(
			ctx,
			`${baseUrl}/search`,
			{
				method: "POST",
				headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
				body: JSON.stringify(body),
				signal: requestSignal(SEARCH_TIMEOUT_MS, options.signal),
			},
			["Authorization"],
		);
		if (!response.ok) {
			const errorText = redactCredential(await response.text(), apiKey);
			throw new Error(`Tavily API error ${response.status}: ${errorText.slice(0, 300)}`);
		}
		try {
			data = (await response.json()) as TavilyResponse;
		} catch (err) {
			throw new Error(`Tavily API returned invalid JSON: ${errorMessage(err)}`);
		}
	} catch (err) {
		return rethrowRedacted(err, apiKey);
	}

	const result: SearchResponse = {
		answer: typeof data.answer === "string" ? data.answer : "",
		results: mapResults(data.results, numResults),
	};
	if (options.includeContent) {
		const inlineContent = mapInlineContent(data.results);
		if (inlineContent.length > 0) result.inlineContent = inlineContent;
	}
	return result;
}
