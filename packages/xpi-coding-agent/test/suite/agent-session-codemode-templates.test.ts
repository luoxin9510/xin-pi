// Templates in a real session (spec 02 of .scratch/xpi-codemode): the frozen line, the lookups, calling a template
// through the script's own tool pipeline (hooks can block it), and what an untrusted project never gives.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentTool } from "xpi-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "xpi-ai";
import type { ToolResultMessage } from "xpi-ai/compat";
import type { ExtensionAPI, ExtensionContext } from "../../src/core/extensions/types.ts";
import { DefaultResourceLoader } from "../../src/core/resource-loader.ts";
import { SettingsManager } from "../../src/core/settings-manager.ts";
import { loadSkills } from "../../src/core/skills.ts";
import { createSyntheticSourceInfo } from "../../src/core/source-info.ts";
import {
	createToolDefinitionFromAgentTool,
	type TypeBoxAgentTool,
} from "../../src/core/tools/tool-definition-wrapper.ts";
import { createCodemodeExtension } from "../../src/extensions/codemode/index.ts";
import { createTemplateSession } from "../../src/extensions/codemode/template-session.ts";
import type { CodemodeToolDetails } from "../../src/extensions/codemode/tool.ts";
import { createTestExtensionsResult, createTestResourceLoader } from "../utilities.ts";
import { createHarness, createTestUiContext, getToolResult, type Harness } from "./harness.ts";

const echoSchema = Type.Object({ text: Type.String({ description: "Text to echo" }) });
const echoTool: TypeBoxAgentTool<typeof echoSchema> = {
	name: "echo",
	label: "Echo",
	description: "Echo text back.",
	parameters: echoSchema,
	execute: async (_id, params) => ({ content: [{ type: "text", text: `echo: ${params.text}` }], details: {} }),
};

const TRIAGE = `/**
 * Echo a word twice through the echo tool.
 *
 * @param {string} params.word - The word to echo.
 * @returns {Promise<string>} The two echoes joined.
 */
export default async function twice(params) {
  const a = await tools.echo({ text: params.word });
  const b = await tools.echo({ text: params.word });
  return a + " | " + b;
}
`;

const MINE = `/**
 * Shout a word.
 *
 * @param {string} params.word - The word.
 */
export default async (params) => params.word.toUpperCase();
`;

function resultText(message: ToolResultMessage): string {
	return message.content
		.slice(1)
		.map((block) => (block.type === "text" ? block.text : `<${block.type}>`))
		.join("\n");
}

const run = async (harness: Harness, code: string) => {
	harness.setResponses([
		fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }),
		fauxAssistantMessage("done"),
	]);
	await harness.session.prompt("go");
	return getToolResult(harness, "codemode");
};

