import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "vitest";
import { searchWithBrave } from "../src/search/brave.ts";
import { parseCustomSearchProviders, searchWithCustomProvider } from "../src/search/custom.ts";
import { searchWithDuckDuckGo } from "../src/search/duckduckgo.ts";
import { callExaMcp, searchWithExa } from "../src/search/exa.ts";
import { searchFetch } from "../src/search/http.ts";
import { searchWithJina } from "../src/search/jina.ts";
import { isKimiSearchAvailable, searchWithKimi } from "../src/search/kimi.ts";
import { isOpenAISearchAvailable, pickSearchModel, searchWithOpenAI } from "../src/search/openai.ts";
import { isSearXNGAvailable, searchWithSearXNG } from "../src/search/searxng.ts";
import { searchWithTavily } from "../src/search/tavily.ts";
import type { GetProviderCredentials } from "../src/search/types.ts";
import {
	braveBody,
	DDG_EMPTY_HTML,
	DDG_HTML,
	EXA_TEXT,
	exaMcpReply,
	hostOf,
	json,
	makeContext,
	stubFetch,
} from "./search-helpers.ts";

describe("SearXNG", () => {
	const settings = { searxng: { baseUrl: "https://searx.example.com/" } };

	test("builds the query with site filters, asks for JSON and caps the count", async () => {
		const stub = stubFetch(() =>
			json({
				answers: ["An instant answer"],
				results: [
					{ title: "A", url: "https://docs.example.com/a", content: "alpha" },
					{ title: "B", url: "https://other.net/b", content: "beta" },
					{ title: "C", url: "https://docs.example.com/c", content: "gamma" },
				],
			}),
		);
		const ctx = makeContext(stub, settings);
		const result = await searchWithSearXNG(ctx, "node streams", {
			numResults: 1,
			recencyFilter: "week",
			domainFilter: ["example.com", "-other.net"],
		});
		const url = new URL(stub.calls[0].url);
		assert.equal(url.origin + url.pathname, "https://searx.example.com/search");
		assert.equal(url.searchParams.get("format"), "json");
		assert.equal(url.searchParams.get("time_range"), "week");
		assert.equal(url.searchParams.get("q"), "node streams site:example.com -site:other.net");
		assert.deepEqual(result.results, [{ title: "A", url: "https://docs.example.com/a", snippet: "alpha" }]);
		assert.match(result.answer, /^An instant answer\n\nalpha\nSource: A/);
	});

	test("a configured loopback endpoint is reached, by origin and path prefix, and headers stay on its origin", async () => {
		const loopback = { searxng: { baseUrl: "http://127.0.0.1:8080/searx", headers: { "X-Token": "secret" } } };
		const stub = stubFetch(() => json({ results: [] }));
		const ctx = makeContext(stub, loopback);
		await searchWithSearXNG(ctx, "q");
		assert.equal(new URL(stub.calls[0].url).pathname, "/searx/search");
		assert.equal(stub.calls[0].headers.get("x-token"), "secret");
		assert.equal(stub.calls[0].headers.get("accept"), "application/json");

		// The exemption is for the endpoint's own path: another path on the same origin is refused.
		await assert.rejects(searchFetch(ctx, "http://127.0.0.1:8080/admin", {}), /Blocked internal address/);
		await assert.rejects(searchFetch(ctx, "http://127.0.0.1:9090/searx/search", {}), /Blocked internal address/);
		assert.equal(stub.calls.length, 1);
	});

	test("an endpoint configured for one provider does not exempt a provider that has none", async () => {
		const stub = stubFetch(() => json({ results: [] }));
		const ctx = makeContext(stub, {});
		await assert.rejects(searchFetch(ctx, "http://127.0.0.1:8080/searx/search", {}), /Blocked internal address/);
		assert.equal(stub.calls.length, 0);
	});

	test("a redirect to a private address is refused even from an exempt endpoint, and cross-origin redirects drop the headers", async () => {
		const stub = stubFetch((call) =>
			call.url.startsWith("https://searx.example.com")
				? new Response(null, { status: 302, headers: { location: "https://other.example.com/search" } })
				: json({ results: [] }),
		);
		const ctx = makeContext(stub, {
			searxng: { baseUrl: "https://searx.example.com", headers: { "X-Token": "secret" } },
		});
		await searchWithSearXNG(ctx, "q");
		assert.equal(stub.calls[1].headers.get("x-token"), null);

		const privateRedirect = stubFetch(
			() => new Response(null, { status: 302, headers: { location: "http://127.0.0.1:9/x" } }),
		);
		// The redirect target is under the configured endpoint, but a redirect hop is never exempt.
		const exempt = makeContext(privateRedirect, { searxng: { baseUrl: "http://127.0.0.1:9" } });
		await assert.rejects(searchWithSearXNG(exempt, "q"), /Blocked internal address/);
		assert.equal(privateRedirect.calls.length, 1);
	});

	test("is available only with a base URL; an HTTP error is reported with its status", async () => {
		const stub = stubFetch(() => new Response("down", { status: 503 }));
		assert.equal(isSearXNGAvailable(makeContext(stub)), false);
		await assert.rejects(searchWithSearXNG(makeContext(stub, settings), "q"), /SearXNG search error 503: down/);
	});
});

