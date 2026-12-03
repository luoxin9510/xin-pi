// loop extension entry: `/loop <interval> <prompt>` runs a prompt again and again inside this session (docs/loop.md, spec
// .scratch/xpi-loop/01-loop.md). State is a custom entry per change (`xpi.loop`, core/loops.ts), read back from the
// session file, so a restart or a roost reap loses nothing; while the session is open this file keeps a timer, and each
// tick is one message appended at the end of the conversation (a custom message for a plain prompt, the skill or template
// expanded for those). A tick never steers into a running turn and never catches up: a slot that came due while the
// session was busy fires once at the settle, and a slot that came due while the previous tick still ran is skipped.
//
// Fixed loops run on anchored slots; a self-paced loop (`/loop <prompt>`) is paced by the model through `loop_next`, and
// Esc on an empty prompt stops one that waits. Quiet checks (noop runs) fold into one line in the chat (`quiet.ts`).
// Not in subagents: a child is not a session anyone loops.

import { Type } from "typebox";
import { type AssistantMessage, getPromptCacheTtlMs } from "xpi-ai";
import { getKeybindings, isKeyRelease, Text, type TUI } from "xpi-tui";
import type { ExtensionAPI, ExtensionContext, SendResult } from "../../core/extensions/types.ts";
import {
	activeLoops,
	clampDelaySeconds,
	DEFAULT_REPACE_MS,
	LOOP_CUSTOM_TYPE,
	LOOP_EVENT,
	LOOP_NEXT_TOOL,
	LOOP_TICK_TYPE,
	type LoopData,
	type LoopEndWhy,
	type LoopEvent,
	type LoopUsage,
	loopsOf,
	nextSlot,
	periodFor,
	SESSION_BLOCKED_EVENT,
} from "../../core/loops.ts";

import { BUILTIN_SLASH_COMMANDS } from "../../core/slash-commands.ts";
import { pendingWait, WAIT_EVENT } from "../../core/waits.ts";
import { focusedOf, isPromptEditor } from "../roost/foreground.ts";
import { agentViewOpen } from "../roost/view-state.ts";
import { CHECK_TIMEOUT_MS, clockTime, shortDuration, tail } from "../wait/parse.ts";
import { type LoopLimits, parseLoop } from "./parse.ts";
import { type QuietTable, quietTable } from "./quiet.ts";
import { createTickRenderer, nothing } from "./render.ts";
import { readLoopSettings } from "./settings.ts";
import {
	guidanceText,
	NOTE_LAST,
	noteLate,
	noteMissed,
	noteSkipped,
	plainTickText,
	skillTickText,
	type TickInfo,
	tickHeader,
} from "./tick.ts";

/** Timers, injectable for tests. */
export interface LoopClock {
	now(): number;
	setTimeout(fn: () => void, ms: number): unknown;
	clearTimeout(handle: unknown): void;
}

