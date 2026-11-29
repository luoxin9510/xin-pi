/**
 * The search provider table and the fallback chain. Ported from pi-web-access (the `auto` chain and availability table
 * in gemini-search.ts, `runSearchQueries` in web-tool-core.ts), cut to the providers of the spec:
 *
 * 1. the providers the user configured: `web.search.order` first, then the rest in the order SearXNG, OpenAI, Brave,
 *    Tavily, Jina, Kimi, custom providers in the order defined;
 * 2. Exa (keyless hosted endpoint, or its API with a key);
 * 3. DuckDuckGo.
 *
 * A provider that fails or returns nothing hands the query to the next.
 */
import pLimit from "p-limit";
import type { ExtractedContent } from "../extract.ts";
import { isBraveAvailable, searchWithBrave } from "./brave.ts";
import { searchWithCustomProvider } from "./custom.ts";
import { isDuckDuckGoAvailable, searchWithDuckDuckGo } from "./duckduckgo.ts";
import { isExaAvailable, searchWithExa } from "./exa.ts";
import { errorMessage } from "./http.ts";
import { isJinaSearchAvailable, searchWithJina } from "./jina.ts";
import { isKimiSearchAvailable, searchWithKimi } from "./kimi.ts";
import { isOpenAISearchAvailable, searchWithOpenAI } from "./openai.ts";
import { isSearXNGAvailable, searchWithSearXNG } from "./searxng.ts";
import { isTavilyAvailable, searchWithTavily } from "./tavily.ts";
import type { ChainSearchResponse, QueryResultData, SearchContext, SearchOptions, SearchResponse } from "./types.ts";

/** Names a custom provider may not take. */
export const BUILTIN_SEARCH_PROVIDERS = [
	"exa",
	"duckduckgo",
	"searxng",
	"brave",
	"tavily",
	"jina",
	"openai",
	"kimi",
] as const;

/** Configured providers in default order; custom providers follow `kimi`. Exa and DuckDuckGo come last, in that order. */
const DEFAULT_CONFIGURED_ORDER = ["searxng", "openai", "brave", "tavily", "jina", "kimi"] as const;
const FALLBACK_ORDER = ["exa", "duckduckgo"] as const;

const SEARCH_QUERY_CONCURRENCY = 3;

export interface SearchProviderEntry {
	id: string;
	label: string;
	/** False for the two keyless fallbacks, which come after every configured provider. */
	configured: boolean;
	search(query: string, options: SearchOptions): Promise<SearchResponse>;
}

const LABELS: Record<string, string> = {
	exa: "Exa",
	duckduckgo: "DuckDuckGo",
	searxng: "SearXNG",
	brave: "Brave",
	tavily: "Tavily",
	jina: "Jina",
	openai: "OpenAI",
	kimi: "Kimi",
};

/** The providers usable in this session, in the order the chain asks them. */
export async function resolveSearchProviders(ctx: SearchContext): Promise<SearchProviderEntry[]> {
	const available = new Map<string, SearchProviderEntry>();
	const add = (id: string, configured: boolean, search: SearchProviderEntry["search"]) => {
		available.set(id, { id, label: LABELS[id] ?? id, configured, search });
	};
	if (isSearXNGAvailable(ctx)) add("searxng", true, (q, o) => searchWithSearXNG(ctx, q, o));
	if (await isOpenAISearchAvailable(ctx)) add("openai", true, (q, o) => searchWithOpenAI(ctx, q, o));
	if (isBraveAvailable(ctx)) add("brave", true, (q, o) => searchWithBrave(ctx, q, o));
	if (isTavilyAvailable(ctx)) add("tavily", true, (q, o) => searchWithTavily(ctx, q, o));
	if (isJinaSearchAvailable(ctx)) add("jina", true, (q, o) => searchWithJina(ctx, q, o));
	if (await isKimiSearchAvailable(ctx)) add("kimi", true, (q, o) => searchWithKimi(ctx, q, o));
	for (const [name, config] of Object.entries(ctx.config.search.customProviders)) {
		add(name, true, (q, o) => searchWithCustomProvider(ctx, name, config, q, o));
	}
	if (isExaAvailable()) add("exa", false, (q, o) => searchWithExa(ctx, q, o));
	if (isDuckDuckGoAvailable()) add("duckduckgo", false, (q, o) => searchWithDuckDuckGo(ctx, q, o));

	const ordered: SearchProviderEntry[] = [];
	const take = (id: string) => {
		const entry = available.get(id);
		if (entry && !ordered.includes(entry)) ordered.push(entry);
	};
	for (const id of ctx.config.search.order) take(id);
	for (const id of DEFAULT_CONFIGURED_ORDER) take(id);
	for (const id of Object.keys(ctx.config.search.customProviders)) take(id);
	for (const id of FALLBACK_ORDER) take(id);
	return ordered;
}

