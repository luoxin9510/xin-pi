/**
 * SearXNG: a self-hosted metasearch instance the user configured (`web.searxng.baseUrl`). Its origin is an exempt
 * endpoint, so it may be on a private address. Ported from pi-web-access (searxng.ts).
 */
import {
	type DomainFilters,
	matchesDomainFilters,
	normalizeBaseUrl,
	normalizeDomainFilters,
	normalizeSearchResultCount,
	requestSignal,
	searchFetch,
} from "./http.ts";
import type { SearchContext, SearchOptions, SearchResponse, SearchResult } from "./types.ts";

const SEARCH_TIMEOUT_MS = 30_000;

interface SearXNGResponse {
	results?: Array<{ title?: string; url?: string; content?: string }>;
	answers?: unknown[];
}

function isValidHeaderValue(value: string): boolean {
	try {
		new Headers({ "x-validation": value });
		return true;
	} catch {
		return false;
	}
}

/** Keeps headers with an RFC 7230 token name and a valid value. */
function normalizeHeaders(headers: Record<string, string> | undefined): Record<string, string> {
	const normalized: Record<string, string> = {};
	for (const [key, value] of Object.entries(headers ?? {})) {
		const name = key.trim();
		if (!name || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)) continue;
		if (!isValidHeaderValue(value)) continue;
		normalized[name] = value;
	}
	return normalized;
}

function mergeDefaultHeaders(configured: Record<string, string>): Record<string, string> {
	const headers: Record<string, string> = { Accept: "application/json" };
	for (const [name, value] of Object.entries(configured)) {
		for (const existing of Object.keys(headers)) {
			if (existing.toLowerCase() === name.toLowerCase()) delete headers[existing];
		}
		headers[name] = value;
	}
	return headers;
}

function buildSearXNGQuery(query: string, filters: DomainFilters): string {
	const parts = [query];
	if (filters.allowed.length === 1) parts.push(`site:${filters.allowed[0]}`);
	else if (filters.allowed.length > 1) parts.push(filters.allowed.map((domain) => `site:${domain}`).join(" OR "));
	for (const domain of filters.blocked) parts.push(`-site:${domain}`);
	return parts.join(" ");
}

export function isSearXNGAvailable(ctx: SearchContext): boolean {
	return !!ctx.config.search.searxng?.baseUrl;
}

export async function searchWithSearXNG(
	ctx: SearchContext,
	query: string,
	options: SearchOptions = {},
): Promise<SearchResponse> {
	const settings = ctx.config.search.searxng;
	if (!settings) throw new Error("SearXNG is not configured: set web.searxng.baseUrl in the global settings");
	const baseUrl = normalizeBaseUrl(settings.baseUrl, "web.searxng.baseUrl");
	const numResults = normalizeSearchResultCount(options.numResults);
	const filters = normalizeDomainFilters(options.domainFilter);
	const url = new URL(`${baseUrl}/search`);
	url.searchParams.set("q", buildSearXNGQuery(query, filters));
	url.searchParams.set("format", "json");
	if (options.recencyFilter) url.searchParams.set("time_range", options.recencyFilter);

	const response = await searchFetch(
		ctx,
		url,
		{
			method: "GET",
			headers: mergeDefaultHeaders(normalizeHeaders(settings.headers)),
			signal: requestSignal(SEARCH_TIMEOUT_MS, options.signal),
		},
		// The configured headers can hold a credential; none goes to another origin.
		Object.keys(settings.headers ?? {}),
	);

	if (!response.ok) {
		const errorText = await response.text();
		throw new Error(`SearXNG search error ${response.status}: ${errorText.slice(0, 300)}`);
	}

	let data: SearXNGResponse;
	try {
		data = (await response.json()) as SearXNGResponse;
	} catch (err) {
		throw new Error(`SearXNG returned invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
	}

	const results: SearchResult[] = [];
	for (const item of data.results ?? []) {
		if (!item.url || !matchesDomainFilters(item.url, filters)) continue;
		results.push({ title: item.title || item.url, url: item.url, snippet: item.content || "" });
		if (results.length >= numResults) break;
	}

	const answerParts = (data.answers ?? [])
		.filter((answer): answer is string => typeof answer === "string" && answer.trim().length > 0)
		.map((answer) => answer.trim());
	answerParts.push(
		...results.map((result) =>
			result.snippet
				? `${result.snippet}\nSource: ${result.title} (${result.url})`
				: `Source: ${result.title} (${result.url})`,
		),
	);
	return { answer: answerParts.join("\n\n"), results };
}
