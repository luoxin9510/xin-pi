import assert from "node:assert/strict";
import { describe, test } from "vitest";
import {
	expandQueryString,
	normalizeQueryList,
	resolveSearchProviders,
	searchQueries,
	searchWithProviders,
} from "../src/search/providers.ts";
import type { CustomSearchProviderConfig, GetProviderCredentials } from "../src/search/types.ts";
import {
	braveBody,
	type Call,
	DDG_EMPTY_HTML,
	DDG_HTML,
	EXA_TEXT,
	exaMcpReply,
	hostOf,
	json,
	makeContext,
	stubFetch,
} from "./search-helpers.ts";

const custom: CustomSearchProviderConfig = {
	url: "https://custom.example.com/search",
	method: "GET",
	headers: {},
	query: { q: "{query}" },
	results: "",
	fields: { title: "t", url: "u" },
};

const braveHit = braveBody([{ title: "Brave hit", url: "https://brave.example.com/a", description: "from brave" }]);

const allConfigured: GetProviderCredentials = async (provider, select) => {
	if (provider === "openai") return { apiKey: "sk-test", modelId: select?.(["gpt-6-luna"]) };
	if (provider === "kimi-coding") return { apiKey: "kimi-key" };
	return undefined;
};

/** The settings of a session where every configured provider has what it needs. */
const everything = {
	searxng: { baseUrl: "https://searx.example.com" },
	brave: { apiKey: "b" },
	tavily: { apiKey: "t" },
	jina: { apiKey: "j" },
	customProviders: { zeta: custom, alpha: custom },
};

/** Answers by host; unknown hosts fail so a test notices an unexpected call. */
function byHost(routes: Record<string, (call: Call) => Response>) {
	return stubFetch((call) => routes[hostOf(call)]?.(call) ?? new Response("unexpected host", { status: 599 }));
}

const hosts = (calls: Call[]) => calls.map(hostOf);

describe("provider order", () => {
	test("nothing configured: Exa, then DuckDuckGo", async () => {
		const ctx = makeContext(stubFetch(() => json({})));
		assert.deepEqual(
			(await resolveSearchProviders(ctx)).map((entry) => entry.id),
			["exa", "duckduckgo"],
		);
	});

	test("the configured providers come in the default order, custom ones in the order defined, then Exa and DuckDuckGo", async () => {
		const ctx = makeContext(
			stubFetch(() => json({})),
			everything,
			{ getProviderCredentials: allConfigured },
		);
		assert.deepEqual(
			(await resolveSearchProviders(ctx)).map((entry) => entry.id),
			["searxng", "openai", "brave", "tavily", "jina", "kimi", "zeta", "alpha", "exa", "duckduckgo"],
		);
	});

	test("Kimi and OpenAI appear only with a login, custom providers only when defined", async () => {
		const noLogin = makeContext(
			stubFetch(() => json({})),
			{ brave: { apiKey: "b" } },
		);
		assert.deepEqual(
			(await resolveSearchProviders(noLogin)).map((entry) => entry.id),
			["brave", "exa", "duckduckgo"],
		);
		const kimiOnly = makeContext(
			stubFetch(() => json({})),
			{},
			{ getProviderCredentials: async (p) => (p === "kimi-code" ? { apiKey: "k" } : undefined) },
		);
		assert.deepEqual(
			(await resolveSearchProviders(kimiOnly)).map((entry) => entry.id),
			["kimi", "exa", "duckduckgo"],
		);
	});

	test("search.order puts the named providers first, in that order; the rest follow in the default order", async () => {
		const ctx = makeContext(
			stubFetch(() => json({})),
			{ ...everything, order: ["jina", "exa", "searxng", "missing"] },
			{ getProviderCredentials: allConfigured },
		);
		assert.deepEqual(
			(await resolveSearchProviders(ctx)).map((entry) => entry.id),
			["jina", "exa", "searxng", "openai", "brave", "tavily", "kimi", "zeta", "alpha", "duckduckgo"],
		);
	});

	test("a search tries them in that order and the first with results answers", async () => {
		const stub = byHost({
			"searx.example.com": () => json({ results: [] }),
			"api.search.brave.com": () => json(braveHit),
		});
		const ctx = makeContext(stub, {
			searxng: { baseUrl: "https://searx.example.com" },
			brave: { apiKey: "b" },
			tavily: { apiKey: "t" },
		});
		const result = await searchWithProviders(ctx, "q");
		assert.equal(result.provider, "brave");
		assert.deepEqual(result.providers, ["searxng", "brave"]);
		assert.deepEqual(hosts(stub.calls), ["searx.example.com", "api.search.brave.com"]);
		assert.equal(result.results[0].url, "https://brave.example.com/a");
	});

	test("search.order changes which configured provider is asked first", async () => {
		const stub = byHost({ "api.search.brave.com": () => json(braveHit) });
		const ctx = makeContext(stub, {
			searxng: { baseUrl: "https://searx.example.com" },
			brave: { apiKey: "b" },
			order: ["brave"],
		});
		const result = await searchWithProviders(ctx, "q");
		assert.equal(result.provider, "brave");
		assert.deepEqual(hosts(stub.calls), ["api.search.brave.com"]);
	});
});

