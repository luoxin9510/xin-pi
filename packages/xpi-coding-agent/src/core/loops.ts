// `/loop` (.scratch/xpi-loop/01-loop.md): the entries `builtin:loop` writes, the pure rules over them, and the command
// grammar. In the core for the reasons `core/waits.ts` is: the roost worker reads the entries without loading the
// extension, a fork must be able to close a loop it copied, and `xpi roost reply`, `xpi --bg` and `schedule add` need
// the grammar to refuse a loop start made from inside a session (`loopStartRefusal`).
import { parseDuration } from "../extensions/wait/parse.ts";
import type { SessionEntry } from "./session-manager.ts";

/** Custom entry (hidden): one snapshot of one loop's state. The last snapshot of an id is its state. */
export const LOOP_CUSTOM_TYPE = "xpi.loop";
/** Custom message (shown): the tick the model reads. */
export const LOOP_TICK_TYPE = "xpi.loop.tick";
/** The `pi.events` channel from the loop extension to the roost worker (PR 3). */
export const LOOP_EVENT = "xpi.loop";
/**
 * The `pi.events` channel on which the roost foreground role says a `/bg` hand-off is moving the conversation
 * (`{ blocked: true }`) and is done (`{ blocked: false }`). The loop holds its ticks meanwhile.
 */
export const SESSION_BLOCKED_EVENT = "xpi.session.blocked";

export type LoopKind = "fixed" | "self" | "until" | "while";
export type LoopEndWhy =
	| "stopped"
	| "model"
	| "esc"
	| "expired"
	| "max"
	| "command-gone"
	| "no-pace"
	| "condition"
	| "error"
	| "forked"
	| "disabled";

export interface LoopUsage {
	runs: number;
	input: number;
	cacheRead: number;
	cacheWrite: number;
	output: number;
	cost: number;
}

