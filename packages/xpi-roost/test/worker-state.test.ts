import { describe, expect, it } from "vitest";
import { extractChoices, lastLine, looksLikeQuestion, messageText } from "../src/lib/heuristics.ts";
import { stateChanged, WorkerTracker, wakeSummary } from "../src/lib/worker-state.ts";

const assistant = (text: string, extra: Record<string, unknown> = {}) => ({
	content: [{ type: "text", text }],
	stopReason: "stop",
	...extra,
});

describe("heuristics", () => {
	it("detects questions by trailing ? and by phrases in English and Chinese", () => {
		expect(looksLikeQuestion("I looked at it.\n\nDouble-ended or single-ended reset?")).toBe(true);
		expect(looksLikeQuestion("用哪种复位方式？")).toBe(true);
		expect(looksLikeQuestion("Here is the plan. Would you like me to apply it")).toBe(true);
		expect(looksLikeQuestion("改好了，需要我顺便提交吗")).toBe(true);
		expect(looksLikeQuestion("是否继续")).toBe(true);
		// sign-offs and statements are not questions
		expect(looksLikeQuestion("Done.\nLet me know if you need anything else.")).toBe(false);
		expect(looksLikeQuestion("已确认是否存在该文件。")).toBe(false);
		expect(looksLikeQuestion("I wondered whether I should implement it; I did.")).toBe(false);
		expect(looksLikeQuestion("All 42 tests pass.")).toBe(false);
		expect(looksLikeQuestion('He asked "why?" earlier.\nFixed it.')).toBe(false);
		expect(looksLikeQuestion("")).toBe(false);
	});

	it("extracts numbered choices only from the final block", () => {
		expect(extractChoices("Which one?\n1. double-ended\n2) single-ended")).toEqual(["double-ended", "single-ended"]);
		expect(extractChoices("1. a\n2. b\nthen I stopped.\nAll done.")).toEqual([]);
		expect(extractChoices("Pick:\n1. only")).toEqual([]);
		expect(extractChoices("1. a\n2. b\nWhich one?")).toEqual(["a", "b"]);
		expect(extractChoices("Which one?\n1. a\n2. b\nLet me know.")).toEqual(["a", "b"]);
	});

	it("lastLine strips markdown and skips fences", () => {
		expect(lastLine("## Done\n- **All** tests pass\n```")).toBe("All tests pass");
		expect(lastLine("   \n")).toBeNull();
	});

	it("messageText joins text parts and ignores tool calls", () => {
		expect(
			messageText({ content: [{ type: "text", text: "a" }, { type: "toolCall" }, { type: "text", text: "b" }] }),
		).toBe("a\nb");
	});
});