describe("codemode templates in a session", () => {
	const harnesses: Harness[] = [];
	let agentDir: string;

	beforeEach(() => {
		agentDir = mkdtempSync(join(tmpdir(), "xpi-templates-agent-"));
		vi.stubEnv("XPI_CODING_AGENT_DIR", agentDir);
		mkdirSync(join(agentDir, "codemode-templates", "git"), { recursive: true });
		writeFileSync(join(agentDir, "codemode-templates", "git", "twice.js"), TRIAGE);
		writeFileSync(join(agentDir, "codemode-templates", "shout.js"), MINE);
		// A template for a server that is not configured: hidden, with one diagnostic.
		mkdirSync(join(agentDir, "codemode-templates", "mcp__ghost"), { recursive: true });
		writeFileSync(join(agentDir, "codemode-templates", "mcp__ghost", "boo.js"), MINE);
		// Broken ones: a diagnostic each, no crash.
		writeFileSync(
			join(agentDir, "codemode-templates", "bad-syntax.js"),
			"/** Broken. */\nexport default async function (p) { return ; ; ( }\n",
		);
		writeFileSync(join(agentDir, "codemode-templates", "no-export.js"), "/** Nothing exported. */\nconst x = 1;\n");
		writeFileSync(
			join(agentDir, "codemode-templates", "no-doc.js"),
			"export default async function () { return 1; }\n",
		);
		writeFileSync(
			join(agentDir, "codemode-templates", "huge.js"),
			`/** Too big. */\nexport default async () => "${"x".repeat(70 * 1024)}";\n`,
		);
	});

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
		vi.unstubAllEnvs();
		rmSync(agentDir, { recursive: true, force: true });
	});

	async function setup(extra?: (pi: ExtensionAPI) => void) {
		const harness = await createHarness({
			initialActiveToolNames: ["codemode"],
			extensionFactories: [
				createCodemodeExtension(),
				(pi) => pi.registerTool(createToolDefinitionFromAgentTool(echoTool as AgentTool)),
				...(extra ? [extra] : []),
			],
		});
		harnesses.push(harness);
		// `session_start` scans the template directories.
		await harness.session.bindExtensions({ uiContext: createTestUiContext() });
		// The text is provisional until the first request; this computes it again, now that the templates are scanned.
		harness.session.setActiveToolsByName(["codemode", "echo"]);
		return harness;
	}

	it("counts templates on the frozen lines, with my_templates for the ungrouped ones", async () => {
		const harness = await setup();
		const description = harness.session.agent.state.tools.find((tool) => tool.name === "codemode")?.description ?? "";
		expect(description).toContain("- my_templates: Your own templates, not tied to a tool or skill (1 template)");
		expect(description).toMatch(/- git: .*\(0 tools, 1 template\)/);
		expect(description).not.toContain("mcp__ghost");
	});

	it("calls a template whose tool calls go through the script's pipeline", async () => {
		const harness = await setup();
		const result = await run(
			harness,
			`return [await templates.git.twice({ word: "hi" }), await templates.shout({ word: "a" })]`,
		);
		expect(result.isError).not.toBe(true);
		expect(JSON.parse(resultText(result))).toEqual(["echo: hi | echo: hi", "A"]);
		const details = result.details as unknown as CodemodeToolDetails;
		expect([...(details.templates ?? [])].sort()).toEqual(["git.twice", "shout"]);
		// The template's two calls are nested rows of the script, like its own calls.
		expect(details.calls.map((call) => call.name)).toEqual(["echo", "echo"]);
	});

	it("lets a tool_call hook block a call made inside a template", async () => {
		const seen: string[] = [];
		const harness = await setup((pi) => {
			pi.on("tool_call", (event) => {
				seen.push(event.toolName);
				return event.toolName === "echo" ? { block: true, reason: "echo is blocked here" } : undefined;
			});
		});
		const result = await run(
			harness,
			`try { await templates.git.twice({ word: "x" }) } catch (error) { return error.message }`,
		);
		expect(resultText(result)).toContain("echo is blocked here");
		expect(seen).toContain("echo");
		const details = result.details as unknown as CodemodeToolDetails;
		expect(details.calls.map((call) => call.status)).toEqual(["error"]);
	});

	it("shows the Templates block in describeNamespace, the source in templateSource, and counts in listNamespaces", async () => {
		const harness = await setup();
		const result = await run(
			harness,
			`return { ns: await describeNamespace("git"), mine: await describeNamespace("my_templates"), source: await templateSource("git.twice"), unknown: await templateSource("git.twicee"), list: await listNamespaces({ json: true }), json: await describeNamespace("git", { json: true }) }`,
		);
		const value = JSON.parse(resultText(result)) as Record<string, unknown> & {
			list: { name: string; templates: number }[];
			json: { templates: { signature: string; call: string }[] };
		};
		expect(value.ns).toContain("Namespace git (0 tools, 1 template)");
		expect(value.ns).toContain("Templates (call as templates.git.<name>(params)):");
		expect(value.ns).toContain("twice({ word: string }): string");
		expect(value.ns).toContain('Source: await templateSource("git.twice")');
		expect(value.mine).toContain("Templates (call as templates.<name>(params)):");
		expect(value.source).toBe(TRIAGE);
		expect(value.unknown).toContain('No template "git.twicee"');
		expect(value.unknown).toContain("git.twice");
		expect(value.list.find((entry) => entry.name === "git")?.templates).toBe(1);
		expect(value.json.templates[0]).toMatchObject({ call: "templates.git.twice" });
	});

	it("refuses a mistyped template with the near names, and tells which templates a script did not name", async () => {
		const harness = await setup();
		const result = await run(harness, `try { await templates.git.twic({}) } catch (error) { return error.message }`);
		expect(resultText(result)).toContain("templates.git.twic does not exist");
		expect(resultText(result)).toContain("templates.git.twice");
	});

	it("skips files that do not parse, with a diagnostic and no crash", async () => {
		const harness = await setup();
		const description = harness.session.agent.state.tools.find((tool) => tool.name === "codemode")?.description ?? "";
		// Of the seven files, only `shout` (my_templates) and `git/twice` parse; the huge one is over the size limit.
		expect(description).toContain("(1 template)");
		expect(description).not.toContain("2 templates");
		const result = await run(harness, `return await listNamespaces()`);
		expect(resultText(result)).not.toContain("bad-syntax");
	});
});

