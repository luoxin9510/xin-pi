/**
 * Kimi Code search. Needs a Kimi Code Plan login (`/login kimi-coding`); the credential comes from xpi's model
 * registry through `WebConfig.getProviderCredentials`. Ported from pi-web-access (kimi-search.ts).
 */
import { randomUUID } from "node:crypto";
import {
	formatSearchResultsAsAnswer,
	matchesDomainFilters,
	normalizeDomainFilters,
	normalizeSearchResultCount,
	redactCredential,
	requestSignal,
	rethrowRedacted,
	searchFetch,
} from "./http.ts";
import type { ProviderCredentials, SearchContext, SearchOptions, SearchResponse, SearchResult } from "./types.ts";

const KIMI_SEARCH_URL = "https://api.kimi.com/coding/v1/search";
const KIMI_PROVIDERS = ["kimi-coding", "kimi-code"] as const;
const SEARCH_TIMEOUT_MS = 30_000;

interface KimiAuth {
	apiKey: string;
	headers: NonNullable<ProviderCredentials["headers"]>;
}

function buildRequestHeaders(auth: KimiAuth): Headers {
	const headers = new Headers();
	for (const [name, value] of Object.entries(auth.headers)) {
		if (value !== null) headers.set(name, value);
	}
	headers.set("Authorization", `Bearer ${auth.apiKey}`);
	headers.set("Content-Type", "application/json");
	headers.set("X-Msh-Tool-Call-Id", randomUUID());
	return headers;
}

function bearerToken(headers: NonNullable<ProviderCredentials["headers"]>): string | undefined {
	for (const [name, value] of Object.entries(headers)) {
		if (name.toLowerCase() !== "authorization" || typeof value !== "string") continue;
		const match = /^Bearer\s+(.+)$/i.exec(value.trim());
		if (match?.[1]) return match[1];
	}
	return undefined;
}

async function resolveKimiAuth(ctx: SearchContext): Promise<KimiAuth | undefined> {
	const lookup = ctx.config.getProviderCredentials;
	if (!lookup) return undefined;
	let firstError: unknown;
	for (const provider of KIMI_PROVIDERS) {
		let credentials: ProviderCredentials | undefined;
		try {
			credentials = await lookup(provider);
		} catch (err) {
			firstError ??= err;
			continue;
		}
		if (!credentials) continue;
		const headers = credentials.headers ?? {};
		const apiKey = credentials.apiKey || bearerToken(headers);
		if (apiKey) return { apiKey, headers };
	}
	if (firstError) throw firstError;
	return undefined;
}

function normalizeResultUrl(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const url = URL.parse(value.trim());
	return url && (url.protocol === "http:" || url.protocol === "https:") ? url.href : null;
}

function parseResults(value: unknown, options: SearchOptions): SearchResult[] {
	const entries = (value as { search_results?: unknown } | null)?.search_results;
	if (!Array.isArray(entries)) {
		throw new Error("Kimi Code search API returned an invalid response: search_results must be an array");
	}
	const filters = normalizeDomainFilters(options.domainFilter);
	const numResults = normalizeSearchResultCount(options.numResults);
	const results: SearchResult[] = [];
	for (const item of entries) {
		if (!item || typeof item !== "object") continue;
		const record = item as Record<string, unknown>;
		const url = normalizeResultUrl(record.url);
		if (!url || !matchesDomainFilters(url, filters)) continue;
		results.push({
			title: typeof record.title === "string" && record.title.trim() ? record.title : url,
			url,
			snippet: typeof record.snippet === "string" ? record.snippet : "",
		});
		if (results.length >= numResults) break;
	}
	return results;
}

export async function isKimiSearchAvailable(ctx: SearchContext): Promise<boolean> {
	try {
		return !!(await resolveKimiAuth(ctx));
	} catch {
		return false;
	}
}

export async function searchWithKimi(
	ctx: SearchContext,
	query: string,
	options: SearchOptions = {},
): Promise<SearchResponse> {
	const auth = await resolveKimiAuth(ctx);
	if (!auth) {
		throw new Error(
			"Kimi Code web search unavailable. Run /login kimi-coding to authenticate a Kimi Code Plan account.",
		);
	}

	const signal = requestSignal(SEARCH_TIMEOUT_MS, options.signal);
	try {
		const response = await searchFetch(
			ctx,
			KIMI_SEARCH_URL,
			{ method: "POST", headers: buildRequestHeaders(auth), body: JSON.stringify({ text_query: query }), signal },
			["Authorization", ...Object.keys(auth.headers)],
		);
		if (!response.ok) {
			const errorText = redactCredential(await response.text(), auth.apiKey);
			throw new Error(`Kimi Code search API error ${response.status}: ${errorText.slice(0, 300)}`);
		}
		let parsed: unknown;
		try {
			parsed = await response.json();
		} catch (err) {
			throw new Error(
				`Kimi Code search API returned invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
			);
		}
		const results = parseResults(parsed, options);
		if (results.length === 0) throw new Error("Kimi Code search API returned no results");
		return { answer: formatSearchResultsAsAnswer(results), results };
	} catch (err) {
		if (signal.aborted && !options.signal?.aborted) throw new Error("Kimi Code search API timed out");
		return rethrowRedacted(err, auth.apiKey);
	}
}
