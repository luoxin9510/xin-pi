// Templates and the frozen description (spec 02, sections 4 and 9): the count on a namespace line, the lines of
// template-only groups, and the appended message for a template that appears or goes away after the commit.

import { Type } from "typebox";
import { describe, expect, it, vi } from "vitest";
import type { AgentTool } from "xpi-agent-core";
import type { ExtensionAPI, ToolLoadout, ToolNamespace } from "../src/core/extensions/types.ts";
import { createAnnouncer, renderNamespacesMessage } from "../src/extensions/codemode/announce.ts";
import { parseTemplate } from "../src/extensions/codemode/templates.ts";
import {
	buildIndexEntries,
	type CodemodeToolOptions,
	createCodemodeToolDefinition,
	type TemplateChange,
} from "../src/extensions/codemode/tool.ts";

function tool(name: string, description: string): AgentTool {
	return {
		name,
		label: name,
		description,
		parameters: Type.Object({}),
		execute: async () => ({ content: [], details: undefined }),
	};
}

function template(namespace: string | undefined, name: string) {
	const result = parseTemplate({
		text: `/**\n * Does ${name}.\n *\n * @param {string} params.x - Input.\n */\nexport default async function (params) { return params.x; }\n`,
		path: `/t/${name}.js`,
		...(namespace ? { namespace } : {}),
		fileName: name,
		origin: "user",
	});
	if (!result.template) throw new Error(result.diagnostics.join("; "));
	return result.template;
}

const tickets = tool("mcp__tickets__create", "Create a ticket.");
const namespaces = new Map<string, ToolNamespace>([
	["mcp__tickets__create", { name: "mcp__tickets", description: "Issue tracker", aliases: ["tickets"] }],
]);

function loadout(beforeRequest: boolean): ToolLoadout {
	return {
		declared: [],
		callable: [tickets],
		registered: [tickets],
		getExposure: () => "codemode",
		isListed: () => true,
		getNamespace: (name) => namespaces.get(name),
		getPromptGuidelines: () => [],
		beforeRequest,
		recorded: new Map(),
	};
}

describe("template counts on the namespace lines", () => {
	it("adds `, N templates` to a namespace, prints template-only groups and my_templates", () => {
		const entries = buildIndexEntries(
			[tickets],
			(name) => namespaces.get(name),
			[],
			[
				template("mcp__tickets", "triage"),
				template("mcp__tickets", "other"),
				template(undefined, "mine"),
				template("git", "log"),
				// A directory named after an alias attaches to the namespace.
				template("tickets", "alias_one"),
			],
		);
		const byName = Object.fromEntries(entries.map((entry) => [entry.name, entry]));
		expect(byName.mcp__tickets).toMatchObject({ tools: 1, templates: 3 });
		expect(byName.my_templates).toMatchObject({ tools: 0, templates: 1, group: 1 });
		expect(byName.git).toMatchObject({ tools: 0, templates: 1 });
		expect(Object.keys(byName).sort()).toEqual(["git", "mcp__tickets", "my_templates"]);
	});

	it("renders (N tools, M templates) and keeps the old text without templates", () => {
		const options: CodemodeToolOptions = { getTemplates: () => [template("mcp__tickets", "triage")] };
		const text = createCodemodeToolDefinition(options).prepareLoadout?.(loadout(true))?.descriptions?.codemode ?? "";
		expect(text).toContain("- mcp__tickets: Issue tracker (1 tool, 1 template)");
		const plain = createCodemodeToolDefinition({}).prepareLoadout?.(loadout(true))?.descriptions?.codemode ?? "";
		expect(plain).toContain("- mcp__tickets: Issue tracker (1 tool)");
	});
});

