// notify: the daemon's notifications (decision 22): the settle delay, the events, the environment-only contract, the limits.
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type RoostConfig, userSettingsReader } from "../src/lib/config.ts";
import { cleanNotifyText, createNotifier, NOTIFY_TEXT_MAX, type Notifier } from "../src/lib/notify.ts";
import { TEST_DIR_PREFIX } from "../src/lib/orphans.ts";
import type { JobRow } from "../src/lib/protocol.ts";
import { createSink, type SeenState } from "../src/lib/sink.ts";
import { manualClock } from "./support/clock.ts";
import { jobRow } from "./support/xs-harness.ts";

let dir: string;
let out: string;
let notifier: Notifier | undefined;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), `${TEST_DIR_PREFIX}nt-`));
	out = join(dir, "env.txt");
});
afterEach(() => {
	notifier?.stop();
	notifier = undefined;
	rmSync(dir, { recursive: true, force: true });
});

async function waitFor<T>(fn: () => T | undefined | false, timeout = 8000): Promise<T> {
	const start = Date.now();
	for (;;) {
		const v = fn();
		if (v) return v;
		if (Date.now() - start > timeout) throw new Error("waitFor timed out");
		await new Promise((r) => setTimeout(r, 20));
	}
}

type Cfg = Pick<RoostConfig, "notifyCommand" | "notifyOn" | "notifySettleSeconds">;

function setup(
	over: Partial<Cfg> = {},
	extra: { restartScheduled?: (id: string) => boolean; maxRunning?: number; timeoutMs?: number } = {},
) {
	const m = manualClock(1_000_000);
	const sink = createSink();
	const jobs = new Map<string, JobRow>();
	const logs: { level: string; msg: string }[] = [];
	const cfg: Cfg = {
		notifyCommand: `env > '${out}.tmp' && mv '${out}.tmp' '${out}'`,
		notifyOn: ["needs_input", "done", "failed", "held"],
		notifySettleSeconds: 10,
		...over,
	};
	notifier = createNotifier({
		sink,
		clock: m.clock,
		settings: () => cfg,
		row: (id) => jobs.get(id),
		restartScheduled: extra.restartScheduled ?? (() => false),
		log: (level, msg) => logs.push({ level, msg }),
		cwd: dir,
		maxRunning: extra.maxRunning,
		timeoutMs: extra.timeoutMs,
	});
	const seen = (r: JobRow): SeenState => ({
		state: r.state,
		waitingFor: r.waitingFor,
		question: r.question,
		status: r.status,
	});
	/** A row changes: the daemon's noteState emits the new row and the previous state. */
	const change = (id: string, over: Partial<JobRow>) => {
		const before = jobs.get(id) ?? jobRow(id, { state: "working", status: "busy" });
		const next = { ...before, ...over };
		jobs.set(id, next);
		sink.emit({ kind: "state", row: next, prev: seen(before) });
	};
	jobs.set("j1", jobRow("j1", { name: "worker", state: "working", status: "busy", cwd: "/proj/x" }));
	return { m, sink, jobs, logs, cfg, change };
}

const readEnv = (): Record<string, string> =>
	Object.fromEntries(
		readFileSync(out, "utf8")
			.split("\n")
			.filter((l) => l.startsWith("ROOST_NOTIFY_"))
			.map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
	);

