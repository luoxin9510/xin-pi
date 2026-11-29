// The web tools and subagents (spec 01, section 8): Explore and Plan list web_search, web_fetch and web_read, reviewer
// does not, Claude Code's WebSearch and WebFetch map to web_search and web_fetch, and an agent whose tools list names web
// tools still starts when builtin:web is off. Offline: the child is only resolved (its command line built), never started.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fauxAssistantMessage } from "xpi-ai";
import { readConfig } from "../src/extensions/subagent/config.ts";
import { type AgentDefinition, parseDefinition } from "../src/extensions/subagent/definition.ts";
import { discoverAgents } from "../src/extensions/subagent/discovery.ts";
import { type ParentContext, resolveChild } from "../src/extensions/subagent/resolve.ts";
import webExtension from "../src/extensions/web/index.ts";
import { createHarness, type Harness } from "./suite/harness.ts";

let sandbox: string;

beforeEach(() => {
	sandbox = mkdtempSync(join(tmpdir(), "xpi-web-subagent-"));
	mkdirSync(join(sandbox, "home"), { recursive: true });
	mkdirSync(join(sandbox, "agent"), { recursive: true });
	vi.stubEnv("HOME", join(sandbox, "home"));
	vi.stubEnv("XPI_CODING_AGENT_DIR", join(sandbox, "agent"));
	vi.stubEnv("XPI_OFFLINE", "");
});

afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(sandbox, { recursive: true, force: true });
});

const parent = (cwd: string): ParentContext => ({ thinking: "low", cwd, trusted: true, sessionId: "parent" });
const call = { description: "look", prompt: "look around" };

/** The `--tools` list the child of this agent gets. */
function childTools(def: AgentDefinition, config = {}) {
	const spec = resolveChild(def, call, readConfig(config), parent(sandbox), { mcpServers: [] });
	const at = spec.args.indexOf("--tools");
	return { list: at < 0 ? undefined : spec.args[at + 1].split(","), warnings: spec.warnings };
}

describe("built-in agents", () => {
	const project = () => {
		const cwd = join(sandbox, "project");
		mkdirSync(cwd, { recursive: true });
		return discoverAgents(cwd).agents;
	};

	it("Explore and Plan list the three web tools, reviewer none, general-purpose has no list", () => {
		const agents = project();
		for (const name of ["Explore", "Plan"]) {
			const def = agents.get(name);
			expect(def?.tools, name).toEqual([
				"Read",
				"Grep",
				"Glob",
				"LS",
				"Bash",
				"web_search",
				"web_fetch",
				"web_read",
			]);
		}
		expect(agents.get("reviewer")?.tools).toEqual(["Read", "Grep", "Glob", "LS", "Bash"]);
		expect(agents.get("general-purpose")?.tools).toBeUndefined();
	});

	it("the child of Explore and Plan gets the web tools next to the file tools, with no warning", () => {
		const agents = project();
		for (const name of ["Explore", "Plan"]) {
			const def = agents.get(name);
			if (!def) throw new Error(name);
			// Direct tools, then the default (codemode-only children get the same list behind `codemode`).
			const direct = childTools(def, { childCodemode: "inherit" });
			expect(direct.list, name).toEqual([
				"read",
				"grep",
				"find",
				"ls",
				"bash",
				"web_search",
				"web_fetch",
				"web_read",
			]);
			expect(direct.warnings, name).toEqual([]);
			const scripted = childTools(def);
			expect(scripted.list, name).toEqual([
				"codemode",
				"read",
				"grep",
				"find",
				"ls",
				"bash",
				"web_search",
				"web_fetch",
				"web_read",
			]);
		}
	});

	it("the child of reviewer has no web tool", () => {
		const def = project().get("reviewer");
		if (!def) throw new Error("reviewer");
		expect(childTools(def, { childCodemode: "inherit" }).list).toEqual(["read", "grep", "find", "ls", "bash"]);
	});
});

describe("Claude Code tool names", () => {
	function agentWith(tools: string) {
		const parsed = parseDefinition("a.md", `---\nname: a\ndescription: d\ntools: ${tools}\n---\nBody\n`);
		if (!parsed.ok) throw new Error(parsed.reason);
		return parsed.def;
	}

	it("WebSearch and WebFetch map to web_search and web_fetch", () => {
		const { list, warnings } = childTools(agentWith("Read, WebSearch, WebFetch"), { childCodemode: "inherit" });
		expect(list).toEqual(["read", "web_search", "web_fetch"]);
		expect(warnings).toEqual([]);
	});

	it("settings.subagent.toolMap still wins over the built-in map", () => {
		const { list } = childTools(agentWith("Read, WebFetch"), {
			childCodemode: "inherit",
			toolMap: { WebFetch: "mcp__fetch__fetch" },
		});
		expect(list).toEqual(["read", "mcp__fetch__fetch"]);
	});
});

describe("a child whose tools list names web tools while builtin:web is off", () => {
	let harness: Harness;

	afterEach(() => harness.cleanup());

	// The child is started with `--tools read,bash,web_search,web_fetch,web_read`: a list that allows the names. With
	// `-builtin:web` nothing registers them, so they are simply not active.
	const allowed = ["read", "bash", "web_search", "web_fetch", "web_read"];

	it("starts, runs a turn and has no web tool", async () => {
		harness = await createHarness({ initialActiveToolNames: allowed, allowedToolNames: allowed });
		await harness.session.bindExtensions({});
		harness.setResponses([fauxAssistantMessage("done")]);
		await harness.session.prompt("go");
		const active = harness.session.getActiveToolNames();
		expect(active).toEqual(expect.arrayContaining(["read", "bash"]));
		expect(active.filter((name) => name.startsWith("web_"))).toEqual([]);
	});

	it("has them when the extension is on", async () => {
		harness = await createHarness({
			initialActiveToolNames: allowed,
			allowedToolNames: allowed,
			extensionFactories: [webExtension],
		});
		await harness.session.bindExtensions({});
		expect(harness.session.getActiveToolNames()).toEqual(
			expect.arrayContaining(["web_search", "web_fetch", "web_read"]),
		);
	});

	it("-builtin:web in settings leaves the agents loadable (their files do not change)", () => {
		writeFileSync(join(sandbox, "agent", "settings.json"), JSON.stringify({ extensions: ["-builtin:web"] }));
		const cwd = join(sandbox, "project");
		mkdirSync(cwd, { recursive: true });
		const explore = discoverAgents(cwd).agents.get("Explore");
		expect(explore?.tools).toContain("web_search");
		if (!explore) throw new Error("Explore");
		expect(childTools(explore, { childCodemode: "inherit" }).warnings).toEqual([]);
	});
});
