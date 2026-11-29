import assert from "node:assert/strict";
import { parseHTML } from "linkedom";
import { test } from "vitest";
import type { WebConfig } from "../src/config.ts";
import { appendDeclaredWebLinks, discoverDeclaredWebLinks } from "../src/declared-web-links.ts";
import { extractContent } from "../src/extract.ts";

test("discovers registered relations from Link headers and HTML declarations", () => {
	const { document } = parseHTML(`<!doctype html><html><head>
		<base href="/v2/">
		<link rel="stylesheet service-doc" href="docs" type="text/html">
		<link rel="alternate" href="/feed.xml">
	</head><body>
		<a rel="describedby" href="/schema">Schema</a>
		<a href="/developers">Developer careers</a>
		<a rel="service-desc" href="javascript:alert(1)">Unsafe</a>
	</body></html>`);
	const links = discoverDeclaredWebLinks(
		document,
		'</catalog>; title="API, <catalog>"; rel="API-CATALOG"; type="application/linkset+json", ' +
			'</schema>; rel="service-desc"; type="application/schema+json", ' +
			'</metadata>; rel="service-meta"; optional, ' +
			'</quoted>; title="x; rel=service-doc"; rel="alternate", ' +
			'</anchored>; rel="service-doc"; anchor="/other", ' +
			'</ignored>; rel="alternate"',
		"https://example.com/root/start",
	);

	assert.deepEqual(links, [
		{
			url: "https://example.com/catalog",
			relations: ["api-catalog"],
			type: "application/linkset+json",
		},
		{
			url: "https://example.com/schema",
			relations: ["service-desc", "describedby"],
			type: "application/schema+json",
		},
		{
			url: "https://example.com/metadata",
			relations: ["service-meta"],
		},
		{
			url: "https://example.com/v2/docs",
			relations: ["service-doc"],
			type: "text/html",
		},
	]);
});

test("bounds declarations while preserving their relation annotations", () => {
	const declarations = Array.from({ length: 25 }, (_, index) => `<link rel="service-doc" href="/docs/${index}">`).join(
		"",
	);
	const { document } = parseHTML(`<html><head>${declarations}</head></html>`);
	const links = discoverDeclaredWebLinks(document, null, "https://example.com/");
	assert.equal(links.length, 20);

	const oversized = discoverDeclaredWebLinks(
		parseHTML("<html></html>").document,
		`<https://example.com/${"x".repeat(4096)}>; rel="service-doc"`,
		"https://example.com/",
	);
	assert.deepEqual(oversized, []);

	const content = appendDeclaredWebLinks("Existing: https://example.com/docs/0-extra", links.slice(0, 2));
	assert.match(content, /<https:\/\/example\.com\/docs\/0>/);
	assert.match(content, /<https:\/\/example\.com\/docs\/1>/);
});

const lookup = async () => [{ address: "93.184.216.34", family: 4 }];
const config: WebConfig = {
	cacheDir: "/nonexistent/xpi-web-test",
	allow: [],
	exemptEndpoints: [],
	jinaReader: true,
	dispatcherOptions: {},
	search: { order: [], customProviders: {} },
};

test("HTML extraction surfaces declared documentation links without broad URL heuristics", async () => {
	const article = "Readable article content remains the primary result. ".repeat(20);
	const fixtures: Record<string, { html: string; link?: string }> = {
		"https://example.com/readable": {
			html: `<!doctype html><html><head><title>Readable</title></head><body><article><h1>Readable</h1><p>${article}</p></article></body></html>`,
			link: '</openapi.json>; rel="service-desc"; type="application/vnd.oai.openapi+json;version=3.1"',
		},
		"https://example.com/shell": {
			html: '<!doctype html><html><head><title>API shell</title><link rel="service-doc" href="/docs"></head><body><div id="app"></div></body></html>',
		},
		"https://example.com/fallback": {
			html: '<!doctype html><html><head><title>Rendered API</title></head><body><div id="app"></div></body></html>',
			link: '</openapi.json>; rel="service-desc"',
		},
		"https://example.com/generic": {
			html: '<!doctype html><html><head><title>Company</title></head><body><a href="/developers">Developer careers</a></body></html>',
		},
	};
	const calls: string[] = [];
	const fetchStub = (async (input: string | URL | Request) => {
		const url = String(input);
		calls.push(url);
		if (url === "https://r.jina.ai/https://example.com/fallback") {
			return new Response(`Title: Rendered API\nMarkdown Content:\n# Rendered API\n\n${article}`, { status: 200 });
		}
		const fixture = fixtures[url];
		if (!fixture) return new Response("not available", { status: 404, statusText: "Not Found" });
		return new Response(fixture.html, {
			status: 200,
			headers: {
				"content-type": "text/html; charset=utf-8",
				...(fixture.link ? { link: fixture.link } : {}),
			},
		});
	}) as typeof fetch;
	const options = { config, lookup, fetch: fetchStub };

	const readable = await extractContent("https://example.com/readable", undefined, options);
	const readableCalls = calls.splice(0);
	const shell = await extractContent("https://example.com/shell", undefined, options);
	const shellCalls = calls.splice(0);
	const fallback = await extractContent("https://example.com/fallback", undefined, options);
	const fallbackCalls = calls.splice(0);
	const generic = await extractContent("https://example.com/generic", undefined, options);

	assert.equal(readable.error, null);
	assert.match(readable.content, /Readable article content/);
	assert.match(readable.content, /## Declared links/);
	assert.match(readable.content, /service-desc/);
	assert.match(readable.content, /https:\/\/example\.com\/openapi\.json/);
	assert.deepEqual(readableCalls, ["https://example.com/readable"]);

	assert.equal(shell.error, null);
	assert.match(shell.content, /service-doc/);
	assert.match(shell.content, /https:\/\/example\.com\/docs/);
	assert.deepEqual(shellCalls, ["https://example.com/shell", "https://r.jina.ai/https://example.com/shell"]);

	assert.equal(fallback.error, null);
	assert.match(fallback.content, /Rendered API/);
	assert.match(fallback.content, /service-desc/);
	assert.match(fallback.content, /https:\/\/example\.com\/openapi\.json/);
	assert.deepEqual(fallbackCalls, ["https://example.com/fallback", "https://r.jina.ai/https://example.com/fallback"]);

	assert.doesNotMatch(generic.content, /https:\/\/example\.com\/developers/);
});