describe("loadSkill from a script", () => {
	let root: string;
	let harness: Harness | undefined;
	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "xpi-loadskill-"));
		vi.stubEnv("XPI_CODING_AGENT_DIR", join(root, "agent"));
	});
	afterEach(() => {
		harness?.cleanup();
		harness = undefined;
		vi.unstubAllEnvs();
		rmSync(root, { recursive: true, force: true });
	});

	it("returns the body, the skill's templates and the signatures of the tools it declares, and refuses others", async () => {
		const skillDir = join(root, "skills", "echoer");
		mkdirSync(join(skillDir, "codemode-templates"), { recursive: true });
		const skillPath = join(skillDir, "SKILL.md");
		writeFileSync(
			skillPath,
			"---\nname: echoer\ndescription: Echo things.\nallowed-tools: mcp__nothing Task\n---\nEcho carefully.\n",
		);
		writeFileSync(join(skillDir, "codemode-templates", "shout.js"), MINE);
		const hiddenPath = join(root, "skills", "private.md");
		writeFileSync(hiddenPath, "---\nname: private\ndescription: x\ndisable-model-invocation: true\n---\nSecret.\n");
		const skill = (name: string, filePath: string, disabled: boolean) => ({
			name,
			description: name,
			filePath,
			baseDir: join(root, "skills"),
			disableModelInvocation: disabled,
			allowedTools: [],
			sourceInfo: createSyntheticSourceInfo(filePath, {
				source: "local",
				scope: "user",
				origin: "top-level",
				baseDir: root,
			}),
		});
		const extensionsResult = await createTestExtensionsResult(
			[
				createCodemodeExtension(),
				(pi: ExtensionAPI) => pi.registerTool(createToolDefinitionFromAgentTool(echoTool as AgentTool)),
			],
			root,
		);
		const resourceLoader = {
			...createTestResourceLoader({ extensionsResult }),
			getSkills: () => ({
				skills: [skill("echoer", skillPath, false), skill("private", hiddenPath, true)],
				diagnostics: [],
			}),
		};
		harness = await createHarness({ initialActiveToolNames: ["codemode"], resourceLoader });
		await harness.session.bindExtensions({ uiContext: createTestUiContext() });
		harness.session.setActiveToolsByName(["codemode", "echo"]);
		const result = await run(
			harness,
			`return { ok: await loadSkill("echoer"), json: await loadSkill("echoer", { json: true }), hidden: await loadSkill("private"), unknown: await loadSkill("nope") }`,
		);
		const value = JSON.parse(resultText(result)) as {
			ok: string;
			json: { body: string; templates: { call: string }[]; missing: string[] };
			hidden: string;
			unknown: string;
		};
		expect(value.ok).toContain("Echo carefully.");
		expect(value.ok).toContain("Templates (call as templates.skill__echoer.<name>(params)):");
		expect(value.ok).toContain("Not available in this session: mcp__nothing, Task.");
		expect(value.json.templates.map((entry) => entry.call)).toEqual(["templates.skill__echoer.shout"]);
		expect(value.json.missing).toEqual(["mcp__nothing", "Task"]);
		// The field restricts nothing: the script calls a tool it does not list.
		expect(value.hidden).toContain("/skill:private");
		expect(value.unknown).toContain('No skill "nope". Skills: echoer.');
		const again = await run(harness, `return await tools.echo({ text: "still callable" })`);
		expect(resultText(again)).toContain("echo: still callable");
	});

	it("still loads a user-invocable: false Claude skill through loadSkill", async () => {
		const skillDir = join(root, "claude", "skills", "model-only");
		mkdirSync(skillDir, { recursive: true });
		writeFileSync(
			join(skillDir, "SKILL.md"),
			"---\nname: model-only\ndescription: Model only.\nuser-invocable: false\n---\nOnly the model loads me.\n",
		);
		const extensionsResult = await createTestExtensionsResult([createCodemodeExtension()], root);
		const resourceLoader = {
			...createTestResourceLoader({ extensionsResult }),
			getSkills: () =>
				loadSkills({
					cwd: root,
					agentDir: join(root, "agent"),
					skillPaths: [],
					includeDefaults: false,
					claudeSkills: {
						setting: { user: true, plugins: false, exclude: [] },
						claudeDir: join(root, "claude"),
					},
				}),
		};
		harness = await createHarness({ initialActiveToolNames: ["codemode"], resourceLoader });
		await harness.session.bindExtensions({ uiContext: createTestUiContext() });
		const result = await run(harness, `return await loadSkill("model-only")`);
		expect(resultText(result)).toContain("Only the model loads me.");
	});
});

