// builtin:xsession against a real roost daemon (temp agent directory, no model): one real session (the faux provider)
// and one raw client speaking the socket as the other session. The session side's wiring: registration and its
// verification by the session file's write lock, push delivery both ways, the inbound policy, release, receipts, idle notices.
import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DaemonClient, type DaemonEvent, daemonSocketPath } from "xpi-roost";
import { acquireWriterLock, releaseWriterLock } from "xpi-roost/session";
import type { ExtensionAPI } from "../../src/core/extensions/types.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { createXsessionExtension } from "../../src/extensions/xsession/index.ts";
import { slot } from "../../src/extensions/xsession/slot.ts";
import { createHarness, createTestUiContext, type Harness } from "./harness.ts";
import { hooks, recorder, resetSlot, type Seen, until } from "./xsession-helpers.ts";

const ROOST = resolve("../xpi-roost/src");
const ENV = [
	"ROOST_AGENT_DIR",
	"ROOST_HOME",
	"ROOST_RUNTIME_DIR",
	"ROOST_HOST_ENTRY",
	"ROOST_XS_GRACE_MS",
	"ROOST_XS_TICK_MS",
];
const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));

let agentDir: string;
let home: string;
let rt: string;
let work: string;
let daemon: ChildProcess | undefined;
const clients: DaemonClient[] = [];
const locked: string[] = [];
let harness: Harness | undefined;

beforeEach(() => {
	agentDir = mkdtempSync(join(tmpdir(), "xroost-xsa-"));
	home = mkdtempSync(join(tmpdir(), "xroost-xsh-"));
	rt = mkdtempSync("/tmp/xrx-");
	work = mkdtempSync(join(tmpdir(), "xroost-xsw-"));
	process.env.ROOST_AGENT_DIR = agentDir;
	process.env.ROOST_HOME = home;
	process.env.ROOST_RUNTIME_DIR = rt;
	process.env.ROOST_HOST_ENTRY = join(ROOST, "host/main.ts");
	process.env.ROOST_XS_GRACE_MS = "1500";
	process.env.ROOST_XS_TICK_MS = "100";
});

afterEach(async () => {
	hooks.onTool = undefined;
	harness?.cleanup();
	harness = undefined;
	resetSlot();
	for (const c of clients.splice(0)) c.close();
	for (const f of locked.splice(0)) releaseWriterLock(f);
	if (daemon && daemon.exitCode === null) {
		daemon.kill("SIGKILL");
		await new Promise((r) => daemon?.once("exit", r));
	}
	daemon = undefined;
	for (const d of [home, rt, work, agentDir])
		rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	for (const k of ENV) {
		if (saved[k] === undefined) delete process.env[k];
		else process.env[k] = saved[k];
	}
});

async function startDaemon(): Promise<void> {
	daemon = spawn(process.execPath, [join(ROOST, "daemon/main.ts")], {
		stdio: "ignore",
		env: { ...process.env, ROOST_PARENT_PID: String(process.pid) },
	});
	const start = Date.now();
	for (;;) {
		try {
			const c = await DaemonClient.connect(daemonSocketPath());
			await c.request("ping", {});
			clients.push(c);
			return;
		} catch {
			if (Date.now() - start > 12_000) throw new Error("the daemon did not start");
			await new Promise((r) => setTimeout(r, 50));
		}
	}
}

interface Raw {
	client: DaemonClient;
	events: DaemonEvent[];
	address: string;
}

/** The other session: a raw client registered as a foreground session (this process holds its file's lock). */
async function bob(name = "bob"): Promise<Raw> {
	const file = join(work, `${name}.jsonl`);
	acquireWriterLock(file);
	locked.push(file);
	const client = await DaemonClient.connect(daemonSocketPath());
	clients.push(client);
	const events: DaemonEvent[] = [];
	client.onEvent((e) => events.push(e));
	const r = await client.request("xs-register", {
		session: file,
		pid: process.pid,
		name,
		cwd: work,
		inbound: "accept",
		inbox: true,
	});
	return { client, events, address: r.address };
}

