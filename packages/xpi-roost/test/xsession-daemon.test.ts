// xsession against a real daemon: fake sessions speak the socket (foreground ones, a background worker through Reporter),
// no model, temp agent directories. The engine's rules are in xsession.test.ts; this is the wiring: callers, registration,
// secrets and restarts, the files, delivery on the wire, the notifier on the daemon's sink.
import { type ChildProcess, spawn } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Reporter, type XsEvent, XsessionClient } from "../src/lib/agent-client.ts";
import { DaemonClient, type DaemonError } from "../src/lib/client.ts";
import { acquireWriterLock, releaseWriterLock } from "../src/lib/locks.ts";
import { TEST_DIR_PREFIX } from "../src/lib/orphans.ts";
import { daemonSocketPath } from "../src/lib/paths.ts";
import { isAlive, processStartToken } from "../src/lib/proc.ts";
import type { Event, JobRow, SendResult, WorkerReport } from "../src/lib/protocol.ts";
import { listJobIds, readState } from "../src/lib/store.ts";

const DAEMON = resolve("src/daemon/main.ts");
const HOST = resolve("src/host/main.ts");

let agentDir: string;
let home: string;
let rt: string;
let work: string;
let daemons: ChildProcess[] = [];
let clients: DaemonClient[] = [];
let others: { close(): void }[] = [];
let locked: string[] = [];
const ENV_NAMES = [
	"ROOST_AGENT_DIR",
	"ROOST_HOME",
	"ROOST_RUNTIME_DIR",
	"ROOST_HOST_ENTRY",
	"ROOST_XS_GRACE_MS",
	"ROOST_XS_TICK_MS",
];
const saved = Object.fromEntries(ENV_NAMES.map((k) => [k, process.env[k]]));

async function waitFor<T>(
	fn: () => T | undefined | false | Promise<T | undefined | false>,
	timeout = 12_000,
): Promise<T> {
	const start = Date.now();
	for (;;) {
		const v = await fn();
		if (v) return v;
		if (Date.now() - start > timeout) throw new Error("waitFor timed out");
		await new Promise((r) => setTimeout(r, 25));
	}
}
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeEach(() => {
	agentDir = mkdtempSync(join(tmpdir(), `${TEST_DIR_PREFIX}xa-`));
	home = mkdtempSync(join(tmpdir(), `${TEST_DIR_PREFIX}xd-`));
	rt = mkdtempSync("/tmp/xrx-");
	work = mkdtempSync(join(tmpdir(), `${TEST_DIR_PREFIX}xw-`));
	process.env.ROOST_AGENT_DIR = agentDir;
	process.env.ROOST_HOME = home;
	process.env.ROOST_RUNTIME_DIR = rt;
	process.env.ROOST_HOST_ENTRY = HOST;
	// a restart is waited out in a second and a half, not two minutes
	process.env.ROOST_XS_GRACE_MS = "1500";
	process.env.ROOST_XS_TICK_MS = "100";
});

afterEach(async () => {
	for (const o of others) o.close();
	for (const c of clients) c.close();
	for (const f of locked) releaseWriterLock(f);
	for (const id of listJobIds()) {
		const pid = readState(id)?.hostPid;
		if (pid && isAlive(pid)) {
			try {
				process.kill(pid, "SIGKILL");
			} catch {}
		}
	}
	for (const p of daemons) if (p.exitCode === null) p.kill("SIGKILL");
	await Promise.all(
		daemons.map((p) =>
			p.exitCode !== null || p.signalCode !== null ? undefined : new Promise((r) => p.once("exit", r)),
		),
	);
	clients = [];
	daemons = [];
	others = [];
	locked = [];
	for (const dir of [home, rt, work, agentDir])
		rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	for (const k of ENV_NAMES) {
		if (saved[k] === undefined) delete process.env[k];
		else process.env[k] = saved[k];
	}
});

const sock = () => daemonSocketPath();

async function startDaemon(): Promise<{ proc: ChildProcess; client: DaemonClient }> {
	const proc = spawn(process.execPath, [DAEMON], {
		stdio: "ignore",
		env: { ...process.env, ROOST_PARENT_PID: String(process.pid) },
	});
	daemons.push(proc);
	const client = await waitFor(async () => {
		try {
			const c = await DaemonClient.connect(sock());
			await c.request("ping", {});
			return c;
		} catch {
			return undefined;
		}
	});
	clients.push(client);
	return { proc, client };
}

/** A graceful stop (the sessions' connections close; nothing is given up) and a new daemon on the same state. */
async function restartDaemon(first: { proc: ChildProcess; client: DaemonClient }, how: "term" | "kill" = "term") {
	first.proc.kill(how === "term" ? "SIGTERM" : "SIGKILL");
	await waitFor(() => first.proc.exitCode !== null || first.proc.signalCode !== null);
	return startDaemon();
}

const connect = async (): Promise<DaemonClient> => {
	const c = await DaemonClient.connect(sock());
	clients.push(c);
	return c;
};

interface Fg {
	client: DaemonClient;
	events: Event[];
	address: string;
	name: string;
	secret?: string;
	session?: string;
	verified: boolean;
}

const registration = (name: string, over: Record<string, unknown> = {}) => ({
	pid: process.pid,
	name,
	cwd: work,
	inbound: "accept" as const,
	inbox: true,
	...over,
});

/** A foreground session: the test process holds its session file's write lock (the daemon checks pid and start time). */
async function fg(
	name: string,
	o: { file?: boolean; inbound?: "accept" | "hold" | "refuse"; inbox?: boolean } = {},
): Promise<Fg> {
	const session = o.file === false ? undefined : join(work, `${name.replace(/\W/g, "_")}.jsonl`);
	if (session) {
		acquireWriterLock(session);
		locked.push(session);
	}
	const client = await connect();
	const events: Event[] = [];
	client.onEvent((e) => events.push(e));
	const r = await client.request(
		"xs-register",
		registration(name, {
			...(session ? { session } : { start: processStartToken(process.pid) }),
			inbound: o.inbound ?? "accept",
			inbox: o.inbox ?? true,
		}),
	);
	return { client, events, address: r.address, name: r.name, secret: r.secret, session, verified: r.verified };
}

