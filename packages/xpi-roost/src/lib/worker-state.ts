// The worker role's view of its own session (PRD §6.8), as a reducer over
// pi events. Pure apart from the injected clock, so it is unit-tested directly.
import { clip, extractChoices, lastLine, looksLikeQuestion, messageText, questionLine } from "./heuristics.ts";
import type { ContextInfo, JobStatus, WaitingFor, WakeInfo, WorkerReport } from "./protocol.ts";
import { sameUsage, type UsageInfo } from "./usage.ts";

/** Time without a turn starting before an empty session counts as waiting for its first prompt. */
export const FIRST_PROMPT_MS = 5000;
/** A custom() component only counts as a blocking dialog after this long (PRD R6). */
export const CUSTOM_DIALOG_MS = 2000;
/** Row text alone is re-sent at most this often while working (SM-1). */
export const SUMMARY_INTERVAL_MS = 15_000;

type Settled = "done" | "blocked" | "failed";

export class WorkerTracker {
	private running = false;
	private settled: Settled | undefined;
	// Open prompts, outermost first; nested or overlapping ones stack (pi coalesces most).
	private dialogs: { kind: string; title: string | null }[] = [];
	private tool: string | null = null;
	private text = "";
	private error: string | null = null;
	private question: string | null = null;
	private choices: string[] = [];
	private sawTurn = false;
	private name: string | null = null;
	private model: string | null = null;
	private thinking: string | null = null;
	private context: ContextInfo | null = null;
	/** M24: what the session spent so far. */
	private usage: UsageInfo | null = null;
	/** SM-2: the summary model's line for the finished turn, or its progress line while running. */
	private modelSummary: string | null = null;
	/** Bumped at every run start: a late summary for an older run is dropped. */
	private generation = 0;
	/** Spec 02: the session's pending wait (tools.wait), between runs. */
	private wake: WakeInfo | null = null;

	/** A session (re)starts in this worker: /new, /resume and /fork begin from scratch. */
	start(info: {
		name?: string | null;
		model?: string | null;
		thinking?: string | null;
		context?: ContextInfo | null;
		fresh: boolean;
	}): void {
		this.name = info.name ?? null;
		this.model = info.model ?? null;
		this.thinking = info.thinking ?? null;
		this.context = info.context ?? null;
		if (!info.fresh) return;
		this.wake = null;
		this.running = false;
		this.settled = undefined;
		this.dialogs = [];
		this.sawTurn = false;
		this.resetRun();
	}

	/** A restarted worker with no new prompt: the session's last reply says where it stands. */
	restore(lastAssistant: { content?: unknown; stopReason?: string; errorMessage?: string } | undefined): void {
		// a turn cut off between tool calls did not finish: leave it to the first-prompt rule
		if (!lastAssistant || lastAssistant.stopReason === "toolUse" || this.running || this.sawTurn) return;
		this.sawTurn = true;
		this.assistantMessage(lastAssistant);
		this.agentSettled(lastAssistant.stopReason === "aborted");
	}

	agentStart(): void {
		this.running = true;
		this.sawTurn = true;
		this.settled = undefined;
		this.resetRun();
	}

	private resetRun(): void {
		this.generation++;
		this.modelSummary = null;
		this.tool = null;
		this.text = "";
		this.error = null;
		this.question = null;
		this.choices = [];
	}

	/** Identifies the current run for asynchronous summaries. */
	runId(): number {
		return this.generation;
	}

	/** The latest assistant text of this run (the summary model's input). */
	lastText(): string {
		return this.text;
	}

	/** SM-2 at turn end: the model may reword the row and correct question detection. */
	applyTurnSummary(run: number, s: { summary: string; kind: "done" | "question"; reply: string | null }): boolean {
		if (run !== this.generation || this.running || this.dialogs.length > 0) return false;
		if (this.settled !== "done" && this.settled !== "blocked") return false;
		this.modelSummary = s.summary;
		if (s.kind === "question" && this.settled === "done") {
			this.settled = "blocked";
			this.question = questionLine(this.text) || s.summary;
			this.choices = extractChoices(this.text);
		} else if (s.kind === "done" && this.settled === "blocked") {
			this.settled = "done";
			this.question = null;
			this.choices = [];
		}
		if (s.kind === "question" && s.reply && !this.choices.includes(s.reply))
			this.choices = [s.reply, ...this.choices];
		return true;
	}

