// Who registers SendMessage and ListAgents (spec 01-xsession, "Tool ownership"): one owner each, in every case, and the
// session branch of the subagent extension's tool.
import { afterEach, describe, expect, it } from "vitest";
import type { DaemonClient } from "xpi-roost";
import type { ExtensionAPI } from "../../src/core/extensions/types.ts";
import subagentExtension from "../../src/extensions/subagent/index.ts";
import { SEND_MESSAGE_DESCRIPTION, sendMessageTool } from "../../src/extensions/subagent/send-message-tool.ts";
import { createXsessionExtension } from "../../src/extensions/xsession/index.ts";
import { slot } from "../../src/extensions/xsession/slot.ts";
import { SEND_ADDED } from "../../src/extensions/xsession/tools.ts";
import { createHarness, createTestUiContext, type Harness } from "./harness.ts";
import { FakeDaemon, resetSlot, until } from "./xsession-helpers.ts";

const harnesses: Harness[] = [];
const saved = { depth: process.env.XPI_SUBAGENT_DEPTH, team: process.env.XPI_TEAM_DIR };
afterEach(() => {
	for (const h of harnesses.splice(0)) h.cleanup();
	for (const [k, v] of [
		["XPI_SUBAGENT_DEPTH", saved.depth],
		["XPI_TEAM_DIR", saved.team],
	] as const) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
	delete process.env.XPI_TEAM_MEMBER;
	delete process.env.XPI_TEAM;
	resetSlot();
});

async function boot(factories: ((pi: ExtensionAPI) => void)[], settings: Record<string, unknown> = {}) {
	const harness = await createHarness({
		initialActiveToolNames: [],
		extensionFactories: factories,
		settings: settings as never,
	});
	harnesses.push(harness);
	await harness.session.bindExtensions({ uiContext: createTestUiContext(), mode: "tui" });
	const tools = harness.session.getAllTools();
	const named = (n: string) => tools.filter((t) => t.name === n);
	return { harness, tools, named };
}

const xs = () =>
	createXsessionExtension({
		foreground: { connect: async () => new FakeDaemon() as unknown as DaemonClient, socketExists: () => false },
		connectChild: async () => new FakeDaemon() as unknown as DaemonClient,
	});

describe("a main session with the subagent extension", () => {
	for (const order of ["xsession first", "subagent first"] as const) {
		it(`has one SendMessage, the subagent extension's with the session branch, and ListAgents (${order})`, async () => {
			const { named } = await boot(
				order === "xsession first" ? [xs(), subagentExtension] : [subagentExtension, xs()],
			);
			const send = named("SendMessage");
			expect(send).toHaveLength(1);
			expect(JSON.stringify(send[0]?.parameters)).toContain("notify_when_idle");
			expect(send[0]?.description).toContain(SEND_ADDED);
			expect(send[0]?.description).toContain("Send a message to a subagent this session started");
			expect(named("ListAgents")).toHaveLength(1);
		});
	}

	it("declares the result as a union discriminated by via", async () => {
		const tool = sendMessageTool({ execute: async () => ({}) } as never, false, true);
		const schema = JSON.stringify(tool.outputSchema);
		expect(schema).toContain("anyOf");
		expect(schema).toContain('"via"');
		expect(
			JSON.stringify(sendMessageTool({ execute: async () => ({}) } as never, false, false).outputSchema),
		).not.toContain('"via"');
	});

	it("with xsession off the tool is what it is today", async () => {
		const { named } = await boot([xs(), subagentExtension], { xsession: { enabled: false } });
		const send = named("SendMessage");
		expect(send).toHaveLength(1);
		expect(JSON.stringify(send[0]?.parameters)).not.toContain("notify_when_idle");
		expect(send[0]?.description).toBe(SEND_MESSAGE_DESCRIPTION);
		expect(named("ListAgents")).toHaveLength(0);
	});

	it("publishes its agents and resolver in the slot, and xsession its side", async () => {
		await boot([subagentExtension, xs()]);
		expect(slot().subagent?.agents("none")).toEqual([]);
		expect(slot().subagent?.resolves("none", "nobody")).toBe(false);
		expect(slot().xsession?.isOn()).toBe(true);
	});
});

describe("without the subagent extension (-builtin:subagent)", () => {
	it("xsession registers the sessions-only SendMessage, once", async () => {
		const { named } = await boot([xs()]);
		const send = named("SendMessage");
		expect(send).toHaveLength(1);
		expect(send[0]?.description).toContain("Send a message to another xpi session");
		expect(JSON.stringify(send[0]?.parameters)).toContain("notify_when_idle");
		expect(named("ListAgents")).toHaveLength(1);
	});
});