describe("the events and the settle delay", () => {
	it("tells of a question only if the session still waits for the same thing after the settle delay", async () => {
		const t = setup();
		t.change("j1", { state: "blocked", status: "idle", waitingFor: "question", question: "which database?" });
		t.m.advance(9_000);
		expect(t.m.pending()).toBe(1);
		expect(existsSync(out)).toBe(false);
		t.m.advance(1_001);
		await waitFor(() => existsSync(out));
		expect(readEnv()).toEqual({
			ROOST_NOTIFY_EVENT: "needs_input",
			ROOST_NOTIFY_ID: "j1",
			ROOST_NOTIFY_NAME: "worker",
			ROOST_NOTIFY_CWD: "/proj/x",
			ROOST_NOTIFY_TEXT: "which database?",
		});
	});

	it("a state that changes back in the delay cancels it", async () => {
		const t = setup();
		t.change("j1", { state: "blocked", status: "idle", waitingFor: "question", question: "q?" });
		t.m.advance(5_000);
		t.change("j1", { state: "working", status: "busy", waitingFor: null, question: null });
		t.m.advance(60_000);
		await new Promise((r) => setTimeout(r, 150));
		expect(existsSync(out)).toBe(false);
		expect(t.m.pending()).toBe(0);
	});

	it("a dialog and the first prompt need you too; a change of what it waits for starts the delay again", async () => {
		const t = setup({ notifySettleSeconds: 3 });
		t.change("j1", { state: "blocked", status: "idle", waitingFor: "dialog" });
		t.m.advance(2_000);
		t.change("j1", { waitingFor: "question", question: "now a question" });
		t.m.advance(2_999);
		expect(existsSync(out)).toBe(false);
		t.m.advance(2);
		await waitFor(() => existsSync(out));
		expect(readEnv().ROOST_NOTIFY_TEXT).toBe("now a question");
	});

	it("a settle delay of 0 tells at once", async () => {
		const t = setup({ notifySettleSeconds: 0 });
		t.change("j1", { state: "blocked", status: "idle", waitingFor: "question", question: "now?" });
		await waitFor(() => existsSync(out));
		expect(readEnv().ROOST_NOTIFY_EVENT).toBe("needs_input");
	});

	it("tells of a finished session after 2 seconds, with its summary", async () => {
		const t = setup();
		t.change("j1", { state: "done", status: "idle", summary: "refactored the parser" });
		t.m.advance(1_999);
		expect(existsSync(out)).toBe(false);
		t.m.advance(2);
		await waitFor(() => existsSync(out));
		expect(readEnv()).toMatchObject({ ROOST_NOTIFY_EVENT: "done", ROOST_NOTIFY_TEXT: "refactored the parser" });
	});

	it("tells of a failure after 2 seconds, with its error; a state that comes back to work in the delay is not a failure", async () => {
		const t = setup();
		t.change("j1", { state: "failed", status: null, error: "exited with code 1" });
		t.m.advance(2_001);
		await waitFor(() => existsSync(out));
		expect(readEnv()).toMatchObject({ ROOST_NOTIFY_EVENT: "failed", ROOST_NOTIFY_TEXT: "exited with code 1" });
		rmSync(out);
		t.change("j1", { state: "working", status: "busy", error: null });
		t.change("j1", { state: "failed", status: null, error: "again" });
		t.m.advance(1_000);
		t.change("j1", { state: "working", status: "busy" });
		t.m.advance(5_000);
		await new Promise((r) => setTimeout(r, 150));
		expect(existsSync(out)).toBe(false);
	});

	it("does not tell of a failure while the daemon will restart the session, and does when the restart budget runs out", async () => {
		let scheduled = true;
		const t = setup({}, { restartScheduled: () => scheduled });
		// a crash: the daemon keeps it "working" with a restart coming; if it did show failed, the check at the end skips it
		t.change("j1", { state: "failed", status: null, error: "crashed" });
		t.m.advance(2_001);
		await new Promise((r) => setTimeout(r, 150));
		expect(existsSync(out)).toBe(false);
		// the budget ran out: it stays failed with no restart waiting
		scheduled = false;
		t.change("j1", { state: "working", status: "busy" });
		t.change("j1", { state: "failed", status: null, error: "crashed, not restarted again" });
		t.m.advance(2_001);
		await waitFor(() => existsSync(out));
		expect(readEnv()).toMatchObject({
			ROOST_NOTIFY_EVENT: "failed",
			ROOST_NOTIFY_TEXT: "crashed, not restarted again",
		});
	});

	it("does not tell of a row that is being restarted onto a new build, nor of shell jobs, nor of its first sighting", async () => {
		const t = setup();
		t.sink.emit({
			kind: "state",
			row: jobRow("k", { state: "failed", status: null, restarting: true }),
			prev: { state: "working", waitingFor: null, question: null, status: "busy" },
		});
		t.sink.emit({
			kind: "state",
			row: jobRow("s", { kind: "shell", state: "failed", status: null }),
			prev: { state: "working", waitingFor: null, question: null, status: "busy" },
		});
		t.sink.emit({ kind: "state", row: jobRow("n", { state: "failed", status: null }), prev: undefined });
		t.m.advance(60_000);
		await new Promise((r) => setTimeout(r, 150));
		expect(existsSync(out)).toBe(false);
	});

	it("tells of a held message at once, with the first line", async () => {
		const t = setup();
		t.sink.emit({ kind: "held", id: "roost:fb7c2e41", name: "docs", cwd: "/proj/docs", text: "please review" });
		await waitFor(() => existsSync(out));
		expect(readEnv()).toEqual({
			ROOST_NOTIFY_EVENT: "held",
			ROOST_NOTIFY_ID: "roost:fb7c2e41",
			ROOST_NOTIFY_NAME: "docs",
			ROOST_NOTIFY_CWD: "/proj/docs",
			ROOST_NOTIFY_TEXT: "please review",
		});
		void t;
	});
});

