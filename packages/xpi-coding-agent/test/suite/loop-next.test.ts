// builtin:loop part 2 (.scratch/xpi-loop/01-loop.md): self-paced loops, `loop_next`, the cache guidance, Esc, quiet-tick
// folding. Faux model, fake clock.

import { beforeEach, describe, expect, it } from "vitest";
import type { FauxResponseStep } from "xpi-ai";
import { fauxAssistantMessage, fauxToolCall, getCurrentSystemPrompt, getPromptCacheTtlMs } from "xpi-ai";
import { setKeybindings } from "xpi-tui";
import { KeybindingsManager } from "../../src/core/keybindings.ts";
import { clampDelaySeconds, LOOP_CUSTOM_TYPE, periodFor } from "../../src/core/loops.ts";
import { quietTable } from "../../src/extensions/loop/quiet.ts";
import { guidanceText } from "../../src/extensions/loop/tick.ts";
import { getMessageText } from "./harness.ts";
import { fakeClock, gate, MIN, reopened, START, sample, settle, setup } from "./loop-support.ts";

type Args = { delaySeconds?: number; reason?: string; noop?: boolean; stop?: boolean };
const call = (args: Args): FauxResponseStep =>
	fauxAssistantMessage(fauxToolCall("loop_next", args), { stopReason: "toolUse" });

/** The text of the tool result `loop_next` gave, newest. */
function lastToolResult(t: Awaited<ReturnType<typeof setup>>): { text: string; isError: boolean } | undefined {
	const r = t.harness.sessionManager
		.getBranch()
		.flatMap((e) => (e.type === "message" && e.message.role === "toolResult" ? [e.message] : []))
		.at(-1);
	return r ? { text: getMessageText(r), isError: r.isError } : undefined;
}

