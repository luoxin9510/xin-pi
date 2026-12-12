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
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DaemonClient, type DaemonError } from "../src/lib/client.ts";
import { FrameDecoder, FrameType, parseJsonPayload } from "../src/lib/framing.ts";
import { connectHost, hostControl } from "../src/lib/hostclient.ts";
import { TEST_DIR_PREFIX } from "../src/lib/orphans.ts";
import { daemonSocketPath, jobDir } from "../src/lib/paths.ts";
import { isAlive, processStartToken } from "../src/lib/proc.ts";
import type { Event, JobRow } from "../src/lib/protocol.ts";
import { listJobIds, readJob, readState, updateState } from "../src/lib/store.ts";

const DAEMON = resolve("src/daemon/main.ts");
const HOST = resolve("src/host/main.ts");

let agentDir: string;
let home: string;
let rt: string;
let work: string;
let daemons: ChildProcess[] = [];
let clients: DaemonClient[] = [];
let extra: ChildProcess[] = [];
/** Every ROOST_ variable a test here sets: restored after each. */
const ENV_NAMES = [
	"ROOST_AGENT_DIR",
	"ROOST_HOME",
	"ROOST_RUNTIME_DIR",
	"ROOST_HOST_ENTRY",
	"ROOST_REAP_MINUTES",
	"ROOST_RESUME_DELAYS_MS",
	"ROOST_LET_GO_EVERY_MS",
	"ROOST_WAKE_RETRY_MS",
	"ROOST_REAP_CHECK_MS",
	"ROOST_SHELL_KEEP_MS",
	"ROOST_CLEANUP_DAYS",
	"ROOST_CLEANUP_CHECK_MS",
	"ROOST_STOP_WAIT_MS",
	"ROOST_SCHEDULE_TICK_MS",
	"ROOST_TOOK_REPLY_MS",
];
const saved = Object.fromEntries(ENV_NAMES.map((k) => [k, process.env[k]]));

async function waitFor<T>(
	fn: () => T | undefined | false | Promise<T | undefined | false>,
	// Below the suite's 20 s testTimeout, so a slow wait fails here, with its own message, before the test times out.
	timeout = 15_000,
): Promise<T> {
	const start = Date.now();
	for (;;) {
		const v = await fn();
		if (v) return v;
		if (Date.now() - start > timeout) throw new Error("waitFor timed out");
		await new Promise((r) => setTimeout(r, 25));
	}
}

beforeEach(() => {
	// never the user's agent directory: its settings.json is this test's
	agentDir = mkdtempSync(join(tmpdir(), `${TEST_DIR_PREFIX}a-`));
	home = mkdtempSync(join(tmpdir(), `${TEST_DIR_PREFIX}d-`));
	rt = mkdtempSync("/tmp/xrt-");
	work = mkdtempSync(join(tmpdir(), `${TEST_DIR_PREFIX}w-`));
	process.env.ROOST_AGENT_DIR = agentDir;
	process.env.ROOST_HOME = home;
	process.env.ROOST_RUNTIME_DIR = rt;
	process.env.ROOST_HOST_ENTRY = HOST;
});

afterEach(() => {
	for (const c of clients) c.close();
	for (const id of listJobIds()) {
		const pid = readState(id)?.hostPid;
		if (pid && isAlive(pid)) {
			try {
				process.kill(pid, "SIGKILL");
			} catch {}
		}
	}
	for (const p of [...daemons, ...extra]) if (p.exitCode === null) p.kill("SIGKILL");
	clients = [];
	daemons = [];
	extra = [];
	workerConn = undefined;
	rmSync(home, { recursive: true, force: true });
	rmSync(rt, { recursive: true, force: true });
	rmSync(work, { recursive: true, force: true });
	rmSync(agentDir, { recursive: true, force: true });
	for (const k of ENV_NAMES) {
		if (saved[k] === undefined) delete process.env[k];
		else process.env[k] = saved[k];
	}
});

async function startDaemon(): Promise<{ proc: ChildProcess; client: DaemonClient }> {
	const proc = spawn(process.execPath, [DAEMON], {
		stdio: "ignore",
		env: { ...process.env, ROOST_PARENT_PID: String(process.pid) },
	});
	daemons.push(proc);
	const client = await waitFor(async () => {
		try {
			const c = await DaemonClient.connect();
			await c.request("ping", {});
			return c;
		} catch {
			return undefined;
		}
	});
	clients.push(client);
	return { proc, client };
}

let seq = 0;
function args(script: string, over: Record<string, unknown> = {}) {
	return {
		cwd: work,
		sessionFile: join(work, `s${seq++}.jsonl`),
		command: ["/bin/sh", "-c", script],
		env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
		name: "job",
		origin: "dispatch" as const,
		...over,
	};
}

/**
 * M49: a worker's connection, one per test (a new one after a restart of the daemon): a
 * connection that reported is a session's and may not use the hub's ops.
 */
let workerConn: DaemonClient | undefined;
async function asWorker(): Promise<DaemonClient> {
	if (workerConn) return workerConn;
	const c = await DaemonClient.connect();
	clients.push(c);
	c.onClose(() => {
		if (workerConn === c) workerConn = undefined;
	});
	workerConn = c;
	return c;
}

const find = async (c: DaemonClient, id: string): Promise<JobRow | undefined> =>
	(await c.request("list", {})).jobs.find((j) => j.id === id);

const exited = (p: ChildProcess) => p.exitCode !== null || p.signalCode !== null;

describe("daemon", () => {
	it("dispatches a job, lists it working, then done; events are pushed", async () => {
		const { client } = await startDaemon();
		const events: Event[] = [];
		await client.request("subscribe", {});
		client.onEvent((e) => events.push(e));
		const { id, name } = await client.request("dispatch", args("sleep 0.5; echo hi; sleep 1", { name: "first" }));
		expect(name).toBe("first");
		const row = await waitFor(async () => {
			const r = await find(client, id);
			return r?.pid ? r : undefined;
		});
		expect(row.state).toBe("working");
		expect(row.kind).toBe("pi");
		const done = await waitFor(async () => {
			const r = await find(client, id);
			return r?.state === "done" ? r : undefined;
		});
		expect(done.endedAt).toBeTypeOf("number");
		expect(done.pid).toBeNull();
		const states = events
			.filter((e) => e.event === "job" && e.job.id === id)
			.map((e) => (e as { job: JobRow }).job.state);
		expect(states[0]).toBe("working");
		expect(states.at(-1)).toBe("done");
	});

	it("stops a long job, then rm removes it and its directory", async () => {
		const { client } = await startDaemon();
		const events: Event[] = [];
		await client.request("subscribe", {});
		client.onEvent((e) => events.push(e));
		const { id } = await client.request("dispatch", args("sleep 30"));
		await waitFor(async () => (await find(client, id))?.pid);
		await client.request("stop", { id });
		const row = await waitFor(async () => {
			const r = await find(client, id);
			return r?.state === "stopped" ? r : undefined;
		});
		expect(row.endedAt).toBeTypeOf("number");
		await client.request("stop", { id });
		await client.request("rm", { id });
		expect(await find(client, id)).toBeUndefined();
		expect(existsSync(jobDir(id))).toBe(false);
		expect(events).toContainEqual({ event: "removed", id });
		await expect(client.request("stop", { id })).rejects.toMatchObject({ code: "not_found" });
	});

	it("rejects locked sessions and duplicate live sessionFiles", async () => {
		const { client } = await startDaemon();
		const holder = spawn("sleep", ["10"], { stdio: "ignore" });
		extra.push(holder);
		const token = await waitFor(() => processStartToken(holder.pid!));
		const sessionFile = join(work, "locked.jsonl");
		writeFileSync(`${sessionFile}.lock`, JSON.stringify({ pid: holder.pid, token, at: Date.now() }));
		const err = (await client.request("dispatch", args("sleep 1", { sessionFile })).catch((e) => e)) as DaemonError;
		expect(err.code).toBe("locked");
		expect(err.message).toContain(String(holder.pid));

		const shared = join(work, "shared.jsonl");
		await client.request("dispatch", args("sleep 30", { sessionFile: shared }));
		await expect(client.request("dispatch", args("sleep 30", { sessionFile: shared }))).rejects.toMatchObject({
			code: "locked",
		});
	});

	it("validates dispatch args", async () => {
		const { client } = await startDaemon();
		await expect(client.request("dispatch", args("true", { cwd: join(work, "nope") }))).rejects.toMatchObject({
			code: "bad_request",
		});
		await expect(client.request("dispatch", args("true", { command: [] }))).rejects.toMatchObject({
			code: "bad_request",
		});
		await expect(client.request("dispatch", args("true", { sessionFile: "rel.jsonl" }))).rejects.toMatchObject({
			code: "bad_request",
		});
	});

	it("de-duplicates names", async () => {
		const { client } = await startDaemon();
		const a = await client.request("dispatch", args("sleep 30", { name: "dup" }));
		const b = await client.request("dispatch", args("sleep 30", { name: "dup" }));
		const c = await client.request("dispatch", args("sleep 30", { name: "dup" }));
		expect([a.name, b.name, c.name]).toEqual(["dup", "dup (2)", "dup (3)"]);
	});

	it("resolves by prefix and name substring, reports ambiguity", async () => {
		const { client } = await startDaemon();
		const a = await client.request("dispatch", args("sleep 30", { name: "Alpha build" }));
		const b = await client.request("dispatch", args("sleep 30", { name: "alpha test" }));
		const c = await client.request("dispatch", args("sleep 30", { name: "gamma" }));
		expect((await client.request("resolve", { query: a.id.slice(0, 6) })).id).toBe(a.id);
		expect((await client.request("resolve", { query: a.id })).id).toBe(a.id);
		expect((await client.request("resolve", { query: "GAMM" })).id).toBe(c.id);
		const err = (await client.request("resolve", { query: "alpha" }).catch((e) => e)) as DaemonError;
		expect(err.code).toBe("ambiguous");
		expect(err.message).toContain(a.id);
		expect(err.message).toContain(b.id);
		await expect(client.request("resolve", { query: "zzzz" })).rejects.toMatchObject({ code: "not_found" });
	});

	it("keeps workers across a daemon restart (DM-6)", async () => {
		const first = await startDaemon();
		const { id } = await first.client.request("dispatch", args("sleep 30"));
		await waitFor(async () => (await find(first.client, id))?.pid);
		const hostPid = readState(id)!.hostPid!;
		await first.client.request("shutdown", { keepWorkers: true });
		await waitFor(() => exited(first.proc));
		expect(existsSync(daemonSocketPath())).toBe(false);
		expect(isAlive(hostPid)).toBe(true);

		const second = await startDaemon();
		const row = await find(second.client, id);
		expect(row?.state).toBe("working");
		expect(row?.pid).toBeTypeOf("number");
		await second.client.request("stop", { id });
		await waitFor(async () => (await find(second.client, id))?.state === "stopped");
	});

	it("finalizes jobs whose host died while the daemon was down (no resume: the session ends)", async () => {
		const first = await startDaemon();
		const { id } = await first.client.request("dispatch", args("sleep 30"));
		await waitFor(async () => (await find(first.client, id))?.pid);
		const hostPid = readState(id)!.hostPid!;
		await first.client.request("shutdown", { keepWorkers: true });
		await waitFor(() => exited(first.proc));
		process.kill(hostPid, "SIGKILL");
		const second = await startDaemon();
		const row = await find(second.client, id);
		// DM-7: recent progress: failed, to be started again by a reply; never by itself (no M38)
		expect(row?.state).toBe("failed");
		expect(readState(id)?.error).toMatch(/machine restart/);
		await new Promise((r) => setTimeout(r, 1500));
		expect((await find(second.client, id))?.pid).toBeNull();
		expect(readState(id)?.resumeAt).toBeUndefined();
	});

	it("DM-7: a run whose last progress is older than 48 h shows as stopped", async () => {
		const first = await startDaemon();
		const { id } = await first.client.request("dispatch", args("sleep 30"));
		await waitFor(async () => (await find(first.client, id))?.pid);
		const hostPid = readState(id)!.hostPid!;
		await first.client.request("shutdown", { keepWorkers: true });
		await waitFor(() => exited(first.proc));
		process.kill(hostPid, "SIGKILL");
		const old = Date.now() - 49 * 3600_000;
		const statePath = join(jobDir(id), "state.json");
		const st = JSON.parse(readFileSync(statePath, "utf8"));
		writeFileSync(statePath, JSON.stringify({ ...st, reportedAt: old, updatedAt: old }));
		const second = await startDaemon();
		expect((await find(second.client, id))?.state).toBe("stopped");
		expect(readState(id)?.error).toBe("ended while the background service was off");
	});

	it("M15: records of sessions ended long ago are removed; pinned and recent ones stay", async () => {
		process.env.ROOST_CLEANUP_DAYS = "1";
		process.env.ROOST_CLEANUP_CHECK_MS = "1";
		process.env.ROOST_REAP_CHECK_MS = "150";
		const { client } = await startDaemon();
		const ids: string[] = [];
		for (const name of ["old", "pinned", "recent"])
			ids.push((await client.request("dispatch", args("true", { name }))).id);
		await waitFor(async () => {
			const jobs = (await client.request("list", { all: true })).jobs;
			return ids.every((id) => jobs.find((j) => j.id === id)?.endedAt);
		});
		const old = Date.now() - 3 * 24 * 3600_000;
		for (const [i, id] of ids.entries()) {
			if (i === 2) continue;
			const statePath = join(jobDir(id), "state.json");
			const st = JSON.parse(readFileSync(statePath, "utf8"));
			writeFileSync(statePath, JSON.stringify({ ...st, endedAt: old, ...(i === 1 ? { pinned: true } : {}) }));
		}
		await waitFor(async () => !(await client.request("list", { all: true })).jobs.some((j) => j.id === ids[0]));
		const left = (await client.request("list", { all: true })).jobs.map((j) => j.id);
		expect(left).toContain(ids[1]);
		expect(left).toContain(ids[2]);
		expect(existsSync(jobDir(ids[0]!))).toBe(false);
	});

	it("shutdown without keepWorkers terminates hosts", async () => {
		const first = await startDaemon();
		const { id } = await first.client.request("dispatch", args("sleep 30"));
		await waitFor(async () => (await find(first.client, id))?.pid);
		const hostPid = readState(id)!.hostPid!;
		await first.client.request("shutdown", {});
		await waitFor(() => exited(first.proc));
		expect(isAlive(hostPid)).toBe(false);
		expect(readState(id)?.state).toBe("stopped");
	});

	it("shutdown without keepWorkers kills a host that does not stop, and its session, and logs it", async () => {
		process.env.ROOST_STOP_WAIT_MS = "300";
		const first = await startDaemon();
		const { id } = await first.client.request("dispatch", args("sleep 30"));
		const workerPid = await waitFor(async () => (await find(first.client, id))?.pid ?? undefined);
		const hostPid = readState(id)!.hostPid!;
		// a host that is up, then answers nothing and handles no signal but SIGKILL. The socket file shows at bind, and
		// the kernel accepts connections from listen on, both before the host installs its SIGTERM handler: stopped
		// then, a SIGTERM ends it and the daemon finds it gone instead of killing it. A control answer comes from the
		// host's event loop, so the handler is in.
		await waitFor(() =>
			hostControl(join(rt, `host-${id}.sock`), "status").then(
				() => true,
				() => false,
			),
		);
		process.kill(hostPid, "SIGSTOP");
		try {
			await first.client.request("shutdown", {});
			await waitFor(() => exited(first.proc), 15_000);
			expect(isAlive(hostPid)).toBe(false);
			await waitFor(() => !isAlive(workerPid), 5000);
			const log = readFileSync(join(home, "daemon.log"), "utf8");
			expect(log, log).toMatch(/host did not stop, killing/);
			expect(log).toContain(`"hostPid":${hostPid}`);
			// the session is killed by the daemon, not only by the hangup a dead host's PTY sends it
			expect(log).toContain(`"workerPid":${workerPid}`);
		} finally {
			try {
				process.kill(hostPid, "SIGCONT");
			} catch {}
		}
	}, 30_000);

	it("a second daemon exits 0 and leaves the first alone", async () => {
		const first = await startDaemon();
		const second = spawn(process.execPath, [DAEMON], {
			stdio: "ignore",
			env: { ...process.env, ROOST_PARENT_PID: String(process.pid) },
		});
		daemons.push(second);
		await waitFor(() => exited(second));
		expect(second.exitCode).toBe(0);
		expect(exited(first.proc)).toBe(false);
		const pong = await first.client.request("ping", {});
		expect(pong.pid).toBe(first.proc.pid);
		const st = await first.client.request("status", {});
		expect(st.pid).toBe(first.proc.pid);
		expect(st.ptyError).toBeNull();
	});

	it("survives garbage lines", async () => {
		const { proc, client } = await startDaemon();
		mkdirSync(rt, { recursive: true });
		const sock = createConnection(daemonSocketPath());
		const lines: string[] = [];
		sock.on("data", (d) => lines.push(...d.toString().split("\n").filter(Boolean)));
		await new Promise((r) => sock.once("connect", r));
		sock.write('{not json\n\n[1,2]\n{"id":7}\n{"id":8,"op":"nope"}\n');
		await waitFor(() => lines.length >= 2);
		sock.destroy();
		const msgs = lines.map((l) => JSON.parse(l));
		expect(msgs.map((m) => m.code)).toEqual(["bad_request", "bad_request"]);
		expect(exited(proc)).toBe(false);
		await client.request("ping", {});
	});
});