describe("settings", () => {
	it("tells nothing without a command, and only of the events in notifyOn", async () => {
		const t = setup({ notifyCommand: "" });
		t.sink.emit({ kind: "held", id: "a", name: "n", cwd: "", text: "t" });
		await new Promise((r) => setTimeout(r, 100));
		expect(existsSync(out)).toBe(false);
		t.cfg.notifyCommand = `env > '${out}.tmp' && mv '${out}.tmp' '${out}'`;
		t.cfg.notifyOn = ["done"];
		t.sink.emit({ kind: "held", id: "a", name: "n", cwd: "", text: "t" });
		t.change("j1", { state: "blocked", status: "idle", waitingFor: "question", question: "q" });
		t.m.advance(20_000);
		await new Promise((r) => setTimeout(r, 100));
		expect(existsSync(out)).toBe(false);
		t.change("j1", { state: "done", status: "idle" });
		t.m.advance(3_000);
		await waitFor(() => existsSync(out));
	});

	it("reads the user's settings again when the file changes, not at each use", () => {
		const agent = mkdtempSync(join(tmpdir(), `${TEST_DIR_PREFIX}ns-`));
		try {
			const file = join(agent, "settings.json");
			const read = userSettingsReader(agent);
			expect(read().roost.notifyCommand).toBe("");
			expect(read().roost.notifySettleSeconds).toBe(10);
			expect(read().xsession.inbound).toBe("accept");
			writeFileSync(
				file,
				JSON.stringify({
					roost: {
						notifyCommand: " /usr/local/bin/tell ",
						notifyOn: ["done", "held", "nonsense"],
						notifySettleSeconds: 3,
					},
					xsession: { inbound: "refuse", holdHours: 2, mailboxDays: 99 },
				}),
			);
			const a = read();
			expect(a.roost).toMatchObject({
				notifyCommand: "/usr/local/bin/tell",
				notifyOn: ["done", "held"],
				notifySettleSeconds: 3,
			});
			expect(a.xsession).toEqual({ inbound: "refuse", holdHours: 2, mailboxDays: 7 });
			// unchanged file: the very same object, no read
			expect(read()).toBe(a);
			writeFileSync(file, JSON.stringify({ roost: { notifyCommand: "other" } }));
			utimesSync(file, new Date(), new Date(Date.now() + 5000));
			expect(read().roost.notifyCommand).toBe("other");
			// a bad value of xsession.inbound fails closed
			writeFileSync(file, JSON.stringify({ xsession: { inbound: "whatever" } }));
			utimesSync(file, new Date(), new Date(Date.now() + 9000));
			expect(read().xsession.inbound).toBe("hold");
		} finally {
			rmSync(agent, { recursive: true, force: true });
		}
	});

	it("keeps the notify keys out of a project's settings (user only)", async () => {
		const { mergeConfig } = await import("../src/lib/config.ts");
		const merged = mergeConfig(
			{ notifyCommand: "mine" },
			{ notifyCommand: "theirs", notifyOn: ["done"], notifySettleSeconds: 1 },
		);
		expect(merged).toMatchObject({ notifyCommand: "mine", notifySettleSeconds: 10 });
		expect(merged.notifyOn).toHaveLength(4);
	});
});