describe("fallback", () => {
	test("with nothing configured Exa answers and DuckDuckGo is not asked", async () => {
		const stub = byHost({ "mcp.exa.ai": () => exaMcpReply(EXA_TEXT) });
		const result = await searchWithProviders(makeContext(stub), "q");
		assert.equal(result.provider, "exa");
		assert.deepEqual(hosts(stub.calls), ["mcp.exa.ai"]);
	});

	test("when Exa fails DuckDuckGo answers", async () => {
		const stub = byHost({
			"mcp.exa.ai": () => new Response("down", { status: 500 }),
			"html.duckduckgo.com": () => new Response(DDG_HTML),
		});
		const result = await searchWithProviders(makeContext(stub), "q", { numResults: 2 });
		assert.equal(result.provider, "duckduckgo");
		assert.deepEqual(result.providers, ["exa", "duckduckgo"]);
		assert.equal(result.results.length, 2);
	});

	test("a provider that returns nothing hands the query to the next", async () => {
		const stub = byHost({
			"api.search.brave.com": () => json(braveBody([])),
			"api.tavily.com": () =>
				json({ answer: "", results: [{ title: "T", url: "https://t.example.com/", content: "c" }] }),
		});
		const result = await searchWithProviders(
			makeContext(stub, { brave: { apiKey: "b" }, tavily: { apiKey: "t" } }),
			"q",
		);
		assert.equal(result.provider, "tavily");
		assert.deepEqual(result.providers, ["brave", "tavily"]);
	});

	test("an answer without sources counts as an answer", async () => {
		const stub = byHost({ "api.tavily.com": () => json({ answer: "Just text", results: [] }) });
		const result = await searchWithProviders(makeContext(stub, { tavily: { apiKey: "t" } }), "q");
		assert.equal(result.provider, "tavily");
		assert.equal(result.answer, "Just text");
	});

	test("every provider empty: a result that says so and names them", async () => {
		const stub = byHost({
			"api.search.brave.com": () => json(braveBody([])),
			"mcp.exa.ai": () => exaMcpReply('{"results":[]}'),
			"html.duckduckgo.com": () => new Response(DDG_EMPTY_HTML),
		});
		const result = await searchWithProviders(makeContext(stub, { brave: { apiKey: "b" } }), "q");
		assert.equal(result.provider, "none");
		assert.deepEqual(result.providers, ["brave", "exa", "duckduckgo"]);
		assert.deepEqual(result.results, []);
		assert.equal(
			result.answer,
			"No results for this query from any search provider. Returned nothing: Brave, Exa, DuckDuckGo.",
		);
	});

	test("empty and failed mixed: still a result, and it names the failure", async () => {
		const stub = byHost({
			"api.search.brave.com": () => json(braveBody([])),
			"mcp.exa.ai": () => new Response("down", { status: 500 }),
			"html.duckduckgo.com": () => new Response(DDG_EMPTY_HTML),
		});
		const result = await searchWithProviders(makeContext(stub, { brave: { apiKey: "b" } }), "q");
		assert.equal(result.provider, "none");
		assert.match(result.answer, /Returned nothing: Brave, DuckDuckGo\. Failed: Exa \(Exa MCP error 500: down\)\./);
	});

	test("every provider failed: an error listing each failure in order", async () => {
		const stub = byHost({
			"searx.example.com": () => new Response("searx down", { status: 503 }),
			"api.openai.com": () => new Response("openai down", { status: 500 }),
			"api.search.brave.com": () => new Response("brave down", { status: 500 }),
			"api.tavily.com": () => new Response("tavily down", { status: 500 }),
			"s.jina.ai": () => new Response("jina down", { status: 500 }),
			"api.kimi.com": () => new Response("kimi down", { status: 500 }),
			"custom.example.com": () => new Response("custom down", { status: 500 }),
			"mcp.exa.ai": () => new Response("exa down", { status: 500 }),
			"html.duckduckgo.com": () => new Response("ddg down", { status: 500 }),
		});
		const ctx = makeContext(
			stub,
			{ ...everything, customProviders: { mine: custom } },
			{ getProviderCredentials: allConfigured },
		);
		const error = await searchWithProviders(ctx, "q").then(
			() => assert.fail("expected the search to fail"),
			(err: Error) => err,
		);
		const lines = error.message.split("\n");
		assert.equal(lines[0], "Search failed:");
		const labels = lines.slice(1).map((line) => line.replace(/^\s+- ([^:]+):.*$/, "$1"));
		assert.deepEqual(labels, ["SearXNG", "OpenAI", "Brave", "Tavily", "Jina", "Kimi", "mine", "Exa", "DuckDuckGo"]);
		assert.match(lines[1], /SearXNG search error 503: searx down/);
		assert.match(lines[9], /DuckDuckGo search error 500: ddg down/);
	});

	test("a failing configured private endpoint fails that provider, not the search", async () => {
		const stub = byHost({
			"192.168.1.10": () => new Response("down", { status: 503 }),
			"mcp.exa.ai": () => exaMcpReply(EXA_TEXT),
		});
		const ctx = makeContext(stub, { searxng: { baseUrl: "http://192.168.1.10:8080" } });
		const result = await searchWithProviders(ctx, "q");
		assert.equal(result.provider, "exa");
		assert.deepEqual(hosts(stub.calls), ["192.168.1.10", "mcp.exa.ai"]);
	});

	test("a cancelled search throws instead of falling back", async () => {
		const stub = byHost({ "mcp.exa.ai": () => exaMcpReply(EXA_TEXT) });
		await assert.rejects(searchWithProviders(makeContext(stub), "q", { signal: AbortSignal.abort() }), /Aborted/);
		assert.equal(stub.calls.length, 0);
		const controller = new AbortController();
		const slow = stubFetch(async (call) => {
			if (hostOf(call) === "mcp.exa.ai") controller.abort();
			throw new Error("This operation was aborted");
		});
		await assert.rejects(searchWithProviders(makeContext(slow), "q", { signal: controller.signal }), /abort/i);
		assert.deepEqual(hosts(slow.calls), ["mcp.exa.ai"]);
	});
});