describe("worker reports", () => {
	const report = (over: Record<string, unknown> = {}) => ({
		state: "blocked" as const,
		status: "waiting" as const,
		waitingFor: "question" as const,
		summary: "double-ended or single-ended reset?",
		question: "double-ended or single-ended reset?",
		choices: ["double", "single"],
		tool: null,
		error: null,
		name: "reset question",
		model: "x/y",
		...over,
	});

	it("accepts a report with the job token and shows it in the row", async () => {
		const { client } = await startDaemon();
		const { id } = await client.request("dispatch", args("sleep 30"));
		await waitFor(async () => (await find(client, id))?.pid);
		const token = readState(id)?.jobToken as string;
		await expect((await asWorker()).request("report", { id, token: "nope", report: report() })).rejects.toMatchObject(
			{ code: "unauthorized" },
		);
		await (await asWorker()).request("report", { id, token, report: report() });
		const row = (await find(client, id))!;
		expect(row).toMatchObject({
			state: "blocked",
			status: "waiting",
			waitingFor: "question",
			summary: "double-ended or single-ended reset?",
			choices: ["double", "single"],
			name: "reset question",
			model: "x/y",
		});
		await expect(
			(await asWorker()).request("report", { id, token, report: report({ state: "bogus" }) }),
		).rejects.toMatchObject({
			code: "bad_request",
		});
	});

	it("M24: takes the session's usage, validates it, and keeps it when a report has none", async () => {
		const { client } = await startDaemon();
		const { id } = await client.request("dispatch", args("sleep 30"));
		await waitFor(async () => (await find(client, id))?.pid);
		const token = readState(id)?.jobToken as string;
		const usage = {
			input: 10,
			output: 20,
			cacheRead: 0,
			cacheWrite: 0,
			cost: 1.25,
			today: 0.5,
			day: 1,
			sub: false,
			models: { "a/b": { cost: 1.25, tokens: 30 } },
		};
		await (await asWorker()).request("report", { id, token, report: { ...report(), usage } });
		expect((await find(client, id))?.usage).toEqual(usage);
		await (await asWorker()).request("report", { id, token, report: report() });
		expect((await find(client, id))?.usage?.cost).toBe(1.25);
		await (await asWorker()).request("report", {
			id,
			token,
			report: { ...report(), usage: { cost: "x", models: [] } as never },
		});
		expect((await find(client, id))?.usage).toMatchObject({ cost: 0, sub: false });
	});

	it("M8: takes thinking and context use, validates them, and keeps them when a report has neither", async () => {
		const { client } = await startDaemon();
		const { id } = await client.request("dispatch", args("sleep 30"));
		await waitFor(async () => (await find(client, id))?.pid);
		const token = readState(id)?.jobToken as string;
		const context = { tokens: 86_000, window: 200_000, percent: 43 };
		await (await asWorker()).request("report", { id, token, report: report({ thinking: "high", context }) });
		expect(await find(client, id)).toMatchObject({ model: "x/y", thinking: "high", context });
		// a worker before 0.1.5 sends neither field: the last known values stay
		await (await asWorker()).request("report", { id, token, report: report() });
		expect(await find(client, id)).toMatchObject({ thinking: "high", context });
		// garbage is dropped, not stored
		await (await asWorker()).request("report", {
			id,
			token,
			report: report({ context: { tokens: "lots", window: -1 } }),
		});
		expect((await find(client, id))?.context).toBeNull();
		await (await asWorker()).request("report", {
			id,
			token,
			report: report({ context: { tokens: null, window: 200_000, percent: null } }),
		});
		expect((await find(client, id))?.context).toEqual({ tokens: null, window: 200_000, percent: null });
	});

	it("keeps the last reported state when the worker exits cleanly, clears live fields", async () => {
		const { client } = await startDaemon();
		const { id } = await client.request("dispatch", args("sleep 1.5"));
		await waitFor(async () => (await find(client, id))?.pid);
		const token = readState(id)?.jobToken as string;
		await (await asWorker()).request("report", { id, token, report: report() });
		const ended = await waitFor(async () => {
			const r = await find(client, id);
			return r?.endedAt ? r : undefined;
		});
		expect(ended.state).toBe("blocked");
		expect(ended.status).toBeNull();
		expect(ended.waitingFor).toBeNull();
		expect(ended.summary).toBe("double-ended or single-ended reset?");
	});

	it("a non-zero exit is failed even after a done report; stop wins over reports", async () => {
		const { client } = await startDaemon();
		const a = await client.request("dispatch", args("sleep 1; exit 3"));
		const b = await client.request("dispatch", args("sleep 30"));
		await waitFor(async () => (await find(client, a.id))?.pid && (await find(client, b.id))?.pid);
		const done = report({ state: "done", status: "idle", waitingFor: null, question: null, choices: [] });
		await (await asWorker()).request("report", {
			id: a.id,
			token: readState(a.id)?.jobToken as string,
			report: done,
		});
		const failed = await waitFor(async () => {
			const r = await find(client, a.id);
			return r?.endedAt ? r : undefined;
		});
		expect(failed.state).toBe("failed");
		expect(failed.error).toMatch(/code 3/);
		await client.request("stop", { id: b.id });
		await (await asWorker()).request("report", {
			id: b.id,
			token: readState(b.id)?.jobToken as string,
			report: done,
		});
		const stopped = await waitFor(async () => {
			const r = await find(client, b.id);
			return r?.endedAt ? r : undefined;
		});
		expect(stopped.state).toBe("stopped");
	});
});

