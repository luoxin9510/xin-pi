import type { WebConfig } from "../src/config.ts";
import { setDuckDuckGoRateLimit } from "../src/search/duckduckgo.ts";
import type { SearchContext, WebSearchSettings } from "../src/search/types.ts";
import { makeConfig, publicLookup } from "./helpers.ts";

export interface Call {
	url: string;
	method: string;
	headers: Headers;
	body: string;
}

export type Handler = (call: Call) => Response | Promise<Response>;

export interface Stub {
	calls: Call[];
	fetch: typeof fetch;
}

/** A fetch that records every call and answers with `handler`. Nothing touches the network. */
export function stubFetch(handler: Handler): Stub {
	const calls: Call[] = [];
	const impl = async (input: string | URL | Request, init?: RequestInit) => {
		const call: Call = {
			url: String(input),
			method: init?.method ?? "GET",
			headers: new Headers(init?.headers),
			body: typeof init?.body === "string" ? init.body : "",
		};
		calls.push(call);
		return handler(call);
	};
	return { calls, fetch: impl as typeof fetch };
}

export const json = (value: unknown, status = 200) =>
	new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

export const hostOf = (call: Call) => new URL(call.url).hostname;

/** A context with a temporary cache directory, a public-address lookup and the given fetch. DuckDuckGo spacing is off. */
export function makeContext(
	stub: Stub,
	search: Partial<WebSearchSettings> = {},
	overrides: Partial<WebConfig> = {},
): SearchContext {
	const config = makeConfig({ search: { order: [], customProviders: {}, ...search }, ...overrides });
	setDuckDuckGoRateLimit(config.cacheDir, { minIntervalMs: 0, cooldownMs: 60_000 });
	return { config, lookup: publicLookup, fetch: stub.fetch };
}

/** Exa's hosted MCP endpoint answers JSON-RPC as server-sent events. */
export function exaMcpReply(text: string): Response {
	const payload = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text }] } });
	return new Response(`event: message\ndata: ${payload}\n\n`, { headers: { "content-type": "text/event-stream" } });
}

export const EXA_TEXT = "Title: Exa Page\nURL: https://exa.example.com/page\nText: Exa body text about the topic.";

export const DDG_HTML = `
<div class="result"><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fdocs.example.com%2Fa"> Example Docs </a><a class="result__snippet">First snippet</a></div>
<div class="result"><a class="result__a" href="https://example.net/b">Example Net</a><div class="result__snippet">Second snippet</div></div>
<div class="result"><a class="result__a" href="//duckduckgo.com/l/?uddg=javascript%3Aalert(1)">Bad</a><div class="result__snippet">Bad snippet</div></div>`;

export const DDG_EMPTY_HTML = '<div class="no-results__message">No results.</div>';

export const braveBody = (results: Array<{ title: string; url: string; description: string }>) => ({
	web: { results },
});