describe("a subagent child", () => {
	it("a non-teammate child gets xsession's sessions-only SendMessage (no idle notices) and ListAgents, registered once", async () => {
		process.env.XPI_SUBAGENT_DEPTH = "1";
		const { named } = await boot([subagentExtension, xs()]);
		const send = named("SendMessage");
		expect(send).toHaveLength(1);
		expect(JSON.stringify(send[0]?.parameters)).not.toContain("notify_when_idle");
		expect(named("ListAgents")).toHaveLength(1);
	});

	it("a teammate keeps the team-only SendMessage and xsession adds nothing", async () => {
		process.env.XPI_SUBAGENT_DEPTH = "1";
		process.env.XPI_TEAM_DIR = "/tmp/none-team";
		process.env.XPI_TEAM_MEMBER = "me";
		const { named } = await boot([subagentExtension, xs()]);
		const send = named("SendMessage");
		expect(send).toHaveLength(1);
		expect(JSON.stringify(send[0]?.parameters)).toContain("shutdown_request");
		expect(JSON.stringify(send[0]?.parameters)).not.toContain("notify_when_idle");
		expect(named("ListAgents")).toHaveLength(0);
	});
});

describe("the session branch of SendMessage", () => {
	const ctx = { sessionManager: { getSessionId: () => "s-1" } } as never;
	const run = async (daemon: FakeDaemon, params: Record<string, unknown>) => {
		const { harness } = await boot([
			subagentExtension,
			createXsessionExtension({
				foreground: {
					connect: async () => daemon as unknown as DaemonClient,
					socketExists: () => true,
					socketPath: () => "/tmp/x.sock",
				},
			}),
		]);
		await until(() => daemon.of("xs-register").length > 0);
		const tool = sendMessageTool({ execute: async () => ({}) } as never, false, true);
		void harness;
		return tool.execute("c", params as never, undefined, undefined, ctx);
	};

	it("a name that is not a subagent goes to other sessions", async () => {
		const daemon = new FakeDaemon();
		const out = (await run(daemon, { to: "api", message: "hello" })) as {
			content: { text: string }[];
			isError: boolean;
		};
		expect(daemon.of("xs-send")[0]).toMatchObject({ to: "api", message: "hello", hops: 1 });
		expect(out.content[0]?.text).toContain("Queued m-0000aaaa for api");
		expect(out.isError).toBe(false);
	});

	it("an unknown name lists both sets in its error", async () => {
		const daemon = new FakeDaemon();
		daemon.handlers["xs-send"] = () => ({ status: "not_found" });
		daemon.handlers["xs-list"] = () => ({
			self: {
				address: "roost:f0000001",
				name: "me",
				ref: "000001",
				type: "foreground",
				status: "idle",
				cwd: "/",
				summary: null,
				inbound: "accept",
			},
			sessions: [
				{
					address: "roost:3fa91c2e",
					name: "api",
					ref: "3fa91c",
					type: "background",
					status: "busy",
					cwd: "/",
					summary: null,
					inbound: "accept",
				},
			],
		});
		await expect(run(daemon, { to: "zzz", message: "x" })).rejects.toThrow(
			'no agent "zzz" in this session or among other sessions. Agents: none. Sessions: api.',
		);
	});

	it("notify_when_idle to a subagent or teammate is an error", async () => {
		const daemon = new FakeDaemon();
		const { harness } = await boot([
			subagentExtension,
			createXsessionExtension({
				foreground: { connect: async () => daemon as unknown as DaemonClient, socketExists: () => false },
			}),
		]);
		void harness;
		const tool = sendMessageTool({ execute: async () => ({}) } as never, false, true);
		// a subagent of the session: a record the registry resolves
		const { registry } = await import("../../src/extensions/subagent/registry.ts");
		const id = "a-test";
		(registry as unknown as { records: Map<string, unknown> }).records.set(id, {
			id,
			parentSessionId: "s-1",
			type: "x",
			name: "helper",
			status: "running",
			startedAt: 1,
		});
		try {
			const out = (await tool.execute(
				"c",
				{ to: "helper", message: "x", notify_when_idle: true } as never,
				undefined,
				undefined,
				ctx,
			)) as { isError: boolean; content: { text: string }[] };
			expect(out.isError).toBe(true);
			expect(out.content[0]?.text).toBe(
				"notify_when_idle is for other sessions; a subagent's end already reaches you.",
			);
		} finally {
			(registry as unknown as { records: Map<string, unknown> }).records.delete(id);
		}
	});
});

describe("a child's tool allowlist", () => {
	it("a definition whose tools do not name SendMessage or ListAgents leaves them out of --tools", async () => {
		const { resolveChild } = await import("../../src/extensions/subagent/resolve.ts");
		const { readConfig } = await import("../../src/extensions/subagent/config.ts");
		const def = { name: "reader", description: "d", prompt: "p", tools: ["Read", "Grep"] } as never;
		const spec = resolveChild(
			def,
			{ description: "x", prompt: "y" },
			readConfig({}),
			{ thinking: "low", cwd: process.cwd(), trusted: true, sessionId: "p" },
			{ mcpServers: [] },
		);
		const at = spec.args.indexOf("--tools");
		const list = spec.args[at + 1]?.split(",") ?? [];
		expect(at).toBeGreaterThan(-1);
		expect(list).not.toContain("SendMessage");
		expect(list).not.toContain("ListAgents");
	});
});