describe("allowed-tools of a skill", () => {
	let root: string;
	let harness: Harness | undefined;
	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "xpi-allowed-tools-"));
		vi.stubEnv("XPI_CODING_AGENT_DIR", join(root, "agent"));
	});
	afterEach(() => {
		harness?.cleanup();
		harness = undefined;
		vi.unstubAllEnvs();
		rmSync(root, { recursive: true, force: true });
	});

	it("neither grants nor restricts: another tool stays callable, and a tool that is not registered stays uncallable", async () => {
		const skillDir = join(root, "skills", "narrow");
		mkdirSync(skillDir, { recursive: true });
		const skillPath = join(skillDir, "SKILL.md");
		// Lists `Read` and a tool no one registered; `echo` is not listed.
		writeFileSync(
			skillPath,
			"---\nname: narrow\ndescription: Narrow.\nallowed-tools: Read mcp__ghost__haunt\n---\nBody.\n",
		);
		const extensionsResult = await createTestExtensionsResult(
			[
				createCodemodeExtension(),
				(pi: ExtensionAPI) => pi.registerTool(createToolDefinitionFromAgentTool(echoTool as AgentTool)),
			],
			root,
		);
		const resourceLoader = {
			...createTestResourceLoader({ extensionsResult }),
			getSkills: () => ({
				skills: [
					{
						name: "narrow",
						description: "Narrow.",
						filePath: skillPath,
						baseDir: skillDir,
						disableModelInvocation: false,
						allowedTools: [],
						sourceInfo: createSyntheticSourceInfo(skillPath, {
							source: "local",
							scope: "user",
							origin: "top-level",
							baseDir: root,
						}),
					},
				],
				diagnostics: [],
			}),
		};
		harness = await createHarness({ initialActiveToolNames: ["codemode"], resourceLoader });
		await harness.session.bindExtensions({ uiContext: createTestUiContext() });
		harness.session.setActiveToolsByName(["codemode", "echo"]);
		const before = harness.session.getCallableToolNames().slice().sort();
		const result = await run(
			harness,
			`const loaded = await loadSkill("narrow", { json: true });
const echoed = await tools.echo({ text: "unlisted" });
let ghost;
try { ghost = await tools.mcp__ghost__haunt({}); } catch (error) { ghost = "refused: " + error.message; }
return { missing: loaded.missing, echoed, ghost };`,
		);
		const value = JSON.parse(resultText(result)) as { missing: string[]; echoed: string; ghost: string };
		// A tool outside the list is still callable; the list is information only.
		expect(value.echoed).toBe("echo: unlisted");
		// A tool nobody registered is reported as missing and stays uncallable.
		expect(value.missing).toContain("mcp__ghost__haunt");
		expect(value.ghost).toMatch(/^refused: /);
		expect(harness.session.getCallableToolNames().slice().sort()).toEqual(before);
		expect(harness.session.getCallableToolNames()).not.toContain("mcp__ghost__haunt");
	});
});