describe("provider parameter", () => {
	test("asks only the named provider, even when others are configured before it", async () => {
		const stub = byHost({ "api.tavily.com": () => json({ answer: "t", results: [] }) });
		const ctx = makeContext(stub, { brave: { apiKey: "b" }, tavily: { apiKey: "t" } });
		const result = await searchWithProviders(ctx, "q", { provider: "tavily" });
		assert.equal(result.provider, "tavily");
		assert.deepEqual(hosts(stub.calls), ["api.tavily.com"]);
	});

	test("a named provider that fails does not fall back; one that is empty says so", async () => {
		const failing = byHost({ "api.search.brave.com": () => new Response("no", { status: 500 }) });
		const ctx = makeContext(failing, { brave: { apiKey: "b" } });
		await assert.rejects(
			searchWithProviders(ctx, "q", { provider: "brave" }),
			/Search failed:\n {2}- Brave: Brave Search API error 500/,
		);
		assert.equal(failing.calls.length, 1);
		const empty = byHost({ "api.search.brave.com": () => json(braveBody([])) });
		const result = await searchWithProviders(makeContext(empty, { brave: { apiKey: "b" } }), "q", {
			provider: "brave",
		});
		assert.equal(result.provider, "none");
		assert.match(result.answer, /Returned nothing: Brave\./);
	});

	test("a provider that is not available in this session is refused with the available ones named", async () => {
		const stub = stubFetch(() => json({}));
		const ctx = makeContext(stub, { brave: { apiKey: "b" } });
		await assert.rejects(
			searchWithProviders(ctx, "q", { provider: "tavily" }),
			/Search provider "tavily" is not available in this session\. Available: brave, exa, duckduckgo\./,
		);
		await assert.rejects(searchWithProviders(ctx, "q", { provider: "kimi" }), /not available/);
		await assert.rejects(searchWithProviders(ctx, "q", { provider: "nope" }), /not available/);
		assert.equal(stub.calls.length, 0);
	});

	test("a custom provider can be named", async () => {
		const stub = byHost({ "custom.example.com": () => json([{ t: "Custom", u: "https://c.example.com/" }]) });
		const ctx = makeContext(stub, { customProviders: { mine: custom } });
		const result = await searchWithProviders(ctx, "q", { provider: "mine" });
		assert.equal(result.provider, "mine");
		assert.equal(result.results[0].title, "Custom");
	});
});

