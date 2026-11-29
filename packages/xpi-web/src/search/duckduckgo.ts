/**
 * DuckDuckGo HTML search, no key. Rate limited: the bot-check pause is shared by every xpi process through a file under
 * the cache directory. Ported from pi-web-access (duckduckgo.ts).
 */
import { join } from "node:path";
import { parseHTML } from "linkedom";
import {
	DuckDuckGoBotCheckError,
	DuckDuckGoRateLimit,
	type DuckDuckGoRateLimitOptions,
} from "./duckduckgo-rate-limit.ts";
import { matchesDomainFilters, normalizeDomainFilters, normalizeSearchResultCount, searchFetch } from "./http.ts";
import type { SearchContext, SearchOptions, SearchResponse, SearchResult } from "./types.ts";

const SEARCH_URL = "https://html.duckduckgo.com/html/";
/** Bot-check pause, shared by every process using this cache directory. */
const STATE_FILE = "duckduckgo-cooldown.json";

const rateLimits = new Map<string, DuckDuckGoRateLimit>();

function getRateLimit(ctx: SearchContext): DuckDuckGoRateLimit {
	const statePath = join(ctx.config.cacheDir, STATE_FILE);
	let limit = rateLimits.get(statePath);
	if (!limit) {
		limit = new DuckDuckGoRateLimit({ statePath });
		rateLimits.set(statePath, limit);
	}
	return limit;
}

/** Replace the request spacing and cooldown state kept for a cache directory (for tests). */
export function setDuckDuckGoRateLimit(cacheDir: string, options: DuckDuckGoRateLimitOptions): void {
	const statePath = options.statePath ?? join(cacheDir, STATE_FILE);
	rateLimits.set(join(cacheDir, STATE_FILE), new DuckDuckGoRateLimit({ ...options, statePath }));
}

function decodeResultUrl(href: string): string | null {
	try {
		const link = new URL(href, SEARCH_URL);
		const destination = link.searchParams.get("uddg") ?? link.href;
		const url = new URL(destination);
		return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
	} catch {
		return null;
	}
}

/** Always available: no key needed. */
export function isDuckDuckGoAvailable(): boolean {
	return true;
}

export async function searchWithDuckDuckGo(
	ctx: SearchContext,
	query: string,
	options: SearchOptions = {},
): Promise<SearchResponse> {
	const url = new URL(SEARCH_URL);
	url.searchParams.set("q", query);

	return getRateLimit(ctx).run(async (signal) => {
		const response = await searchFetch(ctx, url, {
			method: "GET",
			headers: { Accept: "text/html", "User-Agent": "Mozilla/5.0 (compatible; xpi-web/1.0)" },
			signal,
		});
		if (!response.ok) {
			const body = await response.text();
			throw new Error(`DuckDuckGo search error ${response.status}: ${body.slice(0, 300)}`);
		}

		const { document } = parseHTML(await response.text());
		// The bot check answers 202 or a challenge page.
		if (response.status === 202 || document.querySelector(".anomaly-modal__box, #challenge-form")) {
			throw new DuckDuckGoBotCheckError(response.status);
		}
		const filters = normalizeDomainFilters(options.domainFilter);
		const limit = normalizeSearchResultCount(options.numResults);
		const results: SearchResult[] = [];
		let parseableResults = 0;
		for (const container of document.querySelectorAll(".result")) {
			if (container.classList.contains("result--ad")) continue;
			const anchor = container.querySelector(".result__a");
			const title = anchor?.textContent?.trim() ?? "";
			const href = anchor?.getAttribute("href")?.trim() ?? "";
			const resultUrl = href ? decodeResultUrl(href) : null;
			if (!title || !resultUrl) continue;
			parseableResults++;
			if (!matchesDomainFilters(resultUrl, filters)) continue;
			const snippet = container.querySelector(".result__snippet")?.textContent?.trim() ?? "";
			results.push({ title, url: resultUrl, snippet });
			if (results.length >= limit) break;
		}
		if (parseableResults === 0 && !document.querySelector(".no-results__message")) {
			throw new Error("DuckDuckGo returned no parseable results (invalid response)");
		}

		const answer = results
			.map((result) =>
				result.snippet
					? `${result.snippet}\nSource: ${result.title} (${result.url})`
					: `Source: ${result.title} (${result.url})`,
			)
			.join("\n\n");
		return { answer, results };
	}, options.signal);
}
