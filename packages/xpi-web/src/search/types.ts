import type { EnvHttpProxyAgent } from "undici";
import type { WebConfig } from "../config.ts";
import type { ExtractedContent } from "../extract.ts";
import type { GitHubClones } from "../github-extract.ts";
import type { Lookup } from "../ssrf-protection.ts";

export interface SearchResult {
	title: string;
	url: string;
	snippet: string;
	/** "generated" when the snippet is text from the provider's own answer around a citation, not text from the page. */
	snippetSource?: "generated";
}

/** One query's outcome as it is stored with a search result set. */
export interface QueryResultData {
	query: string;
	answer: string;
	results: SearchResult[];
	error: string | null;
	provider?: string;
	providers?: string[];
}

export type RecencyFilter = "day" | "week" | "month" | "year";

export interface SearchOptions {
	numResults?: number;
	recencyFilter?: RecencyFilter;
	/** Domains to keep; a leading `-` excludes the domain. */
	domainFilter?: string[];
	/** Ask providers that can to return page text with the results. */
	includeContent?: boolean;
	/** Exa only: what the search is for. */
	objective?: string;
	/** Exa only: a content category such as `news` or `company`. */
	category?: string;
	signal?: AbortSignal;
}

export interface SearchResponse {
	answer: string;
	results: SearchResult[];
	inlineContent?: ExtractedContent[];
}

/** A response of the chain: the provider that answered and every provider that was asked. */
export interface ChainSearchResponse extends SearchResponse {
	/** The provider that answered; `none` when every provider returned nothing. */
	provider: string;
	/** Providers asked for this query, in order. */
	providers: string[];
}

/**
 * What xpi's model registry holds for one provider id (`openai`, `openai-codex`, `kimi-coding`, `kimi-code`).
 * `builtin:web` fills it from `modelRegistry.getApiKeyAndHeaders`; this package never imports the coding agent.
 */
export interface ProviderCredentials {
	apiKey?: string;
	/** Extra request headers of the credential; `null` removes a header. */
	headers?: Record<string, string | null>;
	/** The base URL the registry resolved for the model the credential belongs to. */
	baseUrl?: string;
	/** The model id the credential was resolved for (the one `selectModel` returned, else the first the provider has). */
	modelId?: string;
}

/**
 * Looks up the credential for a provider id. `selectModel` receives the ids of the provider's models and returns the
 * one to resolve the credential for (OpenAI search wants a cheap GPT model). Resolves `undefined` when the provider has
 * no model, no login or no key. A rejection counts as unavailable.
 */
export type GetProviderCredentials = (
	provider: string,
	selectModel?: (modelIds: readonly string[]) => string | undefined,
) => Promise<ProviderCredentials | undefined>;

/** A search endpoint defined by the user in `web.customProviders`. Keys arrive resolved. */
export interface CustomSearchProviderConfig {
	url: string;
	method: "GET" | "POST";
	apiKey?: string;
	apiKeyHeader?: string;
	apiKeyPrefix?: string;
	apiKeyQuery?: string;
	headers: Record<string, string>;
	query: Record<string, string>;
	body?: Record<string, unknown>;
	results: string;
	fields: { title: string; url: string; snippet?: string };
}

/** `web.<provider>` for a provider that takes an API key. Both values arrive resolved. */
export interface ApiProviderSettings {
	apiKey?: string;
	/** Replaces the provider's API root (a gateway or a mirror); a private address is reached by that provider's own requests only (`configuredEndpoints`). */
	baseUrl?: string;
}

/** The search part of `WebConfig`, resolved by `builtin:web`. */
export interface WebSearchSettings {
	/** `web.search.order`: provider ids to try first, in this order. */
	order: string[];
	/** Optional key for Exa (the keyless hosted endpoint is used without one). */
	exa?: ApiProviderSettings;
	brave?: ApiProviderSettings;
	tavily?: ApiProviderSettings;
	/** Jina Search (`s.jina.ai`), not Jina Reader. */
	jina?: ApiProviderSettings;
	searxng?: { baseUrl: string; headers?: Record<string, string> };
	/** Provider id to definition; an id may not take a built-in provider's name. */
	customProviders: Record<string, CustomSearchProviderConfig>;
}

/** What every provider call needs besides its arguments. Tests inject `fetch` and `lookup`. */
export interface SearchContext {
	config: WebConfig;
	/** Dispatcher from `createWebDispatcher`; direct connections then use the checked address. */
	dispatcher?: EnvHttpProxyAgent;
	/** Dispatcher for the provider's requests to its own configured endpoint (`createWebDispatcher` with `configuredEndpoints`). */
	endpointDispatcher?: EnvHttpProxyAgent;
	lookup?: Lookup;
	fetch?: typeof fetch;
	/** The session's GitHub reader, for page fetches of GitHub URLs (`includeContent`, `web_check`). */
	github?: GitHubClones;
}
