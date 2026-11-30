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
		expect(Array.isArray(words) && words.includes("mcp__billing__charge")).toBe(true);
		// A script that does not name the template does not get its words.
		const other = reach("return await tools.mcp__tickets__create({})");
		expect(Array.isArray(other) && other.includes("mcp__billing__charge")).toBe(false);
	});

	it("waits for every server when a script only looks a template or a skill up", () => {
		expect(reach('return await templateSource("mcp__tickets.charge")')).toBe("all");
		expect(reach('return await loadSkill("x")')).toBe("all");
	});
});