	/** SM-2 during a long turn: a fresh line every few minutes. */
	applyProgressSummary(run: number, summary: string): boolean {
		if (run !== this.generation || !this.running) return false;
		this.modelSummary = summary;
		return true;
	}

	isRunning(): boolean {
		return this.running;
	}

	toolStart(name: string): void {
		this.tool = name;
	}

	toolEnd(): void {
		this.tool = null;
	}

	assistantMessage(message: { content?: unknown; stopReason?: string; errorMessage?: string }): void {
		// Only the run's latest message counts: an earlier question or a retried error does not.
		this.text = messageText(message);
		this.error = message.stopReason === "error" ? (message.errorMessage ?? "the model request failed") : null;
	}

	/** The run is over and pi will not continue on its own. */
	agentSettled(aborted: boolean): void {
		this.running = false;
		this.tool = null;
		if (this.error && !aborted) this.settled = "failed";
		else if (!aborted && looksLikeQuestion(this.text)) {
			this.settled = "blocked";
			this.question = questionLine(this.text);
			this.choices = extractChoices(this.text);
		} else this.settled = "done";
	}

	dialogStart(kind: string, title: string | undefined): void {
		this.dialogs.push({ kind, title: title ?? null });
	}

	dialogEnd(): void {
		this.dialogs.pop();
		if (this.dialogs.length > 0) return;
		// A dialog from a command (no model run) still ends a piece of work.
		if (!this.running && this.settled === undefined) {
			this.sawTurn = true;
			this.settled = "done";
		}
	}

	rename(name: string | undefined): void {
		this.name = name ?? null;
	}

	setModel(model: string): void {
		this.model = model;
	}

	setThinking(level: string | null): void {
		this.thinking = level;
	}

	/** M8: the latest context window use; true when it changed. */
	setContext(context: ContextInfo | null): boolean {
		const next = context ? { tokens: context.tokens, window: context.window, percent: context.percent } : null;
		if (sameContext(this.context, next)) return false;
		this.context = next;
		return true;
	}

	/** Spec 02: the session's pending wait, or null; true when it changed. */
	setWake(wake: WakeInfo | null): boolean {
		if (sameWake(this.wake, wake)) return false;
		this.wake = wake;
		return true;
	}

	/** M24: the session's usage; true when it changed. */
	setUsage(usage: UsageInfo | null): boolean {
		if (sameUsage(this.usage, usage)) return false;
		this.usage = usage;
		return true;
	}

	/**
	 * A command that started no run said why (`/continue` with nothing to continue): that piece of work is over, and
	 * the row shows the note instead of waiting for the first-prompt rule. A row already settled (a question waiting,
	 * a summary of the last run) keeps what it says.
	 */
	commandNote(note: string): void {
		if (this.running || this.dialogs.length > 0 || this.settled !== undefined) return;
		this.resetRun();
		this.sawTurn = true;
		this.settled = "done";
		this.modelSummary = clip(note);
	}

	/** No turn started yet; called once FIRST_PROMPT_MS after session start. */
	firstPromptTimeout(messageCount: number): void {
		if (this.sawTurn || this.running || this.dialogs.length > 0) return;
		this.settled = messageCount === 0 ? "blocked" : "done";
		this.sawTurn = messageCount > 0;
	}

	waitingForFirstPrompt(): boolean {
		return !this.sawTurn && this.settled === "blocked";
	}