function hasContent(response: SearchResponse): boolean {
	return response.results.length > 0 || response.answer.trim().length > 0;
}

export interface ChainSearchOptions extends SearchOptions {
	/** Ask only this provider; it must be one of `resolveSearchProviders`. Without it the chain runs. */
	provider?: string;
}

/**
 * Searches one query. Without `provider` the chain runs until a provider returns something. All empty: a result that says
 * so and names the providers. All failed: throws with each provider's failure. A cancelled search always throws.
 */
export async function searchWithProviders(
	ctx: SearchContext,
	query: string,
	options: ChainSearchOptions = {},
): Promise<ChainSearchResponse> {
	const { provider: requested, ...searchOptions } = options;
	const available = await resolveSearchProviders(ctx);
	let chain = available;
	if (requested !== undefined) {
		const entry = available.find((candidate) => candidate.id === requested);
		if (!entry) {
			throw new Error(
				`Search provider "${requested}" is not available in this session. Available: ${available.map((candidate) => candidate.id).join(", ")}.`,
			);
		}
		chain = [entry];
	}

	const empty: string[] = [];
	const failures: Array<{ provider: SearchProviderEntry; error: string }> = [];
	const tried: string[] = [];
	for (const entry of chain) {
		if (searchOptions.signal?.aborted) throw new Error("Aborted");
		tried.push(entry.id);
		try {
			const response = await entry.search(query, searchOptions);
			if (hasContent(response)) return { ...response, provider: entry.id, providers: tried };
			empty.push(entry.label);
		} catch (err) {
			if (searchOptions.signal?.aborted) throw err;
			failures.push({ provider: entry, error: errorMessage(err) });
		}
	}

	if (empty.length === 0) {
		throw new Error(
			`Search failed:\n  - ${failures.map(({ provider, error }) => `${provider.label}: ${error}`).join("\n  - ")}`,
		);
	}
	const failed =
		failures.length > 0
			? ` Failed: ${failures.map(({ provider, error }) => `${provider.label} (${error})`).join("; ")}.`
			: "";
	return {
		answer: `No results for this query from any search provider. Returned nothing: ${empty.join(", ")}.${failed}`,
		results: [],
		provider: "none",
		providers: tried,
	};
}

/** Runs `run` for each query, three at a time. Each call limits its own batch, so separate tool calls still run in parallel. */
export function runSearchQueries<T>(
	queries: string[],
	run: (query: string, index: number) => Promise<T>,
): Promise<T[]> {
	const limit = pLimit(SEARCH_QUERY_CONCURRENCY);
	return Promise.all(queries.map((query, index) => limit(() => run(query, index))));
}

export function normalizeQueryList(queries: readonly string[]): string[] {
	return queries.map((query) => query.trim()).filter((query) => query.length > 0);
}

/**
 * Some local models put a multi-query list into the single `query` string as a JSON array (`"[\"a\", \"b\"]"`). A string
 * that parses as an array of strings is expanded so each element is searched; anything else stays one literal query.
 */
export function expandQueryString(query: string): string[] {
	const trimmed = query.trim();
	if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
		try {
			const parsed: unknown = JSON.parse(trimmed);
			if (Array.isArray(parsed) && parsed.every((entry): entry is string => typeof entry === "string")) {
				return normalizeQueryList(parsed);
			}
		} catch {
			// Not JSON: a literal query.
		}
	}
	return [query];
}

export interface QuerySearchOutcome {
	result: QueryResultData;
	inlineContent?: ExtractedContent[];
}

/**
 * Searches each query (three at a time). A failed query is recorded in its result (`error`); a cancelled search throws.
 * The caller decides what an all-failed batch means.
 */
export function searchQueries(
	ctx: SearchContext,
	queries: string[],
	options: ChainSearchOptions = {},
): Promise<QuerySearchOutcome[]> {
	return runSearchQueries(queries, async (query): Promise<QuerySearchOutcome> => {
		options.signal?.throwIfAborted();
		try {
			const { answer, results, inlineContent, provider, providers } = await searchWithProviders(ctx, query, options);
			return {
				result: { query, answer, results, error: null, provider, providers },
				...(inlineContent ? { inlineContent } : {}),
			};
		} catch (err) {
			if (options.signal?.aborted) throw err;
			return {
				result: {
					query,
					answer: "",
					results: [],
					error: errorMessage(err),
					...(options.provider ? { provider: options.provider } : {}),
				},
			};
		}
	});
}