describe("loop_next: a self-paced loop", () => {
	it("/session counts a run once however many assistant messages it has (a tool call makes two)", async () => {
		const t = await setup();
		// each run: a loop_next call, then the closing answer = two assistant messages
		t.harness.setResponses([
			call({ delaySeconds: 270 }),
			t.reply("Waiting."),
			call({ delaySeconds: 270 }),
			t.reply("ok"),
		]);
		await t.harness.session.prompt("/loop check the deploy");
		await t.idle();
		await t.clock.advance(270_000);
		await t.idle();
		expect(t.loops()[0]).toMatchObject({ iterations: 2 });
		expect(t.loops()[0].usage.runs).toBe(2);
		const [section] = t.harness.session.extensionRunner.getSessionInfo();
		expect(section.lines[1]).toMatch(/· 2 runs, \$[\d.]+ per run$/);
	});

	it("starts with the guidance in the tick; the model paces it with loop_next, and the next tick comes then", async () => {
		const t = await setup();
		t.harness.setResponses([
			call({ delaySeconds: 270, reason: "CI still running" }),
			t.reply("Waiting."),
			call({ delaySeconds: 600 }),
			t.reply("done"),
		]);
		await t.harness.session.prompt("/loop check the deploy");
		await t.idle();
		expect(t.notes[0]).toContain("Loop L1 started: self-paced (the model picks the delay), until");
		const [tick] = t.ticks();
		const text = String(tick.content);
		expect(text).toContain("(self-paced: you choose the delay; now ");
		expect(text).toContain("<loop-task>\ncheck the deploy\n</loop-task>\nThis is a self-paced loop.");
		expect(text).toContain("call loop_next with noop: true");
		expect(lastToolResult(t)?.text).toMatch(/^Loop L1: next run in 4m30s \(12:04\)\. Say nothing more\.$/);
		const [loop] = t.loops();
		expect(loop).toMatchObject({
			kind: "self",
			state: "active",
			iterations: 1,
			nextAt: START + 270_000,
			lastDelayMs: 270_000,
			paceReason: "CI still running",
			quietStreak: 0,
		});
		expect(loop.everyMs).toBeUndefined();
		expect(t.status.at(-1)).toMatch(/^loop L1 · 1\/100 · next 12:04/);
		await t.clock.advance(269_000);
		expect(t.calls()).toBe(2);
		await t.clock.advance(1_000);
		await t.idle();
		expect(t.calls()).toBe(4);
		expect(t.ticks()).toHaveLength(2);
		expect(t.loops()[0].nextAt).toBe(START + 270_000 + 600_000);
	});

	it("clamps the delay to 60-3600 s, and to the raised minimum", async () => {
		expect(clampDelaySeconds(30, 60)).toBe(60);
		expect(clampDelaySeconds(5000, 60)).toBe(3600);
		expect(clampDelaySeconds(100, 300)).toBe(300);
		expect(clampDelaySeconds(5000, 7200)).toBe(7200);
		const t = await setup();
		t.harness.setResponses([call({ delaySeconds: 30 }), t.reply("x")]);
		await t.harness.session.prompt("/loop check");
		await t.idle();
		expect(lastToolResult(t)?.text).toContain("next run in 1m (12:01) (clamped to 60s)");
		expect(t.loops()[0].nextAt).toBe(START + 60_000);
	});

	it("stop ends the loop and the model gets no more ticks", async () => {
		const t = await setup();
		t.harness.setResponses([call({ stop: true }), t.reply("All done.")]);
		await t.harness.session.prompt("/loop check");
		await t.idle();
		expect(lastToolResult(t)?.text).toBe("Loop L1 will end when this run ends.");
		expect(t.loops()[0]).toMatchObject({ state: "ended", endedWhy: "model" });
		expect(t.notes.at(-1)).toBe("Loop L1 ended after 1 run: ended by the model.");
		await t.clock.advance(2 * 60 * MIN);
		expect(t.calls()).toBe(2);
	});

	it("a missing delay without stop is an error and records nothing", async () => {
		const t = await setup();
		t.harness.setResponses([call({ reason: "hm" }), t.reply("x")]);
		await t.harness.session.prompt("/loop check");
		await t.idle();
		expect(lastToolResult(t)).toEqual({ text: "delaySeconds is required unless stop is true.", isError: true });
		// the run ended without a pace: P3
		expect(t.loops()[0]).toMatchObject({ state: "ended", endedWhy: "no-pace" });
	});

	it("P3: a run that ends without loop_next ends the loop", async () => {
		const t = await setup();
		t.replies(2);
		await t.harness.session.prompt("/loop check");
		await t.idle();
		expect(t.loops()[0]).toMatchObject({ state: "ended", endedWhy: "no-pace" });
		expect(t.notes.at(-1)).toBe("Loop L1 ended: the run did not say when to come back. (/loop to start it again.)");
		await t.clock.advance(3 * 60 * MIN);
		expect(t.calls()).toBe(1);
	});

	it("an aborted run drops its loop_next call and keeps the last delay (P4); with none, 10 minutes", async () => {
		const g = gate();
		const t = await setup();
		t.harness.setResponses([
			call({ delaySeconds: 300 }),
			t.reply("one"),
			call({ delaySeconds: 900 }),
			async () => {
				await g.opened;
				return fauxAssistantMessage("never");
			},
		]);
		await t.harness.session.prompt("/loop check");
		await t.idle();
		expect(t.loops()[0].lastDelayMs).toBe(300_000);
		await t.clock.advance(300_000);
		await settle();
		// the second tick called loop_next, then the run goes on; Esc stops the run
		const stopped = t.harness.session.abort();
		g.open();
		await stopped;
		await t.idle();
		const l = t.loops()[0];
		expect(l.state).toBe("active");
		expect(l.lastDelayMs).toBe(300_000);
		expect(l.nextAt).toBe(START + 300_000 + 300_000);
		expect(t.notes.at(-1)).toMatch(/^Loop L1: the run did not complete \(stopped or failed\); next run /);

		const u = await setup();
		const g2 = gate();
		u.harness.setResponses([
			async () => {
				await g2.opened;
				return fauxAssistantMessage("never");
			},
		]);
		await u.harness.session.prompt("/loop check");
		await settle();
		const stopped2 = u.harness.session.abort();
		g2.open();
		await stopped2;
		await u.idle();
		expect(u.loops()[0]).toMatchObject({ state: "active", nextAt: START + 10 * MIN });
	});

	it("a tick of a self-paced loop restored with lastDelayMs: re-paced and waiting (B2)", async () => {
		const first = await setup();
		first.harness.sessionManager.appendCustomEntry(
			LOOP_CUSTOM_TYPE,
			sample({
				kind: "self",
				everyMs: undefined,
				periodMs: undefined,
				anchor: undefined,
				nextAt: undefined,
				lastDelayMs: 120_000,
				owner: first.harness.sessionManager.getSessionId(),
			}),
		);
		const t = await setup({ sessionManager: reopened(first), clock: fakeClock(START + MIN) });
		t.harness.setResponses([call({ delaySeconds: 300 }), t.reply("ok")]);
		await settle();
		expect(t.loops()[0].nextAt).toBe(START + MIN + 120_000);
		await t.clock.advance(120_000);
		await t.idle();
		expect(t.calls()).toBe(2);
	});
});