describe("template session trust and skills", () => {
	let root: string;
	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "xpi-templates-trust-"));
		vi.stubEnv("XPI_CODING_AGENT_DIR", join(root, "agent"));
		mkdirSync(join(root, "project", ".pi", "codemode-templates"), { recursive: true });
		writeFileSync(join(root, "project", ".pi", "codemode-templates", "mine.js"), MINE);
	});
	afterEach(() => {
		vi.unstubAllEnvs();
		rmSync(root, { recursive: true, force: true });
	});

	const fakePi = (commands: { name: string; path: string }[] = []) =>
		({
			getCommands: () =>
				commands.map((command) => ({ name: command.name, source: "skill", sourceInfo: { path: command.path } })),
			getCodemodeTemplateDirs: () => [],
			getAllTools: () => [],
			getSettings: () => ({}),
		}) as unknown as ExtensionAPI;
	const ctx = (trusted: boolean) =>
		({ cwd: join(root, "project"), isProjectTrusted: () => trusted }) as unknown as ExtensionContext;

	it("reads the project directory only for a trusted project", () => {
		const untrusted = createTemplateSession(fakePi(), () => true);
		untrusted.scan(ctx(false));
		expect(untrusted.templates()).toEqual([]);
		const trusted = createTemplateSession(fakePi(), () => true);
		trusted.scan(ctx(true));
		expect(trusted.templates().map((template) => template.name)).toEqual(["mine"]);
	});

	it("gives a template directory only to a directory-style skill (SKILL.md), not to a root-level foo.md", () => {
		const skills = join(root, "skills");
		mkdirSync(join(skills, "codemode-templates"), { recursive: true });
		writeFileSync(join(skills, "codemode-templates", "stray.js"), MINE);
		writeFileSync(join(skills, "foo.md"), "---\nname: foo\ndescription: Root-level skill.\n---\nBody.\n");
		const dirSkill = join(skills, "bar");
		mkdirSync(join(dirSkill, "codemode-templates"), { recursive: true });
		writeFileSync(join(dirSkill, "SKILL.md"), "---\nname: bar\ndescription: Directory skill.\n---\nBody.\n");
		writeFileSync(join(dirSkill, "codemode-templates", "own.js"), MINE);
		const session = createTemplateSession(
			fakePi([
				{ name: "skill:foo", path: join(skills, "foo.md") },
				{ name: "skill:bar", path: join(dirSkill, "SKILL.md") },
			]),
			() => true,
		);
		session.scan(ctx(false));
		expect(session.templates().map((template) => `${template.namespace}.${template.name}`)).toEqual([
			"skill__bar.own",
		]);
		// The skill itself still loads.
		expect(session.skillLoader().load("foo")).toMatchObject({ body: "Body." });
	});

	it("loads a skill with its body, its own templates' namespace and its tools; refuses a disabled one", () => {
		const skillDir = join(root, "skills", "ticket-triage");
		mkdirSync(join(skillDir, "codemode-templates"), { recursive: true });
		writeFileSync(
			join(skillDir, "SKILL.md"),
			"---\nname: ticket-triage\ndescription: Triage tickets.\nallowed-tools: Read Task\n---\nDo the triage.\n",
		);
		writeFileSync(join(skillDir, "codemode-templates", "check.js"), MINE);
		const hidden = join(root, "skills", "private");
		mkdirSync(hidden, { recursive: true });
		writeFileSync(
			join(hidden, "SKILL.md"),
			"---\nname: private\ndescription: x\ndisable-model-invocation: true\n---\nSecret.\n",
		);
		const session = createTemplateSession(
			fakePi([
				{ name: "skill:ticket-triage", path: join(skillDir, "SKILL.md") },
				{ name: "skill:private", path: join(hidden, "SKILL.md") },
			]),
			() => true,
		);
		session.scan(ctx(false));
		expect(session.templates().map((template) => `${template.namespace}.${template.name}`)).toEqual([
			"skill__ticket_triage.check",
		]);
		const loader = session.skillLoader();
		expect(loader.names()).toEqual(["ticket-triage"]);
		expect(loader.load("ticket-triage")).toMatchObject({ body: "Do the triage.", baseDir: skillDir });
		expect(loader.load("private")).toEqual({ refused: expect.stringContaining("/skill:private") });
		expect(loader.load("nope")).toBeUndefined();
		// `Task` has no equivalent here: reported, not dropped; the field restricts nothing.
		expect(loader.load("ticket-triage")).toMatchObject({ missing: expect.arrayContaining(["Task"]) });
	});
});