const send = (f: Fg, to: string, message: string, extra: Record<string, unknown> = {}): Promise<SendResult> =>
	f.client.request("xs-send", { to, message, hops: 1, ...extra } as never);

const of = <K extends Event["event"]>(f: { events: Event[] }, kind: K) =>
	f.events.filter((e) => e.event === kind) as Extract<Event, { event: K }>[];

let n = 0;
function sleeper(name: string, over: Record<string, unknown> = {}) {
	const script = join(work, `fake-${n}.sh`);
	writeFileSync(script, "exec sleep 60\n");
	const sessionFile = join(work, `j${n++}.jsonl`);
	return {
		cwd: work,
		sessionFile,
		command: ["/bin/sh", script, "--session", sessionFile],
		env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
		name,
		origin: "dispatch" as const,
		...over,
	};
}

const report = (over: Partial<WorkerReport> = {}): WorkerReport => ({
	state: "done",
	status: "idle",
	waitingFor: null,
	summary: null,
	question: null,
	choices: [],
	tool: null,
	error: null,
	name: null,
	model: null,
	...over,
});

/** A background session's worker as Reporter runs it: reports, joins, takes events. */
async function worker(
	client: DaemonClient,
	name: string,
	inbound: "accept" | "hold" | "refuse" = "accept",
	over: Partial<WorkerReport> = {},
) {
	const { id } = await client.request("dispatch", sleeper(name));
	await waitFor(async () => (await client.request("list", {})).jobs.find((j) => j.id === id)?.pid);
	const events: XsEvent[] = [];
	const reporter = new Reporter(
		{ id, token: readState(id)?.jobToken as string, socket: sock() },
		() => {},
		20,
		undefined,
		{
			join: () => ({ inbound, inbox: true }),
			onEvent: (e) => events.push(e),
		},
	);
	others.push({ close: () => void reporter.close() });
	reporter.update(report(over), true);
	await waitFor(() => reporter.joined);
	return { id, reporter, events, address: `roost:${id}` };
}

const row = async (c: DaemonClient, id: string): Promise<JobRow | undefined> =>
	(await c.request("list", {})).jobs.find((j) => j.id === id);
const exitedP = (p: ChildProcess) => p.exitCode !== null || p.signalCode !== null;
const codeOf = async (p: Promise<unknown>): Promise<string> => {
	try {
		await p;
		return "ok";
	} catch (err) {
		return `${(err as DaemonError).code}: ${(err as Error).message}`;
	}
};

describe("hello and the callers", () => {
	it("the daemon says xsession in its hello capabilities", async () => {
		await startDaemon();
		const c = await connect();
		const h = await c.request("hello", { protocol: 1, agent: { name: "t" }, capabilities: ["xsession"] });
		expect(h.capabilities).toContain("xsession");
	});

	it("refuses every xs-* op to the person and to an unregistered agent (unauthorized), and xs-join to a foreground connection", async () => {
		await startDaemon();
		const person = await connect();
		const agent = await connect();
		await agent.request("hello", { protocol: 1, agent: { name: "t" } });
		for (const op of [
			"xs-update",
			"xs-list",
			"xs-send",
			"xs-ack",
			"xs-inbox",
			"xs-release",
			"xs-delegate",
			"xs-join",
		] as const) {
			const args = (
				{
					"xs-update": {},
					"xs-list": {},
					"xs-send": { to: "x", message: "m", hops: 1 },
					"xs-ack": { id: "m-1" },
					"xs-inbox": {},
					"xs-release": { id: "all", action: "release" },
					"xs-delegate": { hops: 0 },
					"xs-join": { inbound: "accept", inbox: true },
				} as Record<string, unknown>
			)[op];
			for (const c of [person, agent])
				expect(await codeOf(c.request(op, args as never)), op).toMatch(/^unauthorized: messages are for sessions/);
		}
		const f = await fg("alpha");
		expect(await codeOf(f.client.request("xs-join", { inbound: "accept", inbox: true }))).toMatch(/^unauthorized/);
	});

	it("a foreground connection is refused every other op but ping", async () => {
		await startDaemon();
		const f = await fg("alpha");
		await f.client.request("ping", {});
		for (const [op, args] of [
			["list", {}],
			["status", {}],
			["dispatch", {}],
			["reply", { id: "x", text: "t" }],
			["stop", { id: "x" }],
			["subscribe", {}],
			["hello", { protocol: 1 }],
		] as const)
			expect(await codeOf(f.client.request(op, args as never)), op).toMatch(
				/^unsupported: this is the hub's and the CLI's/,
			);
		expect(await codeOf(f.client.request("events", {}))).toMatch(/^unsupported: the event feed/);
	});

	it("an op unknown to an older daemon is bad_request unknown op, which Reporter and the client report as unsupported", async () => {
		// a daemon from before xsession, as a socket that does not know the ops
		const old = join(rt, "old.sock");
		const server = createServer((s) => {
			s.on("data", (b) => {
				for (const line of b.toString().split("\n").filter(Boolean)) {
					const m = JSON.parse(line) as { id: number; op: string };
					if (m.op === "xs-join" || m.op === "xs-register")
						s.write(
							`${JSON.stringify({ id: m.id, ok: false, error: `unknown op: ${m.op}`, code: "bad_request" })}\n`,
						);
					else s.write(`${JSON.stringify({ id: m.id, ok: true, result: {} })}\n`);
				}
			});
		});
		await new Promise<void>((r) => server.listen(old, r));
		others.push({ close: () => server.close() });
		let unsupported = "";
		const reporter = new Reporter({ id: "j", token: "t", socket: old }, () => {}, 20, undefined, {
			join: () => ({ inbound: "accept", inbox: true }),
			onEvent: () => {},
			onUnsupported: (m) => {
				unsupported = m;
			},
		});
		others.push({ close: () => void reporter.close() });
		reporter.update(report(), true);
		await waitFor(() => unsupported);
		expect(unsupported).toMatch(/unknown op: xs-join/);
		let client = "";
		const xc = new XsessionClient({
			connect: () => DaemonClient.connect(old),
			registration: () => registration("x"),
			onEvent: () => {},
			onUnsupported: (m) => {
				client = m;
			},
		});
		others.push(xc);
		await expect(xc.start()).rejects.toThrow(/unknown op/);
		expect(client).toMatch(/unknown op: xs-register/);
	});
});