const of = <K extends DaemonEvent["event"]>(r: Raw, kind: K) =>
	r.events.filter((e) => e.event === kind) as Extract<DaemonEvent, { event: K }>[];

async function alpha(settings: Record<string, unknown> = {}, o: { preLock?: boolean } = {}) {
	const sessionDir = join(work, "sessions");
	mkdirSync(sessionDir, { recursive: true });
	const sm = SessionManager.create(work, sessionDir);
	sm.appendSessionInfo("alpha");
	const file = sm.getSessionFile() as string;
	// the roost extension takes this lock in its own session_start, after xsession's: the tests that leave it out
	// check that xsession does not depend on that order
	if (o.preLock !== false) {
		acquireWriterLock(file);
		locked.push(file);
	}
	const notices: string[] = [];
	harness = await createHarness({
		initialActiveToolNames: ["wait_tool"],
		sessionManager: sm,
		settings: settings as never,
		extensionFactories: [
			(pi: ExtensionAPI) =>
				pi.registerTool({
					name: "wait_tool",
					label: "wait",
					description: "hook",
					parameters: Type.Object({}),
					exposure: "direct",
					effect: "read",
					execute: async () => {
						await hooks.onTool?.();
						return { content: [{ type: "text", text: "tool done" }], details: {} };
					},
				}),
			createXsessionExtension({
				foreground: {
					connect: () => DaemonClient.connect(daemonSocketPath()),
					socketPath: () => daemonSocketPath(),
				},
			}),
		],
	});
	await harness.session.bindExtensions({
		uiContext: createTestUiContext({ notify: (m) => notices.push(m) }),
		mode: "tui",
	});
	await until(() => slot().fg?.registered === true, 8000);
	return { harness, notices, address: slot().fg?.address as string, sm };
}

const textOf = (json: string | undefined): string => {
	const c = (JSON.parse(json as string) as { content: string | { text?: string }[] }).content;
	return typeof c === "string" ? c : c.map((p) => p.text ?? "").join("\n");
};

