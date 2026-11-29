// web_check: the search for a claim, optional page fetches, the passages cut from them, and nothing that calls a model.
// The search backend and the pages are a stub fetch; no request leaves the process.
import assert from "node:assert/strict";
import { describe, test } from "vitest";
import { checkClaim, classifySource } from "../src/source-check.ts";
import { braveBody, hostOf, json, makeContext, stubFetch } from "./search-helpers.ts";

const claim = "Widgets support streaming responses since version 4";
const article = (sentences: string[]) =>
	`<!doctype html><html><head><title>Page</title></head><body><article><h1>Page</h1><p>${sentences.join(" ")} ${"Filler text about other matters entirely. ".repeat(20)}</p></article></body></html>`;

function backend() {
	return stubFetch((call) => {
		const host = hostOf(call);
		if (host === "api.search.brave.com") {
			return json(
				braveBody([
					{
						title: "Widgets docs",
						url: "https://docs.widgets.example/streaming",
						description: "Streaming in widgets",
					},
					{ title: "Issue", url: "https://github.example/acme/widgets/issues/9", description: "Streaming bug" },
					{ title: "Widgets docs again", url: "https://docs.widgets.example/streaming", description: "duplicate" },
				]),
			);
		}
		if (host === "docs.widgets.example") {
			return new Response(
				article(["Widgets support streaming responses since version 4.", "Unrelated sentence here."]),
				{ headers: { "content-type": "text/html" } },
			);
		}
		return new Response("gone", { status: 404 });
	});
}

describe("checkClaim", () => {
	test("searches the claim, dedupes and ranks the sources, classifies them, and returns snippets as passages", async () => {
		const stub = backend();
		const ctx = makeContext(stub, { brave: { apiKey: "b" } });
		const check = await checkClaim(ctx, claim, { numResults: 3 });
		assert.deepEqual(check.queries, [claim]);
		assert.deepEqual(check.providers, ["brave"]);
		assert.deepEqual(
			check.sources.map((s) => [s.rank, s.url, s.quality, s.fetched]),
			[
				[1, "https://docs.widgets.example/streaming", "official_docs", false],
				[2, "https://github.example/acme/widgets/issues/9", "repo_issue", false],
			],
		);
		assert.deepEqual(
			check.passages.map((p) => [p.passageId, p.sourceRank, p.text]),
			[
				["p-1-0", 1, "Streaming in widgets"],
				["p-2-0", 2, "Streaming bug"],
			],
		);
		assert.deepEqual([...new Set(stub.calls.map(hostOf))], ["api.search.brave.com"]);
	});

	test("fetchContent fetches the top pages and cuts the sentences that share most terms with the claim", async () => {
		const stub = backend();
		const ctx = makeContext(stub, { brave: { apiKey: "b" } });
		const check = await checkClaim(ctx, claim, { fetchContent: true });
		const first = check.sources[0];
		assert.equal(first.fetched, true);
		assert.match(first.contentHash ?? "", /^sha256:[0-9a-f]{64}$/);
		const second = check.sources[1];
		assert.equal(second.fetched, false);
		assert.match(second.fetchError ?? "", /404/);
		const page = check.passages.filter((p) => p.sourceRank === 1 && p.span);
		assert.equal(page[0].text, "Widgets support streaming responses since version 4.");
		assert.ok(page[0].span && page[0].span.end > page[0].span.start);
	});

	test("extra queries replace the claim as the search, at most eight run, and results merge", async () => {
		const queries: string[] = [];
		const stub = stubFetch((call) => {
			queries.push(new URL(call.url).searchParams.get("q") ?? "");
			return json(braveBody([{ title: "A", url: "https://a.example/x", description: "d" }]));
		});
		const ctx = makeContext(stub, { brave: { apiKey: "b" } });
		const many = Array.from({ length: 12 }, (_, i) => `query ${i}`);
		const check = await checkClaim(ctx, claim, { queries: many });
		assert.equal(check.queries.length, 8);
		assert.equal(queries.length, 8);
		assert.ok(!queries.includes(claim));
		assert.equal(check.sources.length, 1);
	});

	test("a failed query is recorded; when every query fails it throws with each failure", async () => {
		const failing = stubFetch((call) =>
			new URL(call.url).searchParams.get("q") === "bad" ? new Response("no", { status: 500 }) : json(braveBody([])),
		);
		const ctx = makeContext(failing, { brave: { apiKey: "b" } });
		const check = await checkClaim(ctx, claim, { queries: ["bad", "good"], provider: "brave" });
		assert.equal(check.errors.length, 1);
		assert.equal(check.errors[0].query, "bad");

		await assert.rejects(checkClaim(ctx, claim, { queries: ["bad"], provider: "brave" }), /"bad"/);
	});

	test("it only talks to the search provider and the pages: no model is asked", async () => {
		const stub = backend();
		const asked: string[] = [];
		const ctx = makeContext(
			stub,
			{ brave: { apiKey: "b" } },
			{
				getProviderCredentials: async (provider) => {
					asked.push(provider);
					return undefined;
				},
			},
		);
		const check = await checkClaim(ctx, claim, { fetchContent: true, provider: "brave" });
		const hosts = new Set(stub.calls.map(hostOf));
		assert.deepEqual([...hosts].sort(), ["api.search.brave.com", "docs.widgets.example", "github.example"]);
		// Only availability probes of the model-backed search providers; nothing is sent to them.
		assert.ok(asked.every((provider) => ["openai", "openai-codex", "kimi-coding", "kimi-code"].includes(provider)));
		assert.ok(check.sources.length > 0);
	});
});

describe("classifySource", () => {
	test("by host and path", () => {
		const cases: Record<string, string> = {
			"https://docs.python.org/3/": "official_docs",
			"https://acme.github.io/x": "official_docs",
			"https://example.com/docs/intro": "official_docs",
			"https://example.com/documentation/a/b": "vendor_docs",
			"https://github.com/a/b/issues/1": "repo_issue",
			"https://stackoverflow.com/q/1": "forum",
			"https://medium.com/x": "blog",
			"https://www.reuters.com/a": "news",
			"https://example.com/": "unknown",
			"not a url": "unknown",
		};
		for (const [url, quality] of Object.entries(cases)) assert.equal(classifySource(url), quality, url);
	});
});