describe("loop_next: refusals and the unavailable text", () => {
	it("is refused to start unless loop_next is active", async () => {
		const t = await setup({ excludedTools: ["loop_next"] });
		await t.harness.session.prompt("/loop check the deploy");
		expect(t.notes.at(-1)).toBe(
			"/loop: the loop_next tool is not active in this session, so a self-paced loop could never pace itself. Use an interval, or turn the tool on.",
		);
		expect(t.loops()).toEqual([]);
	});

	it("with no loop it changes nothing and says so (a fixed text, nothing written)", async () => {
		const t = await setup();
		t.harness.setResponses([call({ delaySeconds: 120 }), t.reply("ok")]);
		await t.harness.session.prompt("pace something");
		await t.idle();
		expect(lastToolResult(t)).toEqual({
			text: "No loop is active in this session; nothing was changed.",
			isError: true,
		});
		expect(t.loops()).toEqual([]);
	});

	it("on a fixed loop: the unavailable text, and stop is refused; the loop carries on", async () => {
		const t = await setup();
		t.harness.setResponses([call({ stop: true }), t.reply("x"), call({ delaySeconds: 60 }), t.reply("y")]);
		await t.harness.session.prompt("/loop 5m check");
		await t.idle();
		expect(lastToolResult(t)).toEqual({
			text: "Loop L1 is on a fixed schedule; only the user can stop it (/loop stop).",
			isError: true,
		});
		expect(t.loops()[0]).toMatchObject({ state: "active", nextAt: START + 5 * MIN });
		await t.clock.advance(5 * MIN);
		await t.idle();
		expect(lastToolResult(t)?.text).toBe("No loop is active in this session; nothing was changed.");
		expect(t.loops()[0].nextAt).toBe(START + 10 * MIN);
	});

	it("a subagent has no loop_next; the tool list is the same with and without a loop", async () => {
		const t = await setup();
		const names = (): string => JSON.stringify(t.harness.session.getActiveToolNames());
		const before = names();
		expect(before).toContain("loop_next");
		t.harness.setResponses([call({ stop: true }), t.reply("x")]);
		await t.harness.session.prompt("/loop check");
		await t.idle();
		expect(names()).toBe(before);

		process.env.XPI_SUBAGENT_DEPTH = "1";
		const child = await setup();
		expect(child.harness.session.getActiveToolNames()).not.toContain("loop_next");
	});

	it("the request after a self-paced /loop has the same system prompt and tool list as before it", async () => {
		const t = await setup();
		const prompts: string[] = [];
		const tools: string[] = [];
		const record =
			(next: FauxResponseStep): FauxResponseStep =>
			(context, options, state, model) => {
				prompts.push(getCurrentSystemPrompt(context.messages) ?? "");
				// the tool definitions of the request: name, description and schema
				tools.push(
					JSON.stringify(t.harness.session.agent.state.tools.map((x) => [x.name, x.description, x.parameters])),
				);
				return typeof next === "function" ? next(context, options, state, model) : next;
			};
		t.harness.setResponses([
			record(fauxAssistantMessage("hi")),
			record(call({ delaySeconds: 60 })),
			record(fauxAssistantMessage("ok")),
		]);
		await t.harness.session.prompt("hello");
		await t.idle();
		await t.harness.session.prompt("/loop check");
		await t.idle();
		expect(new Set(prompts).size).toBe(1);
		expect(new Set(tools).size).toBe(1);
	});
});