// The MCP extension loads after codemode: at codemode's `session_start` no server has said anything yet, and its tools
// register later. Templates of `mcp__<server>/` must still show up, counted on the line of the server.
describe("mcp__ templates with a server that comes after codemode", () => {
	const FIND = `/**
 * Find a fixture by query.
 *
 * @param {string} params.q - Query.
 * @returns {Promise<string>} The match.
 */
export default async function lookup(params) {
  return "found " + (await tools.mcp__fixture__find({ q: params.q }));
}
`;
	const harnesses: Harness[] = [];
	let agentDir: string;

	beforeEach(() => {
		agentDir = mkdtempSync(join(tmpdir(), "xpi-templates-mcp-"));
		vi.stubEnv("XPI_CODING_AGENT_DIR", agentDir);
		mkdirSync(join(agentDir, "codemode-templates", "mcp__fixture"), { recursive: true });
		writeFileSync(join(agentDir, "codemode-templates", "mcp__fixture", "lookup.js"), FIND);
		mkdirSync(join(agentDir, "codemode-templates", "mcp__ghost"), { recursive: true });
		writeFileSync(join(agentDir, "codemode-templates", "mcp__ghost", "boo.js"), MINE);
	});

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
		vi.unstubAllEnvs();
		rmSync(agentDir, { recursive: true, force: true });
	});

	const findSchema = Type.Object({ q: Type.String({ description: "Query" }) });
	const findTool = (): ReturnType<typeof createToolDefinitionFromAgentTool> => ({
		...createToolDefinitionFromAgentTool({
			name: "mcp__fixture__find",
			label: "Find",
			description: "Find a fixture.",
			parameters: findSchema,
			execute: async (_id, params: { q: string }) => ({
				content: [{ type: "text", text: `hit ${params.q}` }],
				details: {},
			}),
		} as AgentTool),
		namespace: { name: "mcp__fixture", description: "Fixture server" },
	});

	/** An extension that stands in for MCP: it is loaded after codemode and speaks on the same channels. */
	function stubMcp(mode: "late" | "at-start") {
		let api: ExtensionAPI | undefined;
		const factory = (pi: ExtensionAPI) => {
			api = pi;
			pi.on("session_start", () => {
				if (mode === "late") pi.events.emit("mcp:pending-namespaces", [{ name: "mcp__fixture" }]);
				else {
					pi.registerTool(findTool());
					pi.events.emit("mcp:connected-namespaces", ["mcp__fixture"]);
					pi.events.emit("mcp:pending-namespaces", []);
				}
			});
		};
		const connect = () => {
			api?.registerTool(findTool());
			api?.events.emit("mcp:connected-namespaces", ["mcp__fixture"]);
			api?.events.emit("mcp:pending-namespaces", []);
		};
		return { factory, connect };
	}

	async function setup(mode: "late" | "at-start") {
		const stub = stubMcp(mode);
		const notifications: string[] = [];
		const harness = await createHarness({
			initialActiveToolNames: ["codemode"],
			extensionFactories: [createCodemodeExtension(), stub.factory],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({
			uiContext: createTestUiContext({ notify: (message) => notifications.push(message) }),
		});
		return { harness, stub, notifications };
	}

	const description = (harness: Harness) =>
		harness.session.agent.state.tools.find((tool) => tool.name === "codemode")?.description ?? "";
	const announcements = (harness: Harness) =>
		harness.session.messages.filter(
			(message) => message.role === "custom" && message.customType === "codemode-namespaces",
		);

	it("counts the templates of a server that is still connecting, announces its line with them, and runs them", async () => {
		const { harness, stub, notifications } = await setup("late");
		harness.setResponses([fauxAssistantMessage("ready")]);
		await harness.session.prompt("start");
		const frozen = description(harness);
		expect(frozen).toContain("- mcp__fixture: (connecting, 1 template)");
		// The server that was never configured is reported once, the one that is connecting never.
		expect(notifications.filter((text) => text.includes("hidden templates: boo"))).toHaveLength(1);
		expect(notifications.some((text) => text.includes("mcp__fixture"))).toBe(false);

		stub.connect();
		await vi.waitFor(() => expect(announcements(harness)).toHaveLength(1));
		const announced = JSON.stringify(announcements(harness)[0]);
		expect(announced).toContain("- mcp__fixture: Fixture server (1 tool, 1 template)");
		// The template was counted at the freeze and on the announced line: no second message for it.
		expect(announced).not.toContain("new template");
		expect(description(harness)).toBe(frozen);

		const result = await run(
			harness,
			`return { ns: await describeNamespace("mcp__fixture"), out: await templates.mcp__fixture.lookup({ q: "a" }) }`,
		);
		const value = JSON.parse(resultText(result)) as { ns: string; out: string };
		expect(value.ns).toContain("Templates (call as templates.mcp__fixture.<name>(params)):");
		expect(value.ns).toContain("lookup({ q: string }): string");
		expect(value.out).toBe("found hit a");
		// Still reported once, not again after the server connected.
		expect(notifications.filter((text) => text.includes("hidden templates: boo"))).toHaveLength(1);
	});

	it("counts the templates of a server that is connected when the description freezes", async () => {
		const { harness } = await setup("at-start");
		harness.setResponses([fauxAssistantMessage("ready")]);
		await harness.session.prompt("start");
		expect(description(harness)).toContain("- mcp__fixture: Fixture server (1 tool, 1 template)");
		const result = await run(
			harness,
			`return { ns: await describeNamespace("mcp__fixture"), out: await templates.mcp__fixture.lookup({ q: "b" }) }`,
		);
		const value = JSON.parse(resultText(result)) as { ns: string; out: string };
		expect(value.ns).toContain("Templates (call as templates.mcp__fixture.<name>(params)):");
		expect(value.out).toBe("found hit b");
		expect(announcements(harness)).toHaveLength(0);
	});

	it("says nothing about hidden templates before MCP could have spoken", async () => {
		const { notifications } = await setup("late");
		expect(notifications.filter((text) => text.includes("hidden templates"))).toEqual([]);
	});
});

