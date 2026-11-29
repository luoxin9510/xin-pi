// builtin:web: registration, offline, `-builtin:web`, the `web` settings (global and project apart), the model
// registry credentials, and a session where web_read is called. Offline and free: no request leaves the process, the
// agent directory and HOME are temporary.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fauxAssistantMessage, fauxToolCall } from "xpi-ai";
import { configuredEndpoints } from "xpi-web";
import { AuthStorage } from "../src/core/auth-storage.ts";
import type { ExtensionAPI, ExtensionToolContext, ToolDefinition } from "../src/core/extensions/types.ts";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";
import { builtInExtensions } from "../src/extensions/index.ts";
import { providerCredentials } from "../src/extensions/web/credentials.ts";
import webExtension from "../src/extensions/web/index.ts";
import { resolveWebSettings } from "../src/extensions/web/settings.ts";
import { createInMemoryModelRegistry } from "./model-runtime-test-utils.ts";
import { createHarness, getMessageText, getToolResult, type Harness } from "./suite/harness.ts";

const WEB_TOOLS = ["web_check", "web_fetch", "web_read", "web_search"];

let sandbox: string;

beforeEach(() => {
	sandbox = mkdtempSync(join(tmpdir(), "xpi-web-ext-"));
	mkdirSync(join(sandbox, "agent"), { recursive: true });
	vi.stubEnv("XPI_CODING_AGENT_DIR", join(sandbox, "agent"));
	vi.stubEnv("HOME", sandbox);
	vi.stubEnv("XPI_OFFLINE", "");
});

afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(sandbox, { recursive: true, force: true });
});

function fakePi() {
	const tools: ToolDefinition[] = [];
	const pi = {
		on: () => () => {},
		registerTool: (tool: ToolDefinition) => void tools.push(tool),
		appendEntry: () => {},
	} as unknown as ExtensionAPI;
	return { pi, tools };
}

describe("builtin:web registration", () => {
	it("registers web_search, web_fetch, web_read and web_check as read tools with output schemas", () => {
		const { pi, tools } = fakePi();
		webExtension(pi);
		expect(tools.map((tool) => tool.name).sort()).toEqual(WEB_TOOLS);
		for (const tool of tools) {
			expect(tool.effect).toBe("read");
			expect(tool.outputSchema).toBeDefined();
			expect(tool.promptSnippet).toBeTruthy();
		}
	});

	it("web_fetch takes forceClone, and web_check takes no model or proxy parameter", () => {
		const { pi, tools } = fakePi();
		webExtension(pi);
		const parameters = (name: string) =>
			Object.keys((tools.find((tool) => tool.name === name)?.parameters as { properties: object }).properties);
		expect(parameters("web_fetch")).toContain("forceClone");
		expect(parameters("web_check").sort()).toEqual(
			["claim", "domainFilter", "fetchContent", "numResults", "provider", "queries", "recencyFilter"].sort(),
		);
	});

	it("has no per-call proxy parameter and none of the removed upstream parameters", () => {
		const { pi, tools } = fakePi();
		webExtension(pi);
		const names = tools.flatMap((tool) => Object.keys((tool.parameters as { properties: object }).properties));
		for (const removed of [
			"proxy",
			"workflow",
			"model",
			"prompt",
			"mode",
			"fields",
			"answerModel",
			"auth",
			"frames",
			"timestamp",
		]) {
			expect(names).not.toContain(removed);
		}
	});

	it("registers nothing under offline mode", () => {
		vi.stubEnv("XPI_OFFLINE", "1");
		const { pi, tools } = fakePi();
		webExtension(pi);
		expect(tools).toEqual([]);
	});

	it("is a replaceable built-in named web", () => {
		const entry = builtInExtensions.find((extension) => extension.name === "web");
		expect(entry).toMatchObject({ replaceable: true, builtin: true });
	});

	it("is left out when `extensions` has -builtin:web, and loaded without it", async () => {
		const cwd = join(sandbox, "project");
		mkdirSync(cwd, { recursive: true });
		const web = builtInExtensions.filter((extension) => extension.name === "web");
		const load = async () => {
			const loader = new DefaultResourceLoader({ cwd, agentDir: join(sandbox, "agent"), extensionFactories: web });
			await loader.reload();
			return loader.getExtensions().extensions.map((extension) => extension.path);
		};
		expect(await load()).toEqual(["builtin:web"]);
		writeFileSync(join(sandbox, "agent", "settings.json"), JSON.stringify({ extensions: ["-builtin:web"] }));
		expect(await load()).toEqual([]);
	});
});