describe("loop_next: cache guidance and period", () => {
	it("the guidance names the model's cache lifetime; the text is the same on every tick", async () => {
		const t = await setup({ models: [{ id: "cached", promptCache: { short: 300, long: 3600 } }] });
		t.harness.setResponses([call({ delaySeconds: 60 }), t.reply("a"), call({ delaySeconds: 60 }), t.reply("b")]);
		await t.harness.session.prompt("/loop check");
		await t.idle();
		await t.clock.advance(60_000);
		await t.idle();
		const ttl = getPromptCacheTtlMs(t.harness.getModel(), undefined);
		expect(ttl).toBe(300_000);
		const [a, b] = t.ticks().map((x) => String(x.content));
		const guidance = guidanceText(ttl);
		expect(a.endsWith(guidance)).toBe(true);
		expect(b.endsWith(guidance)).toBe(true);
		expect(guidance).toContain("cached for 5m.");
		expect(guidance).toContain("(at most\n  4m30s)");
	});

	it("without a known lifetime the cache paragraph is replaced", () => {
		const text = guidanceText(undefined);
		expect(text).toContain("- Cost grows with the conversation; prefer fewer, longer waits.");
		expect(text).not.toContain("Prompt cache");
	});

	it("a fixed interval within 15 s of the lifetime fires at lifetime - 15 s (P5), and only then", async () => {
		expect(periodFor(300_000, 300_000)).toBe(285_000);
		expect(periodFor(285_000, 300_000)).toBe(285_000);
		expect(periodFor(315_000, 300_000)).toBe(285_000);
		expect(periodFor(316_000, 300_000)).toBe(316_000);
		expect(periodFor(200_000, 300_000)).toBe(200_000);
		expect(periodFor(300_000, undefined)).toBe(300_000);
		const t = await setup({ models: [{ id: "cached", promptCache: { short: 300, long: 3600 } }] });
		t.replies(3);
		await t.harness.session.prompt("/loop 5m check");
		await t.idle();
		expect(t.notes[0]).toContain("every 5m (fires every 4m45s (just under the 5m cache))");
		expect(t.loops()[0]).toMatchObject({ everyMs: 300_000, periodMs: 285_000, nextAt: START + 285_000 });
		await t.harness.session.prompt("/loop list");
		expect(t.notes.at(-1)).toContain("fires every 4m45s (just under the 5m cache)");
		await t.clock.advance(285_000);
		await t.idle();
		expect(t.calls()).toBe(2);
	});
});

