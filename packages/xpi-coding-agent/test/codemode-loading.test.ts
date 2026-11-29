// The frozen codemode description (spec 01 of .scratch/xpi-codemode): when it is committed, when a recorded text is
// reused, and what is announced afterwards. The loadouts are plain objects, so no session and no model are involved.

import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import type { AgentTool } from "xpi-agent-core";
import type { ToolLoadout, ToolNamespace } from "../src/core/extensions/types.ts";
import {
	buildIndexEntries,
	CODEMODE_INDEX_MARKER,
	type CodemodeToolOptions,
	createCodemodeToolDefinition,
	type NamespaceChange,
	parseDescriptionNames,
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

interface Fixture {
	tools: AgentTool[];
	namespaces?: Map<string, ToolNamespace>;
	beforeRequest?: boolean;
	recorded?: Map<string, string>;
	declared?: string[];
	direct?: string[];
}

function loadout(fixture: Fixture): ToolLoadout {
	const direct = new Set(fixture.direct ?? []);
	return {
		declared: fixture.tools.filter((entry) => (fixture.declared ?? []).includes(entry.name)),
		callable: fixture.tools,
		registered: fixture.tools,
		getExposure: (name) => (direct.has(name) ? "direct" : "codemode"),
		isListed: () => true,
		getNamespace: (name) => fixture.namespaces?.get(name),
		getPromptGuidelines: () => [],
		beforeRequest: fixture.beforeRequest ?? false,
		recorded: fixture.recorded ?? new Map(),
	};
}

function setup(options: CodemodeToolOptions = {}) {
	const changes: NamespaceChange[] = [];
	let sessionId: string | undefined = "s1";
	const definition = createCodemodeToolDefinition({
		getSessionId: () => sessionId,
		onNamespacesChanged: (change) => changes.push(change),
		...options,
	});
	const prepare = (fixture: Fixture) => {
		const result = definition.prepareLoadout?.(loadout(fixture));
		return { text: result?.descriptions?.codemode ?? "", hidden: result?.hiddenDeclarations ?? [] };
	};
	return {
		changes,
		prepare,
		setSession: (id: string | undefined) => {
			sessionId = id;
		},
	};
}

const read = tool("read", "Read a file.");
const grep = tool("grep", "Search file contents.");
const docs = tool("mcp__docs__search", "Search the docs.");
const tickets = tool("mcp__tickets__create", "Create a ticket.");
const ticketsNamespace = new Map<string, ToolNamespace>([
	["mcp__tickets__create", { name: "mcp__tickets", description: "Issue tracker" }],
]);
const docsNamespace = new Map<string, ToolNamespace>([["mcp__docs__search", { name: "mcp__docs" }]]);

describe("frozen codemode description", () => {
	it("follows the registry until the first request and then stays", () => {
		const { prepare } = setup();
		const early = prepare({ tools: [read] });
		expect(early.text).not.toContain("- grep:");
		// A late extension tool registers before the first request: the provisional text follows it.
		expect(prepare({ tools: [read, grep] }).text).toContain("- grep:");
		const committed = prepare({ tools: [read, grep], beforeRequest: true });
		expect(committed.text).toContain("- grep:");
		// Tools registered, and a changed mode, after the commit leave the text alone.
		const later = prepare({
			tools: [read, grep, docs, tickets],
			namespaces: new Map([...docsNamespace, ...ticketsNamespace]),
		});
		expect(later.text).toBe(committed.text);
	});

	it("does not commit without a request", () => {
		const { prepare } = setup();
		const first = prepare({ tools: [read] });
		const second = prepare({ tools: [read, grep] });
		expect(second.text).not.toBe(first.text);
	});

	it("keeps a committed text when the settings change", () => {
		let core: readonly string[] = ["read"];
		const { prepare } = setup({ getCoreTools: () => core, getMode: () => "only" });
		const committed = prepare({ tools: [read, grep], beforeRequest: true });
		core = ["grep"];
		expect(prepare({ tools: [read, grep] }).text).toBe(committed.text);
	});

	it("keeps sessions of one process apart", () => {
		const { prepare, setSession } = setup();
		const first = prepare({ tools: [read], beforeRequest: true });
		setSession("s2");
		const second = prepare({ tools: [read, grep], beforeRequest: true });
		expect(second.text).not.toBe(first.text);
		setSession("s1");
		expect(prepare({ tools: [read, grep] }).text).toBe(first.text);
	});

	it("reuses a recorded text whatever started the session, and never recomputes it", () => {
		const { prepare, changes } = setup();
		const recordedText = prepare({ tools: [read], beforeRequest: true }).text;
		// A fresh extension (resume, fork, /reload) with a registry that now has more tools.
		const resumed = setup();
		const result = resumed.prepare({
			tools: [read, grep],
			recorded: new Map([["codemode", recordedText]]),
			beforeRequest: true,
		});
		expect(result.text).toBe(recordedText);
		expect(prepare).toBeDefined();
		// The tool the text does not name is announced once.
		expect(resumed.changes).toHaveLength(1);
		expect(resumed.changes[0].added.map((entry) => entry.name)).toEqual(["grep"]);
		expect(changes).toHaveLength(0);
	});

	it("recomputes a recorded text in the old format once", () => {
		const { prepare } = setup();
		const old = "Run JavaScript.\n\nNested tools:\n\n### `read`";
		const result = prepare({ tools: [read, grep], recorded: new Map([["codemode", old]]), beforeRequest: true });
		expect(result.text).toContain(CODEMODE_INDEX_MARKER);
	});

	it("takes the mode of a recorded text for hidden declarations", () => {
		const onText = setup({ getMode: () => "on" }).prepare({ tools: [read], beforeRequest: true }).text;
		// The live setting says only; the recorded text was written in on mode.
		const resumed = setup({ getMode: () => "only" }).prepare({
			tools: [read],
			direct: ["read"],
			declared: ["read"],
			recorded: new Map([["codemode", onText]]),
			beforeRequest: true,
		});
		expect(resumed.hidden).toEqual([]);
		const onlyText = setup({ getMode: () => "only" }).prepare({ tools: [read], beforeRequest: true }).text;
		expect(parseDescriptionNames(onlyText).mode).toBe("only");
		const hiddenResult = setup({ getMode: () => "on" }).prepare({
			tools: [read],
			direct: ["read"],
			declared: ["read"],
			recorded: new Map([["codemode", onlyText]]),
			beforeRequest: true,
		});
		expect(hiddenResult.hidden).toEqual(["read"]);
	});
});

describe("announcing namespaces", () => {
	it("announces a namespace that appears after the commit, once", () => {
		const { prepare, changes } = setup();
		prepare({ tools: [read], beforeRequest: true });
		const withTickets = { tools: [read, tickets], namespaces: ticketsNamespace };
		prepare(withTickets);
		prepare(withTickets);
		expect(changes).toHaveLength(1);
		expect(changes[0].added.map((entry) => `${entry.name}:${entry.tools}`)).toEqual(["mcp__tickets:1"]);
	});

	it("announces nothing for a name the text already has", () => {
		const { prepare, changes } = setup();
		prepare({ tools: [read, grep], beforeRequest: true });
		prepare({ tools: [read, grep] });
		expect(changes).toEqual([]);
	});

	it("announces a connecting namespace with its counts once it has tools", () => {
		const { prepare, changes } = setup({ getPendingNamespaces: () => [{ name: "mcp__tickets" }] });
		const committed = prepare({ tools: [read], beforeRequest: true });
		expect(committed.text).toContain("- mcp__tickets: (connecting)");
		prepare({ tools: [read] });
		expect(changes).toEqual([]);
		prepare({ tools: [read, tickets], namespaces: ticketsNamespace });
		expect(changes).toHaveLength(1);
		expect(changes[0].added[0]).toMatchObject({ name: "mcp__tickets", tools: 1, connecting: false });
	});

	it("announces the removal of a namespace it saw, not of one that never connected", () => {
		const { prepare, changes } = setup();
		prepare({ tools: [read, tickets], namespaces: ticketsNamespace });
		prepare({ tools: [read, tickets], namespaces: ticketsNamespace, beforeRequest: true });
		prepare({ tools: [read] });
		expect(changes).toHaveLength(1);
		expect(changes[0].removed).toEqual(["mcp__tickets"]);
		prepare({ tools: [read] });
		expect(changes).toHaveLength(1);
		// After a resume the registry may lack a server that has not connected yet: that is not a removal.
		const text = setup().prepare({ tools: [read, tickets], namespaces: ticketsNamespace, beforeRequest: true }).text;
		const resumed = setup();
		resumed.prepare({ tools: [read], recorded: new Map([["codemode", text]]), beforeRequest: true });
		expect(resumed.changes).toEqual([]);
	});

	it("does not announce names announced before a restart", () => {
		const { prepare, changes } = setup({ getAnnounced: () => ["mcp__tickets"] });
		const text = setup().prepare({ tools: [read], beforeRequest: true }).text;
		prepare({
			tools: [read, tickets],
			namespaces: ticketsNamespace,
			recorded: new Map([["codemode", text]]),
			beforeRequest: true,
		});
		expect(changes).toEqual([]);
	});

	it("does not announce the lines an overflowing index left out", () => {
		const many = Array.from({ length: 30 }, (_, index) =>
			tool(`tool_${String(index).padStart(2, "0")}`, `Does thing ${index}.`),
		);
		const { prepare, changes } = setup({ getIndexBudget: () => 40 });
		const committed = prepare({ tools: [read, ...many], beforeRequest: true });
		expect(committed.text).toMatch(/- \.\.\. \d+ more namespaces not listed here/);
		prepare({ tools: [read, ...many] });
		expect(changes).toEqual([]);
		// The guess after a resume: the first N registered names the text does not show.
		const resumed = setup({ getIndexBudget: () => 40 });
		resumed.prepare({
			tools: [read, ...many],
			recorded: new Map([["codemode", committed.text]]),
			beforeRequest: true,
		});
		expect(resumed.changes).toEqual([]);
	});
});

describe("index entries", () => {
	it("orders namespaces with a description, other namespaces, then single tools", () => {
		const entries = buildIndexEntries([grep, docs, tickets], (name) =>
			new Map([...docsNamespace, ...ticketsNamespace]).get(name),
		);
		expect(entries.map((entry) => entry.name)).toEqual(["mcp__tickets", "mcp__docs", "grep"]);
	});
});
