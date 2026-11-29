/**
 * Helpers shared by the search providers: the checked request, domain filters, result formatting and abort handling.
 * Ported from pi-web-access (utils.ts, domain-filter-normalization.ts, search-*.ts); every request goes through
 * `fetchRemoteUrl` and the checked dispatcher, so redirects and addresses follow the network rules.
 */
import { dispatcherInit, fetchRemoteUrl, networkRuleCause } from "../ssrf-protection.ts";
import type { SearchContext, SearchResult, WebSearchSettings } from "./types.ts";

export function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

export function redactCredential(text: string, credential: string | null | undefined): string {
	return credential ? text.split(credential).join("[redacted]") : text;
}

/** A signal that fires on the caller's abort or after `timeoutMs`. */
export function requestSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal {
	const timeout = AbortSignal.timeout(timeoutMs);
	return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/** Rethrows `err` with the credential removed from its message, keeping the error name. */
export function rethrowRedacted(err: unknown, credential: string | null | undefined): never {
	const message = errorMessage(err);
	const redacted = redactCredential(message, credential);
	if (redacted === message) throw err;
	const error = new Error(redacted);
	if (err instanceof Error) error.name = err.name;
	throw error;
}

/**
 * Base URLs the user configured for search providers (`baseUrl` of the keyed providers and SearXNG, `url` of custom
 * providers). A provider's request to one of them may reach a private address; nothing else may, and page fetches never do.
 */
export function configuredEndpoints(search: WebSearchSettings): string[] {
	const endpoints = [search.exa?.baseUrl, search.brave?.baseUrl, search.tavily?.baseUrl, search.jina?.baseUrl];
	endpoints.push(search.searxng?.baseUrl, ...Object.values(search.customProviders).map((provider) => provider.url));
	return endpoints.filter((endpoint): endpoint is string => !!endpoint);
}

/**
 * `fetch` through the network rules: the URL and every redirect target are checked, direct connections use the checked
 * address. On a redirect to another origin the named credential headers are dropped.
 */
export async function searchFetch(
	ctx: SearchContext,
	url: string | URL,
	init: RequestInit,
	credentialHeaders: readonly string[] = [],
): Promise<Response> {
	try {
		return await fetchChecked(ctx, url, init, credentialHeaders);
	} catch (err) {
		// A refusal at connect time reaches here as `TypeError("fetch failed")` with the rule in its cause: report the rule.
		throw networkRuleCause(err) ?? err;
	}
}

function fetchChecked(
	ctx: SearchContext,
	url: string | URL,
	init: RequestInit,
	credentialHeaders: readonly string[],
): Promise<Response> {
	return fetchRemoteUrl(
		url,
		{ ...init, ...dispatcherInit(ctx.dispatcher) },
		{
			rules: ctx.config,
			exemptEndpoints: configuredEndpoints(ctx.config.search),
			...(ctx.endpointDispatcher ? { exemptDispatcher: ctx.endpointDispatcher } : {}),
			...(ctx.lookup ? { lookup: ctx.lookup } : {}),
			...(ctx.fetch ? { fetch: ctx.fetch } : {}),
			onRedirect: ({ from, to, init: next }) => {
				if (from.origin === to.origin || credentialHeaders.length === 0) return next;
				const headers = new Headers(next.headers);
				for (const name of credentialHeaders) headers.delete(name);
				return { ...next, headers };
			},
		},
	);
}

/** An absolute http(s) base URL without credentials, query or fragment, and without a trailing slash. */
export function normalizeBaseUrl(value: string, label: string): string {
	let url: URL;
	try {
		url = new URL(value.trim());
	} catch {
		throw new Error(`${label} must be an absolute HTTP(S) URL`);
	}
	if (url.protocol !== "https:" && url.protocol !== "http:")
		throw new Error(`${label} must be an absolute HTTP(S) URL`);
	if (url.username || url.password) throw new Error(`${label} must not include credentials`);
	if (url.search || url.hash) throw new Error(`${label} must not include query parameters or fragments`);
	return url.toString().replace(/\/+$/, "");
}

export function normalizeSearchResultCount(value: number | undefined): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return 5;
	return Math.max(1, Math.min(Math.floor(value), 20));
}

export function normalizeDomain(value: string): string | null {
	let input = value.trim().toLowerCase();
	if (!input) return null;
	if (input.startsWith("-")) input = input.slice(1).trim();
	if (!input) return null;
	try {
		const parsed = input.includes("://") ? new URL(input) : new URL(`https://${input}`);
		input = parsed.hostname;
	} catch {
		input = input.split("/")[0]?.split(":")[0] ?? "";
	}
	input = input.replace(/^\.+|\.+$/g, "");
	return /^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}$/i.test(input) ? input : null;
}

export interface DomainFilters {
	allowed: string[];
	blocked: string[];
}

export function normalizeDomainFilters(domainFilter: readonly string[] | undefined): DomainFilters {
	const filters: DomainFilters = { allowed: [], blocked: [] };
	for (const raw of domainFilter ?? []) {
		const domain = normalizeDomain(raw);
		if (!domain) continue;
		const target = raw.trim().startsWith("-") ? filters.blocked : filters.allowed;
		if (!target.includes(domain)) target.push(domain);
	}
	return filters;
}

function hostMatchesDomain(hostname: string, domain: string): boolean {
	return hostname === domain || hostname.endsWith(`.${domain}`);
}

/** True when the URL passes the include and exclude lists; an unparseable URL does not. */
export function matchesDomainFilters(url: string, filters: DomainFilters): boolean {
	if (filters.allowed.length === 0 && filters.blocked.length === 0) return true;
	const hostname = URL.parse(url)?.hostname.toLowerCase();
	if (hostname === undefined) return false;
	if (filters.allowed.length > 0 && !filters.allowed.some((domain) => hostMatchesDomain(hostname, domain)))
		return false;
	return !filters.blocked.some((domain) => hostMatchesDomain(hostname, domain));
}

/** Applies the shared filter to results of a provider with no server-side equivalent. */
export function applyDomainFilter<T extends { url: string }>(
	results: T[],
	domainFilter: readonly string[] | undefined,
): T[] {
	const filters = normalizeDomainFilters(domainFilter);
	return results.filter((result) => matchesDomainFilters(result.url, filters));
}

export function formatSearchResultsAsAnswer(results: readonly SearchResult[]): string {
	return results
		.map((result) =>
			result.snippet
				? `${result.snippet}\nSource: ${result.title} (${result.url})`
				: `Source: ${result.title} (${result.url})`,
		)
		.join("\n\n");
}
