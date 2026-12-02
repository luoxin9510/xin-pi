// xsession decision 22: the daemon notifies the owner when a session needs them, finished or failed, or a message is held
// for them, with the hub closed: it runs the command the user configured (`roost.notifyCommand`), once per event.
//
// The contract (docs/roost.md "Notify me"): the command text is the user's own and is never built from session text; what
// the event is about comes in the environment only (ROOST_NOTIFY_EVENT, _ID, _NAME, _CWD, _TEXT). It runs under
// `/bin/sh -c`, detached, stdio ignored, in the user's home, killed after 15 seconds, at most 4 at a time; the same
// (id, event, text) is not run twice within 60 seconds. A failure is logged and nothing else.
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import type { Clock, Timer } from "./clock.ts";
import type { NotifyEvent, RoostConfig } from "./config.ts";
import type { JobRow } from "./protocol.ts";
import type { Sink } from "./sink.ts";

export const NOTIFY_TIMEOUT_MS = 15_000;
export const NOTIFY_MAX_RUNNING = 4;
export const NOTIFY_REPEAT_MS = 60_000;
/** A finished or failed session waits this long to still be so before the owner is told. */
export const NOTIFY_QUICK_MS = 2000;
export const NOTIFY_TEXT_MAX = 200;

/** C0, DEL and C1 controls (U+009C ends an OSC in some terminals), and the OSC separator: as the hub's notification text. */
export const cleanNotifyText = (s: string | null | undefined): string =>
	(s ?? "")
		.replace(/[\x00-\x1f\x7f-\x9f;]+/g, " ")
		.trim()
		.slice(0, NOTIFY_TEXT_MAX);

export interface Notified {
	event: NotifyEvent;
	id: string;
	name: string;
	cwd: string;
	text: string;
}

export interface NotifierDeps {
	sink: Sink;
	clock: Clock;
	/** The user's roost settings, read when each event is handled. */
	settings(): Pick<RoostConfig, "notifyCommand" | "notifyOn" | "notifySettleSeconds">;
	/** The job's row now. */
	row(id: string): JobRow | undefined;
	/** The daemon will start this session again by itself (a crash within its restart budget). */
	restartScheduled(id: string): boolean;
	log(level: "info" | "warn" | "error", msg: string, extra?: Record<string, unknown>): void;
	/** Where the command runs (the user's home). */
	cwd?: string;
	/** The environment the command inherits. */
	env?: NodeJS.ProcessEnv;
	timeoutMs?: number;
	maxRunning?: number;
	repeatMs?: number;
}

export interface Notifier {
	stop(): void;
	/** Commands running now. */
	running(): number;
	/** Events waiting out their delay. */
	pending(): number;
}

interface Pending {
	event: NotifyEvent;
	timer: Timer;
	state: JobRow["state"];
	waitingFor: JobRow["waitingFor"];
}