describe("replies", () => {
	const working = {
		state: "working" as const,
		status: "busy" as const,
		waitingFor: null,
		summary: null,
		question: null,
		choices: [],
		tool: null,
		error: null,
		name: null,
		model: null,
	};

	it("pushes replies to the worker's connection, keeps them until acked; saves when not connected", async () => {
		const { client } = await startDaemon();
		const { id } = await client.request("dispatch", args("sleep 30"));
		await waitFor(async () => (await find(client, id))?.pid);
		const token = readState(id)?.jobToken as string;

		// no worker connection yet: saved for later (PK-5); commands are not saved
		expect(await client.request("reply", { id, text: "first" })).toEqual({ delivered: false, saved: true });
		expect(await client.request("reply", { id, text: "/name x" })).toEqual({ delivered: false, saved: false });
		await expect(client.request("reply", { id, text: "!ls" })).rejects.toMatchObject({ code: "unsupported" });

		const worker = await DaemonClient.connect();
		clients.push(worker);
		const got: { seq: number; text: string }[] = [];
		worker.onEvent((e) => {
			if (e.event === "deliver") got.push({ seq: e.seq, text: e.text });
		});
		await worker.request("report", { id, token, report: working });
		await waitFor(() => got.length === 1);
		expect(got[0]).toEqual({ seq: 1, text: "first" });

		expect(await client.request("reply", { id, text: "  second  " })).toEqual({ delivered: true, saved: false });
		await waitFor(() => got.length === 2);
		expect(got[1]).toEqual({ seq: 2, text: "second" });
		// unacked replies stay pending and are resent on the next worker connection
		expect((readState(id)?.pendingReplies as unknown[]).length).toBe(2);
		await expect(worker.request("ack", { id, token: "bad", seq: 1 })).rejects.toMatchObject({ code: "unauthorized" });
		await worker.request("ack", { id, token, seq: 1 });
		expect(readState(id)?.pendingReplies).toEqual([{ seq: 2, text: "second" }]);

		const again = await DaemonClient.connect();
		clients.push(again);
		const resent: number[] = [];
		again.onEvent((e) => {
			if (e.event === "deliver") resent.push(e.seq);
		});
		await again.request("report", { id, token, report: working });
		await waitFor(() => resent.length === 1);
		expect(resent).toEqual([2]);

		// M28: a steering reply keeps its mode, also when it is sent again
		const modes: (string | undefined)[] = [];
		again.onEvent((e) => {
			if (e.event === "deliver") modes.push(e.mode);
		});
		expect(await client.request("reply", { id, text: "use pnpm", mode: "steer" })).toEqual({
			delivered: true,
			saved: false,
		});
		await waitFor(() => modes.length === 1);
		expect(modes).toEqual(["steer"]);
		expect((readState(id)?.pendingReplies as { mode?: string }[]).at(-1)).toMatchObject({
			text: "use pnpm",
			mode: "steer",
		});
		await client.request("reply", { id, text: "plain", mode: "sideways" as never });
		await waitFor(() => modes.length === 2);
		expect(modes[1]).toBeUndefined();

		expect(await client.request("reply", { id, text: "/stop" })).toMatchObject({ stopped: true });
		const row = await waitFor(async () => {
			const r = await find(client, id);
			return r?.state === "stopped" ? r : undefined;
		});
		expect(row.endedAt).toBeTypeOf("number");
	});

	it("saves replies to an ended job", async () => {
		const { client } = await startDaemon();
		const { id } = await client.request("dispatch", args("sleep 0.2"));
		await waitFor(async () => (await find(client, id))?.endedAt);
		await waitFor(async () => (await find(client, id))?.endedAt);
		// flow 5.7: the reply is kept and the session starts again to receive it
		expect(await client.request("reply", { id, text: "continue" })).toEqual({
			delivered: false,
			saved: true,
			respawned: true,
		});
		expect(readState(id)?.pendingReplies).toEqual([{ seq: 1, text: "continue" }]);
		await waitFor(async () => (await find(client, id))?.endedAt);
		expect(await client.request("reply", { id, text: "/stop" })).toMatchObject({ stopped: false, delivered: false });
		await expect(client.request("reply", { id, text: "   " })).rejects.toMatchObject({ code: "bad_request" });
	});
});

describe("lifecycle", () => {
	const idle = {
		state: "done" as const,
		status: "idle" as const,
		waitingFor: null,
		summary: "all done",
		question: null,
		choices: [],
		tool: null,
		error: null,
		name: null,
		model: null,
	};

	it("M8: a respawn runs the model it last reported, or before any report the one it was dispatched with", async () => {
		const { client } = await startDaemon();
		const a = args("sleep 0.2", { sessionFile: join(work, "m8.jsonl"), model: "a/m", thinking: "low" });
		a.command = ["/bin/sh", "-c", "sleep 0.2", "--model", "a/m", "--thinking", "low", "--", "first"];
		writeFileSync(a.sessionFile, "{}\n");
		const { id } = await client.request("dispatch", a);
		await waitFor(async () => (await find(client, id))?.endedAt);
		await client.request("respawn", { id });
		expect(readState(id)?.command).toEqual(["/bin/sh", "-c", "sleep 0.2", "--model", "a/m", "--thinking", "low"]);
		await waitFor(async () => (await find(client, id))?.pid);
		const token = readState(id)?.jobToken as string;
		const report = {
			state: "working" as const,
			status: "busy" as const,
			waitingFor: null,
			summary: null,
			question: null,
			choices: [],
			tool: null,
			error: null,
			name: null,
			model: "b/n",
			thinking: "off",
		};
		await (await asWorker()).request("report", { id, token, report });
		await waitFor(async () => (await find(client, id))?.endedAt);
		await client.request("respawn", { id });
		expect(readState(id)?.command).toEqual(["/bin/sh", "-c", "sleep 0.2", "--model", "b/n", "--thinking", "off"]);
		await waitFor(async () => (await find(client, id))?.endedAt);
	});

	it("respawn starts an ended job again without its first prompt once the session exists", async () => {
		const { client } = await startDaemon();
		const a = args("sleep 0.2", { sessionFile: join(work, "written.jsonl") });
		a.command = ["/bin/sh", "-c", "sleep 0.2", "--", "first prompt"];
		writeFileSync(a.sessionFile, "{}\n");
		const { id } = await client.request("dispatch", a);
		await waitFor(async () => (await find(client, id))?.endedAt);
		expect(existsSync(join(jobDir(id), "exit.json"))).toBe(true);
		const { results } = await client.request("respawn", { id, prompt: "go on" });
		expect(results).toEqual([{ id, started: true }]);
		const row = await waitFor(async () => {
			const r = await find(client, id);
			return r?.pid ? r : undefined;
		});
		expect(row.state).toBe("working");
		expect(row.endedAt).toBeNull();
		expect(readState(id)?.command).toEqual(["/bin/sh", "-c", "sleep 0.2", "--", "go on"]);
		// already live: nothing to do unless asked to restart
		expect((await client.request("respawn", { id })).results).toEqual([{ id, started: false }]);
		await waitFor(async () => (await find(client, id))?.state === "done");
	});

	it("DM-5: a worker that keeps crashing mid-run is restarted 3 times, then left failed", async () => {
		process.env.ROOST_RESUME_DELAYS_MS = "50,50,50";
		const { client } = await startDaemon();
		const { id } = await client.request("dispatch", args("sleep 0.3; exit 3"));
		const row = await waitFor(async () => {
			const r = await find(client, id);
			return r?.state === "failed" && readState(id)?.crashRestarts === 3 ? r : undefined;
		}, 15000);
		expect(row.error).toMatch(/code 3.*not restarted again after 3 automatic restarts/);
		expect(readState(id)?.resumeAt).toBeUndefined();
	});

	it("DM-5: an automatic restart of a written session goes on with /continue, not a user message", async () => {
		process.env.ROOST_RESUME_DELAYS_MS = "50";
		const { client } = await startDaemon();
		const { id } = await client.request("dispatch", args("sleep 0.2; exit 3"));
		writeFileSync(readJob(id)!.sessionFile, `{"type":"custom","customType":"xpi.run","data":{"phase":"start"}}\n`);
		await waitFor(() => (Number(readState(id)?.crashRestarts ?? 0) >= 1 ? true : undefined), 10000);
		expect((readState(id)?.command as string[]).slice(-2)).toEqual(["--", "/continue"]);
	});

	it("DM-5: a session written before run markers is restarted in words: /continue would find nothing", async () => {
		process.env.ROOST_RESUME_DELAYS_MS = "50";
		const { client } = await startDaemon();
		const { id } = await client.request("dispatch", args("sleep 0.2; exit 3"));
		writeFileSync(readJob(id)!.sessionFile, "{}\n");
		await waitFor(() => (Number(readState(id)?.crashRestarts ?? 0) >= 1 ? true : undefined), 10000);
		expect((readState(id)?.command as string[]).slice(-2)).toEqual(["--", "Continue where you left off."]);
	});

	it("DM-4: reaps an idle unattached worker, keeps the row, and wakes it on reply", async () => {
		process.env.ROOST_REAP_MINUTES = "0.005"; // 300 ms
		process.env.ROOST_REAP_CHECK_MS = "100";
		const { client } = await startDaemon();
		const { id } = await client.request("dispatch", args("sleep 30"));
		await waitFor(async () => (await find(client, id))?.pid);
		const token = readState(id)?.jobToken as string;
		await (await asWorker()).request("report", { id, token, report: idle });
		const row = await waitFor(async () => {
			const r = await find(client, id);
			return r?.reaped ? r : undefined;
		});
		expect(row).toMatchObject({ state: "done", pid: null, summary: "all done" });
		expect(readState(id)?.stopRequested).not.toBe(true);
		expect(await client.request("reply", { id, text: "one more thing" })).toMatchObject({ respawned: true });
		const back = await waitFor(async () => {
			const r = await find(client, id);
			return r?.pid ? r : undefined;
		});
		expect(back.reaped).toBe(false);
	});

	it("does not reap a job with replies waiting; restarting a working job continues its turn", async () => {
		process.env.ROOST_REAP_MINUTES = "0.002";
		process.env.ROOST_REAP_CHECK_MS = "50";
		const { client } = await startDaemon();
		const a = args("sleep 30", { sessionFile: join(work, "w.jsonl") });
		writeFileSync(a.sessionFile, "{}\n");
		const { id } = await client.request("dispatch", a);
		await waitFor(async () => (await find(client, id))?.pid);
		// never connected as a worker: the reply stays pending
		expect(await client.request("reply", { id, text: "later" })).toMatchObject({ saved: true });
		await (await asWorker()).request("report", { id, token: readState(id)?.jobToken as string, report: idle });
		await new Promise((r) => setTimeout(r, 600));
		expect((await find(client, id))?.reaped).toBe(false);
		expect((await find(client, id))?.pid).toBeTruthy();

		const b = args("sleep 30", { sessionFile: join(work, "w2.jsonl") });
		writeFileSync(b.sessionFile, "{}\n");
		const busy = await client.request("dispatch", b);
		await waitFor(async () => (await find(client, busy.id))?.pid);
		await client.request("respawn", { id: busy.id, restart: true });
		expect(readState(busy.id)?.command).toEqual(["/bin/sh", "-c", "sleep 30", "--", "Continue where you left off."]);
		expect(readState(busy.id)?.restore).toBe(false);
	});

	it("never reaps a pinned or working job", async () => {
		process.env.ROOST_REAP_MINUTES = "0.002";
		process.env.ROOST_REAP_CHECK_MS = "50";
		const { client } = await startDaemon();
		const busy = await client.request("dispatch", args("sleep 30"));
		const pinned = await client.request("dispatch", args("sleep 30"));
		await waitFor(async () => (await find(client, busy.id))?.pid && (await find(client, pinned.id))?.pid);
		const statePath = join(jobDir(pinned.id), "state.json");
		writeFileSync(statePath, JSON.stringify({ ...JSON.parse(readFileSync(statePath, "utf8")), pinned: true }));
		await (await asWorker()).request("report", {
			id: pinned.id,
			token: readState(pinned.id)?.jobToken as string,
			report: idle,
		});
		await new Promise((r) => setTimeout(r, 800));
		expect((await find(client, busy.id))?.pid).toBeTruthy();
		expect((await find(client, pinned.id))?.pid).toBeTruthy();
	});

	it("respawn --all restarts running jobs and leaves ended ones (a reaped one loads the new code when woken)", async () => {
		const { client } = await startDaemon();
		const live = await client.request("dispatch", args("sleep 30"));
		const ended = await client.request("dispatch", args("true"));
		await waitFor(async () => (await find(client, live.id))?.pid && (await find(client, ended.id))?.endedAt);
		const before = readState(live.id)?.hostPid;
		const { results } = await client.request("respawn", { all: true });
		expect(results).toEqual([{ id: live.id, started: true }]);
		await waitFor(async () => {
			const r = await find(client, live.id);
			return r?.pid && readState(live.id)?.hostPid !== before;
		});
	});
});