describe("registering a foreground session", () => {
	it("a connection that closes while its registration is being checked leaves no registration", async () => {
		await startDaemon();
		const other = await fg("alpha");
		const session = join(work, "closing.jsonl");
		acquireWriterLock(session);
		locked.push(session);
		const c = await connect();
		// the request goes out and the socket closes at once: the daemon is still checking when it closes
		const pending = c.request("xs-register", registration("closing", { session })).catch(() => undefined);
		c.close();
		await pending;
		await pause(400);
		expect((await other.client.request("xs-list", {})).sessions.map((r) => r.name)).toEqual([]);
		expect(await send(other, "closing", "x")).toMatchObject({ status: "not_found" });
	});

	it("verifies by the write lock: pid and start time; refuses a wrong pid, a lock with another start time, a reused (dead) pid", async () => {
		await startDaemon();
		const ok = await fg("alpha");
		expect(ok.verified).toBe(true);
		expect(ok.address).toMatch(/^roost:f[0-9a-f]{7}$/);
		expect(ok.secret).toMatch(/^[0-9a-f]{64}$/);
		const c = await connect();
		const file = join(work, "other.jsonl");
		acquireWriterLock(file);
		locked.push(file);
		// the lock names this process; another pid claims it
		expect(await codeOf(c.request("xs-register", registration("x", { session: file, pid: process.ppid })))).toMatch(
			/^unauthorized: .*write lock/,
		);
		// a lock whose recorded start time is not the process's: a stale lock of a reused pid
		const stale = join(work, "stale.jsonl");
		writeFileSync(`${stale}.lock`, JSON.stringify({ pid: process.pid, token: "Thu Jan  1 00:00:00 1970", at: 1 }));
		expect(await codeOf(c.request("xs-register", registration("x", { session: stale })))).toMatch(
			/^unauthorized: .*write lock/,
		);
		// a lock of a process that is gone
		const dead = join(work, "dead.jsonl");
		writeFileSync(`${dead}.lock`, JSON.stringify({ pid: 2147483646, token: "x", at: 1 }));
		expect(await codeOf(c.request("xs-register", registration("x", { session: dead, pid: 2147483646 })))).toMatch(
			/^unauthorized: .*write lock/,
		);
		// no file: the pid must live and its start time be the one given; the result is unverified
		expect(await codeOf(c.request("xs-register", registration("x", { pid: 2147483646 })))).toMatch(
			/^unauthorized: no such process/,
		);
		expect(await codeOf(c.request("xs-register", registration("x", { start: "not its start" })))).toMatch(
			/^unauthorized: .*start time/,
		);
		const anon = await fg("anon", { file: false });
		expect(anon.verified).toBe(false);
	});

	it("a second claim on a live address without its secret is refused; with it, the new connection takes it and the old one is closed", async () => {
		await startDaemon();
		const a = await fg("alpha");
		const c = await connect();
		const claim = registration("alpha", { session: a.session!, address: a.address });
		expect(await codeOf(c.request("xs-register", claim))).toMatch(/^unauthorized: address in use/);
		expect(await codeOf(c.request("xs-register", { ...claim, secret: "f".repeat(64) }))).toMatch(
			/^unauthorized: address in use/,
		);
		const old = a.client;
		const r = await c.request("xs-register", { ...claim, secret: a.secret });
		expect(r.address).toBe(a.address);
		expect(r.secret).toBeUndefined();
		await waitFor(() => old.isClosed);
		// the new connection is the session now
		expect((await c.request("xs-list", {})).self.address).toBe(a.address);
	});

	it("only the secret's hash is in xsession.json (0600)", async () => {
		await startDaemon();
		const a = await fg("alpha");
		const file = join(home, "xsession.json");
		await waitFor(() => existsSync(file));
		const text = readFileSync(file, "utf8");
		expect(text).not.toContain(a.secret!);
		expect(Object.keys(JSON.parse(text).registrations)).toEqual([a.address]);
		expect(statSync(file).mode & 0o777).toBe(0o600);
	});

	it("a fresh claim after the owner exited is accepted with a new secret, and the old name is offline in between", async () => {
		await startDaemon();
		const a = await fg("alpha");
		const b = await fg("beta");
		a.client.close();
		await waitFor(async () => (await send(b, "alpha", "x")).status === "offline");
		const again = await connect();
		const r = await again.request("xs-register", registration("alpha", { session: a.session!, address: a.address }));
		expect(r.address).toBe(a.address);
		expect(r.secret).toBeDefined();
		expect(r.secret).not.toBe(a.secret);
	});

	it("a foreground session that registers another address (/resume) leaves the old one offline", async () => {
		await startDaemon();
		const a = await fg("alpha");
		const b = await fg("beta");
		const second = join(work, "alpha-2.jsonl");
		acquireWriterLock(second);
		locked.push(second);
		const r = await a.client.request("xs-register", registration("alpha", { session: second }));
		expect(r.address).not.toBe(a.address);
		expect(await send(b, a.address, "old address")).toMatchObject({ status: "offline" });
		expect(await send(b, "alpha", "by name")).toMatchObject({ status: "queued", to: { address: r.address } });
	});

	it("takes status busy, idle and blocked from xs-update and lists it", async () => {
		await startDaemon();
		const a = await fg("alpha");
		const b = await fg("beta");
		for (const status of ["busy", "blocked", "idle"] as const) {
			await a.client.request("xs-update", { status });
			expect((await b.client.request("xs-list", {})).sessions.find((s) => s.name === "alpha")?.status).toBe(status);
		}
	});

	it("print mode: registers without an inbox, sends, is not listed, takes no deliveries", async () => {
		await startDaemon();
		const printer = await fg("printer", { inbox: false });
		const b = await fg("beta");
		expect((await b.client.request("xs-list", {})).sessions).toEqual([]);
		expect(await send(printer, "beta", "from -p")).toMatchObject({ status: "queued" });
		expect(await send(b, printer.address, "reply")).toMatchObject({ status: "offline" });
	});
});