describe("the command's contract", () => {
	it("gets data in the environment only: a name with $(...) and ; is data, never part of the command", async () => {
		const marker = join(dir, "pwned");
		const t = setup({ notifySettleSeconds: 0 });
		const nasty = `evil $(touch ${marker}); touch ${marker} \`touch ${marker}\` "quoted" 'single'`;
		t.jobs.set(
			"j1",
			jobRow("j1", { name: nasty, state: "working", status: "busy", cwd: `/proj/$(touch ${marker})` }),
		);
		t.change("j1", {
			state: "blocked",
			status: "idle",
			waitingFor: "question",
			question: `q; $(touch ${marker})\n\x1b]9;x\x07 next`,
		});
		await waitFor(() => existsSync(out));
		const env = readEnv();
		expect(existsSync(marker)).toBe(false);
		// no control character, no ;: the text of the hub's OSC notifications
		expect(env.ROOST_NOTIFY_TEXT).toBe(cleanNotifyText(`q; $(touch ${marker})\n\x1b]9;x\x07 next`));
		expect(env.ROOST_NOTIFY_TEXT).toContain(`$(touch ${marker})`);
		expect(env.ROOST_NOTIFY_TEXT).not.toMatch(/[\x00-\x1f\x7f-\x9f;]/);
		expect(env.ROOST_NOTIFY_NAME).not.toMatch(/[;\x00-\x1f]/);
		expect(env.ROOST_NOTIFY_CWD).toBe(`/proj/$(touch ${marker})`);
	});

	it("cleans and cuts text as the hub's notifications do", () => {
		expect(cleanNotifyText("a;b\x1b[31mc\x07\n d")).toBe("a b [31mc  d");
		expect(cleanNotifyText(null)).toBe("");
		expect(cleanNotifyText("x".repeat(500))).toHaveLength(NOTIFY_TEXT_MAX);
		expect(cleanNotifyText("\x9c\x9c;")).toBe("");
	});

	it("runs in the directory it is given (the user's home in the daemon) with the notify variables in its environment", async () => {
		const t = setup({ notifyCommand: `pwd > '${out}.cwd' && env > '${out}.tmp' && mv '${out}.tmp' '${out}'` });
		t.sink.emit({ kind: "held", id: "x", name: "n", cwd: "", text: "t" });
		await waitFor(() => existsSync(out));
		expect(readFileSync(`${out}.cwd`, "utf8").trim().endsWith(dir.split("/").pop()!)).toBe(true);
		expect(readFileSync(out, "utf8")).toContain("ROOST_NOTIFY_EVENT=held");
	});

	it("does not tell of the same (id, event, text) twice within 60 seconds", async () => {
		const t = setup({ notifyCommand: `echo x >> '${out}'` });
		const held = { kind: "held", id: "a", name: "n", cwd: "", text: "same" } as const;
		t.sink.emit(held);
		await waitFor(() => existsSync(out) && readFileSync(out, "utf8").includes("x"));
		t.sink.emit(held);
		t.m.advance(59_000);
		t.sink.emit(held);
		t.sink.emit({ ...held, text: "different" });
		await waitFor(() => readFileSync(out, "utf8").split("\n").filter(Boolean).length === 2);
		await new Promise((r) => setTimeout(r, 150));
		expect(readFileSync(out, "utf8").split("\n").filter(Boolean)).toHaveLength(2);
		t.m.advance(2_000);
		t.sink.emit(held);
		await waitFor(() => readFileSync(out, "utf8").split("\n").filter(Boolean).length === 3);
	});

	it("runs at most 4 at a time, logs and drops the rest; kills a command after 15 seconds", async () => {
		const t = setup({ notifyCommand: `sleep 30` });
		for (let i = 0; i < 6; i++) t.sink.emit({ kind: "held", id: `a${i}`, name: "n", cwd: "", text: `t${i}` });
		expect(notifier!.running()).toBe(4);
		expect(t.logs.filter((l) => /too many running/.test(l.msg))).toHaveLength(2);
		t.m.advance(15_001);
		await waitFor(() => notifier!.running() === 0);
		expect(t.logs.filter((l) => /timed out/.test(l.msg)).length).toBe(4);
	});

	it("a command that fails or cannot start is logged, nothing else", async () => {
		const t = setup({ notifyCommand: "exit 3" });
		t.sink.emit({ kind: "held", id: "a", name: "n", cwd: "", text: "t" });
		await waitFor(() => t.logs.some((l) => /failed/.test(l.msg)));
		expect(t.logs[0]).toMatchObject({ level: "warn" });
		expect(notifier!.running()).toBe(0);
	});
});

describe("the docs' recipes", () => {
	const doc = readFileSync(new URL("../../xpi-coding-agent/docs/roost.md", import.meta.url), "utf8");

	it("the macOS recipe reads the text inside the AppleScript with `system attribute`, never interpolating it", () => {
		expect(doc).toContain('(system attribute \\"ROOST_NOTIFY_TEXT\\")');
		// no recipe puts a variable into AppleScript source or a quoted `-e` string
		expect(doc).not.toMatch(/osascript[^\n]*\$\{?ROOST_NOTIFY/);
		expect(doc).not.toMatch(/display notification "[^"]*\$/);
	});

	it("names every variable of the contract, and the setting names", () => {
		for (const v of [
			"ROOST_NOTIFY_EVENT",
			"ROOST_NOTIFY_ID",
			"ROOST_NOTIFY_NAME",
			"ROOST_NOTIFY_CWD",
			"ROOST_NOTIFY_TEXT",
		])
			expect(doc, v).toContain(v);
		for (const k of ["notifyCommand", "notifyOn", "notifySettleSeconds"]) expect(doc, k).toContain(k);
	});
});