describe("Brave", () => {
	test("sends the key, freshness and an expanded count for domain filters, and strips markup", async () => {
		const stub = stubFetch(() =>
			json(
				braveBody([
					{
						title: "<strong>Docs</strong> &amp; more",
						url: "https://docs.example.com/a",
						description: "A <b>snippet</b>",
					},
					{ title: "Elsewhere", url: "https://other.net/x", description: "skip" },
				]),
			),
		);
		const ctx = makeContext(stub, { brave: { apiKey: "brave-key" } });
		const result = await searchWithBrave(ctx, "query", {
			recencyFilter: "month",
			domainFilter: ["example.com"],
			numResults: 3,
		});
		const url = new URL(stub.calls[0].url);
		assert.equal(url.origin + url.pathname, "https://api.search.brave.com/res/v1/web/search");
		assert.equal(url.searchParams.get("freshness"), "pm");
		assert.equal(url.searchParams.get("count"), "20");
		assert.equal(url.searchParams.get("q"), "query site:example.com");
		assert.equal(stub.calls[0].headers.get("x-subscription-token"), "brave-key");
		assert.deepEqual(result.results, [
			{ title: "Docs & more", url: "https://docs.example.com/a", snippet: "A snippet" },
		]);
	});

	test("redacts the key from an error body and uses a configured base URL", async () => {
		const stub = stubFetch(() => new Response("bad token brave-key", { status: 401 }));
		const ctx = makeContext(stub, { brave: { apiKey: "brave-key", baseUrl: "https://gateway.example.com/brave/" } });
		await assert.rejects(searchWithBrave(ctx, "q"), (error: Error) => {
			assert.match(error.message, /Brave Search API error 401: bad token \[redacted\]/);
			return true;
		});
		assert.equal(new URL(stub.calls[0].url).pathname, "/brave/web/search");
	});

	test("retries once after a 429 with Retry-After and stops there", async () => {
		let calls = 0;
		const stub = stubFetch(() => {
			calls++;
			return calls === 1
				? new Response("slow", { status: 429, headers: { "retry-after": "0" } })
				: json(braveBody([{ title: "R", url: "https://example.com/", description: "ok" }]));
		});
		const result = await searchWithBrave(makeContext(stub, { brave: { apiKey: "k" } }), "q");
		assert.equal(calls, 2);
		assert.equal(result.results[0].url, "https://example.com/");

		const limited = stubFetch(() => new Response("still", { status: 429, headers: { "retry-after": "0" } }));
		await assert.rejects(
			searchWithBrave(makeContext(limited, { brave: { apiKey: "k" } }), "q"),
			/Brave Search API error 429/,
		);
		assert.equal(limited.calls.length, 2);
	});
});