describe("organise ops", () => {
	it("pin, rename and reorder are stored and listed", async () => {
		const { client } = await startDaemon();
		const a = await client.request("dispatch", args("sleep 30", { name: "alpha" }));
		const b = await client.request("dispatch", args("sleep 30", { name: "beta" }));
		expect(await client.request("pin", { id: a.id, pinned: true })).toEqual({ id: a.id, pinned: true });
		await client.request("rename", { id: b.id, name: "  gamma   ray " });
		await client.request("reorder", { ids: [b.id, a.id], key: "working" });
		const ra = await find(client, a.id);
		const rb = await find(client, b.id);
		expect(ra).toMatchObject({ pinned: true, order: 1, orderKey: "working" });
		expect(rb).toMatchObject({ name: "gamma ray", order: 0 });
		expect((await client.request("resolve", { query: "gamma" })).id).toBe(b.id);
		await expect(client.request("rename", { id: b.id, name: " " })).rejects.toMatchObject({ code: "bad_request" });
		await expect(client.request("reorder", { ids: ["nope"], key: "working" })).rejects.toMatchObject({
			code: "bad_request",
		});
	});

	it("a rename outlives reports of the old session name and waits for the worker as a /name reply", async () => {
		const { client } = await startDaemon();
		const { id } = await client.request("dispatch", args("sleep 30", { name: "old" }));
		await waitFor(async () => (await find(client, id))?.pid);
		await client.request("rename", { id, name: "new name" });
		expect(readState(id)?.pendingReplies).toEqual([{ seq: 1, text: "/name new name" }]);
		const token = readState(id)?.jobToken as string;
		const report = (name: string) => ({
			state: "working" as const,
			status: "busy" as const,
			waitingFor: null,
			summary: null,
			question: null,
			choices: [],
			tool: null,
			error: null,
			name,
			model: null,
		});
		await (await asWorker()).request("report", { id, token, report: report("old") });
		expect((await find(client, id))?.name).toBe("new name");
		await (await asWorker()).request("report", { id, token, report: report("new name") });
		expect(readState(id)?.pendingName).toBeNull();
	});
});

// M76: the daemon checks these ops' arguments by their schemas at its entry; the hand checks it
// replaced answered in these words (each pinned, so a check lost on the way shows here)
describe("M76: the entry check", () => {
	it("answers bad arguments in the words the ops said", async () => {
		const { client } = await startDaemon();
		const { id } = await client.request("dispatch", args("sleep 30", { name: "alpha" }));
		const bad = (c: DaemonClient, op: string, a: unknown) => c.request(op as "ping", a as Record<string, never>);
		const cases: [DaemonClient, string, unknown, string][] = [
			[client, "resolve", {}, "query required"],
			[client, "stop", {}, "id required"],
			[client, "rename", { id, name: " " }, "empty name"],
			[client, "reorder", { ids: [id] }, "key required"],
			[client, "reorder", { ids: "x", key: "k" }, "ids must be job ids"],
			[client, "reply", { id, text: " " }, "empty reply"],
			[client, "reply", { id, text: "x", requestId: "a b" }, "requestId: 1-64 of A-Z a-z 0-9 _ . : -"],
			[client, "events", { after: "x" }, "after must be a number"],
			[client, "events", { limit: "x" }, "limit must be a number"],
			[client, "events", { id: "" }, "id must be a job id"],
			[await asWorker(), "hello", { protocol: 0 }, "protocol must be a version number"],
			// M77
			[client, "dispatch", { requestId: "a b" }, "requestId: 1-64 of A-Z a-z 0-9 _ . : -"],
		];
		for (const [c, op, a, words] of cases)
			await expect(bad(c, op, a), `${op} ${JSON.stringify(a)}`).rejects.toMatchObject({
				code: "bad_request",
				message: words,
			});
		// what the daemon took before, it takes: a fractional cursor, capabilities that are not strings
		expect(await client.request("events", { after: 0.5, limit: 2.5 })).toMatchObject({ cursor: expect.any(Number) });
		expect(
			await (await asWorker()).request("hello", { protocol: 1, capabilities: [1, "report"] as string[] }),
		).toMatchObject({ protocol: expect.any(Number) });
		// a report for a job that ended is taken whatever it says; for a live one, refused in its words
		const token = readState(id)?.jobToken as string;
		const fresh = async () => {
			const c = await DaemonClient.connect();
			clients.push(c);
			return c;
		};
		await expect(
			(await fresh()).request("report", { id, token, report: { state: "x" } as never }),
		).rejects.toMatchObject({ code: "bad_request", message: "invalid report" });
		await client.request("stop", { id });
		await waitFor(async () => (await find(client, id))?.state === "stopped");
		expect(await (await fresh()).request("report", { id, token, report: { state: "x" } as never })).toEqual({});
		// an op the daemon does not have is refused as one
		await expect(client.request("task" as "ping", { action: "list" } as never)).rejects.toMatchObject({
			code: "bad_request",
			message: "unknown op: task",
		});
	});
});

describe("shell jobs (DI-6)", () => {
	it("runs without a session, shows its last output line, and goes away after a while", async () => {
		process.env.ROOST_SHELL_KEEP_MS = "1500";
		const { client } = await startDaemon();
		const { id } = await client.request("dispatch", {
			...args("echo first; echo LAST-LINE; sleep 5"),
			kind: "shell",
			sessionFile: "",
		});
		const live = await waitFor(async () => {
			const r = await find(client, id);
			return r?.summary === "LAST-LINE" ? r : undefined;
		}, 8000);
		expect(live).toMatchObject({ kind: "shell", status: "busy", sessionFile: "" });
		await expect(client.request("reply", { id, text: "hello" })).rejects.toMatchObject({ code: "unsupported" });
		const done = await waitFor(async () => {
			const r = await find(client, id);
			return r?.endedAt ? r : undefined;
		}, 8000);
		expect(done).toMatchObject({ state: "done", summary: "LAST-LINE" });
		await waitFor(async () => !(await find(client, id)), 8000);
		delete process.env.ROOST_SHELL_KEEP_MS;
	});

	it("a command that prints nothing is pushed with its pid once it runs", async () => {
		const { client } = await startDaemon();
		const events: Event[] = [];
		await client.request("subscribe", {});
		client.onEvent((e) => events.push(e));
		const { id } = await client.request("dispatch", { ...args("sleep 5"), kind: "shell", sessionFile: "" });
		await waitFor(
			async () => events.some((e) => e.event === "job" && e.job.id === id && e.job.pid !== null) || undefined,
			8000,
		);
		await client.request("stop", { id });
	});

	it("a failing command ends failed with its exit code", async () => {
		const { client } = await startDaemon();
		const { id } = await client.request("dispatch", { ...args("exit 4"), kind: "shell", sessionFile: "" });
		const r = await waitFor(async () => {
			const x = await find(client, id);
			return x?.endedAt ? x : undefined;
		});
		expect(r).toMatchObject({ state: "failed", error: "exited with code 4" });
		expect(readState(id)?.crashRestarts ?? 0).toBe(0);
	});
});

describe("shell jobs and lifecycle", () => {
	it("respawn --all leaves a running shell job alone; a stopped one is still removed later", async () => {
		process.env.ROOST_SHELL_KEEP_MS = "800";
		const { client } = await startDaemon();
		const { id } = await client.request("dispatch", { ...args("sleep 30"), kind: "shell", sessionFile: "" });
		await waitFor(async () => (await find(client, id))?.pid);
		const host = readState(id)?.hostPid;
		expect((await client.request("respawn", { all: true })).results).toEqual([]);
		expect(readState(id)?.hostPid).toBe(host);
		await client.request("stop", { id });
		const r = await waitFor(async () => {
			const x = await find(client, id);
			return x?.endedAt ? x : undefined;
		});
		expect(r.state).toBe("stopped");
		await waitFor(async () => !(await find(client, id)), 8000);
	});
});

describe("M22: one row per session", () => {
	it("a job that runs an ended job's session again takes its row, name and pin", async () => {
		const { client } = await startDaemon();
		const sessionFile = join(work, "same.jsonl");
		const a = await client.request("dispatch", args("true", { sessionFile, name: "fix-login" }));
		await waitFor(async () => (await find(client, a.id))?.endedAt);
		await client.request("pin", { id: a.id, pinned: true });
		const events: Event[] = [];
		client.onEvent((e) => events.push(e));
		await client.request("subscribe", {});
		// moved to the background again from another xpi window
		const b = await client.request("dispatch", args("sleep 30", { sessionFile, name: "fix-login", origin: "adopt" }));
		expect(b.name).toBe("fix-login");
		await waitFor(() => events.some((e) => e.event === "removed" && e.id === a.id));
		const rows = (await client.request("list", {})).jobs;
		expect(rows.map((r) => r.id)).toEqual([b.id]);
		expect(rows[0]!.pinned).toBe(true);
		// its records stay, only the row goes
		expect(readState(a.id)?.supersededBy).toBe(b.id);
		// the job that took it over goes: the old row is back, and the next one takes it again
		await client.request("rm", { id: b.id });
		await waitFor(async () => (await client.request("list", {})).jobs.some((r) => r.id === a.id));
		const c = await client.request("dispatch", args("sleep 30", { sessionFile, name: "fix-login", origin: "adopt" }));
		await waitFor(async () => {
			const ids = (await client.request("list", {})).jobs.map((r) => r.id);
			return ids.length === 1 && ids[0] === c.id;
		});
	});

	it("a live job's worker shows with its pid before it reports", async () => {
		const { client } = await startDaemon();
		const events: Event[] = [];
		client.onEvent((e) => events.push(e));
		await client.request("subscribe", {});
		const { id } = await client.request("dispatch", args("sleep 30"));
		await waitFor(() => events.some((e) => e.event === "job" && e.job.id === id && e.job.pid !== null), 6000);
	});
});

describe("M31 the agent protocol", () => {
	it("hello: the daemon answers with its protocol and capabilities; a bad one is refused", async () => {
		const { client } = await startDaemon();
		const r = await client.request("hello", { protocol: 1, agent: { name: "x" }, capabilities: ["report"] });
		expect(r).toMatchObject({ protocol: 1, daemon: { name: "roost" } });
		expect(r.capabilities).toContain("replies");
		// a newer protocol is answered with this one: the agent decides
		expect((await client.request("hello", { protocol: 7 })).protocol).toBe(1);
		await expect(client.request("hello", { protocol: "one" } as never)).rejects.toMatchObject({
			code: "bad_request",
		});
	});
});

