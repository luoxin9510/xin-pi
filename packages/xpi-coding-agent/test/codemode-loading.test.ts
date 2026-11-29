// The frozen codemode description (spec 01 of .scratch/xpi-codemode): when it is committed, when a recorded text is
// reused, and what is announced afterwards. The loadouts are plain objects, so no session and no model are involved.

import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentTool } from "xpi-agent-core";
import type { ToolLoadout, ToolNamespace } from "../src/core/extensions/types.ts";
import { createAnnouncer, renderNamespacesMessage } from "../src/extensions/codemode/announce.ts";
import {
	buildIndexEntries,
	CODEMODE_INDEX_MARKER,
	type CodemodeToolOptions,
	createCodemodeToolDefinition,
	type NamespaceChange,
	type PendingCheck,
	type PendingNamespace,
	parseDescriptionNames,
	renderToolListLine,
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
	/** Tools a script may call. Default: `tools`. */
	callable?: AgentTool[];
	direct?: string[];
}

function loadout(fixture: Fixture): ToolLoadout {
	const direct = new Set(fixture.direct ?? []);
	return {
		declared: fixture.tools.filter((entry) => (fixture.declared ?? []).includes(entry.name)),
		callable: fixture.callable ?? fixture.tools,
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
	let watched: PendingCheck | undefined;
	const definition = createCodemodeToolDefinition({
		watchPending: (check) => {
			watched = check;
		},
		getSessionId: () => sessionId,
		onNamespacesChanged: (change) => changes.push(change),
		...options,
	});
	const prepare = (fixture: Fixture) => {
		const result = definition.prepareLoadout?.(loadout(fixture));
		return {
			text: result?.descriptions?.codemode ?? "",
			hidden: result?.hiddenDeclarations ?? [],
			descriptions: result?.descriptions ?? {},
		};
	};
	return {
		changes,
		checkPending: (pending: readonly PendingNamespace[]) => watched?.(pending),
		cancelPending: () => watched?.cancel(),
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
	it("does not use one tool's description for a namespace that has neither description nor instructions", () => {
		const many = Array.from({ length: 41 }, (_, index) =>
			tool(`mcp__fixture__item_${index}`, "Current stock of one item."),
		);
		const entries = buildIndexEntries(many, () => ({ name: "mcp__fixture" }));
		expect(entries).toHaveLength(1);
		expect(entries[0].sentence).toBe("item_0, item_1, item_10, …");
		expect(entries[0].tools).toBe(41);
		// Three tools or fewer: all the names, no ellipsis. Instructions or a description still win.
		expect(buildIndexEntries(many.slice(0, 2), () => ({ name: "mcp__fixture" }))[0].sentence).toBe("item_0, item_1");
		expect(
			buildIndexEntries(many, () => ({ name: "mcp__fixture", instructions: "Warehouse stock.\nMore." }))[0].sentence,
		).toBe("Warehouse stock");
		// A tool outside any namespace is described by its own sentence.
		expect(buildIndexEntries([grep], () => undefined)[0].sentence).toBe("Search file contents");
	});

	it("sorts by code unit, not by locale", () => {
		const entries = buildIndexEntries([tool("alpha", "A."), tool("Zeta", "Z."), tool("beta", "B.")], () => undefined);
		expect(entries.map((entry) => entry.name)).toEqual(["Zeta", "alpha", "beta"]);
	});

	it("orders namespaces with a description, other namespaces, then single tools", () => {
		const entries = buildIndexEntries([grep, docs, tickets], (name) =>
			new Map([...docsNamespace, ...ticketsNamespace]).get(name),
		);
		expect(entries.map((entry) => entry.name)).toEqual(["mcp__tickets", "mcp__docs", "grep"]);
	});
});

describe("on mode notes", () => {
	it("keeps the format markers when every tool is declared natively and the index has no line", () => {
		const { prepare } = setup({ getMode: () => "on" });
		const text = prepare({ tools: [read], direct: ["read"], declared: ["read"], beforeRequest: true }).text;
		// Without the marker a resume would take the text for an old one and recompute it.
		expect(text).toContain(CODEMODE_INDEX_MARKER);
		expect(text).toContain("(none)");
		expect(parseDescriptionNames(text).mode).toBe("on");
	});

	it("freezes the note only of declared tools a script can call", () => {
		const modelOnly = tool("Agent", "Start an agent.");
		const { prepare } = setup({ getMode: () => "on" });
		const committed = prepare({
			tools: [read, modelOnly],
			callable: [read],
			declared: ["read", "Agent"],
			beforeRequest: true,
		});
		expect(committed.descriptions.read).toContain("Codemode: `tools.read(args)`");
		// A tool that is declared but not callable keeps whatever description the core gives it.
		expect(committed.descriptions.Agent).toBeUndefined();
		const later = prepare({ tools: [read, modelOnly], callable: [read], declared: ["read", "Agent"] });
		expect(later.descriptions.Agent).toBeUndefined();
		expect(later.descriptions.read).toBe(committed.descriptions.read);
		// A tool that stopped being callable loses the note.
		const stopped = prepare({ tools: [read, modelOnly], callable: [modelOnly], declared: ["read", "Agent"] });
		expect(stopped.descriptions.read).toBeUndefined();
	});
});

describe("late registration", () => {
	const ticketTools = Array.from({ length: 5 }, (_, index) =>
		tool(`mcp__tickets__t${index}`, `Ticket tool ${index}.`),
	);
	const ticketsNs = new Map(
		ticketTools.map((entry) => [entry.name, { name: "mcp__tickets" } as ToolNamespace] as const),
	);

	it("reports the later counts of a server whose tools register one by one", () => {
		const { prepare, changes } = setup();
		prepare({ tools: [read], beforeRequest: true });
		for (let count = 1; count <= ticketTools.length; count++) {
			prepare({ tools: [read, ...ticketTools.slice(0, count)], namespaces: ticketsNs });
		}
		expect(changes[0].added.map((entry) => `${entry.name}:${entry.tools}`)).toEqual(["mcp__tickets:1"]);
		expect(changes.slice(1).map((change) => change.updated.map((entry) => entry.tools))).toEqual([
			[2],
			[3],
			[4],
			[5],
		]);
		// Nothing changes once the count is stable.
		prepare({ tools: [read, ...ticketTools], namespaces: ticketsNs });
		expect(changes).toHaveLength(5);
	});

	describe("the message", () => {
		afterEach(() => vi.useRealTimers());

		it("is one message with the final count, whichever step registered it", () => {
			vi.useFakeTimers();
			const sent: { content: string }[] = [];
			const announcer = createAnnouncer({
				sendMessage: (message: { content: string }) => {
					sent.push(message);
				},
			} as never);
			const { prepare } = setup({ onNamespacesChanged: (change) => announcer.notify(change) });
			prepare({ tools: [read], beforeRequest: true });
			for (let count = 1; count <= ticketTools.length; count++) {
				prepare({ tools: [read, ...ticketTools.slice(0, count)], namespaces: ticketsNs });
			}
			vi.advanceTimersByTime(300);
			expect(sent).toHaveLength(1);
			expect(sent[0].content).toContain("- mcp__tickets: t0, t1, t2, … (5 tools)");
			// Late counts after the message went out are not announced again.
			const extra = tool("mcp__tickets__t5", "More.");
			prepare({
				tools: [read, ...ticketTools, extra],
				namespaces: new Map([...ticketsNs, [extra.name, { name: "mcp__tickets" }]]),
			});
			vi.advanceTimersByTime(3000);
			expect(sent).toHaveLength(1);
			announcer.dispose();
		});

		it("says a namespace is unavailable", () => {
			expect(renderNamespacesMessage("New:", { added: [], removed: [], unavailable: ["mcp__x"] })).toBe(
				"Not available (the connection failed or needs a sign-in): mcp__x.",
			);
		});

		it("says a namespace connected and has no tools, apart from one that failed", () => {
			const text = renderNamespacesMessage("New:", {
				added: [],
				removed: [],
				unavailable: ["mcp__bad"],
				empty: ["mcp__quiet"],
			});
			expect(text).toBe(
				"Not available (the connection failed or needs a sign-in): mcp__bad.\nConnected, no tools: mcp__quiet.",
			);
			expect(text).not.toMatch(/failed.*mcp__quiet/);
		});
	});

	describe("a server that never connects", () => {
		afterEach(() => vi.useRealTimers());

		it("is announced as unavailable once it leaves the pending list without tools", () => {
			vi.useFakeTimers();
			let pending: PendingNamespace[] = [{ name: "mcp__tickets" }];
			const { prepare, changes, checkPending } = setup({ getPendingNamespaces: () => pending });
			expect(prepare({ tools: [read], beforeRequest: true }).text).toContain("- mcp__tickets: (connecting)");
			// Still pending: nothing to say.
			checkPending(pending);
			vi.advanceTimersByTime(2000);
			expect(changes).toEqual([]);
			// The connection failed: no tools, and the list no longer names it.
			pending = [];
			checkPending(pending);
			vi.advanceTimersByTime(2000);
			expect(changes).toHaveLength(1);
			expect(changes[0].unavailable).toEqual(["mcp__tickets"]);
			// Said once.
			checkPending(pending);
			vi.advanceTimersByTime(2000);
			expect(changes).toHaveLength(1);
		});

		it("is announced as connected without tools when the host says it connected", () => {
			vi.useFakeTimers();
			let pending: PendingNamespace[] = [{ name: "mcp__tickets" }, { name: "mcp__bad" }];
			const { prepare, changes, checkPending } = setup({
				getPendingNamespaces: () => pending,
				isConnected: (name) => name === "mcp__tickets",
			});
			prepare({ tools: [read], beforeRequest: true });
			pending = [];
			checkPending(pending);
			vi.advanceTimersByTime(2000);
			expect(changes).toHaveLength(1);
			expect(changes[0].empty).toEqual(["mcp__tickets"]);
			expect(changes[0].unavailable).toEqual(["mcp__bad"]);
		});

		it("matches a server whose name has a character that is not an identifier", async () => {
			vi.useFakeTimers();
			const { createCodemodeExtension } = await import("../src/extensions/codemode/index.ts");
			const handlers = new Map<string, ((...args: any[]) => void)[]>();
			const events = new Map<string, ((data: unknown) => void)[]>();
			const sent: any[] = [];
			let definition: any;
			const pi: any = {
				on: (name: string, handler: (...args: any[]) => void) =>
					handlers.set(name, [...(handlers.get(name) ?? []), handler]),
				events: {
					on: (name: string, handler: (data: unknown) => void) =>
						events.set(name, [...(events.get(name) ?? []), handler]),
				},
				registerMessageRenderer: () => {},
				registerTool: (value: unknown) => {
					definition = value;
				},
				getAllTools: () => [],
				getSettings: () => ({}),
				appendEntry: () => {},
				sendMessage: (message: unknown) => sent.push(message),
			};
			createCodemodeExtension({ mode: "on" })(pi);
			const emit = (name: string, data: unknown) => {
				for (const handler of events.get(name) ?? []) handler(data);
			};
			handlers.get("session_start")?.[0]({}, { sessionManager: { getSessionId: () => "s1", getBranch: () => [] } });
			emit("mcp:pending-namespaces", [{ name: "mcp__my.server" }]);
			definition.prepareLoadout(loadout({ tools: [read], beforeRequest: true }));
			// Connected without tools: the host names it as the server is called, not as a codemode identifier.
			emit("mcp:connected-namespaces", ["mcp__my.server"]);
			emit("mcp:pending-namespaces", []);
			vi.advanceTimersByTime(2000);
			expect(sent).toHaveLength(1);
			expect(sent[0].content).toContain("Connected, no tools: mcp__my_server");
			expect(sent[0].content).not.toContain("Not available");
		});

		it("looks only at the session it serves now", () => {
			vi.useFakeTimers();
			let pending: PendingNamespace[] = [{ name: "mcp__tickets" }];
			const { prepare, changes, checkPending, setSession } = setup({ getPendingNamespaces: () => pending });
			prepare({ tools: [read], beforeRequest: true });
			// Another session takes over; the first one's `(connecting)` names are not announced into it.
			pending = [];
			setSession("s2");
			prepare({ tools: [read], beforeRequest: true });
			checkPending(pending);
			vi.advanceTimersByTime(2000);
			expect(changes).toEqual([]);
		});

		it("ends the watch on cancel: no check runs and a waiting timer does not fire", () => {
			vi.useFakeTimers();
			let pending: PendingNamespace[] = [{ name: "mcp__tickets" }];
			const { prepare, changes, checkPending, cancelPending } = setup({ getPendingNamespaces: () => pending });
			prepare({ tools: [read], beforeRequest: true });
			pending = [];
			checkPending(pending);
			expect(vi.getTimerCount()).toBe(1);
			cancelPending();
			expect(vi.getTimerCount()).toBe(0);
			vi.advanceTimersByTime(2000);
			expect(changes).toEqual([]);
			checkPending(pending);
			expect(vi.getTimerCount()).toBe(0);
		});

		it("is not unavailable when its tools registered meanwhile", () => {
			vi.useFakeTimers();
			let pending: PendingNamespace[] = [{ name: "mcp__tickets" }];
			const { prepare, changes, checkPending } = setup({ getPendingNamespaces: () => pending });
			prepare({ tools: [read], beforeRequest: true });
			pending = [];
			checkPending(pending);
			prepare({ tools: [read, tickets], namespaces: ticketsNamespace });
			vi.advanceTimersByTime(2000);
			expect(changes.flatMap((change) => change.unavailable)).toEqual([]);
			expect(changes[0].added.map((entry) => entry.name)).toEqual(["mcp__tickets"]);
		});
	});
});

describe("namespace line without a description", () => {
	it("lists the first three tool names by name, not by registration order", () => {
		const names = ["mcp__inv__zeta", "mcp__inv__alpha", "mcp__inv__mid", "mcp__inv__beta"];
		const namespace = new Map(names.map((name) => [name, { name: "mcp__inv" }] as const));
		const forward = buildIndexEntries(
			names.map((name) => tool(name, "x")),
			(name) => namespace.get(name),
		);
		const backward = buildIndexEntries(
			[...names].reverse().map((name) => tool(name, "x")),
			(name) => namespace.get(name),
		);
		expect(forward[0].sentence).toBe("alpha, beta, mid, …");
		expect(backward[0].sentence).toBe(forward[0].sentence);
	});
});

describe("renderToolListLine", () => {
	function withParameters(name: string, description: string, parameters: AgentTool["parameters"]): AgentTool {
		return { ...tool(name, description), parameters };
	}

	it("shows empty parentheses for a tool without parameters", () => {
		expect(renderToolListLine(tool("inventory_list", "List items. More."))).toBe("- inventory_list(): List items");
	});

	it("shows parameter names and marks the optional ones", () => {
		const line = renderToolListLine(
			withParameters(
				"inventory_request_restock",
				"Order more of one item.",
				Type.Object({
					warehouse: Type.String(),
					sku: Type.String(),
					quantity: Type.Number(),
					note: Type.Optional(Type.String()),
				}),
			),
		);
		expect(line).toBe("- inventory_request_restock(warehouse, sku, quantity, note?): Order more of one item");
	});

	it("does not expand a nested object parameter", () => {
		const line = renderToolListLine(
			withParameters(
				"order_create",
				"Create an order.",
				Type.Object({
					customer: Type.Object({ id: Type.String(), email: Type.String() }),
					items: Type.Array(Type.String()),
				}),
			),
		);
		expect(line).toBe("- order_create(customer, items): Create an order");
	});

	it("cuts a long parameter list", () => {
		const properties = Object.fromEntries(Array.from({ length: 9 }, (_, index) => [`p${index}`, Type.String()]));
		const line = renderToolListLine(withParameters("wide", "Wide.", Type.Object(properties)));
		expect(line).toBe("- wide(p0, p1, p2, p3, p4, p5, …): Wide");
	});

	it("does not trust the schema shape", () => {
		const bad = (parameters: unknown) =>
			renderToolListLine(withParameters("odd", "Odd.", parameters as AgentTool["parameters"]));
		expect(bad({ type: "object", properties: { a: {} }, required: true })).toBe("- odd(a?): Odd");
		expect(bad({ type: "object", properties: { a: {}, b: {} }, required: "a" })).toBe("- odd(a?, b?): Odd");
		expect(bad({ type: "object", properties: [{}, {}] })).toBe("- odd(): Odd");
		expect(bad({ type: "object", properties: "x" })).toBe("- odd(): Odd");
		expect(bad(null)).toBe("- odd(): Odd");
		expect(bad("schema")).toBe("- odd(): Odd");
		expect(bad([])).toBe("- odd(): Odd");
	});

	it("quotes a parameter name that is not an identifier, so one tool stays on one line", () => {
		const line = renderToolListLine(
			withParameters(
				"odd",
				"Odd.",
				Type.Object({ "a,b": Type.String(), "c)": Type.String(), "d\ne": Type.String(), ok: Type.String() }),
			),
		);
		expect(line).toBe('- odd("a,b", "c)", "d\\ne", ok): Odd');
		expect(line).not.toContain("\n");
	});

	it("leaves out the colon when there is no description", () => {
		expect(renderToolListLine(tool("bare", ""))).toBe("- bare()");
	});
});