	report(): WorkerReport {
		let state: WorkerReport["state"];
		let status: JobStatus;
		let waitingFor: WaitingFor = null;
		const dialog = this.dialogs[0];
		if (dialog) {
			state = "blocked";
			status = "waiting";
			waitingFor = "dialog";
		} else if (this.running) {
			state = "working";
			status = "busy";
		} else if (this.wake) {
			// still the user's work, between runs: not "done", not asking anything
			state = "working";
			status = "waiting";
			waitingFor = "wake";
		} else if (this.settled === "blocked") {
			state = "blocked";
			status = "waiting";
			waitingFor = this.waitingForFirstPrompt() ? "first-prompt" : "question";
		} else if (this.settled) {
			state = this.settled;
			status = "idle";
		} else {
			state = "working";
			status = "idle";
		}
		return {
			state,
			status,
			waitingFor,
			summary: this.summary(waitingFor, dialog),
			question: waitingFor === "dialog" ? dialog!.title : waitingFor === "question" ? this.question : null,
			choices: waitingFor === "question" ? this.choices : [],
			tool: this.running ? this.tool : null,
			error: this.settled === "failed" ? this.error : null,
			name: this.name,
			model: this.model,
			thinking: this.thinking,
			context: this.context,
			usage: this.usage,
			wake: waitingFor === "wake" ? this.wake : null,
		};
	}

	private summary(waitingFor: WaitingFor, dialog: { kind: string; title: string | null } | undefined): string | null {
		if (waitingFor === "dialog") return dialog?.title ? clip(dialog.title) : `waiting in a ${dialog?.kind} dialog`;
		if (waitingFor === "first-prompt") return "waiting for a first prompt";
		if (waitingFor === "wake" && this.wake) return clip(wakeSummary(this.wake));
		if (this.settled === "failed" && this.error) return clip(this.error);
		if (this.modelSummary) return this.modelSummary;
		if (this.running && this.tool) return `running ${this.tool}`;
		if (this.settled === "blocked" && this.question) return clip(this.question);
		const line = lastLine(this.text);
		return line ? clip(line) : null;
	}
}

export function sameContext(a: ContextInfo | null | undefined, b: ContextInfo | null | undefined): boolean {
	if (!a || !b) return !a && !b;
	return a.tokens === b.tokens && a.window === b.window && a.percent === b.percent;
}

/** Whether two reports differ in more than row text and context use (those are sent at once). */
export function stateChanged(a: WorkerReport | undefined, b: WorkerReport): boolean {
	if (!a) return true;
	return (
		a.state !== b.state ||
		a.status !== b.status ||
		a.waitingFor !== b.waitingFor ||
		a.question !== b.question ||
		a.name !== b.name ||
		a.model !== b.model ||
		(a.thinking ?? null) !== (b.thinking ?? null) ||
		a.error !== b.error ||
		a.tool !== b.tool ||
		a.choices.join("\n") !== b.choices.join("\n") ||
		!sameWake(a.wake ?? null, b.wake ?? null)
	);
}

function sameWake(a: WakeInfo | null, b: WakeInfo | null): boolean {
	if (!a || !b) return !a && !b;
	return a.at === b.at && a.next === b.next && a.every === b.every && a.reason === b.reason;
}

/** "waits until 14:20: wait for CI", or "checks every 2m, until 15:00: wait for CI". */
export function wakeSummary(wake: WakeInfo, now = Date.now()): string {
	const until = clockAt(wake.at, now);
	const what = wake.every === undefined ? `waits until ${until}` : `checks every ${every(wake.every)}, until ${until}`;
	return wake.reason ? `${what}: ${wake.reason}` : what;
}

/** HH:MM local time; another day's has its date first. */
function clockAt(t: number, now: number): string {
	const d = new Date(t);
	const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
	const n = new Date(now);
	if (d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate()) return hm;
	return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${hm}`;
}

/** A period as it really is: 285000 is "4m45s", not "5m" (a loop shortened to the cache lifetime fires at that period). */
function every(ms: number): string {
	const s = Math.round(ms / 1000);
	if (s < 60) return `${s}s`;
	if (s < 3600) return s % 60 === 0 ? `${s / 60}m` : `${Math.floor(s / 60)}m${s % 60}s`;
	const m = Math.floor(s / 60);
	return m % 60 === 0 ? `${m / 60}h` : `${Math.floor(m / 60)}h${m % 60}m`;
}