describe("WorkerTracker", () => {
	it("working → done with the last line as summary", () => {
		const t = new WorkerTracker();
		t.start({ name: null, model: "p/m", fresh: true });
		expect(t.report()).toMatchObject({ state: "working", status: "idle" });
		t.agentStart();
		t.toolStart("bash");
		expect(t.report()).toMatchObject({ state: "working", status: "busy", tool: "bash", summary: "running bash" });
		t.toolEnd();
		t.assistantMessage(assistant("Ran the suite.\nAll 42 tests pass."));
		t.agentSettled(false);
		expect(t.report()).toMatchObject({
			state: "done",
			status: "idle",
			waitingFor: null,
			summary: "All 42 tests pass.",
			model: "p/m",
		});
	});

	it("a question at turn end is blocked/question with choices", () => {
		const t = new WorkerTracker();
		t.agentStart();
		t.assistantMessage(assistant("Two options:\nWhich reset?\n1. double\n2. single"));
		t.agentSettled(false);
		expect(t.report()).toMatchObject({
			state: "blocked",
			status: "waiting",
			waitingFor: "question",
			question: "Which reset?",
			summary: "Which reset?",
			choices: ["double", "single"],
		});
	});

	it("model errors make the turn failed; an aborted turn is done", () => {
		const t = new WorkerTracker();
		t.agentStart();
		t.assistantMessage({ content: [], stopReason: "error", errorMessage: "429 rate limited" });
		t.agentSettled(false);
		expect(t.report()).toMatchObject({ state: "failed", error: "429 rate limited", summary: "429 rate limited" });
		t.agentStart();
		t.assistantMessage(assistant("Should I continue?"));
		t.agentSettled(true);
		expect(t.report().state).toBe("done");
	});

	it("dialogs block and restore; a dialog from a command alone ends as done", () => {
		const t = new WorkerTracker();
		t.dialogStart("confirm", "Proceed?");
		expect(t.report()).toMatchObject({
			state: "blocked",
			status: "waiting",
			waitingFor: "dialog",
			question: "Proceed?",
			summary: "Proceed?",
		});
		t.dialogEnd();
		expect(t.report()).toMatchObject({ state: "done", status: "idle" });
		t.agentStart();
		t.dialogStart("select", undefined);
		expect(t.report()).toMatchObject({ waitingFor: "dialog", summary: "waiting in a select dialog" });
		t.dialogEnd();
		expect(t.report()).toMatchObject({ state: "working", status: "busy" });
	});

	it("an empty session without a first prompt waits for one; a resumed one is done", () => {
		const empty = new WorkerTracker();
		empty.firstPromptTimeout(0);
		expect(empty.report()).toMatchObject({
			state: "blocked",
			waitingFor: "first-prompt",
			summary: "waiting for a first prompt",
		});
		empty.agentStart();
		expect(empty.report()).toMatchObject({ state: "working", waitingFor: null });

		const resumed = new WorkerTracker();
		resumed.firstPromptTimeout(4);
		expect(resumed.report()).toMatchObject({ state: "done", waitingFor: null });

		const started = new WorkerTracker();
		started.agentStart();
		started.firstPromptTimeout(0);
		expect(started.report()).toMatchObject({ state: "working" });
	});

	it("a command that ran nothing settles the row at once and says why; not while a run or dialog is on", () => {
		const t = new WorkerTracker();
		t.commandNote("Nothing to continue: the last run finished.");
		expect(t.report()).toMatchObject({
			state: "done",
			status: "idle",
			summary: "Nothing to continue: the last run finished.",
		});
		// the first-prompt rule finds the work over
		t.firstPromptTimeout(0);
		expect(t.report()).toMatchObject({ state: "done", waitingFor: null });
		// the next run's row is its own
		t.agentStart();
		expect(t.report()).toMatchObject({ state: "working", summary: null });
		t.commandNote("ignored while running");
		expect(t.report()).toMatchObject({ state: "working", summary: null });

		// a question waiting for the user stays (someone attached and typed /continue)
		const asked = new WorkerTracker();
		asked.agentStart();
		asked.assistantMessage({ content: [{ type: "text", text: "A or B?" }], stopReason: "stop" });
		asked.agentSettled(false);
		asked.commandNote("Nothing to continue: the last run finished.");
		expect(asked.report()).toMatchObject({ state: "blocked", waitingFor: "question", question: "A or B?" });
	});

	it("a retried error that then succeeds is not failed (review B1)", () => {
		const t = new WorkerTracker();
		t.agentStart();
		t.assistantMessage({ content: [], stopReason: "error", errorMessage: "429" });
		t.assistantMessage(assistant("Recovered and finished."));
		t.agentSettled(false);
		expect(t.report()).toMatchObject({ state: "done", error: null, summary: "Recovered and finished." });
	});

	it("an earlier question does not leak into a later run without text (review B2)", () => {
		const t = new WorkerTracker();
		t.agentStart();
		t.assistantMessage(assistant("Should I proceed?"));
		t.agentSettled(false);
		expect(t.report().state).toBe("blocked");
		t.agentStart();
		t.assistantMessage(assistant("Is this a question?"));
		t.assistantMessage({ content: [{ type: "toolCall" }], stopReason: "toolUse" });
		t.agentSettled(false);
		expect(t.report()).toMatchObject({ state: "done", question: null });
	});

	it("/new, /resume and /fork start fresh, a reload keeps the run (review B3)", () => {
		const t = new WorkerTracker();
		t.agentStart();
		t.assistantMessage(assistant("Should I proceed?"));
		t.agentSettled(false);
		t.start({ name: "x", model: null, fresh: true });
		expect(t.report()).toMatchObject({ state: "working", status: "idle", question: null, summary: null });
		t.firstPromptTimeout(0);
		expect(t.report().waitingFor).toBe("first-prompt");
		t.agentStart();
		t.start({ name: "x", model: null, fresh: false });
		expect(t.report()).toMatchObject({ state: "working", status: "busy" });
	});

	it("overlapping dialogs stay blocked until the outer one ends (review S6)", () => {
		const t = new WorkerTracker();
		t.agentStart();
		t.dialogStart("select", "Outer");
		t.dialogStart("confirm", "Inner");
		t.dialogEnd();
		expect(t.report()).toMatchObject({ waitingFor: "dialog", question: "Outer" });
		t.dialogEnd();
		expect(t.report()).toMatchObject({ state: "working", waitingFor: null });
	});

	it("stateChanged ignores summary-only changes", () => {
		const t = new WorkerTracker();
		t.agentStart();
		t.assistantMessage(assistant("step one"));
		const a = t.report();
		t.assistantMessage(assistant("step two"));
		const b = t.report();
		expect(a.summary).not.toBe(b.summary);
		expect(stateChanged(a, b)).toBe(false);
		t.dialogStart("confirm", "ok?");
		expect(stateChanged(b, t.report())).toBe(true);
	});
});