describe("loop_next: Esc stops a waiting self-paced loop (S9)", () => {
	// the app's keybindings (the TUI alone has no `app.interrupt`)
	beforeEach(() => setKeybindings(new KeybindingsManager({})));
	const ESC = "\x1b";
	const RELEASE = "\x1b[27;1:3u";

	async function waiting(options: Parameters<typeof setup>[0] = {}) {
		const t = await setup(options);
		t.harness.setResponses([call({ delaySeconds: 600 }), t.reply("ok")]);
		await t.harness.session.prompt("/loop check");
		await t.idle();
		return t;
	}
	const press = (t: Awaited<ReturnType<typeof setup>>, data = ESC) =>
		t.keys.map((handler) => handler(data)).find((r) => r !== undefined);

	it("consumes the press and stops the loop", async () => {
		const t = await waiting();
		expect(press(t)).toEqual({ consume: true });
		expect(t.loops()[0]).toMatchObject({ state: "ended", endedWhy: "esc" });
		expect(t.notes.at(-1)).toBe("Loop L1 stopped (Esc).");
		await t.clock.advance(60 * MIN);
		expect(t.calls()).toBe(2);
	});

	it("does nothing for a key release, over typed text, with another component focused, or while a dialog is open", async () => {
		const released = await waiting();
		expect(press(released, RELEASE)).toBeUndefined();
		expect(released.loops()[0].state).toBe("active");
		const typed = await waiting({ editorText: "half a thought" });
		expect(press(typed)).toBeUndefined();
		expect(typed.loops()[0].state).toBe("active");
		const picker = await waiting({ editorFocused: false });
		expect(press(picker)).toBeUndefined();
		expect(picker.loops()[0].state).toBe("active");
		const dialog = await waiting();
		await dialog.harness.session.extensionRunner.emit({
			type: "ui_prompt_start",
			reason: "ui_prompt",
			kind: "input",
		});
		expect(press(dialog)).toBeUndefined();
	});

	it("does nothing while the loop runs a tick, for a fixed loop, or for another key", async () => {
		const g = (await import("./loop-support.ts")).gate();
		const running = await setup();
		running.harness.setResponses([
			async () => {
				await g.opened;
				return fauxAssistantMessage("slow");
			},
		]);
		await running.harness.session.prompt("/loop check");
		await settle();
		expect(press(running)).toBeUndefined();
		const stopped = running.harness.session.abort();
		g.open();
		await stopped;
		await running.idle();

		const fixed = await setup();
		fixed.replies(2);
		await fixed.harness.session.prompt("/loop 5m check");
		await fixed.idle();
		expect(press(fixed)).toBeUndefined();
		expect(fixed.loops()[0].state).toBe("active");

		const other = await waiting();
		expect(press(other, "a")).toBeUndefined();
	});
});

describe("loop_next: quiet ticks", () => {
	it("noop adds to the streak, a real run resets it, and the table folds a streak into its first tick", async () => {
		const t = await setup();
		t.harness.setResponses([
			call({ delaySeconds: 60, noop: true }),
			t.reply(""),
			call({ delaySeconds: 60, noop: true }),
			t.reply(""),
			call({ delaySeconds: 60, noop: true }),
			t.reply(""),
			call({ delaySeconds: 60 }),
			t.reply("something happened"),
			call({ delaySeconds: 60, noop: true }),
			t.reply(""),
		]);
		await t.harness.session.prompt("/loop watch");
		await t.idle();
		for (let i = 0; i < 4; i++) {
			await t.clock.advance(60_000);
			await t.idle();
		}
		expect(t.loops()[0].quietStreak).toBe(1);
		const table = quietTable(t.harness.sessionManager.getEntries()).get("L1");
		expect(table?.get(1)).toMatchObject({ head: true, total: 3 });
		expect(table?.get(2)).toEqual({ head: false });
		expect(table?.get(3)).toEqual({ head: false });
		expect(table?.has(4)).toBe(false);
		expect(table?.get(5)).toMatchObject({ head: true, total: 1 });
		// all five ticks are still in the session
		expect(t.ticks()).toHaveLength(5);
	});
});