describe("Tavily", () => {
	test("sends the bearer key and mapped filters, returns answer, results and page content", async () => {
		const stub = stubFetch(() =>
			json({
				answer: "Tavily answer",
				results: [
					{
						title: "T",
						url: "https://docs.example.com/t",
						content: "  spaced   text ",
						raw_content: "# Full page",
					},
				],
			}),
		);
		const ctx = makeContext(stub, { tavily: { apiKey: "tav-key" } });
		const result = await searchWithTavily(ctx, "q", {
			includeContent: true,
			recencyFilter: "day",
			domainFilter: ["example.com", "-spam.net"],
			numResults: 2,
		});
		const body = JSON.parse(stub.calls[0].body);
		assert.equal(stub.calls[0].url, "https://api.tavily.com/search");
		assert.equal(stub.calls[0].headers.get("authorization"), "Bearer tav-key");
		assert.deepEqual(body.include_domains, ["example.com"]);
		assert.deepEqual(body.exclude_domains, ["spam.net"]);
		assert.equal(body.time_range, "day");
		assert.equal(body.max_results, 2);
		assert.equal(body.include_raw_content, "markdown");
		assert.equal(result.answer, "Tavily answer");
		assert.equal(result.results[0].snippet, "spaced text");
		assert.deepEqual(result.inlineContent, [
			{ url: "https://docs.example.com/t", title: "T", content: "# Full page", error: null },
		]);
	});
});

describe("Jina Search", () => {
	test("puts the query in the path, includes sites as parameters and excludes in the query", async () => {
		const stub = stubFetch(() =>
			json({
				code: 200,
				data: [{ title: "J", url: "https://docs.example.com/j", description: "d", content: "page" }],
			}),
		);
		const ctx = makeContext(stub, { jina: { apiKey: "jina-key" } });
		const result = await searchWithJina(ctx, "hello world", {
			includeContent: true,
			recencyFilter: "year",
			domainFilter: ["example.com", "-spam.net"],
			numResults: 4,
		});
		const url = new URL(stub.calls[0].url);
		assert.equal(url.origin, "https://s.jina.ai");
		assert.equal(decodeURIComponent(url.pathname.slice(1)), "hello world -site:spam.net published in the past year");
		assert.deepEqual(url.searchParams.getAll("site"), ["example.com"]);
		assert.equal(url.searchParams.get("count"), "4");
		assert.equal(stub.calls[0].headers.get("authorization"), "Bearer jina-key");
		assert.equal(stub.calls[0].headers.get("x-respond-with"), "content");
		assert.equal(result.inlineContent?.[0].content, "page");
	});

	test("reports an envelope failure and an HTTP error with the key redacted", async () => {
		const failed = stubFetch(() => json({ code: 402, data: null }));
		await assert.rejects(
			searchWithJina(makeContext(failed, { jina: { apiKey: "k" } }), "q"),
			/Jina Search API error 402/,
		);
		const denied = stubFetch(() => new Response("no key-123 here", { status: 401 }));
		await assert.rejects(
			searchWithJina(makeContext(denied, { jina: { apiKey: "key-123" } }), "q"),
			/no \[redacted\] here/,
		);
	});
});

