/** Brave Search API (`web.brave.apiKey`). Ported from pi-web-access (brave.ts). */
import { BraveRateLimitCoordinator } from "./brave-rate-limit.ts";
import {
	matchesDomainFilters,
	normalizeBaseUrl,
	normalizeDomainFilters,
	normalizeSearchResultCount,
	redactCredential,
	requestSignal,
	rethrowRedacted,
	searchFetch,
} from "./http.ts";
import type { SearchContext, SearchOptions, SearchResponse, SearchResult } from "./types.ts";

const BRAVE_API_BASE_URL = "https://api.search.brave.com/res/v1";
const SEARCH_TIMEOUT_MS = 30_000;
const braveRateLimit = new BraveRateLimitCoordinator();

function buildBraveQuery(query: string, domainFilter: string[] | undefined): string {
	const filters = normalizeDomainFilters(domainFilter);
	const parts = [query];
	if (filters.allowed.length === 1) parts.push(`site:${filters.allowed[0]}`);
	else if (filters.allowed.length > 1) parts.push(filters.allowed.map((domain) => `site:${domain}`).join(" OR "));
	for (const domain of filters.blocked) parts.push(`NOT site:${domain}`);
	return parts.join(" ");
}

const HTML_ENTITIES: Record<string, string> = {
	"&amp;": "&",
	"&lt;": "<",
	"&gt;": ">",
	"&quot;": '"',
	"&apos;": "'",
	"&nbsp;": " ",
	"&mdash;": "—",
	"&ndash;": "–",
	"&hellip;": "…",
	"&rsquo;": "’",
	"&lsquo;": "‘",
	"&rdquo;": "”",
	"&ldquo;": "“",
	"&middot;": "·",
	"&bull;": "•",
	"&deg;": "°",
};

/** Brave marks matched terms with tags and escapes the rest. */
function stripHtml(value: string): string {
	return value
		.replace(/<[^>]*>/g, "")
		.replace(/&(?:#(x?)([0-9a-f]+)|[a-z]+);/gi, (entity, hex: string | undefined, digits: string | undefined) => {
			if (!digits) return HTML_ENTITIES[entity.toLowerCase()] ?? entity;
			const code = Number.parseInt(digits, hex ? 16 : 10);
			return code <= 0x10ffff && (code < 0xd800 || code > 0xdfff) ? String.fromCodePoint(code) : entity;
		})
		.trim();
}

export function isBraveAvailable(ctx: SearchContext): boolean {
	return !!ctx.config.search.brave?.apiKey;
}

export async function searchWithBrave(
	ctx: SearchContext,
	query: string,
	options: SearchOptions = {},
): Promise<SearchResponse> {
	const settings = ctx.config.search.brave;
	const apiKey = settings?.apiKey;
	if (!apiKey) throw new Error("Brave Search API key not found: set web.brave.apiKey in the global settings");
	const baseUrl = settings.baseUrl ? normalizeBaseUrl(settings.baseUrl, "web.brave.baseUrl") : BRAVE_API_BASE_URL;

	const numResults = normalizeSearchResultCount(options.numResults);
	const domainFilters = normalizeDomainFilters(options.domainFilter);
	const params = new URLSearchParams({
		q: buildBraveQuery(query, options.domainFilter),
		count: String(options.domainFilter?.length ? 20 : numResults),
	});
	if (options.recencyFilter) {
		const freshness = { day: "pd", week: "pw", month: "pm", year: "py" }[options.recencyFilter];
		params.set("freshness", freshness);
	}

	try {
		const searchSignal = requestSignal(SEARCH_TIMEOUT_MS, options.signal);
		const response = await braveRateLimit.run(async () => {
			for (let attempt = 0; attempt < 2; attempt++) {
				const current = await searchFetch(
					ctx,
					`${baseUrl}/web/search?${params.toString()}`,
					{
						method: "GET",
						headers: {
							"X-Subscription-Token": apiKey,
							Accept: "application/json",
							"Accept-Encoding": "gzip",
						},
						signal: searchSignal,
					},
					["X-Subscription-Token"],
				);
				braveRateLimit.observe(current.headers);
				if (current.status !== 429 || attempt === 1) return current;
				const retryDelay = braveRateLimit.retryDelay(current.headers);
				if (retryDelay === null) return current;
				braveRateLimit.recordRetryDelay(retryDelay);
				await current.body?.cancel().catch(() => undefined);
				await braveRateLimit.waitForRecordedCooldown(searchSignal);
			}
			throw new Error("Brave Search retry loop exited unexpectedly");
		}, searchSignal);

		if (!response.ok) {
			const errorText = redactCredential(await response.text(), apiKey);
			throw new Error(`Brave Search API error ${response.status}: ${errorText.slice(0, 300)}`);
		}

		const data = (await response.json()) as {
			web?: { results?: Array<{ title?: string; url?: string; description?: string }> };
		};
		const results: SearchResult[] = [];
		for (const item of data.web?.results ?? []) {
			if (!item.url || !matchesDomainFilters(item.url, domainFilters)) continue;
			results.push({
				title: stripHtml(item.title || "") || item.url,
				url: item.url,
				snippet: stripHtml(item.description || ""),
			});
			if (results.length >= numResults) break;
		}
		const answer = results
			.map((result) =>
				result.snippet
					? `${result.snippet}\nSource: ${result.title} (${result.url})`
					: `Source: ${result.title} (${result.url})`,
			)
			.join("\n\n");
		return { answer, results };
	} catch (err) {
		return rethrowRedacted(err, apiKey);
	}
}
