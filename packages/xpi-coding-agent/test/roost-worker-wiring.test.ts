// builtin:roost, the worker role wired to a fake xpi (its events) and a fake daemon (a socket server): what it reports,
// how a reply reaches the session and is acked, the recap on attach, the commands for the hub's peek. Ported from
// pi-roost's worker-wiring.test.ts, with the reports and replies added.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getKeybindings, setKeybindings } from "xpi-tui";
import { encodeLine, LineReader } from "../../xpi-roost/src/lib/protocol.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { LOOP_CUSTOM_TYPE, LOOP_EVENT, type LoopData } from "../src/core/loops.ts";
import { WAIT_EVENT } from "../src/core/waits.ts";
import { registerWorker } from "../src/extensions/roost/worker.ts";
import { slot } from "../src/extensions/xsession/slot.ts";

type Handler = (event: any, ctx?: any) => unknown;

const ENV = ["ROOST_JOB_DIR", "ROOST_HOME", "ROOST_AGENT_DIR", "ROOST_RUNTIME_DIR", "ROOST_JOB_TOKEN", "ROOST_RESTORE"];
const saved: Record<string, string | undefined> = {};
let dir: string;
beforeEach(() => {
	for (const k of ENV) {
		saved[k] = process.env[k];
		delete process.env[k];
	}
	dir = mkdtempSync(join(tmpdir(), "xroost-ww-"));
	process.env.ROOST_JOB_DIR = dir;
	process.env.ROOST_HOME = dir;
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
	for (const [k, v] of Object.entries(saved)) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
});

function fakePi(commands: unknown[] = [], tools: string[] = ["wait"]) {
	const handlers = new Map<string, Handler[]>();
	const entries: { type: string; data: any }[] = [];
	const sent: { text: string; opts: unknown }[] = [];
	const bus = new Map<string, ((data: unknown) => void)[]>();
	const pi = {
		events: {
			emit: (channel: string, data: unknown) => {
				for (const h of bus.get(channel) ?? []) h(data);
			},
			on: (channel: string, h: (data: unknown) => void) => {
				bus.set(channel, [...(bus.get(channel) ?? []), h]);
				return () => {};
			},
		},
		on: (name: string, h: Handler) => handlers.set(name, [...(handlers.get(name) ?? []), h]),
		registerCommand() {},
		registerEntryRenderer() {},
		registerMessageRenderer() {},
		getThinkingLevel: () => "off",
		appendEntry: (type: string, data: unknown) => entries.push({ type, data }),
		setSessionName() {},
		sendUserMessage: async (text: string, opts: unknown) => {
			sent.push({ text, opts });
		},
		getFlag: () => undefined,
		getSettings: () => ({}),
		getCommands: (): unknown[] => commands,
		getAllTools: () => tools.map((name) => ({ name })),
	};
	const emit = async (name: string, event: any = {}, ctx?: any) => {
		for (const h of handlers.get(name) ?? []) await h(event, ctx);
	};
	return { pi: pi as any, emit, entries, sent };
}

const ctxOf = (state: { idle: boolean } = { idle: true }) => ({
	hasUI: false,
	cwd: dir,
	model: { provider: "faux", id: "m1" },
	isIdle: () => state.idle,
	getContextUsage: () => ({ tokens: 1000, contextWindow: 100_000, percent: 1 }),
	modelRegistry: { isUsingOAuth: () => false, getProvider: () => undefined, find: () => undefined },
	sessionManager: {
		getSessionName: () => undefined,
		getBranch: () => [],
		getEntries: () => [],
		getSessionId: () => "sess-1",
		getSessionFile: () => undefined,
	},
	ui: { notify() {} },
});