describe("Exa", () => {
	test("without a key it posts JSON-RPC to the hosted MCP endpoint and parses the text results", async () => {
		const stub = stubFetch(() => exaMcpReply(EXA_TEXT));
		const result = await searchWithExa(makeContext(stub), "topic", { numResults: 3 });
		const url = new URL(stub.calls[0].url);
		assert.equal(url.origin + url.pathname, "https://mcp.exa.ai/mcp");
		assert.equal(url.searchParams.get("tools"), "web_search_exa");
		const rpc = JSON.parse(stub.calls[0].body);
		assert.equal(rpc.method, "tools/call");
		assert.deepEqual(rpc.params, { name: "web_search_exa", arguments: { query: "topic", numResults: 3 } });
		assert.deepEqual(result.results, [{ title: "Exa Page", url: "https://exa.example.com/page", snippet: "" }]);
		assert.match(result.answer, /Exa body text about the topic\.\nSource: Exa Page/);
	});

	test("a filtered MCP search uses the advanced tool and falls back to the basic one with the filters in the query", async () => {
		const stub = stubFetch((call) =>
			new URL(call.url).searchParams.get("tools") === "web_search_advanced_exa"
				? new Response("tool not found", { status: 404 })
				: exaMcpReply(EXA_TEXT),
		);
		const result = await searchWithExa(makeContext(stub), "topic", {
			domainFilter: ["example.com", "-spam.net"],
			category: "news",
		});
		assert.equal(stub.calls.length, 2);
		const basic = JSON.parse(stub.calls[1].body).params.arguments;
		assert.equal(basic.query, "topic site:example.com -site:spam.net news");
		assert.equal(result.results.length, 1);
	});

	test("the advanced tool's JSON reply is read, with page text only when asked", async () => {
		const reply = JSON.stringify({
			results: [
				{
					title: "Paper",
					url: "https://arxiv.example.org/1",
					text: "full text",
					highlights: ["a highlight"],
					author: "A, B, C, D",
				},
			],
		});
		const stub = stubFetch(() => exaMcpReply(reply));
		const withContent = await searchWithExa(makeContext(stub), "q", {
			category: "publication",
			includeContent: true,
		});
		assert.equal(withContent.inlineContent?.[0].content, "full text");
		assert.match(
			withContent.answer,
			/a highlight\nSource: Paper \(https:\/\/arxiv\.example\.org\/1\)\nAuthors: A, B, C et al\./,
		);
		const without = await searchWithExa(makeContext(stub), "q", { category: "publication" });
		assert.equal(without.inlineContent, undefined);
	});

	test("the free endpoint's rate-limit flag and a 429 name the setting that lifts them", async () => {
		const flagged = stubFetch(
			() =>
				new Response(
					`data: ${JSON.stringify({ result: { _meta: { "ai.exa/rateLimited": true }, content: [] } })}\n`,
					{ status: 200 },
				),
		);
		await assert.rejects(callExaMcp(makeContext(flagged), "web_search_exa", {}), /web\.exa\.apiKey/);
		const limited = stubFetch(() => new Response("slow down", { status: 429 }));
		await assert.rejects(
			callExaMcp(makeContext(limited), "web_search_exa", {}),
			/rate limit reached \(429\).*web\.exa\.apiKey/,
		);
		const rpcError = stubFetch(() => new Response(JSON.stringify({ error: { code: -32000, message: "boom" } })));
		await assert.rejects(callExaMcp(makeContext(rpcError), "web_search_exa", {}), /Exa MCP error -32000: boom/);
	});

	test("with a key it uses the REST API with the key header, filters and objective", async () => {
		const stub = stubFetch(() =>
			json({
				results: [
					{ title: "R", url: "https://example.com/r", highlights: ["hl"], publishedDate: "2026-05-01T00:00:00Z" },
				],
			}),
		);
		const ctx = makeContext(stub, { exa: { apiKey: "exa-key" } });
		const result = await searchWithExa(ctx, "q", {
			domainFilter: ["example.com", "-spam.net"],
			category: "news",
			objective: "find the release date",
			recencyFilter: "week",
		});
		const body = JSON.parse(stub.calls[0].body);
		assert.equal(stub.calls[0].url, "https://api.exa.ai/search");
		assert.equal(stub.calls[0].headers.get("x-api-key"), "exa-key");
		assert.deepEqual(body.includeDomains, ["example.com"]);
		assert.deepEqual(body.excludeDomains, ["spam.net"]);
		assert.equal(body.category, "news");
		assert.equal(body.objective, "find the release date");
		assert.ok(body.startPublishedDate);
		assert.match(result.answer, /hl\nSource: R \(https:\/\/example\.com\/r\)\nPublished: 2026-05-01/);
		await assert.rejects(
			searchWithExa(ctx, "q", { objective: "x".repeat(5000) }),
			/objective must be 4096 characters or fewer/,
		);
	});

	test("an Exa title missing from a result falls back to the host name", async () => {
		const stub = stubFetch(() => json({ results: [{ url: "https://nameless.example.com/x", highlights: ["h"] }] }));
		const result = await searchWithExa(makeContext(stub, { exa: { apiKey: "k" } }), "q");
		assert.equal(result.results[0].title, "nameless.example.com");
	});
});