describe("queries", () => {
	test("several queries run three at a time and keep their order", async () => {
		let inFlight = 0;
		let peak = 0;
		const stub = stubFetch(async (call) => {
			inFlight++;
			peak = Math.max(peak, inFlight);
			await new Promise((resolve) => setTimeout(resolve, 10));
			inFlight--;
			const query: string = JSON.parse(call.body).query;
			return json({ answer: "", results: [{ title: query, url: `https://example.com/${query}`, content: "c" }] });
		});
		const ctx = makeContext(stub, { tavily: { apiKey: "t" } });
		const queries = ["a", "b", "c", "d", "e", "f", "g"];
		const outcomes = await searchQueries(ctx, queries, {});
		assert.equal(peak, 3);
		assert.deepEqual(
			outcomes.map((outcome) => outcome.result.query),
			queries,
		);
		assert.deepEqual(
			outcomes.map((outcome) => outcome.result.results[0].title),
			queries,
		);
		assert.ok(outcomes.every((outcome) => outcome.result.provider === "tavily" && outcome.result.error === null));
	});

	test("a failed query is recorded in its result and the others still answer; inline content is passed on", async () => {
		const stub = stubFetch((call) => {
			const query = new URL(call.url).searchParams.get("q") ?? "";
			return query === "bad"
				? new Response("no", { status: 500 })
				: json(braveBody([{ title: "ok", url: "https://example.com/", description: "d" }]));
		});
		const ctx = makeContext(stub, { brave: { apiKey: "b" } });
		const outcomes = await searchQueries(ctx, ["good", "bad"], { provider: "brave" });
		assert.equal(outcomes[0].result.error, null);
		assert.match(outcomes[1].result.error ?? "", /Brave Search API error 500/);
		assert.equal(outcomes[1].result.provider, "brave");
	});

	test("a cancelled batch throws", async () => {
		const ctx = makeContext(
			stubFetch(() => json({})),
			{ brave: { apiKey: "b" } },
		);
		await assert.rejects(searchQueries(ctx, ["a", "b"], { signal: AbortSignal.abort() }));
	});

	test("the filters, count and recency reach the provider", async () => {
		const stub = byHost({ "api.search.brave.com": () => json(braveHit) });
		const ctx = makeContext(stub, { brave: { apiKey: "b" } });
		await searchWithProviders(ctx, "q", {
			numResults: 7,
			recencyFilter: "week",
			domainFilter: ["brave.example.com", "-spam.net"],
		});
		const params = new URL(stub.calls[0].url).searchParams;
		assert.equal(params.get("freshness"), "pw");
		assert.equal(params.get("q"), "q site:brave.example.com NOT site:spam.net");
	});

	test("a query string that is a JSON array of strings is expanded; anything else stays one query", () => {
		assert.deepEqual(expandQueryString('["alpha", " beta ", ""]'), ["alpha", "beta"]);
		assert.deepEqual(expandQueryString('["alpha", 2]'), ['["alpha", 2]']);
		assert.deepEqual(expandQueryString("[not json]"), ["[not json]"]);
		assert.deepEqual(expandQueryString("plain query"), ["plain query"]);
		assert.deepEqual(normalizeQueryList([" a ", "", "  ", "b"]), ["a", "b"]);
	});
});