describe("spec 03: the build ids", () => {
	it("status has no build from sources; a hello's build reaches the row with the first report, and a respawn clears it", async () => {
		const { client } = await startDaemon();
		expect((await client.request("status", {})).build).toBeUndefined();
		const { id } = await client.request("dispatch", args("sleep 30"));
		await waitFor(async () => (await find(client, id))?.pid);
		expect((await find(client, id))?.build).toBeUndefined();
		const worker = await asWorker();
		await worker.request("hello", { protocol: 1, agent: { name: "xpi", version: "1", build: "0123456789abcdef" } });
		const report = { state: "done" as const, status: "idle" as const, waitingFor: null, summary: "ok" };
		await worker.request("report", { id, token: readState(id)?.jobToken as string, report: report as never });
		expect((await find(client, id))?.build).toBe("0123456789abcdef");
		await client.request("respawn", { id, restart: true });
		await waitFor(async () => (await find(client, id))?.pid);
		expect((await find(client, id))?.build).toBeUndefined();
		await client.request("stop", { id });
		await waitFor(async () => (await find(client, id))?.endedAt);
		expect((await find(client, id))?.build).toBeUndefined();
	});
});

describe("M35 a state file lost in a crash", () => {
	it("leaves the job listed, failed and startable, after a restart", async () => {
		const first = await startDaemon();
		const { id } = await first.client.request("dispatch", args("exit 0"));
		await waitFor(async () => (await find(first.client, id))?.endedAt);
		await first.client.request("shutdown", {});
		await waitFor(() => exited(first.proc));
		writeFileSync(join(jobDir(id), "state.json"), "");
		const second = await startDaemon();
		const row = await find(second.client, id);
		expect(row).toMatchObject({ state: "failed" });
		expect(row?.error).toMatch(/lost in a crash/);
	});
});

describe("M36 request ids", () => {
	it("a reply or a dispatch sent again with the same id is taken once", async () => {
		const { client } = await startDaemon();
		const a = { ...args("sleep 30"), requestId: "d-1" };
		const { id } = await client.request("dispatch", a);
		expect((await client.request("dispatch", a)).id).toBe(id);
		expect([...(await client.request("list", {})).jobs].filter((j) => j.id === id)).toHaveLength(1);
		const first = await client.request("reply", { id, text: "hello", requestId: "r-1" });
		expect(first.duplicate).toBeUndefined();
		expect(await client.request("reply", { id, text: "hello", requestId: "r-1" })).toMatchObject({
			duplicate: true,
			saved: true,
		});
		const pending = readState(id)?.pendingReplies as { text: string }[];
		expect(pending.filter((p) => p.text === "hello")).toHaveLength(1);
		await expect(client.request("reply", { id, text: "x", requestId: "bad id!" })).rejects.toMatchObject({
			code: "bad_request",
		});
		await client.request("stop", { id });
	});
});

describe("M36 a resend after the daemon died before starting the job", () => {
	it("starts the ended job for the reply it took", async () => {
		const { client } = await startDaemon();
		const { id } = await client.request("dispatch", args("sleep 30"));
		await waitFor(async () => (await find(client, id))?.pid);
		await client.request("stop", { id });
		await waitFor(async () => (await find(client, id))?.endedAt);
		// as if a reply was taken (kept with its id) and the daemon died before starting the job
		const file = join(jobDir(id), "state.json");
		const st = JSON.parse(readFileSync(file, "utf8"));
		writeFileSync(
			file,
			JSON.stringify({ ...st, replySeq: 2, pendingReplies: [{ seq: 2, text: "kept" }], requestIds: ["r-kept"] }),
		);
		expect(await client.request("reply", { id, text: "kept", requestId: "r-kept" })).toMatchObject({
			duplicate: true,
			respawned: true,
		});
		await waitFor(async () => (await find(client, id))?.pid);
		await client.request("stop", { id });
	});
});

describe("DM-5: a crashed run carries on; a session whose host is gone ends", () => {
	const kill = (pid: number) => {
		try {
			process.kill(pid, "SIGKILL");
		} catch {}
	};

	it("a host killed under a working run ends the session: failed, not restarted (no M38)", async () => {
		process.env.ROOST_RESUME_DELAYS_MS = "50,50,50";
		const { client } = await startDaemon();
		const { id } = await client.request("dispatch", args("sleep 30"));
		await waitFor(async () => (await find(client, id))?.pid);
		kill(readState(id)!.hostPid!);
		const r = await waitFor(async () => {
			const x = await find(client, id);
			return x?.endedAt ? x : undefined;
		}, 15000);
		expect(r.state).toBe("failed");
		expect(r.error).toBe("host vanished");
		await new Promise((res) => setTimeout(res, 500));
		expect((await find(client, id))?.pid).toBeNull();
		expect(readState(id)?.crashRestarts ?? 0).toBe(0);
	});

	it("a stop while a restart waits calls it off", async () => {
		process.env.ROOST_RESUME_DELAYS_MS = "3000";
		const { client } = await startDaemon();
		const { id } = await client.request("dispatch", args("sleep 0.2; exit 3"));
		const waiting = await waitFor(async () => {
			const r = await find(client, id);
			return r?.endedAt && typeof readState(id)?.resumeAt === "number" ? r : undefined;
		});
		expect(waiting.state).toBe("working");
		expect(waiting.error).toMatch(/continuing in 3 s \(automatic restart 1 of 1\)/);
		await client.request("stop", { id });
		expect((await find(client, id))?.state).toBe("stopped");
		await new Promise((r) => setTimeout(r, 3500));
		const after = await find(client, id);
		expect(after?.state).toBe("stopped");
		expect(after?.pid).toBeNull();
		expect(readState(id)?.crashRestarts ?? 0).toBe(0);
	});

	it("a restart waiting when the service went down is taken up by the next start", async () => {
		process.env.ROOST_RESUME_DELAYS_MS = "2000";
		const first = await startDaemon();
		const { id } = await first.client.request("dispatch", args("sleep 0.2; exit 3"));
		await waitFor(() => (typeof readState(id)?.resumeAt === "number" ? true : undefined));
		await first.client.request("shutdown", { keepWorkers: true });
		await waitFor(() => exited(first.proc));
		const second = await startDaemon();
		await waitFor(
			async () => (readState(id)?.crashRestarts === 1 && (await find(second.client, id))?.pid ? true : undefined),
			8000,
		);
		expect(readState(id)?.resumeAt).toBeUndefined();
		await second.client.request("stop", { id });
	});

	it("a reply while a restart waits starts it at once, with the reply instead", async () => {
		process.env.ROOST_RESUME_DELAYS_MS = "5000";
		const { client } = await startDaemon();
		const { id } = await client.request("dispatch", args("sleep 0.2; exit 3"));
		await waitFor(() => (typeof readState(id)?.resumeAt === "number" ? true : undefined));
		await client.request("reply", { id, text: "try another way" });
		await waitFor(async () => ((await find(client, id))?.pid ? true : undefined), 4000);
		expect(readState(id)?.resumeAt).toBeUndefined();
		expect(readState(id)?.crashRestarts ?? 0).toBe(0);
		await client.request("stop", { id });
	});

	it("a worker killed by a signal is a crash, not a clean end (node-pty reports it as code 0)", async () => {
		process.env.ROOST_RESUME_DELAYS_MS = "5000";
		const { client } = await startDaemon();
		const { id } = await client.request("dispatch", args("sleep 0.2; kill -9 $$"));
		const r = await waitFor(async () => {
			const x = await find(client, id);
			return x?.endedAt && typeof readState(id)?.resumeAt === "number" ? x : undefined;
		});
		// a crash: restarted after a pause (DM-5)
		expect(r.state).toBe("working");
		expect(r.error).toMatch(/^worker killed by SIGKILL; continuing in 5 s/);
		await client.request("stop", { id });
		const sh = await client.request("dispatch", { ...args("sleep 0.2; kill -9 $$"), kind: "shell", sessionFile: "" });
		const r2 = await waitFor(async () => {
			const x = await find(client, sh.id);
			return x?.endedAt ? x : undefined;
		});
		expect(r2).toMatchObject({ state: "failed", error: "killed by SIGKILL" });
	});

	it("a start by other means while a restart waits carries the run on, keeping the count", async () => {
		process.env.ROOST_RESUME_DELAYS_MS = "5000";
		const { client } = await startDaemon();
		const { id } = await client.request("dispatch", args("sleep 0.2; exit 3"));
		writeFileSync(readJob(id)!.sessionFile, `{"type":"custom","customType":"xpi.run","data":{"phase":"start"}}\n`);
		await waitFor(() => (typeof readState(id)?.resumeAt === "number" ? true : undefined));
		// what attach (ensureLive) and Enter twice do: a respawn with no prompt
		await client.request("respawn", { id });
		expect((readState(id)?.command as string[]).at(-1)).toBe("/continue");
		expect(readState(id)?.resumeAt).toBeUndefined();
		expect(readState(id)?.crashRestarts ?? 0).toBe(0);
		await client.request("stop", { id });
	});

	it("a start that fails while a restart waits leaves the restart to run, and it fails with why", async () => {
		process.env.ROOST_RESUME_DELAYS_MS = "1500";
		const { client } = await startDaemon();
		const dir = mkdtempSync(join(tmpdir(), "xroost-gone-"));
		const { id } = await client.request("dispatch", { ...args("sleep 0.2; exit 3"), cwd: dir });
		await waitFor(() => (typeof readState(id)?.resumeAt === "number" ? true : undefined));
		rmSync(dir, { recursive: true, force: true });
		await expect(client.request("respawn", { id })).rejects.toMatchObject({ code: "bad_request" });
		expect(typeof readState(id)?.resumeAt).toBe("number");
		const r = await waitFor(async () => {
			const x = await find(client, id);
			return x?.state === "failed" ? x : undefined;
		}, 6000);
		expect(r.error).toMatch(/could not restart it: cwd is gone/);
		expect(r.endedAt).toBeTypeOf("number");
		expect(readState(id)?.resumeAt).toBeUndefined();
	});

	it("a /stop reply while a restart waits stops it", async () => {
		process.env.ROOST_RESUME_DELAYS_MS = "3000";
		const { client } = await startDaemon();
		const { id } = await client.request("dispatch", args("sleep 0.2; exit 3"));
		await waitFor(() => (typeof readState(id)?.resumeAt === "number" ? true : undefined));
		expect(await client.request("reply", { id, text: "/stop" })).toMatchObject({ stopped: true });
		expect((await find(client, id))?.state).toBe("stopped");
		await new Promise((r) => setTimeout(r, 3300));
		expect((await find(client, id))?.pid).toBeNull();
	});
});