describe("DuckDuckGo", () => {
	test("uses the fixed HTML endpoint, decodes redirects, drops non-http links and caps results", async () => {
		const stub = stubFetch(() => new Response(DDG_HTML));
		const result = await searchWithDuckDuckGo(makeContext(stub), "example search", { numResults: 1 });
		const url = new URL(stub.calls[0].url);
		assert.equal(url.origin + url.pathname, "https://html.duckduckgo.com/html/");
		assert.equal(url.searchParams.get("q"), "example search");
		assert.equal(stub.calls[0].headers.get("accept"), "text/html");
		assert.deepEqual(result.results, [
			{ title: "Example Docs", url: "https://docs.example.com/a", snippet: "First snippet" },
		]);
	});

	test("enforces domain filters locally and accepts a filtered-empty page", async () => {
		const stub = stubFetch(() => new Response(DDG_HTML));
		const ctx = makeContext(stub);
		const allowed = await searchWithDuckDuckGo(ctx, "q", { domainFilter: ["example.net"], numResults: 3 });
		assert.deepEqual(allowed.results, [
			{ title: "Example Net", url: "https://example.net/b", snippet: "Second snippet" },
		]);
		const filtered = await searchWithDuckDuckGo(ctx, "q", { domainFilter: ["example.com", "-docs.example.com"] });
		assert.deepEqual(filtered.results, []);
	});

	test("a no-results page is empty; an unparseable page is a failure", async () => {
		const empty = stubFetch(() => new Response(DDG_EMPTY_HTML));
		assert.deepEqual((await searchWithDuckDuckGo(makeContext(empty), "q")).results, []);
		const broken = stubFetch(() => new Response("<html><body>?</body></html>"));
		await assert.rejects(searchWithDuckDuckGo(makeContext(broken), "q"), /no parseable results/);
	});

	test("a bot check writes the cooldown file under the cache directory and stops further requests", async () => {
		const stub = stubFetch(() => new Response('<div class="anomaly-modal__box"></div>', { status: 202 }));
		const ctx = makeContext(stub);
		await assert.rejects(searchWithDuckDuckGo(ctx, "q"), /bot check/);
		assert.ok(existsSync(join(ctx.config.cacheDir, "duckduckgo-cooldown.json")));
		await assert.rejects(searchWithDuckDuckGo(ctx, "q"), /not retrying/);
		assert.equal(stub.calls.length, 1);
	});
});