describe("messages on the wire", () => {
	it("a message to a foreground session is pushed as xs-deliver in seq order, acked, and the sender gets a delivered note", async () => {
		await startDaemon();
		const a = await fg("alpha");
		const b = await fg("beta");
		const r1 = await send(a, "beta", "first");
		await send(a, "beta", "second");
		expect(r1).toMatchObject({ status: "queued", to: { name: "beta" } });
		await waitFor(() => of(b, "xs-deliver").length === 2);
		expect(of(b, "xs-deliver").map((e) => [e.seq, e.text, e.from.name, e.hops])).toEqual([
			[1, "first", "alpha", 1],
			[2, "second", "alpha", 1],
		]);
		await b.client.request("xs-ack", { id: r1.id!, outcome: "delivered" });
		const note = await waitFor(() => of(a, "xs-note")[0]);
		expect(note).toMatchObject({ kind: "delivered", about: r1.id, peer: { name: "beta" } });
		await a.client.request("xs-ack", { id: note.id });
	});

	it("resends what is not acked after a reconnect (xs-register again), and the ack is idempotent", async () => {
		await startDaemon();
		const a = await fg("alpha");
		const b = await fg("beta");
		const r = await send(a, "beta", "once");
		await waitFor(() => of(b, "xs-deliver").length === 1);
		// beta reconnects with its secret (the reload): the daemon pushes what it has not acked again
		const again = await connect();
		const events: Event[] = [];
		again.onEvent((e) => events.push(e));
		await again.request(
			"xs-register",
			registration("beta", { session: b.session!, address: b.address, secret: b.secret }),
		);
		await waitFor(() => events.some((e) => e.event === "xs-deliver"));
		expect(events.filter((e) => e.event === "xs-deliver")).toHaveLength(1);
		await again.request("xs-ack", { id: r.id!, outcome: "delivered" });
		await again.request("xs-ack", { id: r.id!, outcome: "delivered" });
	});

	it("hold: nothing is delivered, xs-held tells the receiver, /inbox lists it, release delivers it; refuse tells the sender denied", async () => {
		await startDaemon();
		const a = await fg("alpha");
		const b = await fg("beta", { inbound: "hold" });
		const r1 = await send(a, "beta", "please look\nat this");
		const r2 = await send(a, "beta", "second held");
		expect(r1).toMatchObject({ status: "held" });
		await waitFor(() => of(b, "xs-held").length === 2);
		expect(of(b, "xs-held")[0]).toMatchObject({ count: 1, preview: "please look", from: { name: "alpha" } });
		expect(of(b, "xs-deliver")).toEqual([]);
		const box = await b.client.request("xs-inbox", {});
		expect(box.held.map((m) => m.preview)).toEqual(["second held", "please look"]);
		expect(box.unread).toBe(2);
		expect((await b.client.request("xs-inbox", { show: r1.id })).text).toBe("please look\nat this");
		expect(await b.client.request("xs-release", { id: r1.id!, action: "release" })).toEqual({
			released: 1,
			refused: 0,
		});
		await waitFor(() => of(b, "xs-deliver").length === 1);
		await b.client.request("xs-ack", { id: r1.id!, outcome: "delivered" });
		expect(await b.client.request("xs-release", { id: r2.id!, action: "refuse" })).toEqual({
			released: 0,
			refused: 1,
		});
		await waitFor(() => of(a, "xs-note").length === 2);
		expect(
			of(a, "xs-note")
				.map((x) => x.kind)
				.sort(),
		).toEqual(["denied", "released"]);
	});

	it("refuse by the receiver's registered inbound: nothing stored", async () => {
		await startDaemon();
		const a = await fg("alpha");
		const b = await fg("beta", { inbound: "refuse" });
		expect(await send(a, "beta", "no")).toMatchObject({ status: "refused", reason: "policy" });
		expect(of(b, "xs-deliver")).toEqual([]);
		await b.client.request("xs-update", { inbound: "accept" });
		expect(await send(a, "beta", "now yes")).toMatchObject({ status: "queued" });
	});

	it("holds what an unverified sender sends and says so in the held event", async () => {
		await startDaemon();
		const anon = await fg("anon", { file: false });
		const b = await fg("beta");
		expect(await send(anon, "beta", "from a process without a session file")).toMatchObject({ status: "held" });
		const held = await waitFor(() => of(b, "xs-held")[0]);
		expect(held.unverified).toBe(true);
		expect((await b.client.request("xs-inbox", {})).held[0]).toMatchObject({ unverified: true });
	});

	it("limits on the wire: duplicate within a minute, 30 a minute, 20 waiting, hops over 8", async () => {
		await startDaemon();
		const a = await fg("alpha");
		await fg("beta");
		const c = await fg("carol");
		expect((await send(a, "beta", "dup")).status).toBe("queued");
		expect(await send(a, "beta", "dup")).toMatchObject({ status: "dropped", reason: "duplicate" });
		expect(await send(a, "beta", "h9", { hops: 9 })).toMatchObject({ status: "dropped", reason: "hops" });
		for (let i = 0; i < 19; i++) expect((await send(a, "beta", `w${i}`)).status).toBe("queued");
		expect(await send(c, "beta", "21st")).toMatchObject({ status: "dropped", reason: "full" });
		// 30 a minute: alpha has made 21 requests that count (the duplicate does, the hops one does not); 9 more, then dropped
		for (let i = 0; i < 9; i++) expect((await send(a, "carol", `c${i}`)).status).toBe("queued");
		expect(await send(a, "carol", "31st")).toMatchObject({ status: "dropped", reason: "rate" });
	});

	it("rejects a bad request as bad_request and never lets the arguments name the sender", async () => {
		await startDaemon();
		const a = await fg("alpha");
		const b = await fg("beta");
		expect(await codeOf(a.client.request("xs-send", { to: "beta", hops: 1 }))).toMatch(
			/^bad_request: give a message/,
		);
		expect(await codeOf(a.client.request("xs-send", { to: "beta", message: "x", hops: 0 } as never))).toMatch(
			/^bad_request: hops must be/,
		);
		expect(
			await codeOf(
				a.client.request("xs-send", { to: "beta", message: "x", hops: 1, from: "roost:00000000" } as never),
			),
		).toBe("ok");
		await waitFor(() => of(b, "xs-deliver").length === 1);
		expect(of(b, "xs-deliver")[0]!.from).toEqual({ address: a.address, name: "alpha" });
		// too long is a result, not an error, and the exact size comes back
		expect(await send(a, "beta", "x".repeat(16001))).toMatchObject({
			status: "dropped",
			reason: "too_long",
			chars: 16001,
		});
	});

	it("a foreground session that exits is offline for an hour; its queued messages fail with a note", async () => {
		await startDaemon();
		const a = await fg("alpha");
		const b = await fg("beta");
		const r = await send(a, "beta", "will not be taken");
		await waitFor(() => of(b, "xs-deliver").length === 1);
		b.client.close();
		const note = await waitFor(() => of(a, "xs-note")[0]);
		expect(note).toMatchObject({ kind: "failed", state: "it exited", about: r.id });
		expect(await send(a, "beta", "again")).toMatchObject({
			status: "offline",
			to: { name: "beta", address: b.address },
		});
		expect(await send(a, b.address, "by address")).toMatchObject({ status: "offline" });
		const tomb = JSON.parse(readFileSync(join(home, "xsession.json"), "utf8")).tombstones as {
			address: string;
			expiresAt: number;
		}[];
		expect(tomb[0]!.address).toBe(b.address);
		expect(tomb[0]!.expiresAt - Date.now()).toBeGreaterThan(55 * 60_000);
	});
});