export interface LoopData {
	/** "L1": 'L' + the count of loops in this session file + 1; never reused. */
	id: string;
	state: "active" | "ended";
	kind: LoopKind;
	/** Exactly what was typed after the flags. */
	prompt: string;
	startedAt: number;
	expiresAt: number;
	maxIterations: number;
	/** Fixed: the interval as typed. */
	everyMs?: number;
	/** Fixed: the interval slots are computed with (equals everyMs unless shortened for the cache, PR 2). */
	periodMs?: number;
	/** Fixed: epoch ms of slot 0 (the start). */
	anchor?: number;
	/**
	 * When it is next due. Absent only for a self-paced loop that is running a tick or has not been paced yet; a fixed
	 * loop always has one (computed when a tick is sent).
	 */
	nextAt?: number;
	/** Self-paced: the delay of the last `loop_next` (the fallback of an interrupted or aborted run). */
	lastDelayMs?: number;
	/** The session id that started the loop: a copy in another session is not its owner. */
	owner: string;
	/** Self-paced: the model's reason for the current delay. */
	paceReason?: string;
	/** Until and while loops: the shell command judged after each run (`kind` says which way), and its time limit. */
	condition?: { cmd: string; timeoutMs: number };
	/** Until and while loops: the last check's exit code (null: none) and the last lines of its output, for the next tick. */
	lastCheck?: { exit: number | null; output: string };
	/** Ticks sent. */
	iterations: number;
	/** Slots skipped because the previous tick still ran (or its run did not start). */
	skipped: number;
	/** Consecutive quiet ticks now (PR 2). */
	quietStreak: number;
	lastTickAt?: number;
	usage: LoopUsage;
	endedAt?: number;
	endedWhy?: LoopEndWhy;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

export function loopOf(entry: SessionEntry): LoopData | undefined {
	if (entry.type !== "custom" || entry.customType !== LOOP_CUSTOM_TYPE || !isObject(entry.data)) return undefined;
	const data = entry.data;
	if (typeof data.id !== "string" || typeof data.state !== "string" || typeof data.owner !== "string")
		return undefined;
	return data as unknown as LoopData;
}

/**
 * Every loop of the session, in the order they started, each as its last snapshot. `entries` is the whole session file
 * (`getEntries()`, not the branch), so `/tree` does not bring an ended loop back.
 */
export function loopsOf(entries: readonly SessionEntry[]): LoopData[] {
	const byId = new Map<string, LoopData>();
	for (const entry of entries) {
		const loop = loopOf(entry);
		if (loop) byId.set(loop.id, loop);
	}
	return [...byId.values()];
}

export function activeLoops(entries: readonly SessionEntry[]): LoopData[] {
	return loopsOf(entries).filter((loop) => loop.state === "active");
}

/** The first slot of a fixed loop after `now`: `anchor + k x periodMs`, k as small as it can be. */
export function nextSlot(loop: Pick<LoopData, "anchor" | "periodMs" | "everyMs" | "startedAt">, now: number): number {
	const anchor = loop.anchor ?? loop.startedAt;
	const period = Math.max(1, loop.periodMs ?? loop.everyMs ?? 1);
	if (now < anchor) return anchor;
	return anchor + (Math.floor((now - anchor) / period) + 1) * period;
}

/** What a loop tells the roost daemon: when to start the session again (`WakeInfo` of xpi-roost, without the import). */
export interface LoopWake {
	/** The loop's expiry: the row says "until <at>". */
	at: number;
	/** When the next run is due. */
	next: number;
	/** The period (fixed) or the last delay (self-paced): a daemon lets the process go only when this is long enough. */
	every?: number;
	reason: string;
}

/**
 * The wake of the loop that is due first, or undefined when no loop waits for one: none while a tick runs or a
 * self-paced loop is not paced yet (no `nextAt`), none for a loop whose next run would come after its expiry (it ends the
 * next time the session is looked at; the daemon is not asked to wake a session only to end a loop) or that has sent
 * all its runs. `sessionId` leaves out a loop another session owns (a copy ends as `forked` when it opens).
 */
export function pendingLoopWake(entries: readonly SessionEntry[], sessionId?: string): LoopWake | undefined {
	let best: LoopWake | undefined;
	for (const l of activeLoops(entries)) {
		if (sessionId !== undefined && l.owner !== sessionId) continue;
		if (l.nextAt === undefined || l.nextAt > l.expiresAt || l.iterations >= l.maxIterations) continue;
		if (best && best.next <= l.nextAt) continue;
		// a loop with an interval (fixed, or until/while with one) its period; a self-paced loop its last delay; an until or
		// while loop with no interval has no next time between runs (the next run follows its check at once)
		const every = l.kind === "self" ? (l.lastDelayMs ?? DEFAULT_REPACE_MS) : (l.periodMs ?? l.everyMs);
		best = {
			at: l.expiresAt,
			next: l.nextAt,
			...(every !== undefined ? { every } : {}),
			reason: `loop ${l.id} · run ${l.iterations + 1} of ${l.maxIterations}`,
		};
	}
	return best;
}

/**
 * What the loop extension says on `LOOP_EVENT` so the roost worker reports again: a loop is armed (`next`, never while
 * its tick is in flight), a tick is on its way (`running`: no wake is reported until the next `next` or `ended`) or a
 * loop ended.
 */
export type LoopEvent = { id: string; next: number } | { id: string; running: true } | { id: string; ended: true };

/** A self-paced loop's delay when it has no `lastDelayMs` (a run cut off before it ever paced the loop). */
export const DEFAULT_REPACE_MS = 10 * 60_000;

/** The model-facing tool of a self-paced loop. */
export const LOOP_NEXT_TOOL = "loop_next";
export const LOOP_NEXT_MIN_S = 60;
export const LOOP_NEXT_MAX_S = 3600;

/**
 * `loop_next`'s delay in seconds, clamped to `[max(60, min), max(3600, min)]` (`min` is `loop.minIntervalSeconds`, so a
 * raised minimum raises the lower bound and the upper bound never drops below it).
 */
export function clampDelaySeconds(seconds: number, minIntervalSeconds: number): number {
	const low = Math.max(LOOP_NEXT_MIN_S, minIntervalSeconds);
	const high = Math.max(LOOP_NEXT_MAX_S, minIntervalSeconds);
	return Math.min(high, Math.max(low, Math.round(seconds)));
}

/** How far under the cache lifetime a fixed interval near it is fired (spec P5). */
export const CACHE_MARGIN_MS = 15_000;

/**
 * The period a fixed loop's slots use. An interval within 15 s of the model's cache lifetime fires at `ttl - 15 s`, so a
 * run lands before the cache has expired; any other interval is used as typed.
 */
export function periodFor(everyMs: number, ttlMs: number | undefined): number {
	if (ttlMs === undefined) return everyMs;
	return everyMs >= ttlMs - CACHE_MARGIN_MS && everyMs <= ttlMs + CACHE_MARGIN_MS ? ttlMs - CACHE_MARGIN_MS : everyMs;
}

// ---------------------------------------------------------------------------------------------------------------
// The command grammar (spec "Command grammar"). Pure.

export const MAX_PROMPT_BYTES = 8 * 1024;
/** The longest `--until` / `--while` command. */
export const MAX_CONDITION_BYTES = 1024;
/** Ceilings no flag and no setting may go above. */
export const MAX_EXPIRY_MS = 720 * 60 * 60 * 1000;
export const MAX_ITERATIONS = 1000;

export const LOOP_USAGE =
	"Usage: /loop <interval> <prompt>   e.g. /loop 5m check the deploy\n" +
	"       /loop [<interval>] [--max N] [--for <duration>] [--until '<cmd>' | --while '<cmd>'] [--] <prompt>\n" +
	"       /loop list | /loop stop [<id>|all]";

/** The defaults and limits the grammar validates against (from the `loop` settings). */
export interface LoopLimits {
	minIntervalMs: number;
	/** The default lifetime. */
	expiryMs: number;
	maxIterations: number;
}

export type LoopCommand =
	| { kind: "list" }
	| { kind: "stop"; target?: string }
	| {
			kind: "start";
			/** `fixed`: an interval; `self`: none. With a `condition`, none means the next run follows each check at once. */
			pace: "fixed" | "self";
			everyMs?: number;
			/** `--until` (stop when it exits 0) or `--while` (stop when it exits 1), the shell command as one argument. */
			condition?: { mode: "until" | "while"; cmd: string };
			/** `--max`, else undefined (the default applies). */
			max?: number;
			/** `--for`, else undefined (the default applies). */
			forMs?: number;
			prompt: string;
	  };

/** `1h30m` style, for the grammar's messages. */
export function durationText(ms: number): string {
	const total = Math.round(ms / 1000);
	if (total < 60) return `${total}s`;
	const d = Math.floor(total / 86400);
	const h = Math.floor((total % 86400) / 3600);
	const m = Math.floor((total % 3600) / 60);
	const s = total % 60;
	return `${d ? `${d}d` : ""}${h ? `${h}h` : ""}${m ? `${m}m` : ""}${s ? `${s}s` : ""}`;
}

const err = (message: string): Error => new Error(`/loop: ${message}`);

/**
 * The text after `/loop`. Throws an `Error` whose message is shown to the person as is. `/loop list`, `/loop stop` and
 * `/loop stop <id>|all` are the reserved forms; a start is `[<interval>] [flags] [--] <prompt>`.
 */
export function parseLoop(args: string, limits: LoopLimits): LoopCommand {
	const text = args.trim();
	if (text === "") throw err(`a prompt is required (an empty /loop and loop.md are not available).\n${LOOP_USAGE}`);
	if (text === "list") return { kind: "list" };
	const words = text.split(/\s+/);
	if (words[0] === "stop") {
		if (words.length === 1) return { kind: "stop" };
		if (words.length === 2) return { kind: "stop", target: words[1] };
		throw err(
			`stop takes an id, "all" or nothing. To loop a prompt that starts with "stop", write /loop -- stop ...\n${LOOP_USAGE}`,
		);
	}

	let rest = text;
	/** Take the next whitespace-delimited word off `rest`. */
	const take = (): string | undefined => {
		const match = /^(\S+)\s*/.exec(rest);
		if (!match) return undefined;
		rest = rest.slice(match[0].length);
		return match[1];
	};

	let everyMs: number | undefined;
	const first = /^(\S+)/.exec(rest)?.[1];
	if (first && /^\d/.test(first)) {
		take();
		try {
			everyMs = parseDuration(first);
		} catch {
			throw err(
				`"${first}" is not an interval: use a number and a unit (s, m, h, d), as 5m, 2h or 1h30m. To start a prompt with a digit, write /loop -- <prompt> or /loop 5m -- <prompt>.`,
			);
		}
	}

	/** The next argument as a shell would read it: `'...'`, `"..."` (a backslash escapes `$`, a backtick, `"`, `\\` and a newline) or one word. */
	const takeQuoted = (): string | undefined => {
		const quote = rest[0];
		if (quote !== "'" && quote !== '"') return take();
		let value = "";
		let i = 1;
		for (; i < rest.length; i++) {
			const c = rest[i] as string;
			if (c === quote) break;
			const next = rest[i + 1];
			// in double quotes a backslash only escapes `$`, a backtick, `"`, `\` and a newline (which vanishes)
			if (quote === '"' && c === "\\" && next !== undefined && '$`"\\\n'.includes(next)) {
				if (next !== "\n") value += next;
				i++;
			} else {
				value += c;
			}
		}
		if (i >= rest.length) return undefined; // never closed
		const after = rest.slice(i + 1);
		// the closing quote must end the word: `'a'b` is more than one word to a shell
		if (after !== "" && !/^\s/.test(after)) return undefined;
		rest = after.trimStart();
		return value;
	};

	let max: number | undefined;
	let forMs: number | undefined;
	let condition: { mode: "until" | "while"; cmd: string } | undefined;
	for (;;) {
		const word = /^(\S+)/.exec(rest)?.[1];
		if (word === undefined || !word.startsWith("-")) break;
		take();
		if (word === "--") break;
		if (word === "--max") {
			const value = take();
			if (value === undefined || !/^\d+$/.test(value) || Number(value) < 1 || Number(value) > MAX_ITERATIONS) {
				throw err(
					`--max takes a whole number from 1 to ${MAX_ITERATIONS}${value === undefined ? "" : ` (got "${value}")`}.`,
				);
			}
			max = Number(value);
		} else if (word === "--for" || word === "--expires") {
			const value = take();
			if (value === undefined) throw err(`${word} takes a duration, as 2h or 3d.`);
			try {
				forMs = parseDuration(value);
			} catch {
				throw err(`${word} takes a duration, as 2h or 3d (got "${value}").`);
			}
			if (forMs < 1000) throw err(`${word} ${value} is too short.`);
			if (forMs > MAX_EXPIRY_MS)
				throw err(`${word} ${value} is longer than the ceiling of ${durationText(MAX_EXPIRY_MS)}.`);
		} else if (word === "--until" || word === "--while") {
			if (condition) throw err(`--until and --while cannot be used together.`);
			const cmd = takeQuoted();
			if (cmd === undefined)
				throw err(`${word} takes a shell command as one argument: ${word} 'npm run lint' <prompt>.`);
			if (cmd.trim() === "") throw err(`${word} needs a command.`);
			if (Buffer.byteLength(cmd, "utf8") > MAX_CONDITION_BYTES) {
				throw err(`the ${word} command is longer than ${MAX_CONDITION_BYTES} bytes.`);
			}
			condition = { mode: word === "--until" ? "until" : "while", cmd };
		} else {
			throw err(`unknown option ${word}. To loop a prompt that starts with "-", write it after "--".`);
		}
	}

	const prompt = rest.trim();
	if (prompt === "") throw err(`a prompt is required (an empty /loop and loop.md are not available).\n${LOOP_USAGE}`);
	const bytes = Buffer.byteLength(prompt, "utf8");
	if (bytes > MAX_PROMPT_BYTES) throw err(`the prompt is ${bytes} bytes; the limit is ${MAX_PROMPT_BYTES}.`);

	if (everyMs === undefined) {
		return { kind: "start", pace: "self", max, forMs, prompt, ...(condition ? { condition } : {}) };
	}
	if (everyMs < limits.minIntervalMs) {
		throw err(
			`${durationText(everyMs)} is shorter than the minimum of ${durationText(limits.minIntervalMs)}. Use ${durationText(limits.minIntervalMs)} or more, or leave the interval out and let the model pace it.`,
		);
	}
	const expiry = forMs ?? limits.expiryMs;
	if (everyMs > expiry) {
		throw err(
			`${durationText(everyMs)} is longer than this loop's expiry of ${durationText(expiry)} (raise it with --for ${durationText(everyMs * 2)}).`,
		);
	}
	return { kind: "start", pace: "fixed", everyMs, max, forMs, prompt, ...(condition ? { condition } : {}) };
}

/**
 * Whether `text` is a loop start as typed: `/loop` with anything but the `list` and `stop` forms. Text that is not a
 * valid start counts too (a refusal is the safe answer).
 */
export function isLoopStart(text: string): boolean {
	const match = /^\s*\/loop(?:\s+([\s\S]*))?$/.exec(text);
	if (!match) return false;
	const args = (match[1] ?? "").trim();
	if (args === "list") return false;
	const words = args.split(/\s+/);
	return !(words[0] === "stop" && words.length <= 2);
}

/**
 * B1 (spec "Who may arm a loop"): the refusal for a loop start sent through `xpi roost reply`, `xpi --bg` or a schedule
 * task from inside an xpi session (the bash tool's shell has `XPI_SESSION_ID`; a background session also has
 * `ROOST_JOB_ID` or `ROOST_INSIDE`). `insideRoost` is roost's own check on the environment.
 */
export function loopStartRefusal(text: string, env: NodeJS.ProcessEnv, insideRoost: boolean): string | undefined {
	if (!isLoopStart(text)) return undefined;
	if (!insideRoost && !env.XPI_SESSION_ID) return undefined;
	return "loop start is refused inside a session (XPI_SESSION_ID, ROOST_JOB_ID or ROOST_INSIDE is set): loops are started by a person; run it from your own terminal or the hub (if this is your own shell, `unset XPI_SESSION_ID` first)";
}
