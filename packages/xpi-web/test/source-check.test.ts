// web_check: the search for a claim, optional page fetches, the passages cut from them, and nothing that calls a model.
// The search backend and the pages are a stub fetch; no request leaves the process.
import assert from "node:assert/strict";
import type { ChildProcess, spawn as nodeSpawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, test } from "vitest";
import type { ExtractOptions } from "../src/extract.ts";
import { GitHubClones } from "../src/github-extract.ts";
import type { SearchContext } from "../src/search/types.ts";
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

	test("the claim is searched first, then the extra queries (deduplicated), at most eight in all, and results merge", async () => {
		const queries: string[] = [];
		const stub = stubFetch((call) => {
			queries.push(new URL(call.url).searchParams.get("q") ?? "");
			return json(braveBody([{ title: "A", url: "https://a.example/x", description: "d" }]));
		});
		const ctx = makeContext(stub, { brave: { apiKey: "b" } });
		const many = Array.from({ length: 12 }, (_, i) => `query ${i}`);
		const check = await checkClaim(ctx, claim, { queries: many });
		assert.equal(check.queries.length, 8);
		assert.deepEqual(check.queries, [claim, ...many.slice(0, 7)]);
		assert.equal(queries.length, 8);
		assert.ok(queries.includes(claim));
		assert.equal(check.sources.length, 1);

		const again = await checkClaim(ctx, claim, { queries: [` ${claim} `, "other", "other"] });
		assert.deepEqual(again.queries, [claim, "other"]);
	});

	test("fetchContent reads a GitHub URL through the API view and never clones", async () => {
		const commands: string[][] = [];
		const spawn = ((command: string, args: readonly string[]) => {
			commands.push([command, ...args]);
			const child = new EventEmitter() as EventEmitter & { pid: number; stdout: PassThrough; stderr: PassThrough };
			child.pid = 52000 + commands.length;
			child.stdout = new PassThrough();
			child.stderr = new PassThrough();
			setImmediate(() => {
				if (args[0] === "api") child.stdout.write(JSON.stringify({ size: 1, default_branch: "main" }));
				setImmediate(() => child.emit("close", 0));
			});
			return child as unknown as ChildProcess;
		}) as unknown as typeof nodeSpawn;
		const stub = stubFetch((call) =>
			hostOf(call) === "api.search.brave.com"
				? json(braveBody([{ title: "Repo", url: "https://github.com/acme/widgets", description: "repo" }]))
				: new Response("gone", { status: 404 }),
		);
		const context = makeContext(stub, { brave: { apiKey: "b" } });
		const github = new GitHubClones(context.config.cacheDir);
		const withRuntime: SearchContext & Pick<ExtractOptions, "runtime"> = { ...context, github, runtime: { spawn } };
		try {
			await checkClaim(withRuntime, claim, { fetchContent: true, provider: "brave" });
		} finally {
			github.dispose();
		}
		assert.ok(commands.length > 0, "gh and git were probed");
		assert.equal(
			commands.some((c) => c.includes("clone")),
			false,
		);
	});

	test("a failed query is recorded; when every query fails it throws with each failure", async () => {
		const failing = stubFetch((call) =>
			new URL(call.url).searchParams.get("q") === "bad" ? new Response("no", { status: 500 }) : json(braveBody([])),
		);
		const ctx = makeContext(failing, { brave: { apiKey: "b" } });
		const check = await checkClaim(ctx, claim, { queries: ["bad", "good"], provider: "brave" });
		assert.equal(check.errors.length, 1);
		assert.equal(check.errors[0].query, "bad");

		const allFail = stubFetch(() => new Response("no", { status: 500 }));
		await assert.rejects(
			checkClaim(makeContext(allFail, { brave: { apiKey: "b" } }), claim, { queries: ["bad"], provider: "brave" }),
			/"bad"/,
		);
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