describe("loop_next: failures and interruptions (review of part 2)", () => {
	it("a self-paced tick whose start fails is paced again from the last delay, and three in a row end the loop", async () => {
		const t = await setup({
			template: true,
			extra: (pi) =>
				void pi.on("input", (event) =>
					event.source === "extension" ? { action: "handled" } : { action: "continue" },
				),
		});
		await t.harness.session.prompt("/loop /status api");
		await t.idle();
		expect(t.notes.some((n) => n.includes("did not start (something handled it before the model saw it)"))).toBe(
			true,
		);
		// not stuck: it has a next time and can be stopped or retried
		expect(t.loops()[0]).toMatchObject({ state: "active", iterations: 0, skipped: 1, nextAt: START + 10 * MIN });
		await t.clock.advance(10 * MIN);
		await t.idle();
		expect(t.loops()[0]).toMatchObject({ state: "active", skipped: 2 });
		await t.clock.advance(10 * MIN);
		await t.idle();
		expect(t.loops()[0]).toMatchObject({ state: "ended", endedWhy: "error" });
		expect(t.notes.at(-1)).toContain("3 times in a row");
	});

	it("quiet runs, then a start that fails: the fold of the earlier streak does not change", async () => {
		const t = await setup();
		t.harness.setResponses([
			call({ delaySeconds: 60, noop: true }),
			t.reply(""),
			call({ delaySeconds: 60, noop: true }),
			t.reply(""),
		]);
		await t.harness.session.prompt("/loop watch");
		await t.idle();
		await t.clock.advance(60_000);
		await t.idle();
		const fold = () => quietTable(t.harness.sessionManager.getBranch()).get("L1");
		expect(fold()?.get(1)).toMatchObject({ head: true, total: 2 });
		const session = t.harness.session as unknown as { _prepareRun: () => Promise<unknown> };
		const original = session._prepareRun.bind(session);
		session._prepareRun = async () => {
			throw new Error("no auth");
		};
		await t.clock.advance(60_000);
		await t.idle();
		expect(t.notes.some((n) => n.includes("run 3 did not start"))).toBe(true);
		expect(t.loops()[0]).toMatchObject({ iterations: 2, quietStreak: 2 });
		expect(fold()?.get(1)).toMatchObject({ head: true, total: 2 });
		expect(fold()?.get(2)).toEqual({ head: false });
		session._prepareRun = original;
	});

	it("Esc does not steal the abort of a `!` bash command", async () => {
		const t = await setup();
		t.harness.setResponses([call({ delaySeconds: 600 }), t.reply("ok")]);
		await t.harness.session.prompt("/loop check");
		await t.idle();
		Object.defineProperty(t.harness.session, "isBashRunning", { get: () => true });
		expect(t.keys.map((h) => h("\x1b")).find((r) => r !== undefined)).toBeUndefined();
		expect(t.loops()[0].state).toBe("active");
	});

	it("a quiet run followed by an interrupted one: the interrupted run stays visible", async () => {
		const g = gate();
		const t = await setup();
		t.harness.setResponses([
			call({ delaySeconds: 60, noop: true }),
			t.reply(""),
			async () => {
				await g.opened;
				return fauxAssistantMessage("never");
			},
		]);
		await t.harness.session.prompt("/loop watch");
		await t.idle();
		await t.clock.advance(60_000);
		await settle();
		const stopped = t.harness.session.abort();
		g.open();
		await stopped;
		await t.idle();
		expect(t.loops()[0]).toMatchObject({ quietStreak: 0, iterations: 2 });
		const table = quietTable(t.harness.sessionManager.getBranch()).get("L1");
		expect(table?.get(1)).toMatchObject({ head: true, total: 1 });
		expect(table?.has(2)).toBe(false);
	});
});

describe("before_agent_start carries the source of a user prompt", () => {
	it("interactive for a typed prompt, extension for pi.sendUserMessage", async () => {
		const sources: Array<string | undefined> = [];
		const t = await setup({
			extra: (pi) =>
				void pi.on("before_agent_start", (event) => {
					if (event.messageType === "user") sources.push(event.source);
					return undefined;
				}),
		});
		t.replies(2);
		await t.harness.session.prompt("typed");
		await t.idle();
		await t.api.sendUserMessage("sent");
		await t.idle();
		expect(sources).toEqual(["interactive", "extension"]);
	});
});

describe("the loop says on pi.events when it armed and when a loop ended (roost's worker reports it)", () => {
	it("emits next at each arm and ended at the end", async () => {
		const seen: unknown[] = [];
		const t = await setup({ extra: (pi) => void pi.events.on("xpi.loop", (e) => seen.push(e)) });
		t.replies(2);
		await t.harness.session.prompt("/loop 5m check");
		await t.idle();
		expect(seen).toContainEqual({ id: "L1", next: START + 5 * MIN });
		await t.harness.session.prompt("/loop stop");
		expect(seen.at(-1)).toEqual({ id: "L1", ended: true });
	});
});