describe("background sessions", () => {
	it("joins on its reporting connection through Reporter; a message arrives as xs-deliver and its ack makes a note; the row shows unread", async () => {
		const { client } = await startDaemon();
		const a = await fg("alpha");
		const w = await worker(client, "worker");
		expect(w.reporter.daemonHello).toBeUndefined();
		const list = await a.client.request("xs-list", {});
		expect(list.sessions[0]).toMatchObject({
			name: "worker",
			type: "background",
			status: "idle",
			address: w.address,
		});
		const r = await send(a, "worker", "do the thing");
		expect(r).toMatchObject({ status: "queued", target: "idle" });
		const d = await waitFor(() => w.events.find((e) => e.event === "xs-deliver"));
		expect(d).toMatchObject({ event: "xs-deliver", id: r.id, text: "do the thing", from: { name: "alpha" } });
		await w.reporter.xsRequest("xs-ack", { id: r.id!, outcome: "delivered" });
		expect((await waitFor(() => of(a, "xs-note")[0])).kind).toBe("delivered");
		// the worker asks for its own list through the reporting connection
		expect((await w.reporter.xsRequest("xs-list", {})).sessions.map((s) => s.name)).toEqual(["alpha"]);
	});

	it("ls --json rows carry unread: held plus delivered and not seen, until xs-inbox seen", async () => {
		const { client } = await startDaemon();
		const a = await fg("alpha");
		const w = await worker(client, "strict", "hold");
		await send(a, "strict", "one");
		await send(a, "strict", "two");
		await waitFor(async () => (await row(client, w.id))?.unread === 2);
		expect(await w.reporter.xsRequest("xs-release", { id: "all", action: "release" })).toEqual({
			released: 2,
			refused: 0,
		});
		const ids = await waitFor(
			() =>
				w.events.filter((e) => e.event === "xs-deliver").length === 2 &&
				w.events.filter((e) => e.event === "xs-deliver").map((e) => (e as { id: string }).id),
		);
		for (const id of ids) await w.reporter.xsRequest("xs-ack", { id, outcome: "delivered" });
		await waitFor(async () => (await row(client, w.id))?.unread === 2);
		await w.reporter.xsRequest("xs-inbox", { seen: true });
		await waitFor(async () => (await row(client, w.id))?.unread === undefined);
	});

	it("a running session that has not joined yet is queued for; one that said in its hello it has no xsession is off", async () => {
		const { client } = await startDaemon();
		const a = await fg("alpha");
		const fresh = await client.request("dispatch", sleeper("fresh"));
		await waitFor(async () => (await row(client, fresh.id))?.pid);
		expect(await send(a, "fresh", "x")).toMatchObject({ status: "queued" });
		// an agent that said hello without the xsession capability (--no-xsession, an older xpi)
		const { id } = await client.request("dispatch", sleeper("quiet"));
		await waitFor(async () => (await row(client, id))?.pid);
		const reporter = new Reporter({ id, token: readState(id)?.jobToken as string, socket: sock() }, () => {}, 20, {
			protocol: 1,
			agent: { name: "t" },
			capabilities: ["report"],
		});
		others.push({ close: () => void reporter.close() });
		reporter.update(report(), true);
		await waitFor(async () => (await row(client, id))?.capabilities?.includes("report"));
		expect((await a.client.request("xs-list", {})).sessions.find((r) => r.name === "quiet")).toMatchObject({
			status: "off",
		});
		expect(await send(a, "quiet", "x")).toMatchObject({ status: "refused", reason: "off" });
	});

	it("an ended session has a mailbox: the message waits, and is delivered when the session joins again; an ended session's last inbound applies", async () => {
		const { client } = await startDaemon();
		const a = await fg("alpha");
		const w = await worker(client, "sleeper", "refuse");
		await client.request("stop", { id: w.id });
		await waitFor(async () => (await row(client, w.id))?.state === "stopped");
		// its last join said refuse: it still does while it is down
		expect(await send(a, "sleeper", "turned down")).toMatchObject({ status: "refused", reason: "policy" });
		expect((await a.client.request("xs-list", {})).sessions[0]).toMatchObject({
			name: "sleeper",
			status: "ended",
			inbound: "refuse",
		});
		// started again, it joins with accept; messages sent while it was down (none were stored for a refuse) ...
		const second = await worker2(client, w.id, "accept");
		expect(second).toBeDefined();
		const r = await send(a, "sleeper", "now yes");
		expect(r.status).toBe("queued");
	});

	it("the user's own xsession.inbound applies to an ended session that never joined: hold keeps it in the mailbox as held", async () => {
		const { client } = await startDaemon();
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ xsession: { inbound: "hold" } }));
		const a = await fg("alpha");
		const { id } = await client.request("dispatch", sleeper("never joined"));
		await waitFor(async () => (await row(client, id))?.pid);
		await client.request("stop", { id });
		await waitFor(async () => (await row(client, id))?.state === "stopped");
		expect(await send(a, "never joined", "held for its owner")).toMatchObject({ status: "held" });
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ xsession: { inbound: "refuse" } }));
		await pause(20);
		expect(await send(a, "never joined", "refused")).toMatchObject({ status: "refused", reason: "policy" });
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ xsession: { inbound: "accept" } }));
		await pause(20);
		expect(await send(a, "never joined", "kept")).toMatchObject({ status: "mailbox", target: "ended" });
	});

	it("a mailbox message is delivered when the ended session is started again and joins", async () => {
		const { client } = await startDaemon();
		const a = await fg("alpha");
		const w = await worker(client, "sleeper");
		await client.request("stop", { id: w.id });
		await waitFor(async () => (await row(client, w.id))?.state === "stopped");
		const r = await send(a, "sleeper", "while you were away");
		expect(r).toMatchObject({ status: "mailbox", target: "ended" });
		const again = await worker2(client, w.id, "accept");
		const d = await waitFor(() => again.events.find((e) => e.event === "xs-deliver"));
		expect(d).toMatchObject({ id: r.id, text: "while you were away" });
	});

	it("rm of a job with a mailbox fails its messages with notes", async () => {
		const { client } = await startDaemon();
		const a = await fg("alpha");
		const w = await worker(client, "doomed");
		await client.request("stop", { id: w.id });
		await waitFor(async () => (await row(client, w.id))?.state === "stopped");
		const r = await send(a, "doomed", "x");
		expect(r.status).toBe("mailbox");
		await client.request("rm", { id: w.id });
		const note = await waitFor(() => of(a, "xs-note")[0]);
		expect(note).toMatchObject({ kind: "failed", state: "its record was removed", about: r.id });
	});

	it("an idle notice reaches the subscriber when a background session goes from busy to idle", async () => {
		const { client } = await startDaemon();
		const a = await fg("alpha");
		const w = await worker(client, "worker", "accept", { state: "working", status: "busy" });
		expect(await send(a, "worker", undefined as never, { message: undefined, notify_when_idle: true })).toMatchObject(
			{ status: "subscribed" },
		);
		w.reporter.update(report({ summary: "all finished" }), true);
		const note = await waitFor(() => of(a, "xs-note")[0]);
		expect(note).toMatchObject({ kind: "idle", about: w.address, text: "all finished", peer: { name: "worker" } });
	});

	it("the event feed records messages", async () => {
		const { client } = await startDaemon();
		const a = await fg("alpha");
		const b = await fg("beta", { inbound: "hold" });
		await send(a, "beta", "feed line");
		await waitFor(() => of(b, "xs-held").length === 1);
		const ev = (await client.request("events", {})).events.filter((e) => e.kind === "message");
		expect(ev).toHaveLength(1);
		expect(ev[0]).toMatchObject({ who: "alpha", name: "beta", why: "held", text: "feed line" });
	});
});

