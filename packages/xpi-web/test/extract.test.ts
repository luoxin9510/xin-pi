import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { describe, test, vi } from "vitest";
import { type ExtractOptions, extractContent, fetchAllContent } from "../src/extract.ts";
import { createWebDispatcher, defaultFetch } from "../src/ssrf-protection.ts";
import { makeConfig, makePdf, publicLookup } from "./helpers.ts";

const article = "Readable article content that is long enough to count as a real extraction. ".repeat(12);
const articleHtml = `<!doctype html><html><head><title>Guide</title></head><body><article><h1>Guide</h1><p>${article}</p></article></body></html>`;
const shellHtml = '<!doctype html><html><head><title>Shell</title></head><body><div id="app"></div></body></html>';
const jinaBody = `Title: Rendered\nMarkdown Content:\n# Rendered page\n\n${article}`;

const html = (body: string, status = 200) =>
	new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8" } });

interface Recorder {
	calls: string[];
	fetch: typeof fetch;
}

/** A fetch that answers from `routes` by URL and records every call. Unknown URLs answer 404. */
function stubFetch(routes: Record<string, () => Response>): Recorder {
	const calls: string[] = [];
	const impl = async (input: string | URL | Request) => {
		const url = String(input);
		calls.push(url);
		const route = routes[url];
		return route ? route() : new Response("missing", { status: 404, statusText: "Not Found" });
	};
	return { calls, fetch: impl as typeof fetch };
}

function options(recorder: Recorder, overrides: Partial<ExtractOptions> = {}, jinaReader = true): ExtractOptions {
	return { config: makeConfig({ jinaReader }), lookup: publicLookup, fetch: recorder.fetch, ...overrides };
}

const JINA = "https://r.jina.ai/";

describe("local extraction", () => {
	test("an article page becomes markdown without a Jina call", async () => {
		const recorder = stubFetch({ "https://example.com/a": () => html(articleHtml) });
		const result = await extractContent("https://example.com/a", undefined, options(recorder));
		assert.equal(result.error, null);
		assert.equal(result.title, "Guide");
		assert.match(result.content, /Readable article content/);
		assert.deepEqual(recorder.calls, ["https://example.com/a"]);
	});

	test("weak Readability output falls back to useful RSC content", async () => {
		const rsc = "RSC article content survives the loading shell. ".repeat(20);
		const payload = `23:${JSON.stringify(["$", "article", null, { children: ["$", "p", null, { children: rsc }] }])}\n`;
		const page = `<!doctype html><html><head><title>RSC article</title></head><body><article>Loading...</article><script>self.__next_f.push([1,${JSON.stringify(payload)}])</script></body></html>`;
		const recorder = stubFetch({
			"https://example.com/rsc": () =>
				new Response(page, {
					status: 200,
					headers: { "content-type": "text/html", link: '</openapi.json>; rel="service-desc"' },
				}),
		});
		const result = await extractContent("https://example.com/rsc", undefined, options(recorder));
		assert.equal(result.error, null);
		assert.equal(result.title, "RSC article");
		assert.match(result.content, /RSC article content survives the loading shell/);
		assert.match(result.content, /https:\/\/example\.com\/openapi\.json/);
		assert.deepEqual(recorder.calls, ["https://example.com/rsc"]);
	});

	test("a PDF is read locally with unpdf and saved under the cache directory", async () => {
		const config = makeConfig();
		const recorder = stubFetch({
			"https://example.com/paper.pdf": () =>
				new Response(makePdf("Hello PDF\nSecond (line)"), {
					status: 200,
					headers: { "content-type": "application/pdf" },
				}),
		});
		const result = await extractContent("https://example.com/paper.pdf", undefined, {
			...options(recorder),
			config,
		});
		assert.equal(result.error, null);
		assert.match(result.content, /Hello PDF/);
		assert.match(result.content, /Second \(line\)/);
		const saved = /saved to: (.+)\n/.exec(result.content)?.[1];
		assert.ok(saved?.startsWith(join(config.cacheDir, "pdf")), saved);
		assert.ok(saved && existsSync(saved));
		assert.deepEqual(recorder.calls, ["https://example.com/paper.pdf"]);
	});

	test("an image is unsupported and does not go to Jina", async () => {
		const recorder = stubFetch({
			"https://example.com/p.png": () =>
				new Response("x", { status: 200, headers: { "content-type": "image/png" } }),
		});
		const result = await extractContent("https://example.com/p.png", undefined, options(recorder));
		assert.match(result.error ?? "", /Unsupported content type: image\/png/);
		assert.deepEqual(recorder.calls, ["https://example.com/p.png"]);
	});

	test("several URLs are fetched, each with its own result", async () => {
		const recorder = stubFetch({
			"https://example.com/a": () => html(articleHtml),
			"https://example.com/b": () => html(articleHtml),
		});
		const results = await fetchAllContent(
			["https://example.com/a", "https://example.com/b"],
			undefined,
			options(recorder),
		);
		assert.deepEqual(
			results.map((r) => r.error),
			[null, null],
		);
	});
});