/** A daemon that answers every request, records them, and can push replies. */
async function fakeDaemon(): Promise<{
	socket: string;
	requests: { op: string; args: any }[];
	push: (event: unknown) => void;
	close: () => Promise<void>;
}> {
	const socket = join(dir, "d.sock");
	const requests: { op: string; args: any }[] = [];
	const conns = new Set<Socket>();
	const server: Server = createServer((s) => {
		conns.add(s);
		s.on("close", () => conns.delete(s));
		s.on("error", () => {});
		const reader = new LineReader();
		s.on("data", (chunk) => {
			for (const line of reader.push(chunk)) {
				const msg = JSON.parse(line);
				requests.push({ op: msg.op, args: msg.args });
				const result =
					msg.op === "hello" ? { protocol: 1, daemon: { name: "roost", version: "x" }, capabilities: [] } : {};
				s.write(encodeLine({ id: msg.id, ok: true, result }));
			}
		});
	});
	await new Promise<void>((r) => server.listen(socket, () => r()));
	return {
		socket,
		requests,
		push: (event) => {
			for (const c of conns) c.write(encodeLine(event as never));
		},
		close: () =>
			new Promise<void>((r) => {
				for (const c of conns) c.destroy();
				server.close(() => r());
			}),
	};
}

const waitFor = async <T>(fn: () => T | undefined | false, ms = 3000): Promise<T> => {
	const start = Date.now();
	for (;;) {
		const v = fn();
		if (v) return v;
		if (Date.now() - start > ms) throw new Error("waitFor timed out");
		await new Promise((r) => setTimeout(r, 10));
	}
};