describe("OpenAI search", () => {
	const sse = (events: unknown[]) =>
		new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""));
	const completed = (text: string, url: string) => [
		{ type: "response.web_search_call.completed" },
		{
			type: "response.completed",
			response: {
				output: [
					{
						type: "web_search_call",
						action: { sources: [{ url: `${url}?utm_source=openai`, title: "Source page" }] },
					},
					{
						type: "message",
						content: [
							{
								type: "output_text",
								text,
								annotations: [
									{
										type: "url_citation",
										url: `${url}?utm_source=openai`,
										title: "Cited",
										start_index: 0,
										end_index: 5,
									},
								],
							},
						],
					},
				],
			},
		},
	];
	const credentials =
		(byProvider: Record<string, Awaited<ReturnType<GetProviderCredentials>>>): GetProviderCredentials =>
		async (provider, select) => {
			const entry = byProvider[provider];
			return entry
				? { ...entry, modelId: entry.modelId ?? select?.(["gpt-5", "gpt-6-luna", "gpt-6-pro"]) }
				: undefined;
		};

	test("picks a low-cost model, sends the Responses request with the key and returns cited sources", async () => {
		const stub = stubFetch(() => sse(completed("Answer text here", "https://docs.example.com/p")));
		const ctx = makeContext(
			stub,
			{},
			{
				getProviderCredentials: credentials({
					openai: { apiKey: "sk-test", baseUrl: "https://api.openai.com/v1" },
				}),
			},
		);
		const result = await searchWithOpenAI(ctx, "q", {
			domainFilter: ["example.com", "-spam.net"],
			recencyFilter: "day",
		});
		const body = JSON.parse(stub.calls[0].body);
		assert.equal(stub.calls[0].url, "https://api.openai.com/v1/responses");
		assert.equal(stub.calls[0].headers.get("authorization"), "Bearer sk-test");
		assert.equal(body.model, "gpt-6-luna");
		assert.deepEqual(body.tools, [
			{ type: "web_search", filters: { allowed_domains: ["example.com"], blocked_domains: ["spam.net"] } },
		]);
		assert.match(body.instructions, /past 24 hours/);
		assert.equal(result.answer, "Answer text here");
		assert.deepEqual(
			result.results.map((entry) => entry.url),
			["https://docs.example.com/p"],
		);
		assert.equal(result.results[0].snippetSource, "generated");
	});

	test("a Codex login uses the ChatGPT endpoint with the account id taken from the token", async () => {
		const payload = Buffer.from(
			JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-1" } }),
		).toString("base64url");
		const token = `h.${payload}.s`;
		const stub = stubFetch(() => sse(completed("Codex answer", "https://example.com/c")));
		const ctx = makeContext(
			stub,
			{},
			{
				getProviderCredentials: credentials({
					"openai-codex": {
						apiKey: token,
						baseUrl: "https://chatgpt.com/backend-api",
						headers: { "x-extra": "1", "x-drop": null },
					},
				}),
			},
		);
		await searchWithOpenAI(ctx, "q");
		assert.equal(stub.calls[0].url, "https://chatgpt.com/backend-api/codex/responses");
		assert.equal(stub.calls[0].headers.get("chatgpt-account-id"), "acct-1");
		assert.equal(stub.calls[0].headers.get("originator"), "pi");
		assert.equal(stub.calls[0].headers.get("x-extra"), "1");
		assert.equal(stub.calls[0].headers.get("x-drop"), null);
	});

	test("is unavailable without a credential callback, without a key and with a gateway base URL", async () => {
		const stub = stubFetch(() => json({}));
		assert.equal(await isOpenAISearchAvailable(makeContext(stub)), false);
		const noKey = makeContext(stub, {}, { getProviderCredentials: credentials({ openai: {} }) });
		assert.equal(await isOpenAISearchAvailable(noKey), false);
		const gateway = makeContext(
			stub,
			{},
			{
				getProviderCredentials: credentials({ openai: { apiKey: "k", baseUrl: "https://gateway.example.com/v1" } }),
			},
		);
		assert.equal(await isOpenAISearchAvailable(gateway), false);
		const throwing = makeContext(
			stub,
			{},
			{
				getProviderCredentials: async () => {
					throw new Error("registry down");
				},
			},
		);
		assert.equal(await isOpenAISearchAvailable(throwing), false);
		await assert.rejects(searchWithOpenAI(makeContext(stub), "q"), /OpenAI web search unavailable/);
	});

	test("a mid-stream error and a missing web_search_call are failures", async () => {
		const ctxFor = (events: unknown[]) =>
			makeContext(
				stubFetch(() => sse(events)),
				{},
				{ getProviderCredentials: credentials({ openai: { apiKey: "k" } }) },
			);
		await assert.rejects(
			searchWithOpenAI(
				ctxFor([{ type: "error", error: { code: "insufficient_quota", message: "out of quota" } }]),
				"q",
			),
			/stream error \(insufficient_quota\): out of quota/,
		);
		await assert.rejects(
			searchWithOpenAI(
				ctxFor([
					{ type: "response.completed", response: { output: [{ type: "message", content: [{ text: "hi" }] }] } },
				]),
				"q",
			),
			/no web_search_call/,
		);
	});

	test("an HTTP error body has the key removed", async () => {
		const ctx = makeContext(
			stubFetch(() => new Response("invalid key sk-secret", { status: 401 })),
			{},
			{
				getProviderCredentials: credentials({ openai: { apiKey: "sk-secret" } }),
			},
		);
		await assert.rejects(searchWithOpenAI(ctx, "q"), /invalid key \[redacted\]/);
	});

	test("model choice prefers luna, then the newest bare id, and skips price tiers", () => {
		assert.equal(pickSearchModel(["gpt-5.9", "gpt-5.10", "gpt-5.10-pro"]), "gpt-5.10");
		assert.equal(pickSearchModel(["gpt-6-luna", "gpt-7"]), "gpt-6-luna");
		assert.equal(pickSearchModel(["gpt-5-mini", "gpt-5-pro"]), "gpt-5-mini");
		assert.equal(pickSearchModel(["gpt-oss-20b"]), "gpt-oss-20b");
		assert.equal(pickSearchModel([]), undefined);
	});
});