describe("phase 2: schedules in the daemon", () => {
	/** A launch as the CLI builds one: an executable and an entry that exist, `{{run}}` in the session file. */
	function launch(script: string, task?: string) {
		const entry = join(work, "fake-xpi.sh");
		writeFileSync(entry, `${script}\n`);
		const sessionFile = join(work, "runs", "{{run}}.jsonl");
		mkdirSync(join(work, "runs"), { recursive: true });
		return {
			cwd: work,
			sessionFile,
			command: ["/bin/sh", entry, "--session", sessionFile, "--no-approve", ...(task ? ["--", task] : [])],
			env: { PATH: process.env.PATH ?? "/usr/bin:/bin", SCHEDULE_KEY: "from-the-maker" },
			name: "x",
			origin: "dispatch" as const,
		};
	}
	const runsOf = async (c: DaemonClient, name: string) =>
		(await c.request("list", {})).jobs.filter((j) => j.schedule === name);

	it("run now: a job named after the schedule, its record and row carry it, a fresh session file, its environment", async () => {
		const { client } = await startDaemon();
		const events: Event[] = [];
		await client.request("subscribe", {});
		client.onEvent((e) => events.push(e));
		const added = await client.request("schedule-add", {
			name: "nightly",
			when: "manual",
			task: "the task",
			launch: launch('echo "$SCHEDULE_KEY"; sleep 0.3', "the task"),
		});
		expect(added).toMatchObject({ name: "nightly", when: "manual", nextAt: null, cwd: work });
		// the store: the daemon's, 0600, environment kept
		const file = join(home, "schedules.json");
		expect(statSync(file).mode & 0o777).toBe(0o600);
		expect(JSON.parse(readFileSync(file, "utf8"))[0].launch.env.SCHEDULE_KEY).toBe("from-the-maker");
		const first = await client.request("schedule-run", { name: "nightly" });
		// the op answers with the schedule's name and the run's job
		expect(first.name).toBe("nightly");
		expect((await find(client, first.id))?.name).toBe("nightly");
		const rec = readJob(first.id)!;
		expect(rec.schedule).toBe("nightly");
		expect(rec.env.SCHEDULE_KEY).toBe("from-the-maker");
		expect(rec.sessionFile).toMatch(/\/runs\/\d{4}-\d\d-\d\dT[\d-]+Z_[0-9a-f-]{36}\.jsonl$/);
		expect(rec.command[3]).toBe(rec.sessionFile);
		await waitFor(async () => (await find(client, first.id))?.state === "done");
		const second = await client.request("schedule-run", { name: "nightly" });
		expect((await find(client, second.id))?.name).toBe("nightly (2)");
		expect(readJob(second.id)!.sessionFile).not.toBe(rec.sessionFile);
		const row = await find(client, second.id);
		expect(row?.schedule).toBe("nightly");
		expect((await find(client, first.id))?.schedule).toBe("nightly");
		// the feed: the schedule's own event, not a dispatch
		const feed = (await client.request("events", { limit: 100 })).events;
		expect(feed.filter((e) => e.kind === "dispatch")).toEqual([]);
		expect(feed.filter((e) => e.kind === "schedule").map((e) => [e.name, e.who, e.why])).toEqual([
			["nightly", "nightly", "now"],
			["nightly (2)", "nightly", "now"],
		]);
		const list = (await client.request("schedules", {})).schedules;
		expect(list[0]).toMatchObject({ name: "nightly", lastJob: second.id, lastRunWhy: "now", nextAt: null });
	});

	it("run now while the previous run works is busy and recorded; a missing executable skips with the edit hint", async () => {
		const { client } = await startDaemon();
		await client.request("schedule-add", { name: "long", when: "daily 03:00", launch: launch("sleep 30") });
		const r = await client.request("schedule-run", { name: "long" });
		await expect(client.request("schedule-run", { name: "long" })).rejects.toMatchObject({
			code: "busy",
			message: "previous run still working",
		});
		expect((await client.request("schedules", {})).schedules[0]).toMatchObject({
			lastJob: r.id,
			lastSkip: { why: "previous run still working" },
		});
		await client.request("stop", { id: r.id });
		await waitFor(async () => (await find(client, r.id))?.state === "stopped");
		rmSync(join(work, "fake-xpi.sh"));
		await expect(client.request("schedule-run", { name: "long" })).rejects.toMatchObject({
			message: `xpi not found at ${join(work, "fake-xpi.sh")}: run \`xpi roost schedule edit long\` to update it`,
		});
	});

	it("add refuses a missing directory; edit cannot move it", async () => {
		const { client } = await startDaemon();
		const l = launch("true");
		await expect(
			client.request("schedule-add", { name: "gone", when: "every 1h", launch: { ...l, cwd: join(work, "nope") } }),
		).rejects.toMatchObject({ code: "bad_request", message: `cwd is not a directory: ${join(work, "nope")}` });
		await client.request("schedule-add", { name: "here", when: "every 1h", launch: l });
		await expect(
			client.request("schedule-edit", { name: "here", launch: { ...l, cwd: home } }),
		).rejects.toMatchObject({ code: "bad_request", message: expect.stringMatching(/directory cannot change/) });
	});

	it("at start: a missed slot runs once as a catch-up, a due one on the tick; retention keeps 3 ended runs", async () => {
		process.env.ROOST_SCHEDULE_TICK_MS = "200";
		const now = Date.now();
		const l = launch("sleep 0.2");
		const entry = (name: string, nextAt: number) => ({
			name,
			when: "every 1h",
			launch: l,
			paused: false,
			createdAt: now - 3 * 3600_000,
			anchor: now - 3 * 3600_000,
			nextAt,
		});
		writeFileSync(
			join(home, "schedules.json"),
			JSON.stringify([entry("missed", now - 3600_000), entry("due", now + 300)]),
		);
		const { client } = await startDaemon();
		const missed = await waitFor(async () => (await runsOf(client, "missed"))[0]);
		const due = await waitFor(async () => (await runsOf(client, "due"))[0]);
		// a run is listed as soon as it starts; its schedule records it once the start returns
		const rows = await waitFor(async () => {
			const all = (await client.request("schedules", {})).schedules;
			return all.every((r) => r.lastJob) ? all : undefined;
		});
		expect(rows.find((r) => r.name === "missed")).toMatchObject({ lastJob: missed.id, lastRunWhy: "catch-up" });
		expect(rows.find((r) => r.name === "due")).toMatchObject({ lastJob: due.id, lastRunWhy: "due" });
		for (const r of rows) expect(r.nextAt! > Date.now()).toBe(true);
		// retention: five ended runs of "due", one pinned: the pinned one and the newest three stay
		await waitFor(async () => (await find(client, due.id))?.state === "done");
		await client.request("pin", { id: due.id, pinned: true });
		const later: string[] = [];
		for (let i = 0; i < 4; i++) {
			const r = await client.request("schedule-run", { name: "due" });
			later.push(r.id);
			await waitFor(async () => (await find(client, r.id))?.state === "done");
		}
		await waitFor(async () => ((await runsOf(client, "due")).length === 4 ? true : undefined));
		expect((await runsOf(client, "due")).map((j) => j.id).sort()).toEqual([due.id, ...later.slice(1)].sort());
		// logged as such
		expect(readFileSync(join(home, "daemon.log"), "utf8")).toContain("schedule run removed");
	});

	it("retention on the real daemon: a run that ended on a question counts once it has no process, unless it is the last; a reply or a restart waiting keeps a run", async () => {
		process.env.ROOST_SCHEDULE_TICK_MS = "100";
		const { client } = await startDaemon();
		await client.request("schedule-add", { name: "q", when: "manual", launch: launch("sleep 0.5") });
		const asking = {
			state: "blocked" as const,
			status: "waiting" as const,
			waitingFor: "question" as const,
			summary: "which one?",
			question: "which one?",
			choices: [],
			tool: null,
			error: null,
			name: null,
			model: null,
		};
		/** A run that asks and then exits: blocked, no process. */
		const askingRun = async () => {
			const { id } = await client.request("schedule-run", { name: "q" });
			await waitFor(async () => (await find(client, id))?.pid);
			const w = await DaemonClient.connect();
			clients.push(w);
			await w.request("report", { id, token: readState(id)?.jobToken as string, report: asking });
			await waitFor(async () => (await find(client, id))?.endedAt);
			expect((await find(client, id))?.state).toBe("blocked");
			return id;
		};
		const settle = () => new Promise((r) => setTimeout(r, 500));
		const ids = [await askingRun(), await askingRun(), await askingRun(), await askingRun()];
		await settle();
		// three that are not the last: none goes (the last, waiting for its answer, does not count)
		expect((await runsOf(client, "q")).map((j) => j.id).sort()).toEqual([...ids].sort());
		ids.push(await askingRun());
		await waitFor(async () => !(await find(client, ids[0]!)));
		expect((await runsOf(client, "q")).map((j) => j.id).sort()).toEqual(ids.slice(1).sort());

		// "d": runs that end done; a reply waiting or a restart waiting keeps a run out of the count
		await client.request("schedule-add", { name: "d", when: "manual", launch: launch("true") });
		const doneRun = async () => {
			const { id } = await client.request("schedule-run", { name: "d" });
			await waitFor(async () => (await find(client, id))?.state === "done");
			return id;
		};
		const d = [await doneRun(), await doneRun()];
		updateState(d[0]!, { resumeAt: Date.now() + 3600_000 });
		updateState(d[1]!, { pendingReplies: [{ seq: 1, text: "later" }] });
		d.push(await doneRun(), await doneRun());
		await settle();
		expect((await runsOf(client, "d")).length).toBe(4);
		updateState(d[0]!, { resumeAt: undefined });
		updateState(d[1]!, { pendingReplies: [] });
		await waitFor(async () => !(await find(client, d[0]!)));
		expect((await runsOf(client, "d")).map((j) => j.id).sort()).toEqual(d.slice(1).sort());
	}, 40_000);

	it("a schedules.json that does not parse is moved aside, not overwritten; the list and the log say so", async () => {
		writeFileSync(join(home, "schedules.json"), '[{"name": "half');
		const { client } = await startDaemon();
		const r = await client.request("schedules", {});
		expect(r.schedules).toEqual([]);
		expect(r.problem).toMatch(
			/^schedules\.json could not be read \(.+\); it was moved to .+schedules\.json\.bad-.+; no schedules were loaded$/,
		);
		const bad = readdirSync(home).filter((f) => f.startsWith("schedules.json.bad-"));
		expect(bad).toHaveLength(1);
		expect(readFileSync(join(home, bad[0]!), "utf8")).toBe('[{"name": "half');
		await client.request("schedule-add", { name: "fresh", when: "manual", launch: launch("true") });
		expect(readFileSync(join(home, bad[0]!), "utf8")).toBe('[{"name": "half');
		expect(readFileSync(join(home, "daemon.log"), "utf8")).toContain("schedules file unreadable");
	});
});