describe("a template that appears after the description was committed", () => {
	it("is reported once, as added, and a removed one as removed", () => {
		let current = [template("mcp__tickets", "triage")];
		const changes: TemplateChange[] = [];
		const namespaceLines: string[] = [];
		const definition = createCodemodeToolDefinition({
			getSessionId: () => "s1",
			onNamespacesChanged: (change) => namespaceLines.push(...change.added.map((entry) => entry.name)),
			getTemplates: () => current,
			onTemplatesChanged: (change) => changes.push(change),
		});
		definition.prepareLoadout?.(loadout(true));
		expect(changes).toEqual([]);
		current = [...current, template("mcp__tickets", "triage_open"), template(undefined, "mine")];
		definition.prepareLoadout?.(loadout(false));
		definition.prepareLoadout?.(loadout(false));
		expect(changes).toHaveLength(1);
		// `mine` makes the new group `my_templates`: that line announces it, so it is not announced twice.
		expect(changes[0].added.map((entry) => entry.name)).toEqual(["triage_open"]);
		expect(namespaceLines).toEqual(["my_templates"]);
		current = [template("mcp__tickets", "triage")];
		definition.prepareLoadout?.(loadout(false));
		expect(changes[1]).toMatchObject({ added: [], removed: ["mcp__tickets.triage_open", "mine"] });
	});

	it("reads the message text as `- ns: 1 new template (name)`", () => {
		const text = renderNamespacesMessage("New in codemode since the session started:", {
			added: [],
			removed: [],
			templates: { added: ["mcp__tickets.triage_open", "mine"], removed: [] },
		});
		expect(text).toContain("- mcp__tickets: 1 new template (triage_open)");
		expect(text).toContain("- my_templates: 1 new template (mine)");
		expect(text).toContain('await describeNamespace("mcp__tickets")');
	});

	it("goes out as a steer message and is remembered from the branch on a restart", async () => {
		vi.useFakeTimers();
		const sent: { customType: string; details: unknown }[] = [];
		const pi = {
			sendMessage: (message: { customType: string; details: unknown }) => {
				sent.push(message);
				return Promise.resolve();
			},
		} as unknown as ExtensionAPI;
		const announcer = createAnnouncer(pi);
		announcer.notifyTemplates({ added: [template("mcp__tickets", "triage_open")], removed: [] });
		expect(sent).toHaveLength(1);
		expect(sent[0].customType).toBe("codemode-namespaces");
		expect(announcer.templateNames()).toEqual(["mcp__tickets.triage_open"]);
		announcer.load([
			{
				type: "custom_message",
				customType: "codemode-namespaces",
				details: { added: [], removed: [], templates: { added: ["x.y"], removed: [] } },
			} as never,
		]);
		expect(announcer.templateNames()).toEqual(["x.y"]);
		announcer.dispose();
		vi.useRealTimers();
	});
});