describe("Kimi search", () => {
	const kimi =
		(apiKey: string, headers: Record<string, string | null> = {}): GetProviderCredentials =>
		async (provider) =>
			provider === "kimi-coding" ? { apiKey, headers } : undefined;

	test("posts the query with the login's key and headers and maps the results", async () => {
		const stub = stubFetch(() =>
			json({
				search_results: [
					{ title: "K", url: "https://docs.example.com/k", snippet: "snip" },
					{ title: "Off", url: "https://other.net/o", snippet: "x" },
					{ title: "Bad", url: "ftp://nope", snippet: "x" },
				],
			}),
		);
		const ctx = makeContext(
			stub,
			{},
			{ getProviderCredentials: kimi("kimi-key", { "x-keep": "1", "x-drop": null }) },
		);
		const result = await searchWithKimi(ctx, "q", { domainFilter: ["example.com"] });
		assert.equal(stub.calls[0].url, "https://api.kimi.com/coding/v1/search");
		assert.equal(stub.calls[0].headers.get("authorization"), "Bearer kimi-key");
		assert.equal(stub.calls[0].headers.get("x-keep"), "1");
		assert.equal(stub.calls[0].headers.get("x-drop"), null);
		assert.ok(stub.calls[0].headers.get("x-msh-tool-call-id"));
		assert.deepEqual(JSON.parse(stub.calls[0].body), { text_query: "q" });
		assert.deepEqual(result.results, [{ title: "K", url: "https://docs.example.com/k", snippet: "snip" }]);
	});

	test("takes the key from an Authorization header when the registry gives no key", async () => {
		const stub = stubFetch(() =>
			json({ search_results: [{ title: "K", url: "https://example.com/k", snippet: "" }] }),
		);
		const ctx = makeContext(
			stub,
			{},
			{
				getProviderCredentials: async (provider) =>
					provider === "kimi-code" ? { headers: { Authorization: "Bearer from-header" } } : undefined,
			},
		);
		await searchWithKimi(ctx, "q");
		assert.equal(stub.calls[0].headers.get("authorization"), "Bearer from-header");
	});

	test("is unavailable without a login, and no results is an error", async () => {
		const stub = stubFetch(() => json({ search_results: [] }));
		assert.equal(await isKimiSearchAvailable(makeContext(stub)), false);
		assert.equal(
			await isKimiSearchAvailable(makeContext(stub, {}, { getProviderCredentials: async () => undefined })),
			false,
		);
		await assert.rejects(searchWithKimi(makeContext(stub), "q"), /Kimi Code web search unavailable/);
		await assert.rejects(
			searchWithKimi(makeContext(stub, {}, { getProviderCredentials: kimi("k") }), "q"),
			/returned no results/,
		);
	});
});