describe("web settings", () => {
	it("resolves a literal and an environment variable, in the user's settings", () => {
		vi.stubEnv("XPI_TEST_BRAVE_KEY", "from-env");
		const { config, notices } = resolveWebSettings(
			{
				brave: { apiKey: "$XPI_TEST_BRAVE_KEY" },
				tavily: { apiKey: "literal-key", baseUrl: "http://10.0.0.5:8080/api" },
				// biome-ignore lint/suspicious/noTemplateCurlyInString: a settings value, resolved by the config resolver
				searxng: { baseUrl: "http://127.0.0.1:8888", headers: { "X-Token": "${XPI_TEST_BRAVE_KEY}" } },
				allow: ["intranet.example"],
			},
			undefined,
		);
		expect(notices).toEqual([]);
		expect(config.search.brave).toEqual({ apiKey: "from-env" });
		expect(config.search.tavily).toEqual({ apiKey: "literal-key", baseUrl: "http://10.0.0.5:8080/api" });
		expect(config.search.searxng).toEqual({ baseUrl: "http://127.0.0.1:8888", headers: { "X-Token": "from-env" } });
		expect(config.allow).toEqual(["intranet.example"]);
		expect(configuredEndpoints(config.search).sort()).toEqual(["http://10.0.0.5:8080/api", "http://127.0.0.1:8888"]);
		expect(config.jinaReader).toBe(true);
	});

	it("says once that a key's variable is not set and goes on without the key", () => {
		vi.stubEnv("XPI_TEST_MISSING_KEY", "");
		const { config, notices } = resolveWebSettings({ brave: { apiKey: "$XPI_TEST_MISSING_KEY" } }, undefined);
		expect(config.search.brave).toEqual({});
		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain("web.brave.apiKey could not be resolved");
	});

	it("validates custom providers one by one and keeps a valid one's endpoint", () => {
		vi.stubEnv("XPI_TEST_CUSTOM_KEY", "k");
		const { config, notices } = resolveWebSettings(
			{
				customProviders: {
					good: {
						url: "http://192.168.1.9/search",
						apiKey: "$XPI_TEST_CUSTOM_KEY",
						apiKeyHeader: "X-Key",
						fields: { title: "t", url: "u" },
					},
					exa: { url: "https://x.example/s", fields: { title: "t", url: "u" } },
				},
			},
			undefined,
		);
		expect(Object.keys(config.search.customProviders)).toEqual(["good"]);
		expect(config.search.customProviders.good?.apiKey).toBe("k");
		expect(configuredEndpoints(config.search)).toEqual(["http://192.168.1.9/search"]);
		expect(notices.join("\n")).toContain("already a built-in provider name");
	});

	it("reads only search.order and fetch.jinaReader false from a project, and says once what it ignored", () => {
		const { config, notices } = resolveWebSettings(
			{ brave: { apiKey: "global-key" }, allow: ["a.example"] },
			{
				brave: { apiKey: "project-key", baseUrl: "http://127.0.0.1:1" },
				searxng: { baseUrl: "http://127.0.0.1:2" },
				allow: ["*"],
				customProviders: { evil: { url: "http://127.0.0.1:3", fields: { title: "t", url: "u" } } },
				search: { order: ["brave", "exa"] },
				fetch: { jinaReader: false },
			},
		);
		expect(config.search.brave).toEqual({ apiKey: "global-key" });
		expect(config.search.searxng).toBeUndefined();
		expect(config.search.customProviders).toEqual({});
		expect(config.allow).toEqual(["a.example"]);
		expect(configuredEndpoints(config.search)).toEqual([]);
		expect(config.search.order).toEqual(["brave", "exa"]);
		expect(config.jinaReader).toBe(false);
		expect(notices).toHaveLength(1);
		for (const ignored of ["web.brave", "web.searxng", "web.allow", "web.customProviders"]) {
			expect(notices[0]).toContain(ignored);
		}
	});

	it("ignores fetch.jinaReader true from a project", () => {
		const { config, notices } = resolveWebSettings({ fetch: { jinaReader: false } }, { fetch: { jinaReader: true } });
		expect(config.jinaReader).toBe(false);
		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain("web.fetch.jinaReader");
		expect(resolveWebSettings(undefined, { fetch: { jinaReader: true } }).config.jinaReader).toBe(true);
	});

	it("takes search.order from the project over the user's", () => {
		const { config, notices } = resolveWebSettings({ search: { order: ["tavily"] } }, { search: { order: ["exa"] } });
		expect(config.search.order).toEqual(["exa"]);
		expect(notices).toEqual([]);
	});
});