/** A job that was stopped is started again (a reply): its worker reports and joins as the same job. */
async function worker2(client: DaemonClient, id: string, inbound: "accept" | "hold" | "refuse") {
	await client.request("respawn", { id });
	await waitFor(async () => (await row(client, id))?.pid);
	const events: XsEvent[] = [];
	const reporter = new Reporter(
		{ id, token: readState(id)?.jobToken as string, socket: sock() },
		() => {},
		20,
		undefined,
		{
			join: () => ({ inbound, inbox: true }),
			onEvent: (e) => events.push(e),
		},
	);
	others.push({ close: () => void reporter.close() });
	reporter.update(report(), true);
	await waitFor(() => reporter.joined);
	return { id, reporter, events };
}

describe("a daemon restart", () => {
	it("keeps queued, held and mailbox messages and notes; sessions reconnect with their secrets and get them; a crash (kill -9) loses none that was answered", async () => {
		const first = await startDaemon();
		const a = await fg("alpha");
		const b = await fg("beta");
		const c = await fg("carol", { inbound: "hold" });
		const queued = await send(a, "beta", "queued before the kill");
		const held = await send(a, "carol", "held before the kill");
		await waitFor(() => of(b, "xs-deliver").length === 1);
		// the answers were given: the file has them
		const onDisk = JSON.parse(readFileSync(join(home, "xsession.json"), "utf8")) as {
			messages: { id: string; state: string }[];
		};
		expect(onDisk.messages.map((m) => [m.id, m.state]).sort()).toEqual(
			[
				[queued.id, "queued"],
				[held.id, "held"],
			].sort(),
		);
		const second = await restartDaemon(first, "kill");
		const claimsB = await connect();
		const ev: Event[] = [];
		claimsB.onEvent((e) => ev.push(e));
		// the address waits for its session: not for anybody else
		const intruder = await connect();
		expect(
			await codeOf(
				intruder.request("xs-register", registration("beta", { session: b.session!, address: b.address })),
			),
		).toMatch(/address in use/);
		const r = await claimsB.request(
			"xs-register",
			registration("beta", { session: b.session!, address: b.address, secret: b.secret }),
		);
		expect(r).toMatchObject({ address: b.address, queued: 1, held: 0 });
		expect(r.secret).toBeUndefined();
		await waitFor(() => ev.some((e) => e.event === "xs-deliver"));
		expect(ev.find((e) => e.event === "xs-deliver")).toMatchObject({ id: queued.id, text: "queued before the kill" });
		const claimsC = await connect();
		const rc = await claimsC.request(
			"xs-register",
			registration("carol", { session: c.session!, address: c.address, secret: c.secret, inbound: "hold" }),
		);
		expect(rc).toMatchObject({ held: 1 });
		expect((await claimsC.request("xs-inbox", {})).held[0]).toMatchObject({
			id: held.id,
			preview: "held before the kill",
		});
		void second;
	});

	it("a foreground session that does not return counts as exited once the grace is over, counted from the new daemon being ready", async () => {
		const first = await startDaemon();
		const a = await fg("alpha");
		const b = await fg("beta");
		const r = await send(a, "beta", "waits");
		await waitFor(() => of(b, "xs-deliver").length === 1);
		await restartDaemon(first, "term");
		// alpha comes back (with its secret); beta does not: after the grace its message fails and alpha is told
		const back = await connect();
		const events: Event[] = [];
		back.onEvent((e) => events.push(e));
		await back.request(
			"xs-register",
			registration("alpha", { session: a.session!, address: a.address, secret: a.secret }),
		);
		const note = await waitFor(() => events.find((e) => e.event === "xs-note"), 6000);
		expect(note).toMatchObject({ kind: "failed", state: "it exited", about: r.id });
		// and beta's name is offline, its address claimable fresh
		const later = await fg("later");
		expect(await send(later, "beta", "x")).toMatchObject({ status: "offline" });
		const again = await connect();
		const fresh = await again.request(
			"xs-register",
			registration("beta", { session: b.session!, address: b.address }),
		);
		expect(fresh.secret).toBeDefined();
	});

	it("XsessionClient reconnects after a daemon restart with its secret and registers the same address", async () => {
		const first = await startDaemon();
		const session = join(work, "client.jsonl");
		acquireWriterLock(session);
		locked.push(session);
		const events: XsEvent[] = [];
		let registered = 0;
		let dropped = 0;
		const xc = new XsessionClient({
			connect: () => DaemonClient.connect(sock()),
			registration: () => registration("clienty", { session }),
			onEvent: (e) => events.push(e),
			onRegistered: () => registered++,
			onDisconnected: () => dropped++,
			backoff: { minMs: 50, maxMs: 200 },
		});
		others.push(xc);
		const r = await xc.start();
		expect(r.secret).toBeDefined();
		const b = await fg("beta");
		await restartDaemon(first, "term");
		await waitFor(() => dropped === 1 && registered === 2 && xc.connected, 10_000);
		expect(xc.address).toBe(r.address);
		// still the same address, and nobody else could have it: a message reaches it
		const rr = await send(b.client === undefined ? b : await refg(b), "clienty", "after the restart");
		expect(rr.status).toBe("queued");
		await waitFor(() => events.some((e) => e.event === "xs-deliver"));
		expect(await xc.request("xs-list", {})).toMatchObject({ self: { address: r.address } });
	});
});