describe("a resumed session and its templates", () => {
	/** One process of a session: its own definition and announcer, writing to and reading from the shared branch. */
	function process(branch: Record<string, unknown>[], current: () => ReturnType<typeof template>[]) {
		const pi = {
			sendMessage: (message: { customType: string; details: unknown }) => {
				branch.push({ type: "custom_message", ...message });
				return Promise.resolve();
			},
			appendEntry: (customType: string, data: unknown) => {
				branch.push({ type: "custom", customType, data });
			},
		} as unknown as ExtensionAPI;
		const announcer = createAnnouncer(pi);
		announcer.load(branch as never);
		const definition = createCodemodeToolDefinition({
			getSessionId: () => "s1",
			getTemplates: current,
			getKnownTemplates: () => announcer.knownTemplates(),
			getAnnouncedTemplates: () => announcer.templateNames(),
			recordTemplates: (names) => announcer.recordCounted(names),
			onTemplatesCovered: (names) => announcer.covered(names),
			onTemplatesChanged: (change) => announcer.notifyTemplates(change),
		});
		return { announcer, definition };
	}

	const frozenTemplates = () => [
		template("mcp__tickets", "triage"),
		template("mcp__tickets", "triage_open"),
		// A directory named after an alias counts on the line of the server.
		template("tickets", "from_alias"),
		template(undefined, "mine"),
	];

	it("announces a template removed while the session was closed, and not the alias directory again", () => {
		const branch: Record<string, unknown>[] = [];
		const first = process(branch, frozenTemplates);
		const frozen = first.definition.prepareLoadout?.(loadout(true))?.descriptions?.codemode ?? "";
		expect(frozen).toContain("(1 tool, 3 templates)");
		expect(branch).toContainEqual({
			type: "custom",
			customType: "codemode-templates-counted",
			data: { names: ["mcp__tickets.triage", "mcp__tickets.triage_open", "mine", "tickets.from_alias"] },
		});

		// Resume: the text is the recorded one; `triage_open` was deleted on disk meanwhile.
		const remaining = () => [
			template("mcp__tickets", "triage"),
			template("tickets", "from_alias"),
			template(undefined, "mine"),
		];
		const second = process(branch, remaining);
		const withRecord = (beforeRequest: boolean): ToolLoadout => ({
			...loadout(beforeRequest),
			recorded: new Map([["codemode", frozen]]),
		});
		second.definition.prepareLoadout?.(withRecord(true));
		const messages = branch.filter((entry) => entry.type === "custom_message");
		expect(messages).toHaveLength(1);
		expect(messages[0].details).toEqual({
			added: [],
			removed: [],
			templates: { added: [], removed: ["mcp__tickets.triage_open"] },
		});
		expect(renderNamespacesMessage("t", messages[0].details as never)).toContain(
			"Templates no longer available: mcp__tickets.triage_open.",
		);
		// Nothing new on the next request.
		second.definition.prepareLoadout?.(withRecord(false));
		expect(branch.filter((entry) => entry.type === "custom_message")).toHaveLength(1);

		// A third process knows the removal from the branch: nothing again.
		const third = process(branch, remaining);
		third.definition.prepareLoadout?.(withRecord(true));
		expect(branch.filter((entry) => entry.type === "custom_message")).toHaveLength(1);
	});

	it("announces only what is new after a resume, and remembers it for the next one", () => {
		const branch: Record<string, unknown>[] = [];
		const first = process(branch, frozenTemplates);
		const frozen = first.definition.prepareLoadout?.(loadout(true))?.descriptions?.codemode ?? "";
		const grown = () => [...frozenTemplates(), template("mcp__tickets", "brand_new")];
		const withRecord = (): ToolLoadout => ({ ...loadout(true), recorded: new Map([["codemode", frozen]]) });
		process(branch, grown).definition.prepareLoadout?.(withRecord());
		const messages = branch.filter((entry) => entry.type === "custom_message");
		expect(messages.map((entry) => entry.details)).toEqual([
			{ added: [], removed: [], templates: { added: ["mcp__tickets.brand_new"], removed: [] } },
		]);
		process(branch, grown).definition.prepareLoadout?.(withRecord());
		expect(branch.filter((entry) => entry.type === "custom_message")).toHaveLength(1);
	});

	it("does not call a server's templates removed while the server has not shown up yet", () => {
		const branch: Record<string, unknown>[] = [];
		const first = process(branch, frozenTemplates);
		const frozen = first.definition.prepareLoadout?.(loadout(true))?.descriptions?.codemode ?? "";
		// The resumed process has no `mcp__tickets` tool and no pending entry yet: its templates are filtered out.
		const bare: ToolLoadout = {
			...loadout(true),
			callable: [],
			registered: [],
			recorded: new Map([["codemode", frozen]]),
		};
		process(branch, () => [template(undefined, "mine")]).definition.prepareLoadout?.(bare);
		const messages = branch.filter((entry) => entry.type === "custom_message");
		expect(messages.map((entry) => entry.details)).toEqual([
			{ added: [], removed: [], templates: { added: [], removed: ["tickets.from_alias"] } },
		]);
	});

	it("falls back to the counts of the text for a branch without a record", () => {
		const branch: Record<string, unknown>[] = [];
		const first = process(branch, frozenTemplates);
		const frozen = first.definition.prepareLoadout?.(loadout(true))?.descriptions?.codemode ?? "";
		const oldBranch = branch.filter((entry) => entry.type !== "custom");
		process(oldBranch, frozenTemplates).definition.prepareLoadout?.({
			...loadout(true),
			recorded: new Map([["codemode", frozen]]),
		});
		// The alias directory's template is counted by the line, so it is not announced as new.
		expect(oldBranch.filter((entry) => entry.type === "custom_message")).toEqual([]);
	});
});

describe("which tools a script may reach", () => {
	const callsTool = parseTemplate({
		text: "/**\n * Calls a server.\n *\n * @param {string} params.x - Input.\n */\nexport default async function (params) { return tools.mcp__billing__charge(params); }\n",
		path: "/t/charge.js",
		namespace: "mcp__tickets",
		fileName: "charge",
		origin: "user",
	}).template;
	if (!callsTool) throw new Error("fixture does not parse");
	const reach = (code: string) =>
		createCodemodeToolDefinition({ getTemplates: () => [callsTool] }).reachesTools?.({ code } as never);

	it("adds the words of a template the script names, so a server only the template calls is awaited", () => {
		const words = reach("return await templates.mcp__tickets.charge({ x: 'a' })");
		expect(Array.isArray(words) && words.includes("tools__mcp__billing__charge")).toBe(true);
		// A script that does not name the template does not get its words.
		const other = reach("return await tools.mcp__tickets__create({})");
		expect(Array.isArray(other) && other.includes("tools__mcp__billing__charge")).toBe(false);
	});

	it("joins a dotted chain in a template's body, as in a script", () => {
		const dotted = parseTemplate({
			text: "/**\n * Calls a server.\n *\n * @param {string} params.x - Input.\n */\nexport default async function (params) { return tools.mcp.billing.charge(params); }\n",
			path: "/t/refund.js",
			namespace: "mcp__tickets",
			fileName: "refund",
			origin: "user",
		}).template;
		expect(dotted?.words).toContain("tools__mcp__billing__charge");
	});

	it("waits for every server when a script only looks a template or a skill up", () => {
		expect(reach('return await templateSource("mcp__tickets.charge")')).toBe("all");
		expect(reach('return await loadSkill("x")')).toBe("all");
	});
});