describe("spec 03: restarting sessions by id", () => {
	it("refuses what the schema cannot say: ids with all or id, last outside ids, last alone", async () => {
		const { client } = await startDaemon();
		const bad = (a: Record<string, unknown>) =>
			expect(client.request("respawn", a as never)).rejects.toMatchObject({ code: "bad_request" });
		await bad({ ids: ["a"], all: true });
		await bad({ ids: ["a"], id: "a" });
		await bad({ ids: ["a"], last: { id: "b" } });
		await bad({ last: { id: "a" } });
		await bad({ ids: [""] });
		await bad({ ids: ["a"], last: {} });
		expect((await client.request("respawn", { ids: [] })).results).toEqual([]);
	});

	it("restarts the running ones in order, `last` at the end with its prompt, and reports the rest one by one", async () => {
		const { client } = await startDaemon();
		const mk = async (script: string, over: Record<string, unknown> = {}) => {
			const a = args(script, over);
			writeFileSync(a.sessionFile, "{}\n");
			return (await client.request("dispatch", a)).id;
		};
		const [a, b, c] = [await mk("sleep 30"), await mk("sleep 30"), await mk("sleep 30")] as [string, string, string];
		const ended = await mk("true");
		const shell = (await client.request("dispatch", args("sleep 30", { kind: "shell", sessionFile: "" }))).id;
		await waitFor(
			async () => (await find(client, a))?.pid && (await find(client, b))?.pid && (await find(client, c))?.pid,
		);
		await waitFor(async () => (await find(client, ended))?.endedAt);
		const hosts = [a, b, c].map((id) => readState(id)?.hostPid);
		const { results } = await client.request("respawn", {
			ids: [a, ended, "nope", b, shell, c],
			last: { id: a, prompt: "  go on, restarted  " },
		});
		expect(results).toEqual([
			{ id: ended, started: false, error: "not running" },
			{ id: "nope", started: false, error: "no such job: nope" },
			{ id: b, started: true },
			{ id: shell, started: false, error: "not running" },
			{ id: c, started: true },
			{ id: a, started: true },
		]);
		const at = (id: string) => readState(id)?.restartedAt as number;
		expect(at(b)).toBeLessThanOrEqual(at(c));
		expect(at(c)).toBeLessThanOrEqual(at(a));
		const last = (id: string) => (readState(id)?.command as string[]).at(-1);
		expect(last(a)).toBe("go on, restarted");
		expect(last(b)).toBe("Continue where you left off.");
		expect([a, b, c].map((id) => readState(id)?.hostPid).every((p, i) => p !== hosts[i])).toBe(true);
	});

	it("marks the row restarting from before its host is ended until the new one is up, and tells an attached terminal why", async () => {
		const { client } = await startDaemon();
		const a = args("sleep 30");
		writeFileSync(a.sessionFile, "{}\n");
		const { id } = await client.request("dispatch", a);
		await waitFor(async () => (await find(client, id))?.pid);
		const seen: (boolean | undefined)[] = [];
		await client.request("subscribe", {});
		client.onEvent((e) => {
			if (e.event === "job" && e.job.id === id) seen.push(e.job.restarting);
		});
		// a terminal attached to the old host
		const sock = await waitFor(() => connectHost(id, { role: "attach", cols: 80, rows: 24 }).catch(() => undefined));
		const dec = new FrameDecoder();
		let reason: string | undefined;
		sock.on("data", (chunk) => {
			for (const f of dec.push(chunk))
				if (f.type === FrameType.DETACHED) reason = parseJsonPayload<{ reason: string }>(f).reason;
		});
		const done = client.request("respawn", { ids: [id] });
		await waitFor(() => reason);
		expect(reason).toBe("restart");
		expect((await done).results).toEqual([{ id, started: true }]);
		expect(seen).toContain(true);
		expect(seen.at(-1)).toBeUndefined();
		expect((await find(client, id))?.restarting).toBeUndefined();
		expect(readState(id)?.restarting).toBeUndefined();
		// the old process ending for a restart is not an event of the feed, and the state is what it was
		const { events } = await client.request("events", {});
		expect(events.filter((e) => e.kind === "state" && e.id === id && e.state === "stopped")).toEqual([]);
		sock.destroy();
	});

	it("a session restarted while it waits for an answer still shows what it waits for", async () => {
		const { client } = await startDaemon();
		const a = args("sleep 30");
		writeFileSync(a.sessionFile, "{}\n");
		const { id } = await client.request("dispatch", a);
		await waitFor(async () => (await find(client, id))?.pid);
		const token = readState(id)?.jobToken as string;
		await (await asWorker()).request("report", {
			id,
			token,
			report: {
				state: "blocked",
				status: "waiting",
				waitingFor: "question",
				summary: "which one?",
				question: "which one?",
				choices: ["a", "b"],
				tool: null,
				error: null,
				name: "asks",
				model: "x/y",
			},
		});
		expect((await find(client, id))?.waitingFor).toBe("question");
		expect((await client.request("respawn", { ids: [id] })).results).toEqual([{ id, started: true }]);
		// before the new worker has said anything, the restored row is blocked on the same question
		const row = await waitFor(async () => {
			const r = await find(client, id);
			return r?.pid && !r.restarting ? r : undefined;
		});
		expect(row).toMatchObject({ state: "blocked", waitingFor: "question", question: "which one?" });
	});
});

describe("spec 02: a session that waits lets go of its process", () => {
	// a failed case shows what the daemon did (timing on a slow runner)
	afterEach((ctx) => {
		if (ctx.task.result?.state === "fail")
			console.log(`DAEMONLOG\n${readFileSync(join(home, "daemon.log"), "utf8").split("\n").slice(-40).join("\n")}`);
	});
	const waiting = (wake: { at: number; next: number; every?: number; reason: string }) => ({
		state: "working" as const,
		status: "waiting" as const,
		waitingFor: "wake" as const,
		summary: `waits: ${wake.reason}`,
		question: null,
		choices: [],
		tool: null,
		error: null,
		name: null,
		model: null,
		wake,
	});
	const working = {
		state: "working" as const,
		status: "busy" as const,
		waitingFor: null,
		summary: "on it",
		question: null,
		choices: [],
		tool: null,
		error: null,
		name: null,
		model: null,
	};

	it("ends the worker, keeps a waiting row, and starts it again with no prompt when it is due", async () => {
		const { client } = await startDaemon();
		const a = args("sleep 30");
		writeFileSync(a.sessionFile, "{}\n");
		const { id } = await client.request("dispatch", a);
		const first = await waitFor(async () => (await find(client, id))?.pid);
		const token = readState(id)?.jobToken as string;
		// time enough to see it let go before it is due, on a slow machine too
		const at = Date.now() + 5000;
		await (await asWorker()).request("report", {
			id,
			token,
			report: waiting({ at, next: at, reason: "wait for CI" }),
		});
		const gone = await waitFor(async () => {
			const r = await find(client, id);
			return r?.reaped && !r.pid ? r : undefined;
		});
		expect(gone).toMatchObject({
			state: "working",
			status: "waiting",
			waitingFor: "wake",
			summary: "waits: wait for CI",
		});
		expect(readState(id)?.wakeAt).toBe(at);
		const { events } = await client.request("events", {});
		expect(events.some((e) => e.kind === "state" && e.id === id && e.waitingFor === "wake")).toBe(true);
		// woken at its time: a new worker, no prompt, the row still says it waits until that worker reports
		const back = await waitFor(async () => {
			const r = await find(client, id);
			return r?.pid && r.pid !== first ? r : undefined;
		}, 15000);
		expect(Date.now()).toBeGreaterThanOrEqual(at);
		expect(back).toMatchObject({ state: "working", status: "waiting", waitingFor: "wake", reaped: false });
		const command = readState(id)?.command as string[];
		expect(command).not.toContain("/continue");
		expect(command).not.toContain("Continue where you left off.");
		// the wait ended (a run started): no wakeAt any more
		await (await asWorker()).request("report", { id, token: readState(id)?.jobToken as string, report: working });
		await waitFor(() => readState(id)?.wakeAt === undefined);
	});

	it("a loop's wake (spec xpi-loop): a period at or above the let-go limit ends the worker and wakes it at next; a shorter one keeps it", async () => {
		// seconds, not minutes: the let-go limit is lowered for the daemon this test starts
		process.env.ROOST_LET_GO_EVERY_MS = "1500";
		const { client } = await startDaemon();
		const a = args("sleep 30");
		writeFileSync(a.sessionFile, "{}\n");
		const { id } = await client.request("dispatch", a);
		const first = await waitFor(async () => (await find(client, id))?.pid);
		const token = readState(id)?.jobToken as string;
		// a short period: the worker stays, as for a check that runs often
		const soon = Date.now() + 4000;
		await (await asWorker()).request("report", {
			id,
			token,
			report: waiting({ at: Date.now() + 3_600_000, next: soon, every: 500, reason: "loop L1 · run 2 of 100" }),
		});
		await new Promise((r) => setTimeout(r, 600));
		expect((await find(client, id))?.pid).toBe(first);
		// a long period: let go, row kept, then woken with no prompt at next
		const next = Date.now() + 4000;
		await (await asWorker()).request("report", {
			id,
			token,
			report: waiting({ at: Date.now() + 3_600_000, next, every: 2000, reason: "loop L1 · run 3 of 100" }),
		});
		const gone = await waitFor(async () => {
			const r = await find(client, id);
			return r?.reaped && !r.pid ? r : undefined;
		});
		expect(gone).toMatchObject({ state: "working", status: "waiting", waitingFor: "wake" });
		expect(gone.summary).toContain("loop L1 · run 3 of 100");
		expect(readState(id)?.wakeAt).toBe(next);
		const back = await waitFor(async () => {
			const r = await find(client, id);
			return r?.pid && r.pid !== first ? r : undefined;
		}, 15000);
		expect(Date.now()).toBeGreaterThanOrEqual(next);
		expect(back).toMatchObject({ reaped: false });
		expect(readState(id)?.command as string[]).not.toContain("Continue where you left off.");
		// the loop ended: the report has no wake
		await (await asWorker()).request("report", { id, token: readState(id)?.jobToken as string, report: working });
		await waitFor(() => readState(id)?.wakeAt === undefined);
	});

	it("keeps the worker for a check run often; a crash leaves it waiting (no automatic restart); stop clears it", async () => {
		process.env.ROOST_RESUME_DELAYS_MS = "100";
		const { client } = await startDaemon();
		const a = args("sleep 30");
		writeFileSync(a.sessionFile, "{}\n");
		const { id } = await client.request("dispatch", a);
		await waitFor(async () => (await find(client, id))?.pid);
		const token = readState(id)?.jobToken as string;
		const at = Date.now() + 60 * 60_000;
		await (await asWorker()).request("report", {
			id,
			token,
			report: waiting({ at, next: Date.now() + 30_000, every: 30_000, reason: "poll" }),
		});
		await new Promise((r) => setTimeout(r, 500));
		expect((await find(client, id))?.pid).toBeTruthy();
		// the worker dies under it
		process.kill(readState(id)?.hostPid as number, "SIGKILL");
		const row = await waitFor(async () => {
			const r = await find(client, id);
			return r && !r.pid && r.reaped ? r : undefined;
		});
		expect(row).toMatchObject({ state: "working", waitingFor: "wake", error: null });
		expect(readState(id)?.resumeAt).toBeUndefined();
		await new Promise((r) => setTimeout(r, 400));
		expect((await find(client, id))?.pid).toBeNull();
		// stop: the daemon forgets the wait (the session file keeps it)
		await client.request("stop", { id });
		expect(await find(client, id)).toMatchObject({ state: "stopped", waitingFor: null, status: null });
		expect(readState(id)?.wakeAt).toBeUndefined();
	});

	it("a restart of a live waiting session adds no prompt; a daemon restart wakes an overdue one at once", async () => {
		const { proc, client } = await startDaemon();
		const a = args("sleep 30");
		writeFileSync(a.sessionFile, "{}\n");
		const { id } = await client.request("dispatch", a);
		await waitFor(async () => (await find(client, id))?.pid);
		let token = readState(id)?.jobToken as string;
		const report = waiting({ at: Date.now() + 3_600_000, next: Date.now() + 30_000, every: 30_000, reason: "poll" });
		await (await asWorker()).request("report", { id, token, report });
		await client.request("respawn", { id, restart: true });
		expect(readState(id)?.command).not.toContain("Continue where you left off.");
		await waitFor(async () => (await find(client, id))?.pid);
		token = readState(id)?.jobToken as string;
		// let go, then the daemon goes down; its time passes meanwhile
		const at = Date.now() + 60_000;
		await (await asWorker()).request("report", { id, token, report: waiting({ at, next: at, reason: "later" }) });
		await waitFor(async () => (await find(client, id))?.reaped);
		proc.kill("SIGKILL");
		await waitFor(() => exited(proc));
		updateState(id, { wakeAt: Date.now() - 1000 });
		const again = await startDaemon();
		const row = await waitFor(async () => {
			const r = await find(again.client, id);
			return r?.pid ? r : undefined;
		});
		expect(row).toMatchObject({ state: "working", waitingFor: "wake" });
	});

	it("a session that keeps ending before it reports is woken a few times, then failed", async () => {
		process.env.ROOST_RESUME_DELAYS_MS = "100,100";
		const { client } = await startDaemon();
		const marker = join(work, "started");
		const a = args(`if [ -f ${marker} ]; then exit 1; fi; touch ${marker}; sleep 30`);
		writeFileSync(a.sessionFile, "{}\n");
		const { id } = await client.request("dispatch", a);
		await waitFor(async () => (await find(client, id))?.pid);
		const at = Date.now() + 3000;
		await (await asWorker()).request("report", {
			id,
			token: readState(id)?.jobToken as string,
			report: waiting({ at, next: at, reason: "later" }),
		});
		const row = await waitFor(async () => {
			const r = await find(client, id);
			return r?.state === "failed" ? r : undefined;
		}, 60_000);
		expect(row.error).toContain("could not be woken");
		expect(readState(id)?.wakeAt).toBeUndefined();
		await new Promise((r) => setTimeout(r, 500));
		expect((await find(client, id))?.state).toBe("failed");
	}, 90_000); // three real host starts after a 3 s wait: slow on a loaded CI runner (about 5 s alone)

	it("a reply to a waiting session starts it with the reply; a report without a wait clears wakeAt", async () => {
		const { client } = await startDaemon();
		const a = args("sleep 30");
		writeFileSync(a.sessionFile, "{}\n");
		const { id } = await client.request("dispatch", a);
		await waitFor(async () => (await find(client, id))?.pid);
		const at = Date.now() + 60_000;
		await (await asWorker()).request("report", {
			id,
			token: readState(id)?.jobToken as string,
			report: waiting({ at, next: at, reason: "later" }),
		});
		await waitFor(async () => (await find(client, id))?.reaped);
		expect(await client.request("reply", { id, text: "what now?" })).toMatchObject({ respawned: true });
		const row = await waitFor(async () => {
			const r = await find(client, id);
			return r?.pid ? r : undefined;
		});
		// not shown as waiting: it starts for the reply
		expect(row).toMatchObject({ state: "working", waitingFor: null });
		expect(readState(id)?.wakeAt).toBe(at);
		await (await asWorker()).request("report", { id, token: readState(id)?.jobToken as string, report: working });
		await waitFor(() => readState(id)?.wakeAt === undefined);
	});
});