describe("model, thinking and context (M8)", () => {
	it("reports them, and only a thinking change counts as a state change", () => {
		const t = new WorkerTracker();
		t.start({
			fresh: true,
			model: "a/m",
			thinking: "high",
			context: { tokens: 1000, window: 200_000, percent: 0.5 },
		});
		const a = t.report();
		expect(a).toMatchObject({
			model: "a/m",
			thinking: "high",
			context: { tokens: 1000, window: 200_000, percent: 0.5 },
		});
		expect(t.setContext({ tokens: 1000, window: 200_000, percent: 0.5 })).toBe(false);
		expect(t.setContext({ tokens: 90_000, window: 200_000, percent: 45 })).toBe(true);
		const b = t.report();
		expect(stateChanged(a, b)).toBe(false); // context use alone goes out with the row text
		t.setThinking("low");
		expect(stateChanged(b, t.report())).toBe(true);
		// after a compaction pi does not know the size until the next reply
		t.setContext({ tokens: null, window: 200_000, percent: null });
		expect(t.report().context).toEqual({ tokens: null, window: 200_000, percent: null });
		t.setContext(null);
		expect(t.report().context).toBeNull();
	});
});

describe("restore after a respawn", () => {
	it("takes the state from the session's last reply", () => {
		const t = new WorkerTracker();
		t.start({ fresh: true });
		t.restore({ content: [{ type: "text", text: "Should I use tabs or spaces?" }], stopReason: "stop" });
		expect(t.report()).toMatchObject({ state: "blocked", waitingFor: "question" });
		const d = new WorkerTracker();
		d.start({ fresh: true });
		d.restore({ content: [{ type: "text", text: "Done." }], stopReason: "stop" });
		expect(d.report()).toMatchObject({ state: "done", status: "idle" });
		const none = new WorkerTracker();
		none.start({ fresh: true });
		none.restore(undefined);
		expect(none.report()).toMatchObject({ state: "working", status: "idle" });
	});
});

describe("spec 02: a session that waits", () => {
	const today = new Date(2026, 10, 21, 12, 0).getTime();
	const at = new Date(2026, 10, 21, 14, 20).getTime();

	it("reports working, waiting for a wake, with the wait; a run or a dialog comes first", () => {
		const t = new WorkerTracker();
		t.start({ fresh: true });
		t.agentStart();
		t.assistantMessage(assistant("Waiting for CI."));
		t.agentSettled(false);
		expect(t.setWake({ at, next: at, reason: "wait for CI" })).toBe(true);
		expect(t.setWake({ at, next: at, reason: "wait for CI" })).toBe(false);
		const r = t.report();
		expect(r).toMatchObject({
			state: "working",
			status: "waiting",
			waitingFor: "wake",
			wake: { at, next: at, reason: "wait for CI" },
			question: null,
		});
		expect(r.summary).toMatch(/^waits until (\d{4}-\d\d-\d\d )?14:20: wait for CI$/);
		t.dialogStart("confirm", "Sure?");
		expect(t.report()).toMatchObject({ waitingFor: "dialog", wake: null });
		t.dialogEnd();
		t.agentStart();
		expect(t.report()).toMatchObject({ state: "working", status: "busy", waitingFor: null, wake: null });
		// the run ended without a wait: as before
		t.agentSettled(false);
		t.setWake(null);
		expect(t.report()).toMatchObject({ state: "done", waitingFor: null, wake: null });
	});

	it("a wait's next look is a state change; the summary names a check", () => {
		const t = new WorkerTracker();
		t.start({ fresh: true });
		t.setWake({ at, next: at - 60_000, every: 120_000, reason: "poll" });
		const a = t.report();
		t.setWake({ at, next: at - 30_000, every: 120_000, reason: "poll" });
		expect(stateChanged(a, t.report())).toBe(true);
		expect(wakeSummary({ at, next: at, every: 120_000, reason: "poll" }, today)).toBe(
			"checks every 2m, until 14:20: poll",
		);
		// a fixed 5m loop shortened to the cache lifetime fires every 4m45s; the row says so
		expect(wakeSummary({ at, next: at, every: 285_000, reason: "loop L1" }, today)).toBe(
			"checks every 4m45s, until 14:20: loop L1",
		);
		// hours: the minutes round down, like the loop's own durations
		expect(wakeSummary({ at, next: at, every: 3_690_000, reason: "x" }, today)).toBe(
			"checks every 1h1m, until 14:20: x",
		);
		expect(wakeSummary({ at, next: at, reason: "" }, today)).toBe("waits until 14:20");
		expect(wakeSummary({ at: at + 2 * 86_400_000, next: at, every: 90_000, reason: "x" }, today)).toBe(
			"checks every 1m30s, until 2026-11-23 14:20: x",
		);
		// a fresh start forgets it (another conversation)
		t.start({ fresh: true });
		expect(t.report().waitingFor).not.toBe("wake");
	});
});