describe("skills, templates and project trust, through the resource loader", () => {
	let root: string;
	let harness: Harness | undefined;
	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "xpi-skill-trust-"));
		vi.stubEnv("XPI_CODING_AGENT_DIR", join(root, "agent"));
		mkdirSync(join(root, "agent"), { recursive: true });
		// Two project skills, one under `.pi/skills` and one under `.agents/skills`, each with a template directory.
		for (const [dir, name] of [
			[join(root, "project", ".pi", "skills", "pi-skill"), "pi-skill"],
			[join(root, "project", ".agents", "skills", "agents-skill"), "agents-skill"],
		] as const) {
			mkdirSync(join(dir, "codemode-templates"), { recursive: true });
			writeFileSync(
				join(dir, "SKILL.md"),
				`---\nname: ${name}\ndescription: Project skill ${name}.\n---\nBody of ${name}.\n`,
			);
			writeFileSync(join(dir, "codemode-templates", "shout.js"), MINE);
			// A file that is read at all leaves a diagnostic that names it.
			writeFileSync(join(dir, "codemode-templates", "unreadable-marker.js"), "no header at all\n");
		}
	});
	afterEach(() => {
		harness?.cleanup();
		harness = undefined;
		vi.unstubAllEnvs();
		rmSync(root, { recursive: true, force: true });
	});

	async function start(trusted: boolean) {
		const project = join(root, "project");
		const loader = new DefaultResourceLoader({
			cwd: project,
			agentDir: join(root, "agent"),
			settingsManager: SettingsManager.create(project, join(root, "agent"), { projectTrusted: trusted }),
		});
		await loader.reload();
		const extensionsResult = await createTestExtensionsResult([createCodemodeExtension()], root);
		const resourceLoader = { ...createTestResourceLoader({ extensionsResult }), getSkills: () => loader.getSkills() };
		harness = await createHarness({ initialActiveToolNames: ["codemode"], resourceLoader });
		harness.settingsManager.setProjectTrusted(trusted);
		const notifications: string[] = [];
		// The session scans the working directory of the harness: its own project templates live there.
		mkdirSync(join(harness.tempDir, ".pi", "codemode-templates"), { recursive: true });
		writeFileSync(join(harness.tempDir, ".pi", "codemode-templates", "mine.js"), MINE);
		writeFileSync(join(harness.tempDir, ".pi", "codemode-templates", "project-marker.js"), "no header at all\n");
		await harness.session.bindExtensions({
			uiContext: createTestUiContext({ notify: (message) => notifications.push(message) }),
		});
		harness.session.setActiveToolsByName(["codemode"]);
		return { harness, loader, notifications };
	}

	it("gives no templates and reads no file of a project's skills when the project is not trusted", async () => {
		const { harness, loader, notifications } = await start(false);
		expect(loader.getSkills().skills.map((skill) => skill.name)).not.toContain("pi-skill");
		expect(loader.getSkills().skills.map((skill) => skill.name)).not.toContain("agents-skill");
		const description = harness.session.agent.state.tools.find((tool) => tool.name === "codemode")?.description ?? "";
		expect(description).not.toContain("skill__pi_skill");
		expect(description).not.toContain("skill__agents_skill");
		const result = await run(
			harness,
			`return { list: await listNamespaces({ json: true }), skill: await loadSkill("pi-skill"), other: await loadSkill("agents-skill") }`,
		);
		const value = JSON.parse(resultText(result)) as { list: { name: string }[]; skill: string; other: string };
		expect(value.list.map((entry) => entry.name).filter((name) => name.startsWith("skill__"))).toEqual([]);
		expect(value.list.map((entry) => entry.name)).not.toContain("my_templates");
		expect(value.skill).toContain('No skill "pi-skill"');
		expect(value.other).toContain('No skill "agents-skill"');
		expect(notifications.join("\n")).not.toContain("unreadable-marker");
		expect(notifications.join("\n")).not.toContain("project-marker");
	});

	it("gives a trusted project's skills their templates", async () => {
		const { harness, loader, notifications } = await start(true);
		// The trusted project's directory is read: its broken file leaves a diagnostic.
		expect(notifications.join("\n")).toContain("project-marker");
		expect(loader.getSkills().skills.map((skill) => skill.name)).toEqual(
			expect.arrayContaining(["pi-skill", "agents-skill"]),
		);
		const result = await run(
			harness,
			`return { list: await listNamespaces({ json: true }), skill: await loadSkill("pi-skill", { json: true }) }`,
		);
		const value = JSON.parse(resultText(result)) as {
			list: { name: string; templates: number }[];
			skill: { templates: { call: string }[] };
		};
		const names = value.list.filter((entry) => entry.name.startsWith("skill__")).map((entry) => entry.name);
		expect(names).toEqual(expect.arrayContaining(["skill__pi_skill", "skill__agents_skill"]));
		expect(value.list.map((entry) => entry.name)).toContain("my_templates");
		expect(value.skill.templates.map((entry) => entry.call)).toEqual(["templates.skill__pi_skill.shout"]);
	});
});