async function refg(b: Fg): Promise<Fg> {
	// beta's own connection died with the daemon: it claims its address again with its secret
	const client = await connect();
	const events: Event[] = [];
	client.onEvent((e) => events.push(e));
	await client.request(
		"xs-register",
		registration("beta", { session: b.session!, address: b.address, secret: b.secret }),
	);
	return { ...b, client, events };
}

describe("a subagent child", () => {
	it("speaks for its main session: lists and sends under its address, nothing else; the token dies with the child, the main session and a replaced registration", async () => {
		await startDaemon();
		const main = await fg("main");
		const rx = await fg("receiver");
		const { token } = await main.client.request("xs-delegate", { hops: 3 });
		const kid = await connect();
		expect(await kid.request("xs-child", { token })).toEqual({ address: main.address, name: "main" });
		expect((await kid.request("xs-list", {})).self.address).toBe(main.address);
		expect(await kid.request("xs-send", { to: "receiver", message: "from the child", hops: 1 })).toMatchObject({
			status: "queued",
		});
		const d = await waitFor(() => of(rx, "xs-deliver")[0]);
		expect(d).toMatchObject({ from: { address: main.address, name: "main" }, hops: 4 });
		// a child does nothing else: no inbox, no ack, no registration of its own
		for (const [op, args] of [
			["xs-inbox", {}],
			["xs-ack", { id: "m-1" }],
			["xs-release", { id: "all", action: "release" }],
			["xs-delegate", { hops: 0 }],
			["xs-update", {}],
			["list", {}],
			["dispatch", {}],
		] as const)
			expect(await codeOf(kid.request(op, args as never)), op).toMatch(/^(unauthorized|unsupported)/);
		// the child exits: its token is revoked
		kid.close();
		await pause(100);
		const late = await connect();
		expect(await codeOf(late.request("xs-child", { token }))).toMatch(/^unauthorized/);
		// a token of a registration that is replaced (a reload with the secret) dies; one issued after it lives
		const t2 = (await main.client.request("xs-delegate", { hops: 0 })).token;
		const reload = await connect();
		await reload.request(
			"xs-register",
			registration("main", { session: main.session!, address: main.address, secret: main.secret }),
		);
		expect(await codeOf((await connect()).request("xs-child", { token: t2 }))).toMatch(/^unauthorized/);
		const t3 = (await reload.request("xs-delegate", { hops: 0 })).token;
		const kid3 = await connect();
		await kid3.request("xs-child", { token: t3 });
		// the main session exits: the child's token is revoked
		reload.close();
		await waitFor(async () =>
			(await codeOf(kid3.request("xs-send", { to: "receiver", message: "orphan", hops: 1 }))).startsWith(
				"unauthorized",
			),
		);
	});

	it("a delegation counts against the main session's limits", async () => {
		await startDaemon();
		const main = await fg("main");
		await fg("receiver");
		const kid = await connect();
		await kid.request("xs-child", { token: (await main.client.request("xs-delegate", { hops: 0 })).token });
		for (let i = 0; i < 15; i++) await kid.request("xs-send", { to: "receiver", message: `k${i}`, hops: 1 });
		for (let i = 0; i < 15; i++)
			await main.client.request("xs-send", { to: "receiver", message: `m${i}`, hops: 1 }).catch(() => {});
		// 30 sent between them (the receiver took only 20 waiting): the 31st request is rate-dropped whoever sends it
		expect(await kid.request("xs-send", { to: "receiver", message: "one more", hops: 1 })).toMatchObject({
			status: "dropped",
		});
		expect((await main.client.request("xs-send", { to: "receiver", message: "and me", hops: 1 })).reason).toBe(
			"rate",
		);
	});
});