export function createNotifier(d: NotifierDeps): Notifier {
	const pending = new Map<string, Pending>();
	const lastRun = new Map<string, number>();
	let running = 0;
	const maxRunning = d.maxRunning ?? NOTIFY_MAX_RUNNING;
	const repeatMs = d.repeatMs ?? NOTIFY_REPEAT_MS;
	const timeoutMs = d.timeoutMs ?? NOTIFY_TIMEOUT_MS;

	function run(n: Notified): void {
		const cfg = d.settings();
		if (!cfg.notifyCommand || !cfg.notifyOn.includes(n.event)) return;
		const text = cleanNotifyText(n.text);
		const key = `${n.id}\0${n.event}\0${text}`;
		const t = d.clock.now();
		for (const [k, at] of lastRun) if (t - at >= repeatMs) lastRun.delete(k);
		if (lastRun.has(key)) return;
		if (running >= maxRunning) {
			d.log("warn", "notify command dropped: too many running", { event: n.event, id: n.id });
			return;
		}
		lastRun.set(key, t);
		running++;
		let timer: Timer | undefined;
		let done = false;
		const finish = () => {
			if (done) return;
			done = true;
			running--;
			timer?.clear();
		};
		try {
			const child = spawn("/bin/sh", ["-c", cfg.notifyCommand], {
				detached: true,
				stdio: "ignore",
				cwd: d.cwd ?? homedir(),
				env: {
					...(d.env ?? process.env),
					ROOST_NOTIFY_EVENT: n.event,
					ROOST_NOTIFY_ID: n.id,
					ROOST_NOTIFY_NAME: cleanNotifyText(n.name),
					ROOST_NOTIFY_CWD: n.cwd,
					ROOST_NOTIFY_TEXT: text,
				},
			});
			child.on("error", (err) => {
				d.log("warn", "notify command failed to start", { event: n.event, error: String(err) });
				finish();
			});
			child.on("exit", (code, signal) => {
				if (code !== 0) d.log("warn", "notify command failed", { event: n.event, code, signal });
				finish();
			});
			child.unref();
			timer = d.clock.timer(() => {
				if (done) return;
				d.log("warn", "notify command timed out: killed", { event: n.event, id: n.id });
				try {
					if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
				} catch {
					child.kill("SIGKILL");
				}
			}, timeoutMs);
		} catch (err) {
			d.log("warn", "notify command failed to start", { event: n.event, error: String(err) });
			finish();
		}
	}

	const cancel = (id: string) => {
		pending.get(id)?.timer.clear();
		pending.delete(id);
	};

	/** What a row's change to `state` is, for the owner: needs_input, done or failed (not a change back to work). */
	function eventFor(
		row: JobRow,
		prev: { state: JobRow["state"]; waitingFor: JobRow["waitingFor"] } | undefined,
	): NotifyEvent | undefined {
		if (!prev) return undefined;
		if (row.state === "blocked" && (prev.state !== "blocked" || prev.waitingFor !== row.waitingFor))
			return "needs_input";
		if (row.state === "done" && prev.state !== "done") return "done";
		if (row.state === "failed" && prev.state !== "failed") return "failed";
		return undefined;
	}

	const off = d.sink.on((e) => {
		if (e.kind === "held") {
			run({ event: "held", id: e.id, name: e.name, cwd: e.cwd, text: e.text });
			return;
		}
		if (e.kind !== "state" || e.row.kind !== "pi" || e.row.restarting) return;
		const row = e.row;
		// a state that changed back (or on) in the delay calls the waiting one off
		const waiting = pending.get(row.id);
		if (waiting && (waiting.state !== row.state || waiting.waitingFor !== row.waitingFor)) cancel(row.id);
		const event = eventFor(row, e.prev);
		if (!event) return;
		const cfg = d.settings();
		if (!cfg.notifyCommand || !cfg.notifyOn.includes(event)) return;
		if (pending.get(row.id)?.event === event) return;
		cancel(row.id);
		const wait = event === "needs_input" ? cfg.notifySettleSeconds * 1000 : NOTIFY_QUICK_MS;
		const fire = () => {
			pending.delete(row.id);
			const now = d.row(row.id);
			// still the same thing: the same state, waiting for the same, and (failed) not about to be started again
			if (!now || now.state !== row.state || now.waitingFor !== row.waitingFor || now.restarting) return;
			if (event === "failed" && d.restartScheduled(row.id)) return;
			run({
				event,
				id: row.id,
				name: now.name,
				cwd: now.cwd,
				text:
					(event === "needs_input"
						? (now.question ?? now.summary)
						: event === "failed"
							? now.error
							: now.summary) ?? "",
			});
		};
		if (wait <= 0) fire();
		else
			pending.set(row.id, {
				event,
				timer: d.clock.timer(fire, wait),
				state: row.state,
				waitingFor: row.waitingFor,
			});
	});

	return {
		stop() {
			off();
			for (const id of [...pending.keys()]) cancel(id);
		},
		running: () => running,
		pending: () => pending.size,
	};
}