describe("B1, B2: roost state-machine audit", () => {
	const report = (over: Record<string, unknown>) => ({
		state: "done" as const,
		status: "idle" as const,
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
	const waitReport = (at: number) =>
		report({ state: "working", status: "waiting", waitingFor: "wake", wake: { at, next: at, reason: "later" } });

	/** A worker that acknowledges every reply at once, before any run (as worker.ts does). */
	async function ackingWorker(id: string): Promise<{ conn: DaemonClient; got: string[] }> {
		const conn = await asWorker();
		const got: string[] = [];
		conn.onEvent((e) => {
			if (e.event !== "deliver" || e.id !== id) return;
			got.push(e.text);
			void conn.request("ack", { id, token: readState(id)?.jobToken as string, seq: e.seq }).catch(() => {});
		});
		return { conn, got };
	}

	it("B1: a reply that comes while the worker is let go waits, and the session starts again for it", async () => {
		const { client } = await startDaemon();
		const a = args("sleep 30");
		writeFileSync(a.sessionFile, "{}\n");
		const { id } = await client.request("dispatch", a);
		const first = await waitFor(async () => (await find(client, id))?.pid);
		// its start is over and its host answers (a report before that defers the let-go, or the let-go is called off
		// for a host not answering yet, and the reply rightly reaches the worker first)
		await waitFor(() => readState(id)?.hostToken);
		await waitFor(() => hostControl(id, "status").catch(() => undefined));
		const { conn } = await ackingWorker(id);
		// due in a minute: noteWake lets the worker go (terminate-idle is on its way when the report is answered)
		await conn.request("report", {
			id,
			token: readState(id)?.jobToken as string,
			report: waitReport(Date.now() + 60_000),
		});
		const r = await client.request("reply", { id, text: "are you there?" });
		expect(r.delivered).toBe(false);
		expect(r.saved).toBe(true);
		// not lost: the session starts again for it, long before its wake
		const back = await waitFor(async () => {
			const row = await find(client, id);
			return row?.pid && row.pid !== first ? row : undefined;
		}, 5000);
		expect(back.state).toBe("working");
		expect(readState(id)?.pendingReplies).toEqual([{ seq: 1, text: "are you there?" }]);
	});

	it("B1: a let-go the host refuses (a terminal attached) gives the held reply to the worker", async () => {
		const { client } = await startDaemon();
		const a = args("sleep 30");
		writeFileSync(a.sessionFile, "{}\n");
		const { id } = await client.request("dispatch", a);
		const first = await waitFor(async () => (await find(client, id))?.pid);
		const sock = await waitFor(() => connectHost(id, { role: "attach", cols: 80, rows: 24 }).catch(() => undefined));
		const { conn, got } = await ackingWorker(id);
		await conn.request("report", {
			id,
			token: readState(id)?.jobToken as string,
			report: waitReport(Date.now() + 60_000),
		});
		await client.request("reply", { id, text: "hello" });
		await waitFor(() => got.includes("hello"));
		await waitFor(() => (readState(id)?.pendingReplies as unknown[] | undefined)?.length === 0);
		expect((await find(client, id))?.pid).toBe(first);
		sock.destroy();
	});

	it("B1: a worker that took a reply is not reaped before it reports the run", async () => {
		process.env.ROOST_REAP_MINUTES = "0.005"; // 300 ms
		process.env.ROOST_REAP_CHECK_MS = "50";
		const { client } = await startDaemon();
		const { id } = await client.request("dispatch", args("sleep 30"));
		await waitFor(async () => (await find(client, id))?.pid);
		const { conn, got } = await ackingWorker(id);
		const token = readState(id)?.jobToken as string;
		await conn.request("report", { id, token, report: report({ summary: "all done" }) });
		expect(await client.request("reply", { id, text: "one more" })).toEqual({ delivered: true, saved: false });
		await waitFor(() => got.includes("one more"));
		await waitFor(() => (readState(id)?.pendingReplies as unknown[] | undefined)?.length === 0);
		// acked, its run not started yet: well past the idle time, still up
		await new Promise((r) => setTimeout(r, 900));
		expect((await find(client, id))?.reaped).toBe(false);
		expect((await find(client, id))?.pid).toBeTruthy();
		// the run went and ended: idle again, reaped as before
		await conn.request("report", { id, token, report: report({ state: "working", status: "busy" }) });
		await conn.request("report", { id, token, report: report({ summary: "answered" }) });
		await waitFor(async () => (await find(client, id))?.reaped);
	});

	it("B1: a wait report that comes after the worker took a reply, before its run, does not let it go", async () => {
		const { client } = await startDaemon();
		const a = args("sleep 30");
		writeFileSync(a.sessionFile, "{}\n");
		const { id } = await client.request("dispatch", a);
		const first = await waitFor(async () => (await find(client, id))?.pid);
		await waitFor(() => readState(id)?.hostToken);
		const { conn, got } = await ackingWorker(id);
		const token = readState(id)?.jobToken as string;
		await conn.request("report", { id, token, report: report({}) });
		expect(await client.request("reply", { id, text: "and then?" })).toEqual({ delivered: true, saved: false });
		await waitFor(() => got.includes("and then?"));
		await waitFor(() => (readState(id)?.pendingReplies as unknown[] | undefined)?.length === 0);
		// a report the worker had computed before the reply (its wait still pending) lands after the ack
		await conn.request("report", { id, token, report: waitReport(Date.now() + 60_000) });
		await new Promise((r) => setTimeout(r, 600));
		expect((await find(client, id))?.pid).toBe(first);
	});

	it("B1: a wait that a taken reply held back lets the worker go once the reply's window is over", async () => {
		process.env.ROOST_TOOK_REPLY_MS = "1500";
		const { client } = await startDaemon();
		const a = args("sleep 30");
		writeFileSync(a.sessionFile, "{}\n");
		const { id } = await client.request("dispatch", a);
		await waitFor(async () => (await find(client, id))?.pid);
		await waitFor(() => readState(id)?.hostToken);
		await waitFor(() => hostControl(id, "status").catch(() => undefined));
		const { conn, got } = await ackingWorker(id);
		const token = readState(id)?.jobToken as string;
		await conn.request("report", { id, token, report: report({}) });
		const sent = Date.now();
		await client.request("reply", { id, text: "/name renamed" });
		await waitFor(() => got.includes("/name renamed"));
		// the command starts no run; the only report after it is the wait, and none comes after that
		await conn.request("report", { id, token, report: waitReport(Date.now() + 60_000) });
		const gone = await waitFor(async () => {
			const r = await find(client, id);
			return r?.reaped && !r.pid ? r : undefined;
		}, 5000);
		expect(Date.now() - sent).toBeGreaterThanOrEqual(1500);
		expect(gone).toMatchObject({ state: "working", waitingFor: "wake" });
	});

	it("B1: a reply that starts no run (/name) holds the worker up only for a while", async () => {
		process.env.ROOST_REAP_MINUTES = "0.005"; // 300 ms
		process.env.ROOST_REAP_CHECK_MS = "50";
		process.env.ROOST_TOOK_REPLY_MS = "1500";
		const { client } = await startDaemon();
		const { id } = await client.request("dispatch", args("sleep 30"));
		await waitFor(async () => (await find(client, id))?.pid);
		const { conn, got } = await ackingWorker(id);
		const token = readState(id)?.jobToken as string;
		await conn.request("report", { id, token, report: report({}) });
		const sent = Date.now();
		await client.request("reply", { id, text: "/name renamed" });
		await waitFor(() => got.includes("/name renamed"));
		await conn.request("report", { id, token, report: report({ name: "renamed" }) });
		await waitFor(async () => (await find(client, id))?.reaped);
		expect(Date.now() - sent).toBeGreaterThanOrEqual(1500);
	});

	it("B2: a start that fails leaves an ended, failed row, not a working row with no process", async () => {
		const { proc, client } = await startDaemon();
		const { id } = await client.request("dispatch", args("true"));
		await waitFor(async () => (await find(client, id))?.endedAt);
		proc.kill("SIGKILL");
		await waitFor(() => exited(proc));
		// a daemon that cannot start a host: spawnHost throws
		delete process.env.ROOST_HOST_ENTRY;
		const again = await startDaemon();
		const r = await again.client.request("reply", { id, text: "go on" });
		expect(r).toMatchObject({ saved: true });
		expect(r.error).toMatch(/ROOST_HOST_ENTRY/);
		const row = await find(again.client, id);
		expect(row).toMatchObject({ state: "failed", pid: null });
		expect(row?.endedAt).toBeTypeOf("number");
		expect(row?.error).toMatch(/could not start it/);
		// the reply is kept for a later start
		expect(readState(id)?.pendingReplies).toEqual([{ seq: 1, text: "go on" }]);
		// the respawn op too
		await expect(again.client.request("respawn", { id })).rejects.toMatchObject({ code: "no_host" });
		expect(readState(id)).toMatchObject({ state: "failed" });
		expect(readState(id)?.endedAt).toBeTypeOf("number");
	});
});