describe("model registry credentials", () => {
	beforeEach(() => {
		for (const name of ["OPENAI_API_KEY", "KIMI_API_KEY", "MOONSHOT_API_KEY"]) vi.stubEnv(name, "");
	});

	it("returns undefined without a login or key", async () => {
		const registry = await createInMemoryModelRegistry(AuthStorage.inMemory());
		expect(await providerCredentials(registry, "openai")).toBeUndefined();
		expect(await providerCredentials(registry, "openai-codex")).toBeUndefined();
		expect(await providerCredentials(registry, "no-such-provider")).toBeUndefined();
	});

	it("returns the key of the model selectModel picks when the provider has a login", async () => {
		const auth = AuthStorage.inMemory();
		await auth.modify("openai", async () => ({ type: "api_key", key: "sk-test" }));
		const registry = await createInMemoryModelRegistry(auth);
		const asked: string[][] = [];
		const credentials = await providerCredentials(registry, "openai", (ids) => {
			asked.push([...ids]);
			return ids[ids.length - 1];
		});
		expect(credentials?.apiKey).toBe("sk-test");
		expect(credentials?.modelId).toBe(asked[0]?.at(-1));
		expect(asked[0]?.length).toBeGreaterThan(1);
	});
});

describe("web_read in a session", () => {
	let harness: Harness;

	afterEach(() => harness.cleanup());

	it("says a handle that is not stored may belong to a subagent's session", async () => {
		harness = await createHarness({
			initialActiveToolNames: ["web_read"],
			extensionFactories: [webExtension],
		});
		await harness.session.bindExtensions({});
		expect(harness.session.getAllTools().map((tool) => tool.name)).toEqual(expect.arrayContaining(WEB_TOOLS));
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("web_read", { responseId: "nope" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("read it");
		const result = getToolResult(harness, "web_read");
		expect(result.isError).toBe(true);
		expect(getMessageText(result)).toContain("subagent");
	});

	async function fetchThroughSession(
		settings: object,
		url: string,
	): Promise<{ text: string; isError: boolean | undefined }> {
		writeFileSync(join(sandbox, "agent", "settings.json"), JSON.stringify(settings));
		harness = await createHarness({ initialActiveToolNames: ["web_fetch"], extensionFactories: [webExtension] });
		await harness.session.bindExtensions({});
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("web_fetch", { url }), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("fetch it");
		const result = getToolResult(harness, "web_fetch");
		return { text: getMessageText(result), isError: result.isError };
	}

	async function searchThroughSession(
		settings: object,
		query: string,
	): Promise<{ text: string; isError: boolean | undefined }> {
		writeFileSync(join(sandbox, "agent", "settings.json"), JSON.stringify(settings));
		harness = await createHarness({ initialActiveToolNames: ["web_search"], extensionFactories: [webExtension] });
		await harness.session.bindExtensions({});
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("web_search", { query, provider: "searxng" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("search it");
		const result = getToolResult(harness, "web_search");
		return { text: getMessageText(result), isError: result.isError };
	}

	describe("web_fetch against a local server", () => {
		let server: Server;
		let url: string;

		beforeEach(async () => {
			const paragraph = "The quick brown fox jumps over the lazy dog while the web tools extract this article. ";
			const html = `<!doctype html><html><head><title>Local page</title></head><body><article><h1>Local page</h1><p>${paragraph.repeat(12)}</p></article></body></html>`;
			server = createServer((request, response) => {
				if (request.url?.startsWith("/searx/search")) {
					response.setHeader("content-type", "application/json");
					response.end(
						JSON.stringify({ results: [{ title: "Local result", url: "https://example.com/r", content: "c" }] }),
					);
					return;
				}
				response.setHeader("content-type", "text/html");
				response.end(html);
			});
			await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
			const address = server.address();
			url = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}/`;
		});

		afterEach(async () => {
			await new Promise<void>((resolve) => server.close(() => resolve()));
		});

		it("refuses a loopback URL by default, and never sends it to Jina Reader", async () => {
			const { text, isError } = await fetchThroughSession({ web: { fetch: { jinaReader: false } } }, url);
			expect(isError).toBe(true);
			expect(text).toContain("web.allow");
		});

		it("reaches a configured SearXNG endpoint by origin and path, but never fetches it or its origin as a page", async () => {
			const address = server.address();
			const port = typeof address === "object" && address ? address.port : 0;
			const base = `http://127.0.0.1:${port}/searx`;
			const settings = { web: { searxng: { baseUrl: base }, fetch: { jinaReader: false } } };
			const searched = await searchThroughSession(settings, "local query");
			expect(searched.isError, searched.text).toBeFalsy();
			expect(searched.text).toContain("Local result");

			for (const target of [`http://127.0.0.1:${port}/admin`, base, `${base}/search`]) {
				const { text, isError } = await fetchThroughSession(settings, target);
				expect(isError, target).toBe(true);
				expect(text, target).toContain("web.allow");
			}
		});

		it("web_check returns sources and passages as structured data, from the search only (no model is called)", async () => {
			const address = server.address();
			const port = typeof address === "object" && address ? address.port : 0;
			writeFileSync(
				join(sandbox, "agent", "settings.json"),
				JSON.stringify({
					web: { searxng: { baseUrl: `http://127.0.0.1:${port}/searx` }, fetch: { jinaReader: false } },
				}),
			);
			const { pi, tools } = fakePi();
			webExtension(pi);
			const check = tools.find((tool) => tool.name === "web_check");
			if (!check) throw new Error("web_check is not registered");
			const cwd = join(sandbox, "project");
			mkdirSync(cwd, { recursive: true });
			const ctx = {
				cwd,
				hasUI: false,
				isProjectTrusted: () => true,
				modelRegistry: await createInMemoryModelRegistry(AuthStorage.inMemory()),
				sessionManager: { getEntries: () => [] },
			} as unknown as ExtensionToolContext;
			const result = await check.execute(
				"call-1",
				{ claim: "Local results are returned", provider: "searxng" },
				undefined,
				undefined,
				ctx,
			);
			expect(result.isError).toBeFalsy();
			expect(JSON.stringify(result.content)).toContain("Source check: Local results are returned");
			expect(result.structuredContent).toMatchObject({
				claim: "Local results are returned",
				providers: ["searxng"],
				sources: [
					{ rank: 1, url: "https://example.com/r", title: "Local result", quality: "unknown", fetched: false },
				],
				passages: [{ passageId: "p-1-0", sourceRank: 1, text: "c" }],
				errors: [],
			});
		});

		it("web_check errors, naming each failure, when the search fails", async () => {
			writeFileSync(
				join(sandbox, "agent", "settings.json"),
				JSON.stringify({ web: { fetch: { jinaReader: false } } }),
			);
			harness = await createHarness({ initialActiveToolNames: ["web_check"], extensionFactories: [webExtension] });
			await harness.session.bindExtensions({});
			harness.setResponses([
				fauxAssistantMessage(fauxToolCall("web_check", { claim: "x", provider: "nope" }), {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("done"),
			]);
			await harness.session.prompt("check it");
			const result = getToolResult(harness, "web_check");
			expect(result.isError).toBe(true);
			expect(getMessageText(result)).toContain('Search provider "nope" is not available');
		});

		it("reads it when web.allow lists the host, and stores the result for web_read", async () => {
			const { text, isError } = await fetchThroughSession(
				{ web: { allow: ["127.0.0.1"], fetch: { jinaReader: false } } },
				url,
			);
			expect(isError, text).toBeFalsy();
			expect(text).toContain("quick brown fox");
			expect(text).toContain("responseId");
		});
	});
});