describe("Jina Reader fallback", () => {
	test("an error status goes to Jina Reader", async () => {
		const recorder = stubFetch({
			"https://example.com/blocked": () => html("denied", 403),
			[`${JINA}https://example.com/blocked`]: () => new Response(jinaBody, { status: 200 }),
		});
		const result = await extractContent("https://example.com/blocked", undefined, options(recorder));
		assert.equal(result.error, null);
		assert.equal(result.title, "Rendered page");
		assert.match(result.content, /Readable article content/);
		assert.deepEqual(recorder.calls, ["https://example.com/blocked", `${JINA}https://example.com/blocked`]);
	});

	test("a page that needs JavaScript (nothing extracted) goes to Jina Reader", async () => {
		const recorder = stubFetch({
			"https://example.com/app": () => html(shellHtml),
			[`${JINA}https://example.com/app`]: () => new Response(jinaBody, { status: 200 }),
		});
		const result = await extractContent("https://example.com/app", undefined, options(recorder));
		assert.equal(result.error, null);
		assert.match(result.content, /Readable article content/);
		assert.equal(recorder.calls.length, 2);
	});

	test("a network failure goes to Jina Reader", async () => {
		const calls: string[] = [];
		const fetchStub = (async (input: string | URL | Request) => {
			calls.push(String(input));
			if (calls.length === 1) throw new TypeError("fetch failed");
			return new Response(jinaBody, { status: 200 });
		}) as typeof fetch;
		const result = await extractContent("https://example.com/down", undefined, {
			config: makeConfig(),
			lookup: publicLookup,
			fetch: fetchStub,
		});
		assert.equal(result.error, null);
		assert.deepEqual(calls, ["https://example.com/down", `${JINA}https://example.com/down`]);
	});

	test("web.fetch.jinaReader: false keeps the URL off Jina Reader", async () => {
		const recorder = stubFetch({
			"https://example.com/blocked": () => html("denied", 403),
			[`${JINA}https://example.com/blocked`]: () => new Response(jinaBody, { status: 200 }),
		});
		const result = await extractContent("https://example.com/blocked", undefined, options(recorder, {}, false));
		assert.match(result.error ?? "", /HTTP 403/);
		assert.deepEqual(recorder.calls, ["https://example.com/blocked"]);

		const empty = stubFetch({ "https://example.com/app": () => html(shellHtml) });
		const shell = await extractContent("https://example.com/app", undefined, options(empty, {}, false));
		assert.ok(shell.error);
		assert.deepEqual(empty.calls, ["https://example.com/app"]);
	});

	test("a URL the network rules refuse is never fetched and never sent to Jina Reader", async () => {
		for (const url of [
			"http://127.0.0.1:8080/admin",
			"http://localhost/x",
			"http://100.100.1.1/",
			"http://10.0.0.5/",
			"http://[::1]/",
		]) {
			const recorder = stubFetch({});
			const result = await extractContent(url, undefined, options(recorder));
			assert.match(result.error ?? "", /Blocked internal/, url);
			assert.deepEqual(recorder.calls, [], url);
		}

		const rebind = stubFetch({});
		const viaName = await extractContent("https://rebind.example/", undefined, {
			...options(rebind),
			lookup: async () => [{ address: "192.168.1.5", family: 4 }],
		});
		assert.match(viaName.error ?? "", /Blocked internal address/);
		assert.deepEqual(rebind.calls, []);
	});

	test("a redirect into a private address is refused and does not fall back to Jina Reader", async () => {
		const recorder = stubFetch({
			"https://example.com/go": () =>
				new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data" } }),
			[`${JINA}https://example.com/go`]: () => new Response(jinaBody, { status: 200 }),
		});
		const result = await extractContent("https://example.com/go", undefined, options(recorder));
		assert.match(result.error ?? "", /Blocked internal address/);
		assert.deepEqual(recorder.calls, ["https://example.com/go"]);
	});

	test("a redirect from Jina Reader into a private address is refused, not followed", async () => {
		const recorder = stubFetch({
			"https://example.com/blocked": () => new Response("no", { status: 403, statusText: "Forbidden" }),
			[`${JINA}https://example.com/blocked`]: () =>
				new Response(null, { status: 302, headers: { location: "http://127.0.0.1:9/secret" } }),
		});
		const result = await extractContent("https://example.com/blocked", undefined, options(recorder));
		assert.match(result.error ?? "", /HTTP 403/);
		assert.deepEqual(recorder.calls, ["https://example.com/blocked", `${JINA}https://example.com/blocked`]);
	});

	test("an address refused when the socket connects is the network rule, not 'fetch failed', and never goes to Jina Reader", async () => {
		// The name is public when checked up front and loopback when the socket connects (DNS rebinding).
		for (const name of [
			"HTTP_PROXY",
			"http_proxy",
			"HTTPS_PROXY",
			"https_proxy",
			"ALL_PROXY",
			"NO_PROXY",
			"no_proxy",
		]) {
			vi.stubEnv(name, undefined);
		}
		const hits: string[] = [];
		const server = createServer((req, res) => {
			hits.push(req.url ?? "");
			res.end("secret");
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const port = (server.address() as AddressInfo).port;
		const config = makeConfig();
		const dispatcher = createWebDispatcher(config, async () => [{ address: "127.0.0.1", family: 4 }]);
		const requested: string[] = [];
		const recordingFetch = ((input: string | URL | Request, init?: RequestInit) => {
			requested.push(String(input));
			return defaultFetch(input, init);
		}) as typeof fetch;
		try {
			const result = await extractContent(`http://rebind.test:${port}/a`, undefined, {
				config,
				dispatcher,
				lookup: publicLookup,
				fetch: recordingFetch,
			});
			assert.match(result.error ?? "", /Blocked internal address/);
			assert.match(result.error ?? "", /web\.allow/);
			assert.doesNotMatch(result.error ?? "", /fetch failed/);
			assert.deepEqual(requested, [`http://rebind.test:${port}/a`]);
			assert.deepEqual(hits, []);
		} finally {
			await dispatcher.close();
			await new Promise<void>((resolve) => server.close(() => resolve()));
			vi.unstubAllEnvs();
		}
	});

	test("a definitive 404 is not sent to Jina Reader", async () => {
		const recorder = stubFetch({ "https://example.com/gone": () => html("nope", 404) });
		const result = await extractContent("https://example.com/gone", undefined, options(recorder));
		assert.match(result.error ?? "", /HTTP 404/);
		assert.deepEqual(recorder.calls, ["https://example.com/gone"]);
	});

	test("when Jina Reader fails too, the local error is returned", async () => {
		const recorder = stubFetch({
			"https://example.com/blocked": () => html("denied", 403),
			[`${JINA}https://example.com/blocked`]: () => new Response("busy", { status: 503 }),
		});
		const result = await extractContent("https://example.com/blocked", undefined, options(recorder));
		assert.match(result.error ?? "", /HTTP 403/);
		assert.equal(recorder.calls.length, 2);
	});

	test("a Jina answer that is only a loading placeholder is not accepted", async () => {
		const recorder = stubFetch({
			"https://example.com/app": () => html(shellHtml),
			[`${JINA}https://example.com/app`]: () =>
				new Response("Title: x\nMarkdown Content:\nLoading...", { status: 200 }),
		});
		const result = await extractContent("https://example.com/app", undefined, options(recorder));
		assert.ok(result.error);
	});

	test("an aborted request returns Aborted and does not call Jina Reader", async () => {
		const controller = new AbortController();
		controller.abort();
		const recorder = stubFetch({});
		const result = await extractContent("https://example.com/a", controller.signal, options(recorder));
		assert.equal(result.error, "Aborted");
		assert.deepEqual(recorder.calls, []);
	});
});