describe("custom providers", () => {
	const entry = {
		url: "https://search.example.com/api?x=1",
		apiKey: "custom-key",
		apiKeyHeader: "X-Api-Key",
		query: { q: "{query}", n: "{count}" },
		results: "data.items",
		fields: { title: "name", url: "link", snippet: "desc" },
	};

	test("a GET provider fills the query template, sends the key header and maps fields by path", async () => {
		const stub = stubFetch(() =>
			json({
				data: {
					items: [
						{ name: "One", link: "https://docs.example.com/1", desc: "d1" },
						{ name: "Two", link: "https://other.net/2", desc: "d2" },
						{ name: "", link: "https://docs.example.com/3" },
						{ name: "Bad", link: "javascript:alert(1)" },
					],
				},
			}),
		);
		const config = parseCustomSearchProviders({ mine: entry }, []).mine;
		const result = await searchWithCustomProvider(makeContext(stub), "mine", config, "hello world", {
			numResults: 2,
			domainFilter: ["example.com"],
		});
		const url = new URL(stub.calls[0].url);
		assert.equal(url.searchParams.get("x"), "1");
		assert.equal(url.searchParams.get("q"), "hello world");
		assert.equal(url.searchParams.get("n"), "7");
		assert.equal(stub.calls[0].headers.get("x-api-key"), "custom-key");
		assert.deepEqual(result.results, [{ title: "One", url: "https://docs.example.com/1", snippet: "d1" }]);
	});

	test("a POST provider fills the body, and a key in the query string is sent", async () => {
		const stub = stubFetch(() => json([{ t: "A", u: "https://example.com/a" }]));
		const config = parseCustomSearchProviders(
			{
				post: {
					url: "https://search.example.com/",
					method: "POST",
					apiKey: "qk",
					apiKeyQuery: "key",
					body: { q: "{query}", limit: "{count}", nested: ["{query}"] },
					fields: { title: "t", url: "u" },
				},
			},
			[],
		).post;
		const result = await searchWithCustomProvider(makeContext(stub), "post", config, "find", { numResults: 3 });
		assert.equal(new URL(stub.calls[0].url).searchParams.get("key"), "qk");
		assert.equal(stub.calls[0].method, "POST");
		assert.deepEqual(JSON.parse(stub.calls[0].body), { q: "find", limit: 3, nested: ["find"] });
		assert.equal(stub.calls[0].headers.get("content-type"), "application/json");
		assert.equal(result.results.length, 1);
	});

	test("errors keep the provider name and never carry the key; a missing results array is empty", async () => {
		const config = parseCustomSearchProviders({ mine: entry }, []).mine;
		const denied = stubFetch(() => new Response("bad custom-key", { status: 403 }));
		await assert.rejects(
			searchWithCustomProvider(makeContext(denied), "mine", config, "q"),
			/mine API error 403: bad \[redacted\]/,
		);
		const html = stubFetch(() => new Response("<html>custom-key", { status: 200 }));
		await assert.rejects(
			searchWithCustomProvider(makeContext(html), "mine", config, "q"),
			/mine API returned invalid JSON$/,
		);
		const none = stubFetch(() => json({ data: {} }));
		assert.deepEqual((await searchWithCustomProvider(makeContext(none), "mine", config, "q")).results, []);
		const notArray = stubFetch(() => json({ data: { items: "x" } }));
		await assert.rejects(
			searchWithCustomProvider(makeContext(notArray), "mine", config, "q"),
			/expected an array at "data.items"/,
		);
	});

	test("an endpoint on a private address is reached only when the provider is configured", async () => {
		const config = parseCustomSearchProviders(
			{ local: { url: "http://10.0.0.5:9000/search", fields: { title: "t", url: "u" } } },
			[],
		).local;
		const stub = stubFetch(() => json([]));
		await assert.rejects(
			searchWithCustomProvider(makeContext(stub), "local", config, "q"),
			/Blocked internal address/,
		);
		await searchWithCustomProvider(makeContext(stub, { customProviders: { local: config } }), "local", config, "q");
		assert.equal(hostOf(stub.calls[0]), "10.0.0.5");
	});

	test("validation rejects the settings mistakes it names", () => {
		const bad = (value: unknown, pattern: RegExp, reserved: string[] = []) =>
			assert.throws(() => parseCustomSearchProviders(value, reserved), pattern);
		const fields = { title: "t", url: "u" };
		bad({ Upper: { url: "https://a.example.com", fields } }, /lowercase letters/);
		bad({ brave: { url: "https://a.example.com", fields } }, /already a built-in provider name/, ["brave"]);
		bad({ a: { url: "ftp://a.example.com", fields } }, /absolute HTTP\(S\) URL/);
		bad({ a: { url: "https://u:p@a.example.com", fields } }, /must not include credentials/);
		bad({ a: { url: "https://a.example.com", fields, extra: 1 } }, /unknown field: extra/);
		bad({ a: { url: "https://a.example.com", fields, apiKey: "k" } }, /exactly one of apiKeyHeader or apiKeyQuery/);
		bad({ a: { url: "https://a.example.com", fields, body: {} } }, /needs method "POST"/);
		bad({ a: { url: "https://a.example.com", fields: { title: "t" } } }, /needs title and url/);
		bad("nope", /must be an object/);
		assert.deepEqual(parseCustomSearchProviders(undefined, []), {});
	});
});