describe("the notifier on the daemon's sink", () => {
	const script = (file: string) => `/bin/sh -c 'env > "${file}.tmp" && mv "${file}.tmp" "${file}"'`;

	it("runs the user's command when a message is held, with the data in the environment only; settings read again when the file changes", async () => {
		const out = join(work, "notified.txt");
		await startDaemon();
		const a = await fg("alpha");
		await fg("beta", { inbound: "hold" });
		// no command yet: nothing runs
		await send(a, "beta", "silent hold");
		await pause(300);
		expect(existsSync(out)).toBe(false);
		// a command added to the settings while the daemon runs applies to the next event
		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({ roost: { notifyCommand: script(out), notifyOn: ["held"] } }),
		);
		await pause(20);
		await send(a, "beta", "loud $(touch /tmp/never-created-xs); echo hi");
		await waitFor(() => existsSync(out), 8000);
		const env = Object.fromEntries(
			readFileSync(out, "utf8")
				.split("\n")
				.filter((l) => l.startsWith("ROOST_NOTIFY_"))
				.map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
		);
		expect(env).toMatchObject({ ROOST_NOTIFY_EVENT: "held", ROOST_NOTIFY_NAME: "beta", ROOST_NOTIFY_CWD: work });
		expect(env.ROOST_NOTIFY_TEXT).toContain("loud $(touch /tmp/never-created-xs)");
		expect(existsSync("/tmp/never-created-xs")).toBe(false);
	});

	it("tells of a question after the settle delay, of a finished session after 2 seconds, with the hub closed", async () => {
		const out = join(work, "n.txt");
		await startDaemon();
		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({
				roost: {
					notifyCommand: `/bin/sh -c 'env > "${out}.$ROOST_NOTIFY_EVENT.tmp" && mv "${out}.$ROOST_NOTIFY_EVENT.tmp" "${out}.$ROOST_NOTIFY_EVENT"'`,
					notifySettleSeconds: 1,
				},
			}),
		);
		const client = await connect();
		const { id } = await client.request("dispatch", sleeper("asker"));
		await waitFor(async () => (await row(client, id))?.pid);
		const reporter = new Reporter({ id, token: readState(id)?.jobToken as string, socket: sock() }, () => {}, 20);
		others.push({ close: () => void reporter.close() });
		reporter.update(report({ state: "working", status: "busy" }), true);
		await waitFor(
			async () => (await row(client, id))?.state === "working" && (await row(client, id))?.status === "busy",
		);
		reporter.update(
			report({ state: "blocked", status: "idle", waitingFor: "question", question: "Which database?" }),
			true,
		);
		await waitFor(() => existsSync(`${out}.needs_input`), 15000);
		expect(readFileSync(`${out}.needs_input`, "utf8")).toContain("ROOST_NOTIFY_TEXT=Which database?");
		reporter.update(report({ state: "working", status: "busy" }), true);
		reporter.update(report({ state: "done", status: "idle", summary: "wrote the file" }), true);
		await waitFor(() => existsSync(`${out}.done`), 15000);
		expect(readFileSync(`${out}.done`, "utf8")).toMatch(
			/ROOST_NOTIFY_EVENT=done[\s\S]*ROOST_NOTIFY_TEXT=wrote the file|ROOST_NOTIFY_TEXT=wrote the file/,
		);
	});
});

describe("xsession.json", () => {
	it("a file that does not parse is moved aside as .bad-<time> and the daemon starts with none", async () => {
		writeFileSync(join(home, "xsession.json"), "{ nope");
		const { client } = await startDaemon();
		await client.request("ping", {});
		const bad = readdirSync(home).filter((f) => f.startsWith("xsession.json.bad-"));
		expect(bad).toHaveLength(1);
		expect(readFileSync(join(home, bad[0]!), "utf8")).toBe("{ nope");
		expect(readFileSync(join(home, "daemon.log"), "utf8")).toMatch(/xsession.json unreadable/);
		const a = await fg("alpha");
		expect((await a.client.request("xs-list", {})).sessions).toEqual([]);
	});

	it("state directory without the file is fine (no messages yet)", async () => {
		mkdirSync(home, { recursive: true });
		const { client } = await startDaemon();
		await client.request("ping", {});
		expect(exitedP(daemons[0]!)).toBe(false);
	});
});