describe("worker wiring", () => {
	it("says hello as xpi, reports state, context and model with attachSignal, and hands a reply to xpi, then acks it", async () => {
		const daemon = await fakeDaemon();
		const { pi, emit, sent } = fakePi();
		process.env.ROOST_JOB_TOKEN = "t";
		expect(registerWorker(pi, { job: { id: "j1", token: "t", socket: daemon.socket }, reportIntervalMs: 20 })).toBe(
			true,
		);
		// the token does not reach the commands the agent runs
		expect(process.env.ROOST_JOB_TOKEN).toBeUndefined();
		const state = { idle: true };
		const ctx = ctxOf(state);
		try {
			await emit("session_start", { reason: "startup" }, ctx);
			const report = await waitFor(() => daemon.requests.find((r) => r.op === "report"));
			expect(daemon.requests[0]).toMatchObject({ op: "hello", args: { agent: { name: "xpi" } } });
			expect(report.args).toMatchObject({ id: "j1", token: "t" });
			expect(report.args.report).toMatchObject({
				model: "faux/m1",
				thinking: "off",
				context: { tokens: 1000, window: 100_000, percent: 1 },
				attachSignal: true,
			});

			// a reply while idle starts a turn and is acked
			daemon.push({ event: "deliver", id: "j1", seq: 1, text: "run the tests" });
			await waitFor(() => sent.length === 1);
			expect(sent[0]).toEqual({ text: "run the tests", opts: { expandPromptTemplates: true } });
			await waitFor(() => daemon.requests.find((r) => r.op === "ack"));
			expect(daemon.requests.find((r) => r.op === "ack")!.args).toEqual({ id: "j1", token: "t", seq: 1 });
			// another job's reply is not this session's
			daemon.push({ event: "deliver", id: "other", seq: 2, text: "nope" });

			// working: the state goes out; a steering reply joins the turn
			state.idle = false;
			await emit("agent_start", {}, ctx);
			await waitFor(() => daemon.requests.some((r) => r.op === "report" && r.args.report.state === "working"));
			daemon.push({ event: "deliver", id: "j1", seq: 3, text: "use pnpm", mode: "steer" });
			await waitFor(() => sent.length === 2);
			expect(sent[1]).toEqual({ text: "use pnpm", opts: { deliverAs: "steer", expandPromptTemplates: true } });

			// the turn ends: done
			await emit(
				"message_end",
				{ message: { role: "assistant", content: [{ type: "text", text: "All green." }], stopReason: "stop" } },
				ctx,
			);
			state.idle = true;
			await emit("agent_settled", { aborted: false }, ctx);
			const done = await waitFor(() =>
				daemon.requests.find((r) => r.op === "report" && r.args.report.state === "done"),
			);
			expect(done.args.report.summary).toContain("All green.");
			expect(sent.map((s) => s.text)).not.toContain("nope");
		} finally {
			await emit("session_shutdown", {}, ctx);
			await daemon.close();
		}
	});

	it("xsession: says the capability, joins after the first report with the effective inbound, and hands the xs-* events to it", async () => {
		const daemon = await fakeDaemon();
		const { pi, emit } = fakePi();
		const events: unknown[] = [];
		slot().workerEvents = {
			join: () => ({ inbound: "hold", inbox: true }),
			onEvent: (e) => events.push(e),
			onUnsupported: () => {},
		};
		process.env.ROOST_JOB_TOKEN = "t";
		registerWorker(pi, { job: { id: "j1", token: "t", socket: daemon.socket }, reportIntervalMs: 20 });
		const ctx = ctxOf();
		try {
			await emit("session_start", { reason: "startup" }, ctx);
			const join = await waitFor(() => daemon.requests.find((r) => r.op === "xs-join"));
			expect(join.args).toEqual({ inbound: "hold", inbox: true });
			expect(daemon.requests[0]?.args.capabilities).toContain("xsession");
			expect(daemon.requests.findIndex((r) => r.op === "report")).toBeLessThan(
				daemon.requests.findIndex((r) => r.op === "xs-join"),
			);
			daemon.push({
				event: "xs-held",
				to: "roost:j1",
				count: 1,
				from: { address: "roost:3fa91c2e", name: "api" },
				preview: "p",
			});
			await waitFor(() => events.length === 1);
			expect(events[0]).toMatchObject({ event: "xs-held" });
			// the tools reach the daemon on the same connection
			expect(slot().worker?.joined()).toBe(true);
			await slot().worker?.request("xs-list", {});
			expect(daemon.requests.some((r) => r.op === "xs-list")).toBe(true);
		} finally {
			slot().workerEvents = undefined;
			slot().worker = undefined;
			await emit("session_shutdown", {}, ctx);
			await daemon.close();
		}
	});

	it("without xsession the worker does not say the capability and does not join", async () => {
		const daemon = await fakeDaemon();
		const { pi, emit } = fakePi();
		slot().workerEvents = undefined;
		process.env.ROOST_JOB_TOKEN = "t";
		registerWorker(pi, { job: { id: "j1", token: "t", socket: daemon.socket }, reportIntervalMs: 20 });
		const ctx = ctxOf();
		try {
			await emit("session_start", { reason: "startup" }, ctx);
			await waitFor(() => daemon.requests.find((r) => r.op === "report"));
			expect(daemon.requests[0]?.args.capabilities).not.toContain("xsession");
			expect(daemon.requests.some((r) => r.op === "xs-join")).toBe(false);
		} finally {
			slot().worker = undefined;
			await emit("session_shutdown", {}, ctx);
			await daemon.close();
		}
	});

	it("/continue that ran nothing reports the row done at once, with why; a busy one changes nothing", async () => {
		const daemon = await fakeDaemon();
		const { pi, emit } = fakePi();
		registerWorker(pi, { job: { id: "j1", token: "t", socket: daemon.socket }, reportIntervalMs: 20 });
		const ctx = ctxOf();
		try {
			await emit("session_start", { reason: "startup" }, ctx);
			await waitFor(() => daemon.requests.find((r) => r.op === "report"));
			await emit("continue_skipped", { reason: "busy", message: "A run is in progress." }, ctx);
			await new Promise((r) => setTimeout(r, 50));
			expect(daemon.requests.some((r) => r.op === "report" && r.args.report.state === "done")).toBe(false);
			await emit(
				"continue_skipped",
				{ reason: "finished", message: "Nothing to continue: the last run finished." },
				ctx,
			);
			const done = await waitFor(() =>
				daemon.requests.find((r) => r.op === "report" && r.args.report.state === "done"),
			);
			expect(done.args.report).toMatchObject({
				status: "idle",
				summary: "Nothing to continue: the last run finished.",
			});
		} finally {
			await emit("session_shutdown", {}, ctx);
			await daemon.close();
		}
	});

	it("spec 02: a pending wait is reported as a wake, with when the wait extension next looks at it", async () => {
		const daemon = await fakeDaemon();
		const { pi, emit } = fakePi();
		registerWorker(pi, { job: { id: "j1", token: "t", socket: daemon.socket }, reportIntervalMs: 20 });
		const at = Date.now() - 60_000;
		const wakeAt = Date.now() + 3_600_000;
		const branch: any[] = [];
		const ctx = {
			...ctxOf(),
			sessionManager: { ...ctxOf().sessionManager, getBranch: () => branch, getEntries: () => branch },
		};
		const reports = () => daemon.requests.filter((r) => r.op === "report").map((r) => r.args.report);
		try {
			await emit("session_start", { reason: "startup" }, ctx);
			await emit("agent_start");
			branch.push({
				type: "custom",
				id: "w",
				customType: "xpi.wait",
				data: {
					id: "w1",
					at,
					wakeAt,
					reason: "wait for CI",
					check: { command: "true", everyMs: 120_000, timeoutMs: 1 },
				},
			});
			await emit("agent_settled", { aborted: false }, ctx);
			// before the extension says: the first check, which has passed (it checks now; not let go)
			const first = await waitFor(() => reports().find((r) => r.waitingFor === "wake"));
			expect(first).toMatchObject({
				state: "working",
				status: "waiting",
				wake: { at: wakeAt, next: at + 120_000, every: 120_000, reason: "wait for CI" },
			});
			pi.events.emit(WAIT_EVENT, { id: "w1", next: Date.now() + 120_000 });
			await waitFor(() => reports().find((r) => r.wake && r.wake.next > Date.now()));
			// the wait ended: the next report has none
			branch.push({
				type: "custom",
				id: "k",
				customType: "xpi.wake",
				data: { id: "w1", at: Date.now(), why: "check" },
			});
			pi.events.emit(WAIT_EVENT, { id: "w1", ended: true });
			const after = await waitFor(() => {
				const last = reports().at(-1);
				return last && last.waitingFor !== "wake" ? last : undefined;
			});
			expect(after.wake).toBeNull();
		} finally {
			await emit("session_shutdown", {}, ctx);
			await daemon.close();
		}
	});

	describe("xpi-loop part 3: a loop is reported as a wake", () => {
		const NOW = Date.now();
		const loop = (over: Partial<LoopData> = {}): LoopData => ({
			id: "L1",
			state: "active",
			kind: "fixed",
			prompt: "check",
			startedAt: NOW - 60_000,
			expiresAt: NOW + 24 * 3_600_000,
			maxIterations: 100,
			everyMs: 300_000,
			periodMs: 285_000,
			anchor: NOW - 60_000,
			nextAt: NOW + 3_600_000,
			owner: "sess-1",
			iterations: 7,
			skipped: 0,
			quietStreak: 0,
			usage: { runs: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, cost: 0 },
			...over,
		});
		const snapshot = (data: LoopData) => ({
			type: "custom",
			id: `l${Math.random()}`,
			customType: LOOP_CUSTOM_TYPE,
			data,
		});

		async function session(tools: string[], branch: any[]) {
			const daemon = await fakeDaemon();
			const { pi, emit } = fakePi([], tools);
			registerWorker(pi, { job: { id: "j1", token: "t", socket: daemon.socket }, reportIntervalMs: 20 });
			const ctx = {
				...ctxOf(),
				sessionManager: { ...ctxOf().sessionManager, getBranch: () => branch, getEntries: () => branch },
			};
			const reports = () => daemon.requests.filter((r) => r.op === "report").map((r) => r.args.report);
			await emit("session_start", { reason: "startup" }, ctx);
			return { daemon, pi, emit, ctx, reports };
		}

		it("the worker reports the loop's wake: at = expiresAt, next = nextAt, every = the period, the run number in the reason", async () => {
			const data = loop();
			const s = await session(["loop_next"], [snapshot(data)]);
			try {
				s.pi.events.emit(LOOP_EVENT, { id: "L1", next: data.nextAt });
				const r = await waitFor(() => s.reports().find((x) => x.waitingFor === "wake"));
				expect(r).toMatchObject({
					state: "working",
					status: "waiting",
					wake: { at: data.expiresAt, next: data.nextAt, every: 285_000, reason: "loop L1 · run 8 of 100" },
				});
			} finally {
				await s.emit("session_shutdown", {}, s.ctx);
				await s.daemon.close();
			}
		});

		it("a self-paced loop reports every = its last delay; no wake while a run goes; none when the loop ends", async () => {
			const branch: any[] = [
				snapshot(
					loop({ kind: "self", everyMs: undefined, periodMs: undefined, anchor: undefined, lastDelayMs: 600_000 }),
				),
			];
			const s = await session(["loop_next"], branch);
			try {
				s.pi.events.emit(LOOP_EVENT, { id: "L1", next: branch[0].data.nextAt });
				const woke = await waitFor(() => s.reports().find((x) => x.wake));
				expect(woke.wake.every).toBe(600_000);
				// a tick runs: the report says busy and carries no wake
				await s.emit("agent_start");
				const busy = await waitFor(() => s.reports().findLast((x) => x.status === "busy"));
				expect(busy.wake).toBeNull();
				await s.emit("agent_settled", { aborted: false }, s.ctx);
				await waitFor(() => s.reports().findLast((x) => x.wake)?.wake);
				// the loop ends
				branch.push(snapshot(loop({ state: "ended", endedWhy: "stopped", nextAt: undefined })));
				s.pi.events.emit(LOOP_EVENT, { id: "L1", ended: true });
				const after = await waitFor(() => {
					const last = s.reports().at(-1);
					return last && last.waitingFor !== "wake" ? last : undefined;
				});
				expect(after.wake).toBeNull();
			} finally {
				await s.emit("session_shutdown", {}, s.ctx);
				await s.daemon.close();
			}
		});

		it("with a wait pending only the wait is reported (the loop gives way, as it defers its runs); the loop follows when the wait ends", async () => {
			const waitData = { id: "w1", at: NOW, wakeAt: NOW + 7_200_000, reason: "wait for CI" };
			const branch: any[] = [
				snapshot(loop({ nextAt: NOW - 1000 })),
				{ type: "custom", id: "w", customType: "xpi.wait", data: waitData },
			];
			const s = await session(["loop_next", "wait"], branch);
			try {
				s.pi.events.emit(WAIT_EVENT, { id: "w1", next: waitData.wakeAt });
				const first = await waitFor(() => s.reports().findLast((x) => x.wake));
				// even though the loop's slot is overdue (it waits behind the wait), the wait is the one reported
				expect(first.wake.reason).toBe("wait for CI");
				branch.push({ type: "custom", id: "k", customType: "xpi.wake", data: { id: "w1", at: NOW, why: "due" } });
				s.pi.events.emit(WAIT_EVENT, { id: "w1", ended: true });
				const second = await waitFor(() => {
					const r = s.reports().findLast((x) => x.wake);
					return r?.wake.reason === "loop L1 · run 8 of 100" ? r : undefined;
				});
				expect(second.wake.at).toBe(loop().expiresAt);
			} finally {
				await s.emit("session_shutdown", {}, s.ctx);
				await s.daemon.close();
			}
		});

		it("no wake between the tick being sent and the run ending, even though the session looks idle (B1)", async () => {
			const data = loop();
			const nextAt = data.nextAt as number;
			const branch: any[] = [snapshot(data)];
			const s = await session(["loop_next"], branch);
			try {
				s.pi.events.emit(LOOP_EVENT, { id: "L1", next: nextAt });
				await waitFor(() => s.reports().find((x) => x.wake));
				// the extension sends a tick: nothing in the tracker says a run goes yet (ctx.isIdle() is true here)
				const mark = s.daemon.requests.length;
				s.pi.events.emit(LOOP_EVENT, { id: "L1", running: true });
				branch.push(snapshot({ ...data, iterations: 8, nextAt: nextAt + 300_000 }));
				// anything that makes the worker report in the window (an interval, a message) carries no wake
				await s.emit("message_end", { message: { role: "assistant", content: [], usage: {} } }, s.ctx);
				await new Promise((r) => setTimeout(r, 150));
				const inWindow = s.daemon.requests.slice(mark).filter((r) => r.op === "report");
				expect(inWindow.length).toBeGreaterThan(0);
				expect(inWindow.every((r) => !r.args.report.wake)).toBe(true);
				// the run settles and the extension arms again: the new time is reported
				await s.emit("agent_start");
				await s.emit("agent_settled", { aborted: false }, s.ctx);
				s.pi.events.emit(LOOP_EVENT, { id: "L1", next: nextAt + 300_000 });
				const after = await waitFor(() => s.reports().findLast((x) => x.wake?.next === nextAt + 300_000));
				expect(after.wake.reason).toBe("loop L1 · run 9 of 100");
			} finally {
				await s.emit("session_shutdown", {}, s.ctx);
				await s.daemon.close();
			}
		});

		it("no wake while the session is busy (not idle), a fallback for a tick the tracker does not know yet", async () => {
			const data = loop();
			const branch: any[] = [snapshot(data)];
			const state = { idle: false };
			const daemon = await fakeDaemon();
			const { pi, emit } = fakePi([], ["loop_next"]);
			registerWorker(pi, { job: { id: "j1", token: "t", socket: daemon.socket }, reportIntervalMs: 20 });
			const base = ctxOf(state);
			const ctx = {
				...base,
				sessionManager: { ...base.sessionManager, getBranch: () => branch, getEntries: () => branch },
			};
			try {
				await emit("session_start", { reason: "startup" }, ctx);
				pi.events.emit(LOOP_EVENT, { id: "L1", next: data.nextAt });
				await waitFor(() => daemon.requests.find((r) => r.op === "report"));
				await new Promise((r) => setTimeout(r, 100));
				expect(daemon.requests.filter((r) => r.op === "report").every((r) => !r.args.report.wake)).toBe(true);
				state.idle = true;
				pi.events.emit(LOOP_EVENT, { id: "L1", next: data.nextAt });
				await waitFor(() => daemon.requests.find((r) => r.op === "report" && r.args.report.wake));
			} finally {
				await emit("session_shutdown", {}, ctx);
				await daemon.close();
			}
		});

		it("reports nothing without the loop_next tool, for a copy another session owns, or when the next run would be after the expiry", async () => {
			for (const [tools, data] of [
				[["wait"], loop()],
				[["loop_next"], loop({ owner: "someone-else" })],
				[["loop_next"], loop({ expiresAt: NOW + 1_000_000, nextAt: NOW + 2_000_000 })],
			] as const) {
				const s = await session([...tools], [snapshot(data)]);
				try {
					s.pi.events.emit(LOOP_EVENT, { id: "L1", next: data.nextAt });
					await waitFor(() => s.reports().length > 0);
					await new Promise((r) => setTimeout(r, 80));
					expect(s.reports().every((x) => x.wake === null || x.wake === undefined)).toBe(true);
				} finally {
					await s.emit("session_shutdown", {}, s.ctx);
					await s.daemon.close();
				}
			}
		});
	});

	it("the recap sees the tracker's settled state of the same event (questions, tools)", async () => {
		const { pi, emit, entries } = fakePi();
		registerWorker(pi, { job: { id: "j1", token: "t", socket: join(dir, "no-daemon.sock") } });
		const ctx = ctxOf();
		await emit("session_start", { reason: "startup" }, ctx);
		await emit("agent_start");
		await emit("tool_execution_start", { toolName: "bash" }, ctx);
		await emit("tool_execution_end", { toolName: "bash" });
		await emit(
			"message_end",
			{ message: { role: "assistant", content: [{ type: "text", text: "Tabs or spaces?" }], stopReason: "stop" } },
			ctx,
		);
		await emit("agent_settled", { aborted: false }, ctx);
		writeFileSync(join(dir, "attached.json"), JSON.stringify({ attached: true }));
		process.emit("SIGUSR2" as never);
		await new Promise((r) => setTimeout(r, 20));
		expect(entries).toHaveLength(1);
		expect(entries[0]!.type).toBe("roost-recap");
		expect(entries[0]!.data.text).toBe("1 turn finished · tools: bash · asked: Tabs or spaces?");
		// attached already: the next signal (a takeover) does not repeat it
		process.emit("SIGUSR2" as never);
		await new Promise((r) => setTimeout(r, 20));
		expect(entries).toHaveLength(1);
		await emit("session_shutdown");
	});

	it("M61: session_start writes the session's commands to commands.json, bounded, and never breaks the worker", async () => {
		const many = Array.from({ length: 400 }, (_, i) => ({
			name: `c${i}`,
			description: i === 0 ? `${"long ".repeat(100)}\nsecond line` : "d",
			source: "extension",
			sourceInfo: {},
		}));
		const { pi, emit } = fakePi(many);
		registerWorker(pi, { job: { id: "j2", token: "t", socket: join(dir, "no-daemon.sock") } });
		mkdirSync(join(dir, "jobs", "j2"), { recursive: true });
		const ctx = ctxOf();
		await emit("session_start", { reason: "startup" }, ctx);
		const list = JSON.parse(readFileSync(join(dir, "jobs", "j2", "commands.json"), "utf8")) as {
			name: string;
			description?: string;
			source: string;
		}[];
		expect(list).toHaveLength(300);
		expect(list[0]!.description!.length).toBeLessThanOrEqual(200);
		expect(list[0]!.description).not.toContain("\n");
		expect(list[1]).toEqual({ name: "c1", description: "d", source: "extension" });
		await emit("session_shutdown");
		// getCommands throwing, or no job directory: the worker carries on
		const bad = fakePi();
		bad.pi.getCommands = () => {
			throw new Error("boom");
		};
		registerWorker(bad.pi, { job: { id: "j3", token: "t", socket: join(dir, "no-daemon.sock") } });
		await expect(bad.emit("session_start", { reason: "startup" }, ctx)).resolves.toBeUndefined();
		expect(existsSync(join(dir, "jobs", "j3", "commands.json"))).toBe(false);
		await bad.emit("session_shutdown");
	});

	it("without a job identity it registers nothing", () => {
		const { pi } = fakePi();
		let registered = 0;
		pi.on = () => registered++;
		expect(registerWorker(pi)).toBe(false);
		expect(registered).toBe(0);
	});

	it("an attached session's keys: the user's keybindings detach, a dialog keeps all but app.suspend", async () => {
		const before = getKeybindings();
		setKeybindings(new KeybindingsManager({ "app.suspend": "ctrl+b" }));
		const { pi, emit } = fakePi();
		let detached = 0;
		registerWorker(pi, {
			job: { id: "j4", token: "t", socket: join(dir, "no-daemon.sock") },
			detach: () => detached++,
		});
		let input: ((data: string) => { consume?: boolean } | undefined) | undefined;
		let unsubscribed = false;
		const ctx = {
			...ctxOf(),
			hasUI: true,
			ui: {
				notify() {},
				setWidget() {},
				getEditorText: () => "",
				setEditorText() {},
				onTerminalInput: (h: typeof input) => {
					input = h;
					return () => {
						unsubscribed = true;
					};
				},
			},
		};
		try {
			await emit("session_start", { reason: "startup" }, ctx);
			expect(input!("\x1a")).toBeUndefined();
			expect(input!("\x02")).toEqual({ consume: true });
			await emit("ui_prompt_start", { kind: "select", title: "Pick" });
			expect(input!("\x1b[D")).toBeUndefined();
			expect(input!("\x02")).toEqual({ consume: true });
			await emit("ui_prompt_end", { kind: "select" });
			expect(input!("\x1b[D")).toEqual({ consume: true });
			expect(detached).toBe(3);
		} finally {
			await emit("session_shutdown");
			setKeybindings(before);
		}
		expect(unsubscribed).toBe(true);
	});
});