const realClock: LoopClock = {
	now: () => Date.now(),
	setTimeout: (fn, ms) => {
		const handle = setTimeout(fn, ms);
		// A timer never keeps a process up on its own (print mode exits at the end of its run).
		handle.unref?.();
		return handle;
	},
	clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

/** setTimeout's limit: a longer wait is armed again when this one fires. */
const MAX_TIMER_MS = 2 ** 31 - 1;
/** How often a tick that found the session busy tries again, besides the next settle. */
const RETRY_MS = 5_000;
/** How long a send may take to say how it went before the loop stops waiting for it. */
const SEND_BACKSTOP_MS = 60_000;
/** A self-paced loop's fallback delay when it has no `lastDelayMs`. */
/** Starts that fail this many times in a row end the loop. */
const MAX_START_FAILURES = 3;
/** A self-paced tick later than this is "late" (the restore note). */
const LATE_MS = 60_000;

export const LOOP_STATUS_KEY = "loop";

/** The class of a loop's prompt (spec "What may be looped"). */
type Classified = { kind: "plain" } | { kind: "skill"; name: string; rest: string } | { kind: "template" };

function emptyUsage(): LoopUsage {
	return { runs: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, cost: 0 };
}

const money = (cost: number): string => `$${cost.toFixed(cost < 1 ? 3 : 2)}`;

/** What the extension asks of its host that a test replaces. */
export interface LoopDeps {
	/** Whether the prompt editor (not a picker, an overlay or the agent view) has the keyboard. Default: asks the TUI. */
	editorFocused?: (ctx: ExtensionContext) => boolean;
	/** How long an until or while check may run (default 2 minutes, wait's check limit). */
	checkTimeoutMs?: number;
}

const UNAVAILABLE = "No loop is active in this session; nothing was changed.";
const PROBE_KEY = "xpi-loop-focus";

export function createLoopExtension(clock: LoopClock = realClock, deps: LoopDeps = {}) {
	return function loop(pi: ExtensionAPI) {
		if (process.env.XPI_SUBAGENT_DEPTH) return;

		/** The TUI, taken through a widget probe (the extension API has no getter for it), for the focus check. */
		let tui: TUI | undefined;
		const focused = deps.editorFocused ?? ((ctx: ExtensionContext) => defaultEditorFocused(ctx));
		const defaultEditorFocused = (ctx: ExtensionContext): boolean => {
			if (agentViewOpen()) return false;
			if (!tui) {
				ctx.ui.setWidget(
					PROBE_KEY,
					(t) => {
						tui = t;
						return { render: () => [], invalidate: () => {} };
					},
					{ placement: "belowEditor" },
				);
			}
			return isPromptEditor(focusedOf(tui));
		};
		/** The check of an until or while loop that is running (aborted by Esc, by `/loop stop`, by a shutdown). */
		let checking: { id: string; controller: AbortController } | undefined;
		let checkCount = 0;
		/** The pace the model asked for with `loop_next` in the run that is going; written at its end. */
		let requested: { id: string; stop?: true; delayMs?: number; reason?: string; noop?: boolean } | undefined;
		/** The quiet-tick view of the session's loops, read by the tick renderer on every frame. */
		let quiet: QuietTable = new Map();
		let stopEsc: (() => void) | undefined;

		/** The session's current context, for timers. */
		let current: ExtensionContext | undefined;
		let timer: unknown;
		/** The retry of a deferred tick. */
		let retry: unknown;
		/** Loops whose tick found the session busy: they go at the next settle (or the retry). */
		const deferred = new Map<string, "start" | "due" | "restore">();
		/** A tick handed to pi whose send has not said how it went. */
		let sending: { id: string; n: number; startLen: number; watch: unknown } | undefined;
		/** The tick whose run is going (claimed when its send says `started`). `counted` is how far its usage is summed. */
		let running:
			| { id: string; n: number; startLen: number; counted: number; runCounted?: boolean; completed?: boolean }
			| undefined;
		/** The header of a template tick that is being sent, put after its user message by `before_agent_start`. */
		let pendingHeader: { customType: string; content: string; display: boolean; details: unknown } | undefined;
		/** Starts that failed in a row. */
		let failures = 0;
		/** Slots skipped since the last tick sent (said in its note). */
		let skippedSinceTick = 0;
		/** A `/bg` hand-off is moving the conversation. */
		let handoff = false;
		/** Open extension dialogs. */
		let dialogs = 0;
		/** Bumped when a session opens or closes: a timer of an older session does nothing. */
		let generation = 0;

		/** Run `fn` with the session's latest context for a timer, if that session is still open (see wait). */
		const guarded = (gen: number, fn: (ctx: ExtensionContext) => void | Promise<void>) => {
			const ctx = current;
			if (gen !== generation || !ctx) return;
			try {
				const result = fn(ctx);
				if (result) void result.catch(() => {});
			} catch {
				// the session went away meanwhile
			}
		};

		const arms = (ctx: ExtensionContext) => ctx.mode === "tui" || ctx.mode === "rpc";
		const entriesOf = (ctx: ExtensionContext) => ctx.sessionManager.getEntries();
		const latest = (ctx: ExtensionContext, id: string): LoopData | undefined =>
			loopsOf(entriesOf(ctx)).find((l) => l.id === id);

		const limitsOf = (ctx: ExtensionContext): LoopLimits => {
			const s = settingsOf(ctx);
			return {
				minIntervalMs: s.minIntervalSeconds * 1000,
				expiryMs: s.expiryHours * 3_600_000,
				maxIterations: s.maxIterations,
			};
		};
		const settingsOf = (_ctx: ExtensionContext) =>
			readLoopSettings(
				(pi.getGlobalSettings() as { loop?: unknown }).loop,
				(pi.getSettings() as { loop?: unknown }).loop,
			);

		/** A line for the person: a notice in a UI, stderr without one (print and json mode). */
		const say = (ctx: ExtensionContext, text: string, level: "info" | "warning" | "error" = "info") => {
			try {
				if (ctx.hasUI) ctx.ui.notify(text, level);
				else process.stderr.write(`${text}\n`);
			} catch {
				// a stale context after a session switch: nobody to tell
			}
		};

		const stopTimers = () => {
			if (timer !== undefined) clock.clearTimeout(timer);
			timer = undefined;
			if (retry !== undefined) clock.clearTimeout(retry);
			retry = undefined;
		};

		const isCondition = (l: LoopData): boolean => l.kind === "until" || l.kind === "while";
		/** Whether the loop has slots (an interval); an until or while loop without one runs again right after its check. */
		const slotted = (l: LoopData): boolean => l.everyMs !== undefined;
		/** The last lines of a check's output (the note of the next tick). */
		const lastLines = (text: string): string => tail(text, 20);

		// ------------------------------------------------------------------------------------------------ footer

		const statusText = (ctx: ExtensionContext): string | undefined => {
			const loops = activeLoops(entriesOf(ctx));
			if (loops.length === 0) return undefined;
			const now = clock.now();
			return loops
				.map((l) => {
					const head = `loop ${l.id} · ${l.iterations}/${l.maxIterations}`;
					if (sending?.id === l.id || running?.id === l.id) return `${head} · running`;
					if (checking?.id === l.id) return `${head} · checking`;
					if (deferred.has(l.id)) return `${head} · paused behind your turn`;
					if (l.nextAt === undefined) return head;
					const left = l.nextAt - now;
					const at = new Date(l.nextAt);
					const hm = `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
					const sec = `:${String(at.getSeconds()).padStart(2, "0")}`;
					return `${head} · next ${left < 5 * 60_000 ? hm + sec : hm}`;
				})
				.join(" | ");
		};

		const updateStatus = (ctx: ExtensionContext) => {
			if (!ctx.hasUI) return;
			try {
				ctx.ui.setStatus(LOOP_STATUS_KEY, statusText(ctx));
			} catch {
				// a stale context
			}
		};

		// ---------------------------------------------------------------------------------------------- state

		const write = (loop: LoopData) => {
			pi.appendEntry(LOOP_CUSTOM_TYPE, loop);
		};

		const END_TEXT: Record<LoopEndWhy, string> = {
			stopped: "stopped",
			model: "ended by the model",
			esc: "stopped (Esc)",
			expired: "expired",
			max: "reached its run limit",
			"command-gone": "ended: its skill or template is gone",
			"no-pace": "ended: a run did not say when to come back",
			condition: "ended: its condition was met",
			error: "ended after an error",
			forked: "stays with the original session",
			disabled: "ended: /loop is turned off",
		};

		/** End a loop: its last snapshot says why. A run of its tick that is going carries on to its end. */
		const end = (ctx: ExtensionContext, loop: LoopData, why: LoopEndWhy, text?: string) => {
			const ended: LoopData = { ...loop, state: "ended", endedAt: clock.now(), endedWhy: why, nextAt: undefined };
			write(ended);
			if (checking?.id === loop.id) {
				checking.controller.abort();
				checking = undefined;
			}
			deferred.delete(loop.id);
			pi.events.emit(LOOP_EVENT, { id: loop.id, ended: true } satisfies LoopEvent);
			say(
				ctx,
				text ??
					`Loop ${loop.id} ended after ${loop.iterations} run${loop.iterations === 1 ? "" : "s"}: ${END_TEXT[why]}.`,
			);
			updateStatus(ctx);
			return ended;
		};

		/** What a tick is allowed to be (spec "What may be looped"). Text of the refusal, or the class. */
		const classify = (prompt: string): Classified | string => {
			if (!prompt.startsWith("/")) return { kind: "plain" };
			const name = prompt.slice(1).split(/\s/, 1)[0];
			const commands = pi.getCommands().filter((c) => c.name === name);
			const reuse = "a loop repeats prompts, skills and prompt templates only.";
			if (commands.some((c) => c.source === "extension")) return `"/${name}" is an extension command; ${reuse}`;
			if (BUILTIN_SLASH_COMMANDS.some((c) => c.name === name)) return `"/${name}" is a built-in command; ${reuse}`;
			if (commands.some((c) => c.source === "skill") && name.startsWith("skill:")) {
				const rest = prompt.slice(1 + name.length).trim();
				return { kind: "skill", name: name.slice("skill:".length), rest };
			}
			if (commands.some((c) => c.source === "prompt")) return { kind: "template" };
			return `no command, skill or template named "${name}".`;
		};

		// ------------------------------------------------------------------------------------------ describing

		const intervalText = (l: LoopData): string =>
			isCondition(l)
				? `${l.kind}${l.everyMs !== undefined ? ` ${shortDuration(l.everyMs)}` : ""}`
				: l.kind === "fixed" && l.everyMs !== undefined
					? `fixed ${shortDuration(l.everyMs)}`
					: "self-paced";

		/** `fires every 4m45s (just under the 5m cache)` for an interval shortened to the cache lifetime. */
		const cacheNote = (l: LoopData): string =>
			l.everyMs !== undefined && l.periodMs !== undefined && l.periodMs !== l.everyMs
				? `fires every ${shortDuration(l.periodMs)} (just under the ${shortDuration(l.periodMs + 15_000)} cache)`
				: "";

		const quote = (prompt: string): string => {
			const flat = prompt.replace(/\s+/g, " ");
			return `"${flat.length > 28 ? `${flat.slice(0, 27)}…` : flat}"`;
		};

		const listLine = (l: LoopData, now: number): string => {
			const head = `${l.id}  ${intervalText(l).padEnd(12)} ${quote(l.prompt).padEnd(30)}`;
			if (l.state === "ended") {
				const when = l.endedAt === undefined ? "" : `, ${clockTime(l.endedAt, now)}`;
				return `${head} ended: ${l.endedWhy ?? "?"}, after ${l.iterations} run${l.iterations === 1 ? "" : "s"}${when}`;
			}
			const next =
				sending?.id === l.id || running?.id === l.id
					? "running"
					: checking?.id === l.id
						? "checking"
						: l.nextAt === undefined
							? isCondition(l)
								? "waiting for /loop stop"
								: "not paced yet"
							: `next ${clockTime(l.nextAt, now)}`;
			return `${head} run ${l.iterations}/${l.maxIterations}  ${next}  skipped ${l.skipped}   cost ${money(l.usage.cost)}  (until ${clockTime(l.expiresAt, now)})${cacheNote(l) ? `  ${cacheNote(l)}` : ""}${l.condition ? `  ${l.kind} ${quote(l.condition.cmd)}` : ""}`;
		};

		const startedText = (l: LoopData, now: number): string =>
			`Loop ${l.id} started: ${l.condition ? `${l.kind === "until" ? "until" : "while"} \`${l.condition.cmd}\` ${l.kind === "until" ? "succeeds" : "keeps succeeding"} (checked after each run; ${l.everyMs !== undefined ? `every ${shortDuration(l.everyMs)}` : "the next run follows each check"})` : l.kind === "self" ? "self-paced (the model picks the delay)" : `every ${shortDuration(l.everyMs ?? 0)}${cacheNote(l) ? ` (${cacheNote(l)})` : ""}`}, until ${clockTime(l.expiresAt, now)} or ${l.maxIterations} runs. First run now. /loop stop to end it.`;

		// ------------------------------------------------------------------------------------------------ ticks

		/**
		 * End what has run out: expired loops, and loops that have sent all their ticks and are not running the last one
		 * (it ends at its settle). The one place that decides it, for the timer, a restore and `/loop list`.
		 */
		const reap = (ctx: ExtensionContext): void => {
			const now = clock.now();
			for (const l of activeLoops(entriesOf(ctx))) {
				const busy = sending?.id === l.id || running?.id === l.id || checking?.id === l.id;
				if (now >= l.expiresAt) end(ctx, l, "expired");
				else if (l.iterations >= l.maxIterations && !busy) end(ctx, l, "max");
				else if (l.nextAt !== undefined && l.nextAt > l.expiresAt && !busy) end(ctx, l, "expired");
			}
		};

		/** Arm the timer for the next due loop, or fire the ones that are due (spec "Timer, arming and restore"). */
		function arm(ctx: ExtensionContext, opening = false): void {
			if (timer !== undefined) clock.clearTimeout(timer);
			timer = undefined;
			if (!arms(ctx)) return;
			reap(ctx);
			const now = clock.now();
			const gen = generation;
			let soonest: number | undefined;
			const due: LoopData[] = [];
			for (const l of activeLoops(entriesOf(ctx))) {
				// a loop paused with Esc has no next time, but it must still expire
				if (l.nextAt === undefined && isCondition(l) && l.lastCheck?.exit === null) {
					soonest = Math.min(soonest ?? Infinity, l.expiresAt);
					continue;
				}
				if (l.nextAt === undefined || l.iterations >= l.maxIterations) continue;
				if (now >= l.nextAt) due.push(l);
				else soonest = Math.min(soonest ?? Infinity, l.nextAt);
			}
			for (const l of due) fire(ctx, l, opening ? "restore" : "due");
			if (soonest !== undefined) {
				// fire() may have armed already (send() arms): one timer only
				if (timer !== undefined) clock.clearTimeout(timer);
				timer = clock.setTimeout(
					() => guarded(gen, (latestCtx) => arm(latestCtx)),
					Math.min(soonest - now, MAX_TIMER_MS),
				);
				// not while its tick is in flight: the worker would report a wake, and the daemon end a process that is about
				// to run (the next arm after the tick's settle says it)
				for (const l of activeLoops(entriesOf(ctx)))
					if (l.nextAt !== undefined && sending?.id !== l.id && running?.id !== l.id && checking?.id !== l.id) {
						pi.events.emit(LOOP_EVENT, { id: l.id, next: l.nextAt } satisfies LoopEvent);
					}
			}
			updateStatus(ctx);
		}

		/** Try again at the next settle or after RETRY_MS, whichever comes first. */
		const defer = (ctx: ExtensionContext, id: string, why: "start" | "due" | "restore") => {
			// a deferred restore tick keeps its missed-slot note
			deferred.set(id, why === "due" ? (deferred.get(id) ?? why) : why);
			if (retry !== undefined) clock.clearTimeout(retry);
			const gen = generation;
			retry = clock.setTimeout(() => guarded(gen, pump), RETRY_MS);
			updateStatus(ctx);
		};

		/** The deferred ticks go now (each through `fire`, which defers it again while the session is busy), else arm. */
		function pump(ctx: ExtensionContext): void {
			if (retry !== undefined) clock.clearTimeout(retry);
			retry = undefined;
			const ids = [...deferred];
			deferred.clear();
			for (const [id, why] of ids) {
				const l = latest(ctx, id);
				if (l?.state === "active") fire(ctx, l, why);
			}
			arm(ctx);
		}

		/** A tick that is due: send it now if the session is idle, else wait for the settle or skip (spec "Busy and idle"). */
		function fire(ctx: ExtensionContext, l: LoopData, why: "start" | "due" | "restore"): void {
			if (l.state !== "active") return;
			const now = clock.now();
			if (now >= l.expiresAt) {
				end(ctx, l, "expired");
				return;
			}
			if (l.iterations >= l.maxIterations) return;
			const kind = classify(l.prompt);
			if (typeof kind === "string") {
				end(ctx, l, "command-gone", `Loop ${l.id} ended: ${kind}`);
				return;
			}
			if (l.kind === "self" && !pi.getActiveTools().includes("loop_next")) {
				end(
					ctx,
					l,
					"error",
					`Loop ${l.id} ended: the loop_next tool is not active in this session, so a self-paced loop could never pace itself.`,
				);
				return;
			}
			if (
				sending ||
				checking ||
				dialogs > 0 ||
				handoff ||
				pendingWait(ctx.sessionManager.getBranch(), entriesOf(ctx)) !== undefined
			) {
				defer(ctx, l.id, why);
				return;
			}
			if (ctx.isIdle()) {
				deferred.delete(l.id);
				send(ctx, l, kind, why);
				return;
			}
			if (running?.id === l.id) {
				// The previous tick's run is still going: this slot is skipped, never queued.
				const skipped: LoopData = { ...l, skipped: l.skipped + 1, nextAt: nextSlot(l, now) };
				write(skipped);
				skippedSinceTick++;
				say(ctx, `Loop ${l.id}: skipped a run (the previous run is still going).`);
				return;
			}
			// The user's turn, a subagent wake, another extension's run: wait for its settle (never steer into it).
			defer(ctx, l.id, why);
		}

		/**
		 * The backstop of a send that never says how it went. While the session is busy (an auto-compaction in front of the
		 * run can take minutes) the send is still in progress, so it waits on; only an idle session means it was lost.
		 */
		function watchSend(gen: number, id: string, n: number): unknown {
			return clock.setTimeout(
				() =>
					guarded(gen, (latestCtx) => {
						if (sending?.id !== id || sending.n !== n) return;
						if (!latestCtx.isIdle() || dialogs > 0) {
							sending.watch = watchSend(gen, id, n);
							return;
						}
						sent(latestCtx, id, n, {
							started: false,
							outcome: "failed",
							error: "the send never said how it went",
						});
					}),
				SEND_BACKSTOP_MS,
			);
		}

		/** The tick: count and next slot are written before the run starts (a crash cannot repeat it), then it is sent. */
		function send(ctx: ExtensionContext, l: LoopData, kind: Classified, why: "start" | "due" | "restore"): void {
			const now = clock.now();
			const n = l.iterations + 1;
			const nextAt = slotted(l) ? nextSlot(l, now) : undefined;
			const notes: string[] = [];
			if (why === "restore" && l.nextAt !== undefined) {
				if (slotted(l)) {
					const missed = Math.floor((now - l.nextAt) / Math.max(1, l.periodMs ?? l.everyMs ?? 1));
					if (missed >= 1) notes.push(noteMissed(missed));
				} else if (now - l.nextAt > LATE_MS) notes.push(noteLate(l.nextAt, now));
			}
			if (skippedSinceTick > 0) notes.push(noteSkipped(skippedSinceTick));
			skippedSinceTick = 0;
			if (n >= l.maxIterations) notes.push(NOTE_LAST);
			// before anything else: from here to the run's settle no wake is reported (the worker reads this)
			pi.events.emit(LOOP_EVENT, { id: l.id, running: true } satisfies LoopEvent);
			write({ ...l, iterations: n, nextAt, lastTickAt: now });

			const info: TickInfo = {
				loopId: l.id,
				n,
				max: l.maxIterations,
				everyMs: l.kind === "self" ? undefined : l.everyMs,
				...(l.condition
					? {
							condition: {
								mode: l.kind === "while" ? ("while" as const) : ("until" as const),
								cmd: l.condition.cmd,
							},
						}
					: {}),
				...(l.lastCheck ? { check: l.lastCheck } : {}),
				expiresAt: l.expiresAt,
				now,
				notes,
				task: "below",
				// byte-stable per model: only the cache lifetime varies
				...(l.kind === "self"
					? { guidance: guidanceText(ctx.model ? getPromptCacheTtlMs(ctx.model, undefined) : undefined) }
					: {}),
			};
			const startLen = ctx.sessionManager.getBranch().length;
			const gen = generation;
			sending = { id: l.id, n, startLen, watch: watchSend(gen, l.id, n) };
			updateStatus(ctx);

			// No await between the idle check in fire() and these calls: a send while a run goes would steer into it.
			let result: Promise<SendResult>;
			const details = { loopId: l.id, n, kind: l.kind, at: now };
			if (kind.kind === "plain") {
				result = pi.sendMessage(
					{ customType: LOOP_TICK_TYPE, content: plainTickText(info, l.prompt), display: true, details },
					{ triggerTurn: true },
				);
			} else if (kind.kind === "skill") {
				result = pi.sendUserMessage(skillTickText(info, kind.name, kind.rest), { expandPromptTemplates: true });
			} else {
				// The template is the user message; the header follows it in the same request (`before_agent_start`).
				pendingHeader = {
					customType: LOOP_TICK_TYPE,
					content: `${tickHeader({ ...info, task: "above" })}${info.guidance ? `\n${info.guidance}` : ""}`,
					display: true,
					details,
				};
				result = pi.sendUserMessage(l.prompt, { expandPromptTemplates: true });
			}
			void result.then((r) => guarded(gen, (latestCtx) => sent(latestCtx, l.id, n, r)));
			arm(ctx);
		}

		// ------------------------------------------------------------------------------------ until and while

		/** Run the check of an until or while loop after its run settled (spec "Until loops"). */
		function startCheck(ctx: ExtensionContext, id: string): void {
			const l = latest(ctx, id);
			const condition = l?.condition;
			if (!l || l.state !== "active" || !condition || checking || sending || running) return;
			const controller = new AbortController();
			checking = { id, controller };
			// no wake while it runs: the process must stay (spec B1 reasoning, as for a tick in flight)
			pi.events.emit(LOOP_EVENT, { id, running: true } satisfies LoopEvent);
			updateStatus(ctx);
			const gen = generation;
			void (async () => {
				let outcome: Awaited<ReturnType<ExtensionContext["runTool"]>> | undefined;
				try {
					outcome = await ctx.runTool(
						"bash",
						{ command: condition.cmd, timeout: Math.max(1, Math.ceil(condition.timeoutMs / 1000)) },
						{ id: `loop:${id}:${++checkCount}`, signal: controller.signal },
					);
				} catch {
					outcome = undefined;
				}
				guarded(gen, (latestCtx) => afterCheck(latestCtx, id, controller, outcome));
			})();
		}

		/** The verdict: until, exit 0 ends and 1 goes on; while, 0 goes on and 1 ends; anything else is an error. */
		function afterCheck(
			ctx: ExtensionContext,
			id: string,
			controller: AbortController,
			outcome: Awaited<ReturnType<ExtensionContext["runTool"]>> | undefined,
		): void {
			// stopped (Esc, /loop stop, a shutdown): no verdict
			if (checking?.controller !== controller || controller.signal.aborted) return;
			checking = undefined;
			const l = latest(ctx, id);
			const condition = l?.condition;
			if (!l || l.state !== "active" || !condition) {
				updateStatus(ctx);
				return;
			}
			const text = outcome ? outcome.result.content.map((b) => (b.type === "text" ? b.text : "")).join("\n") : "";
			const structured = outcome?.result.structuredContent as { exit_code?: number; output?: string } | undefined;
			const output = lastLines(structured?.output ?? text);
			const cmd = condition.cmd;
			const fail = (why: string) =>
				end(
					ctx,
					l,
					"error",
					`Loop ${l.id} ended after ${l.iterations} run${l.iterations === 1 ? "" : "s"}: ${why}${output ? `\n${output}` : ""}`,
				);
			if (!outcome) return void fail(`the check could not run (${cmd}).`);
			if (outcome.blocked)
				return void end(
					ctx,
					l,
					"error",
					`Loop ${l.id} ended: the check was blocked (${cmd}): ${text.trim() || "a protection refused it"}`,
				);
			if (outcome.isError && text.startsWith("Tool bash not found")) {
				return void end(
					ctx,
					l,
					"error",
					`Loop ${l.id} ended: this session has no bash tool to run the check (${cmd}).`,
				);
			}
			const exit = structured?.exit_code;
			if (typeof exit !== "number") {
				return void fail(`the check failed or timed out after ${shortDuration(condition.timeoutMs)} (${cmd}).`);
			}
			const stop = l.kind === "until" ? exit === 0 : exit === 1;
			const goOn = l.kind === "until" ? exit === 1 : exit === 0;
			if (stop) {
				return void end(
					ctx,
					{ ...l, lastCheck: { exit, output } },
					"condition",
					`Loop ${l.id} ended after ${l.iterations} run${l.iterations === 1 ? "" : "s"}: ${l.kind === "until" ? `${cmd} exited 0` : `${cmd} exited 1`} (the condition was met).`,
				);
			}
			if (!goOn) return void fail(`the check exited with code ${exit} (${cmd}): not a verdict.`);
			// goes on: the output is in the next run's header; with no interval that run follows at once
			write({ ...l, lastCheck: { exit, output }, ...(slotted(l) ? {} : { nextAt: clock.now() }) });
			updateStatus(ctx);
			pump(ctx);
		}

		/** The send said how it went: claim the run, or count a failure and carry on (B3). */
		function sent(ctx: ExtensionContext, id: string, n: number, result: SendResult): void {
			if (sending?.id !== id || sending.n !== n) return;
			const { startLen, watch } = sending;
			clock.clearTimeout(watch);
			sending = undefined;
			pendingHeader = undefined;
			if (result.started) {
				failures = 0;
				running = { id, n, startLen, counted: startLen };
				updateStatus(ctx);
				return;
			}
			const l = latest(ctx, id);
			if (!l || l.state !== "active") return;
			const reason =
				result.outcome === "failed"
					? (result.error ?? "it failed")
					: result.outcome === "handled"
						? "something handled it before the model saw it"
						: "it joined a run that was already going";
			failures++;
			// The snapshot is the one of run n-1 again, so it keeps that run's quiet streak. A self-paced loop has no slot to come back to: it is paced again from its
			// last delay, or it would wait for a next time nobody sets and never reach the failure limit.
			const back: LoopData = {
				...l,
				iterations: Math.max(0, l.iterations - 1),
				skipped: l.skipped + 1,
				...(l.kind === "self" && l.nextAt === undefined
					? { nextAt: clock.now() + (l.lastDelayMs ?? DEFAULT_REPACE_MS) }
					: {}),
			};
			if (failures >= MAX_START_FAILURES) {
				end(
					ctx,
					back,
					"error",
					`Loop ${l.id} ended: run ${n} did not start (${reason}), ${failures} times in a row.`,
				);
				return;
			}
			write(back);
			say(
				ctx,
				`Loop ${l.id}: run ${n} did not start (${reason})${back.nextAt === undefined ? "" : `; next run ${clockTime(back.nextAt, clock.now())}`}.`,
				"warning",
			);
			arm(ctx);
		}

		// --------------------------------------------------------------------------------------------- command

		const startLoop = (ctx: ExtensionContext, cmd: Extract<ReturnType<typeof parseLoop>, { kind: "start" }>) => {
			if (!arms(ctx)) {
				return say(
					ctx,
					"/loop needs an open session: a print-mode process ends when its run ends. Use xpi interactively, or a roost schedule.",
					"error",
				);
			}
			if (cmd.pace === "self" && !cmd.condition && !pi.getActiveTools().includes(LOOP_NEXT_TOOL)) {
				return say(
					ctx,
					"/loop: the loop_next tool is not active in this session, so a self-paced loop could never pace itself. Use an interval, or turn the tool on.",
					"error",
				);
			}
			reap(ctx);
			const settings = settingsOf(ctx);
			const active = activeLoops(entriesOf(ctx));
			if (active.length >= settings.maxActive) {
				const which = active.map((l) => l.id).join(", ");
				return say(
					ctx,
					`/loop: ${which} ${active.length === 1 ? "is" : "are"} already running (/loop stop first).`,
					"error",
				);
			}
			const kind = classify(cmd.prompt);
			if (typeof kind === "string") return say(ctx, `/loop: ${kind}`, "error");
			const now = clock.now();
			const every = cmd.everyMs ?? 0;
			const fixed = cmd.pace === "fixed";
			// An interval near the model's cache lifetime fires just under it (spec P5); the model is not looked at again.
			const period = fixed
				? periodFor(every, ctx.model ? getPromptCacheTtlMs(ctx.model, undefined) : undefined)
				: undefined;
			const l: LoopData = {
				id: `L${loopsOf(entriesOf(ctx)).length + 1}`,
				state: "active",
				kind: cmd.condition ? cmd.condition.mode : fixed ? "fixed" : "self",
				prompt: cmd.prompt,
				startedAt: now,
				expiresAt: now + (cmd.forMs ?? settings.expiryHours * 3_600_000),
				maxIterations: cmd.max ?? settings.maxIterations,
				...(fixed ? { everyMs: every, periodMs: period, anchor: now } : {}),
				...(cmd.condition
					? { condition: { cmd: cmd.condition.cmd, timeoutMs: deps.checkTimeoutMs ?? CHECK_TIMEOUT_MS } }
					: {}),
				nextAt: now,
				owner: ctx.sessionManager.getSessionId(),
				iterations: 0,
				skipped: 0,
				quietStreak: 0,
				usage: emptyUsage(),
			};
			write(l);
			say(ctx, startedText(l, now));
			fire(ctx, l, "start");
			updateStatus(ctx);
		};

		const stopLoops = (ctx: ExtensionContext, target: string | undefined) => {
			reap(ctx);
			const active = activeLoops(entriesOf(ctx));
			if (active.length === 0) return say(ctx, "No loop is running.");
			let chosen = active;
			if (target !== undefined && target !== "all") {
				chosen = active.filter((l) => l.id.toLowerCase() === target.toLowerCase());
				if (chosen.length === 0) return say(ctx, `/loop: no active loop ${target}.`, "error");
			} else if (target === undefined && active.length > 1) {
				return say(
					ctx,
					`/loop: ${active.map((l) => l.id).join(", ")} are running; use /loop stop <id> or /loop stop all.`,
					"error",
				);
			}
			for (const l of chosen) {
				const busy = sending?.id === l.id || running?.id === l.id;
				end(
					ctx,
					l,
					"stopped",
					`Loop ${l.id} stopped after ${l.iterations} run${l.iterations === 1 ? "" : "s"}${busy ? " (it was running one now; that run finishes)" : ""}.`,
				);
			}
			arm(ctx);
		};

		pi.registerCommand("loop", {
			description: "Run a prompt again on an interval: /loop 5m <prompt>; /loop list; /loop stop",
			handler: async (args, ctx) => {
				current = ctx;
				let cmd: ReturnType<typeof parseLoop>;
				try {
					cmd = parseLoop(args, limitsOf(ctx));
				} catch (error) {
					return say(ctx, (error as Error).message, "error");
				}
				if (cmd.kind === "start" && !settingsOf(ctx).enabled) {
					return say(
						ctx,
						"/loop is turned off (loop.enabled is false); /loop list and /loop stop still work.",
						"warning",
					);
				}
				if (cmd.kind === "list") {
					reap(ctx);
					const loops = loopsOf(entriesOf(ctx));
					if (loops.length === 0)
						return say(ctx, "No loops in this session. /loop <interval> <prompt> starts one.");
					const now = clock.now();
					return say(
						ctx,
						loops
							.slice(-5)
							.reverse()
							.map((l) => listLine(l, now))
							.join("\n"),
					);
				}
				if (cmd.kind === "stop") return stopLoops(ctx, cmd.target);
				startLoop(ctx, cmd);
			},
		});

		pi.registerMessageRenderer(
			LOOP_TICK_TYPE,
			createTickRenderer(() => quiet),
		);

		// The model's only part in a self-paced loop: say when it comes back, or stop. Registered once, in every session
		// (the tool list is part of the cached prefix, so it never changes mid-session); with no loop it does nothing.
		pi.registerTool({
			name: LOOP_NEXT_TOOL,
			label: "Loop",
			effect: "read",
			renderShell: "self",
			description: [
				"Set when the user's `/loop` runs again, or stop it. Call it as the last thing you do in a loop run (a run that ends",
				"without it ends the loop). `delaySeconds` is clamped to 60-3600. `reason`: one short sentence. `noop: true` means this",
				"run changed nothing and you have nothing new to say: say nothing else in your reply. `stop: true` ends the loop (use it",
				"when the task is done or can no longer progress). Only the user's `/loop` starts a loop: you cannot start one. If no",
				"loop is active this tool does nothing.",
			].join(" "),
			parameters: Type.Object({
				// delaySeconds and reason are optional in the schema only because stop: true needs neither; execute() requires
				// delaySeconds when stop is not true.
				delaySeconds: Type.Optional(
					Type.Integer({ description: "Seconds until the next run, 60 to 3600. Required unless stop is true." }),
				),
				reason: Type.Optional(
					Type.String({ description: "One short sentence: why this delay. Shown to the user." }),
				),
				noop: Type.Optional(
					Type.Boolean({ description: "True when this run changed nothing and you have nothing new to say." }),
				),
				stop: Type.Optional(Type.Boolean({ description: "True to end the loop now. Leave the other fields out." })),
			}),
			renderCall(args, theme) {
				if (args.noop || (args.stop === undefined && args.delaySeconds === undefined)) return nothing;
				const what = args.stop ? "stop" : `next in ${shortDuration((args.delaySeconds ?? 0) * 1000)}`;
				return new Text(theme.fg("dim", `loop_next: ${what}${args.reason ? ` · ${args.reason}` : ""}`), 0, 0);
			},
			renderResult(result, _options, theme, context) {
				// an error (no loop active, a missing delay) is shown; a recorded pace is not
				if (!context.isError) return nothing;
				const text = result.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
				return new Text(theme.fg("error", text), 0, 0);
			},
			async execute(_id, params, _signal, _onUpdate, ctx) {
				const fail = (text: string) => {
					throw new Error(text);
				};
				const tick = running;
				const l = tick ? latest(ctx, tick.id) : undefined;
				if (!tick || !l || l.state !== "active" || !arms(ctx)) return fail(UNAVAILABLE);
				if (l.kind !== "self") {
					return fail(
						params.stop
							? isCondition(l)
								? `Loop ${l.id} is judged by its check; only the user can stop it (/loop stop).`
								: `Loop ${l.id} is on a fixed schedule; only the user can stop it (/loop stop).`
							: UNAVAILABLE,
					);
				}
				const text = (t: string) => ({
					content: [{ type: "text" as const, text: t }],
					details: {},
					terminate: false,
				});
				if (params.stop) {
					requested = { id: l.id, stop: true };
					return text(`Loop ${l.id} will end when this run ends.`);
				}
				if (params.delaySeconds === undefined) return fail("delaySeconds is required unless stop is true.");
				const min = settingsOf(ctx).minIntervalSeconds;
				const seconds = clampDelaySeconds(params.delaySeconds, min);
				requested = {
					id: l.id,
					delayMs: seconds * 1000,
					...(params.reason ? { reason: params.reason } : {}),
					...(params.noop ? { noop: true } : {}),
				};
				const clamped = seconds !== params.delaySeconds ? ` (clamped to ${seconds}s)` : "";
				return text(
					`Loop ${l.id}: next run in ${shortDuration(seconds * 1000)} (${clockTime(clock.now() + seconds * 1000, clock.now())})${clamped}. Say nothing more.`,
				);
			},
		});

		// ---------------------------------------------------------------------------------------------- /session

		pi.registerSessionInfo("Loops", (ctx) => {
			const now = clock.now();
			return loopsOf(entriesOf(ctx))
				.slice(-5)
				.reverse()
				.flatMap((l) => {
					const state =
						l.state === "ended"
							? `ended: ${l.endedWhy ?? "?"}`
							: l.nextAt === undefined
								? "running"
								: `next ${clockTime(l.nextAt, now)}`;
					const u = l.usage;
					const promptTokens = u.input + u.cacheRead + u.cacheWrite;
					const cached = promptTokens > 0 ? ` (cached ${Math.round((u.cacheRead / promptTokens) * 100)}%)` : "";
					const per = u.runs > 0 ? `, ${money(u.cost / u.runs)} per run` : "";
					return [
						`${l.id}  ${intervalText(l)} · run ${l.iterations} of ${l.maxIterations} · ${state} · skipped ${l.skipped}`,
						`    tokens in ${promptTokens.toLocaleString()}${cached} · out ${u.output.toLocaleString()} · cost ${money(u.cost)} · ${u.runs} run${u.runs === 1 ? "" : "s"}${per}`,
					];
				});
		});

		// ----------------------------------------------------------------------------------------------- events

		pi.on("session_start", (event, ctx) => {
			generation++;
			current = ctx;
			stopTimers();
			deferred.clear();
			sending = undefined;
			running = undefined;
			failures = 0;
			skippedSinceTick = 0;
			dialogs = 0;
			requested = undefined;
			checking?.controller.abort();
			checking = undefined;
			quiet = quietTable(ctx.sessionManager.getBranch());
			stopEsc?.();
			stopEsc = undefined;
			if (!settingsOf(ctx).enabled) return;
			// Esc on an empty prompt stops a self-paced loop that is waiting (spec "Stopping", S9): the user's own key, key
			// releases skipped, only while the prompt editor has the keyboard and nothing else is open.
			if (ctx.hasUI) {
				stopEsc = ctx.ui.onTerminalInput((data) => {
					if (isKeyRelease(data) || !getKeybindings().matches(data, "app.interrupt")) return undefined;
					const c = current;
					if (!c) return undefined;
					// Esc while a check runs stops the check: no verdict, the loop waits for /loop stop (spec "Until loops")
					if (checking && dialogs === 0 && c.isIdle() && !c.isBashRunning() && focused(c)) {
						const stopped = checking;
						checking = undefined;
						stopped.controller.abort();
						const waiting = latest(c, stopped.id);
						if (waiting?.state === "active") {
							// the marker `lastCheck.exit === null` says "stopped with Esc": a reopen does not run it again
							write({ ...waiting, nextAt: undefined, lastCheck: { exit: null, output: "" } });
							say(c, `Loop ${waiting.id}: the check was stopped; the loop waits for /loop stop.`);
						}
						updateStatus(c);
						return { consume: true };
					}
					const l = activeLoops(entriesOf(c)).find((x) => x.kind === "self" && x.nextAt !== undefined);
					if (!l || running || sending || deferred.has(l.id) || dialogs > 0) return undefined;
					if (!c.isIdle() || c.isBashRunning() || !focused(c) || c.ui.getEditorText() !== "") return undefined;
					end(c, l, "esc", `Loop ${l.id} stopped (Esc).`);
					return { consume: true };
				});
			}
			for (const warning of settingsOf(ctx).warnings) say(ctx, warning, "warning");
			// A copy of a loop that another session runs (a fork, /bg-fork, the hub's fork) is that session's, not ours.
			const sessionId = ctx.sessionManager.getSessionId();
			for (const l of activeLoops(entriesOf(ctx))) {
				if (l.owner !== sessionId) {
					end(ctx, l, "forked", `Loop ${l.id} stays with the original session; start it again here with /loop.`);
				}
			}
			const now = clock.now();
			const remaining = activeLoops(entriesOf(ctx));
			if (!arms(ctx)) {
				for (const l of remaining) {
					process.stderr.write(
						`Loop ${l.id} is paused: it runs only in an open session (xpi -c to continue it).\n`,
					);
				}
				return;
			}
			for (let l of remaining) {
				// A self-paced loop with no next time lost its run to a crash, a reload or a hand-off: pace it again.
				if (l.kind === "self" && l.nextAt === undefined) {
					l = { ...l, nextAt: now + (l.lastDelayMs ?? DEFAULT_REPACE_MS) };
					write(l);
					say(ctx, `Loop ${l.id}: its last run was cut off; next run ${clockTime(l.nextAt ?? now, now)}.`);
				} else if (isCondition(l) && l.nextAt === undefined && l.lastCheck?.exit === null) {
					// stopped with Esc during a check: it waits for /loop stop, however the session was opened again
					if (event.reason !== "reload") say(ctx, `Loop ${l.id} is paused after Esc; /loop stop to end it.`);
				} else if (isCondition(l) && l.nextAt === undefined) {
					// its run or check was cut off: it goes on
					l = { ...l, nextAt: slotted(l) ? nextSlot(l, now) : now };
					write(l);
					say(
						ctx,
						`Loop ${l.id}: its last run or check was cut off; next run ${clockTime(l.nextAt ?? now, now)}.`,
					);
				} else if (l.nextAt !== undefined && l.nextAt > now && event.reason !== "reload") {
					say(
						ctx,
						`Loop ${l.id} resumes: ${l.kind === "self" ? "self-paced" : l.condition ? `${l.kind} \`${l.condition.cmd}\`` : `every ${shortDuration(l.everyMs ?? 0)}`}, next run ${clockTime(l.nextAt, now)}, run ${l.iterations} of ${l.maxIterations}. (/loop stop to end it.)`,
					);
				}
			}
			// After the session has opened (its first prompt, if any, comes through `input` first).
			const gen = generation;
			setImmediate(() => guarded(gen, (latestCtx) => arm(latestCtx, true)));
		});

		pi.on("session_shutdown", () => {
			generation++;
			checking?.controller.abort();
			checking = undefined;
			stopEsc?.();
			stopEsc = undefined;
			stopTimers();
			if (sending) clock.clearTimeout(sending.watch);
			sending = undefined;
			running = undefined;
			deferred.clear();
			current = undefined;
		});

		/** Add what the run just spent to its loop's usage (once: `counted` marks how far it has summed). */
		const accounted = (ctx: ExtensionContext): LoopData | undefined => {
			const tick = running;
			if (!tick) return undefined;
			const l = latest(ctx, tick.id);
			const branch = ctx.sessionManager.getBranch();
			if (!l || branch.length <= tick.counted) return undefined;
			const usage = { ...l.usage };
			let any = false;
			for (const entry of branch.slice(tick.counted)) {
				if (entry.type !== "message" || entry.message.role !== "assistant") continue;
				const u = (entry.message as AssistantMessage).usage;
				if (!u) continue;
				any = true;
				// a run is one tick however many assistant messages (tool-call turns) it has
				if (!tick.runCounted) {
					usage.runs++;
					tick.runCounted = true;
				}
				usage.input += u.input;
				usage.cacheRead += u.cacheRead;
				usage.cacheWrite += u.cacheWrite;
				usage.output += u.output;
				usage.cost += u.cost.total;
			}
			tick.counted = branch.length;
			return any ? { ...l, usage } : undefined;
		};

		// The tick's usage is written with the run's other end-of-run entries (a crash leaves the tick and its count together).
		// The loop that sent its last tick ends here, in the same snapshot.
		pi.on("agent_before_settle", (event, ctx) => {
			if (event.outcome !== "completed") return undefined;
			const tick = running;
			if (!tick) return undefined;
			tick.completed = true;
			const spent = accounted(ctx);
			let l = spent ?? latest(ctx, tick.id);
			if (!l) return undefined;
			let changed = spent !== undefined;
			// What the model asked of a self-paced loop (an aborted run's call never gets here: it is dropped).
			const ask = requested;
			if (ask && ask.id === l.id && l.state === "active") {
				requested = undefined;
				changed = true;
				if (ask.stop) {
					l = { ...l, state: "ended", endedAt: clock.now(), endedWhy: "model", nextAt: undefined };
				} else if (ask.delayMs !== undefined) {
					l = {
						...l,
						nextAt: clock.now() + ask.delayMs,
						lastDelayMs: ask.delayMs,
						paceReason: ask.reason,
						quietStreak: ask.noop ? l.quietStreak + 1 : 0,
					};
				}
			}
			// the last of its runs ends the loop whatever pace it set
			if (l.state === "active" && l.iterations >= l.maxIterations && tick.n >= l.maxIterations) {
				l = { ...l, state: "ended", endedAt: clock.now(), endedWhy: "max", nextAt: undefined };
				changed = true;
			}
			if (!changed) return undefined;
			return { entries: [...event.entries, { type: "custom", customType: LOOP_CUSTOM_TYPE, data: l }] };
		});

		pi.on("agent_settled", (event, ctx) => {
			current = ctx;
			const tick = running;
			requested = undefined;
			if (tick) {
				// What the run spent after the last boundary (an aborted run has none), then its end.
				const spent = accounted(ctx);
				if (spent) write(spent);
				running = undefined;
				const l = latest(ctx, tick.id);
				// a loop the run itself ended (loop_next stop, its last run) is written at the boundary, not by end()
				if (l?.state === "ended") pi.events.emit(LOOP_EVENT, { id: l.id, ended: true } satisfies LoopEvent);
				if (l?.state === "ended" && l.endedWhy === "max") {
					say(ctx, `Loop ${l.id} ended after ${l.iterations} runs: ${END_TEXT.max}.`);
				} else if (l?.state === "ended" && l.endedWhy === "model") {
					say(
						ctx,
						`Loop ${l.id} ended after ${l.iterations} run${l.iterations === 1 ? "" : "s"}: ${END_TEXT.model}.`,
					);
				} else if (l?.state === "active" && l.kind === "self" && l.nextAt === undefined) {
					if (tick.completed && !event.aborted) {
						// P3: a run that did not say when to come back ends the loop (it bounds a forgetful model to one tick).
						end(
							ctx,
							l,
							"no-pace",
							`Loop ${l.id} ended: the run did not say when to come back. (/loop to start it again.)`,
						);
					} else {
						// P4: a run that was stopped or failed keeps the last delay (10 minutes when there was none), and is not
						// a quiet one (the person may have interrupted it: it must stay visible).
						const next = clock.now() + (l.lastDelayMs ?? DEFAULT_REPACE_MS);
						write({ ...l, nextAt: next, quietStreak: 0 });
						say(
							ctx,
							`Loop ${l.id}: the run did not complete (stopped or failed); next run ${clockTime(next, clock.now())}.`,
						);
					}
				} else if (l?.state === "active" && isCondition(l)) {
					if (tick.completed && !event.aborted) {
						// the run is over: judge it (after this settle, so the worker's own settled handler has run)
						const gen = generation;
						setImmediate(() => guarded(gen, (latestCtx) => startCheck(latestCtx, tick.id)));
					} else if (!slotted(l)) {
						// a stopped or failed run is not judged; with no interval it tries again after the shortest interval
						const next = clock.now() + settingsOf(ctx).minIntervalSeconds * 1000;
						write({ ...l, nextAt: next });
						say(
							ctx,
							`Loop ${l.id}: the run did not complete (stopped or failed); next run ${clockTime(next, clock.now())}.`,
						);
					}
				}
			}
			quiet = quietTable(ctx.sessionManager.getBranch());
			updateStatus(ctx);
			if (!arms(ctx)) return;
			// After the settle (a run cannot start inside it).
			const gen = generation;
			setImmediate(() => guarded(gen, pump));
		});

		pi.on("before_agent_start", (event) => {
			const header = pendingHeader;
			if (!header || !sending || event.messageType !== "user" || event.source !== "extension") return undefined;
			pendingHeader = undefined;
			return { message: header };
		});

		pi.on("ui_prompt_start", () => {
			dialogs++;
		});
		pi.on("ui_prompt_end", () => {
			dialogs = Math.max(0, dialogs - 1);
			const gen = generation;
			if (dialogs === 0) setImmediate(() => guarded(gen, pump));
		});

		// A `/bg` hand-off holds ticks while the conversation moves; a due slot fires once when it is done.
		pi.events.on(SESSION_BLOCKED_EVENT, (data) => {
			handoff = (data as { blocked?: boolean }).blocked === true;
			const gen = generation;
			if (!handoff) setImmediate(() => guarded(gen, pump));
		});

		// A pending wait owns the session until it ends; then the due slot fires once.
		pi.events.on(WAIT_EVENT, (data) => {
			if (!(data as { ended?: boolean }).ended) return;
			const gen = generation;
			setImmediate(() => guarded(gen, pump));
		});
	};
}

export default createLoopExtension();