describe("builtin:xsession on a real daemon", () => {
	it("a fresh session registers verified at session_start with no input and no lock taken by anything else; /new registers the new address", async () => {
		await startDaemon();
		const a = await alpha({}, { preLock: false });
		const b = await bob();
		expect((await b.client.request("xs-list", {})).sessions.map((x) => x.name)).toContain("alpha");
		const first = a.address;
		// /new: a new session file, then session_start("new"): the same connection registers the new address
		a.sm.newSession();
		locked.push(a.sm.getSessionFile() as string);
		await (
			a.harness.session as unknown as { _extensionRunner: { emit(e: unknown): Promise<void> } }
		)._extensionRunner.emit({
			type: "session_start",
			reason: "new",
		});
		await until(() => slot().fg?.address !== undefined && slot().fg?.address !== first);
		const list = await b.client.request("xs-list", {});
		// the new file has no name of its own: the row carries the project's; the old address is not listed
		const addresses = list.sessions.map((x) => x.address);
		expect(addresses).toContain(slot().fg?.address);
		expect(addresses).not.toContain(first);
	});

	it("registers verified (the session file's lock), is listed to the other session, and gets a message to an idle turn; the sender hears delivered", async () => {
		await startDaemon();
		const a = await alpha();
		const b = await bob();
		const list = await b.client.request("xs-list", {});
		expect(list.sessions.map((s) => s.name)).toContain("alpha");
		const seen: Seen[] = [];
		a.harness.setResponses([recorder(seen)]);
		const sent = await b.client.request("xs-send", { to: "alpha", message: "hello from bob", hops: 1 });
		expect(sent).toMatchObject({ status: "queued", target: "idle" });
		await until(() => seen.length === 1);
		expect(seen[0]?.roles.at(-1)).toBe("custom:xsession-message");
		expect(textOf(seen[0]?.messages.at(-1))).toContain(
			`<xsession-message from="${b.address}" name="bob" hops="1">\nhello from bob\n`,
		);
		// acked on message_end: the sender is told it entered the context
		await until(() => of(b, "xs-note").some((n) => n.kind === "delivered"));
		await b.client.request("xs-ack", { id: of(b, "xs-note")[0]!.id });
	});

	it("a message sent between tool calls is taken after the tool result", async () => {
		await startDaemon();
		const a = await alpha();
		const b = await bob();
		const seen: Seen[] = [];
		hooks.onTool = async () => {
			await b.client.request("xs-send", { to: "alpha", message: "while you work", hops: 1 });
			await until(() => a.harness.session.agent.state.isStreaming);
			await new Promise((r) => setTimeout(r, 100));
		};
		const { fauxAssistantMessage, fauxToolCall } = await import("xpi-ai");
		a.harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait_tool", {}), { stopReason: "toolUse" }),
			recorder(seen),
		]);
		await a.harness.session.prompt("go");
		expect(seen[0]?.roles.slice(-3)).toEqual(["assistant", "toolResult", "custom:xsession-message"]);
		expect(textOf(seen[0]?.messages.at(-1)).split("\n")[0]).toBe(
			"Another xpi session sent a message while you were working:",
		);
	});

	it("inbound hold: the owner sees a line, nothing is in the request until /inbox release, and the sender hears released", async () => {
		await startDaemon();
		const a = await alpha({ xsession: { inbound: "hold" } });
		const b = await bob();
		const sent = await b.client.request("xs-send", { to: "alpha", message: "please look", hops: 1 });
		expect(sent.status).toBe("held");
		await until(() => a.notices.some((n) => n.startsWith("held message from bob")));
		const seen: Seen[] = [];
		a.harness.setResponses([recorder(seen), recorder(seen)]);
		await a.harness.session.prompt("anything");
		expect(seen[0]?.messages.join("")).not.toContain("please look");
		await a.harness.session.prompt("/inbox release all");
		await until(() => seen.length === 2);
		expect(seen[1]?.messages.join("")).toContain("please look");
		await until(() => of(b, "xs-note").some((n) => n.kind === "released"));
	});

	it("inbound refuse: the sender is told refused at once", async () => {
		await startDaemon();
		await alpha({ xsession: { inbound: "refuse" } });
		const b = await bob();
		const r = await b.client.request("xs-send", { to: "alpha", message: "x", hops: 1 });
		expect(r).toMatchObject({ status: "refused", reason: "policy" });
	});

	it("a message from the session reaches the other, whose ack brings a receipt that joins the next run and starts none; an idle notice is pushed", async () => {
		await startDaemon();
		const a = await alpha();
		const b = await bob();
		const out = await slot().xsession!.send({ to: "bob", message: "report back" });
		expect(out.content[0]?.text).toContain("Queued");
		const d = await until(() => of(b, "xs-deliver")[0]).then(() => of(b, "xs-deliver")[0]!);
		expect(d.from.address).toBe(a.address);
		expect(d.hops).toBe(1);
		await b.client.request("xs-ack", { id: d.id, outcome: "delivered" });
		await until(() => a.notices.includes("✉ bob: delivered"));
		const seen: Seen[] = [];
		a.harness.setResponses([recorder(seen)]);
		await new Promise((r) => setTimeout(r, 100));
		expect(seen).toHaveLength(0);
		await a.harness.session.prompt("next");
		expect(seen[0]?.roles.slice(-2)).toEqual(["user", "custom:xsession-notice"]);
		// an idle notice: subscribe to bob, who goes busy and idle
		await slot().xsession!.send({ to: "bob", notify_when_idle: true });
		await b.client.request("xs-update", { status: "busy" });
		a.harness.setResponses([recorder(seen)]);
		await b.client.request("xs-update", { status: "idle" });
		await until(() => seen.length === 2);
		expect(textOf(seen[1]?.messages.at(-1))).toContain('<xsession-notice kind="idle"');
	});
});
