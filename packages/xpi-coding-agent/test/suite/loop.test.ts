// builtin:loop (.scratch/xpi-loop/01-loop.md, PR 1): clock loops in a session. Faux model, fake clock.

import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type FauxResponseStep, fauxAssistantMessage, getCurrentSystemPrompt } from "xpi-ai";
import type { ExtensionAPI } from "../../src/core/extensions/types.ts";
import {
	LOOP_CUSTOM_TYPE,
	LOOP_TICK_TYPE,
	type LoopData,
	loopsOf,
	SESSION_BLOCKED_EVENT,
} from "../../src/core/loops.ts";
import type { PromptTemplate } from "../../src/core/prompt-templates.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { createSyntheticSourceInfo } from "../../src/core/source-info.ts";
import { WAIT_CUSTOM_TYPE } from "../../src/core/waits.ts";
import { createLoopExtension, type LoopClock } from "../../src/extensions/loop/index.ts";
import { createTestExtensionsResult, createTestResourceLoader } from "../utilities.ts";
import { createHarness, createTestUiContext, getMessageText, type Harness } from "./harness.ts";

const START = new Date(2026, 11, 3, 12, 0, 0).getTime();
const MIN = 60_000;
const HOUR = 60 * MIN;

function fakeClock(start = START) {
	let now = start;
	let next = 0;
	const timers = new Map<number, { at: number; fn: () => void }>();
	const clock: LoopClock & { advance(ms: number): Promise<void>; set(time: number): void } = {
		now: () => now,
		setTimeout: (fn, ms) => {
			const id = ++next;
			timers.set(id, { at: now + ms, fn });
			return id;
		},
		clearTimeout: (handle) => {
			timers.delete(handle as number);
		},
		set: (time) => {
			now = time;
		},
		async advance(ms) {
			const end = now + ms;
			for (;;) {
				const due = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
				if (!due) break;
				timers.delete(due[0]);
				now = Math.max(now, due[1].at);
				due[1].fn();
				await settle();
			}
			now = end;
			await settle();
		},
	};
	return clock;
}

/** Let timers' follow-ups (setImmediate, a started run) finish. */
async function settle() {
	for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
}

/** A promise a test settles by hand: a faux response that waits on it keeps its run going. */
function gate() {
	let open!: () => void;
	const opened = new Promise<void>((resolve) => {
		open = resolve;
	});
	return { opened, open };
}

const harnesses: Harness[] = [];
const dirs: string[] = [];
const envBefore = process.env.XPI_SUBAGENT_DEPTH;
afterEach(() => {
	while (harnesses.length > 0) harnesses.pop()?.cleanup();
	while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
	if (envBefore === undefined) delete process.env.XPI_SUBAGENT_DEPTH;
	else process.env.XPI_SUBAGENT_DEPTH = envBefore;
	vi.restoreAllMocks();
});

interface SetupOptions {
	clock?: ReturnType<typeof fakeClock>;
	sessionManager?: SessionManager;
	extra?: (pi: ExtensionAPI) => void;
	mode?: "tui" | "print" | "rpc";
	/** No UI context (print mode): notices go to stderr. */
	noUi?: boolean;
	settings?: Record<string, unknown>;
	skill?: boolean;
	template?: boolean;
	extension?: boolean;
}

async function setup(options: SetupOptions = {}) {
	const clock = options.clock ?? fakeClock();
	const dir = join(tmpdir(), `loop-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
	mkdirSync(dir, { recursive: true });
	dirs.push(dir);
	const skillPath = join(dir, "digest.md");
	writeFileSync(skillPath, "# Digest\n\nSummarize the state.");
	const template: PromptTemplate = {
		name: "status",
		description: "Status",
		content: "Report the status of $1",
		filePath: join(dir, "status.md"),
		sourceInfo: createSyntheticSourceInfo(join(dir, "status.md"), { source: "local" }),
	} as PromptTemplate;
	let api!: ExtensionAPI;
	const extensionsResult = await createTestExtensionsResult(
		[
			createLoopExtension(clock),
			(pi: ExtensionAPI) => {
				api = pi;
				if (options.extension) pi.registerCommand("review", { description: "Review", handler: async () => {} });
				options.extra?.(pi);
			},
		],
		dir,
	);
	const resourceLoader = {
		...createTestResourceLoader({ extensionsResult }),
		getSkills: () => ({
			skills: options.skill
				? [
						{
							name: "digest",
							description: "Digest",
							filePath: skillPath,
							disableModelInvocation: false,
							allowedTools: [],
							baseDir: dir,
							sourceInfo: createSyntheticSourceInfo(skillPath, { source: "local", baseDir: dir }),
						},
					]
				: [],
			diagnostics: [],
		}),
		getPrompts: () => ({ prompts: options.template ? [template] : [], diagnostics: [] }),
	};
	const harness = await createHarness({
		resourceLoader: resourceLoader as never,
		...(options.sessionManager ? { sessionManager: options.sessionManager } : {}),
		...(options.settings ? { settings: options.settings as never } : {}),
	});
	harnesses.push(harness);
	const notes: string[] = [];
	const status: Array<string | undefined> = [];
	await harness.session.bindExtensions({
		mode: options.mode ?? "tui",
		...(options.noUi
			? {}
			: {
					uiContext: createTestUiContext({
						notify: (message) => notes.push(message),
						setStatus: (key, text) => {
							if (key === "loop") status.push(text);
						},
					}),
				}),
	});
	/** The text of each request the model got, newest last. */
	const seen: string[] = [];
	const reply =
		(text = "ok"): FauxResponseStep =>
		(context) => {
			seen.push(context.messages.map((m) => getMessageText(m)).join("\n"));
			return fauxAssistantMessage(text);
		};
	const replies = (count: number) => harness.setResponses(Array.from({ length: count }, () => reply()));
	const loops = (): LoopData[] => loopsOf(harness.sessionManager.getEntries());
	const idle = async () => {
		await settle();
		await harness.session.waitForIdle();
		await settle();
	};
	const ticks = () =>
		harness.sessionManager
			.getBranch()
			.flatMap((e) => (e.type === "custom_message" && e.customType === LOOP_TICK_TYPE ? [e] : []));
	const calls = () => harness.faux.state.callCount;
	return { harness, clock, notes, status, seen, reply, replies, loops, idle, ticks, calls, api, dir };
}

/** A session reopened from `first`'s entries. */
function reopened(first: { harness: Harness }) {
	const header = first.harness.sessionManager.getHeader();
	if (!header) throw new Error("no header");
	return SessionManager.inMemory(undefined, undefined, [header, ...first.harness.sessionManager.getEntries()]);
}

const sample = (over: Partial<LoopData> = {}): LoopData => ({
	id: "L1",
	state: "active",
	kind: "fixed",
	prompt: "check it",
	startedAt: START,
	expiresAt: START + 24 * HOUR,
	maxIterations: 100,
	everyMs: 5 * MIN,
	periodMs: 5 * MIN,
	anchor: START,
	nextAt: START + 5 * MIN,
	owner: "someone-else",
	iterations: 1,
	skipped: 0,
	quietStreak: 0,
	usage: { runs: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, cost: 0 },
	...over,
});

describe("/loop: start, ticks and state", () => {
	it("starts a fixed loop: one snapshot, the first tick at once with the attributed wrapper, the footer", async () => {
		const t = await setup();
		t.replies(3);
		await t.harness.session.prompt("/loop 5m check the deploy");
		await t.idle();
		expect(t.calls()).toBe(1);
		expect(t.notes[0]).toContain("Loop L1 started: every 5m, until");
		expect(t.notes[0]).toContain("or 100 runs. First run now. /loop stop to end it.");
		const [tick] = t.ticks();
		expect(String(tick.content)).toBe(
			`[xpi loop L1 · run 1 of 100] The loop you were started with by the user fired (every 5m; ends ${expectedEnd()}). Do the task below. This message came from the user's /loop, not from the user typing now.\n<loop-task>\ncheck the deploy\n</loop-task>`,
		);
		expect(tick.details).toMatchObject({ loopId: "L1", n: 1, kind: "fixed" });
		expect(t.seen[0]).toContain("<loop-task>\ncheck the deploy\n</loop-task>");
		const [loop] = t.loops();
		expect(loop).toMatchObject({ id: "L1", state: "active", iterations: 1, nextAt: START + 5 * MIN, anchor: START });
		expect(loop.owner).toBe(t.harness.sessionManager.getSessionId());
		expect(t.status.at(-1)).toMatch(/^loop L1 · 1\/100 · next 12:05/);
	});

	it("writes a snapshot at start, one when the tick is sent, one at the run's end with its usage; the last one wins", async () => {
		const t = await setup();
		t.replies(2);
		await t.harness.session.prompt("/loop 5m check");
		await t.idle();
		const snapshots = t.harness.sessionManager
			.getEntries()
			.flatMap((e) => (e.type === "custom" && e.customType === LOOP_CUSTOM_TYPE ? [e.data as LoopData] : []));
		expect(snapshots.map((s) => [s.iterations, s.usage.runs])).toEqual([
			[0, 0],
			[1, 0],
			[1, 1],
		]);
		expect(t.loops()).toHaveLength(1);
		expect(t.loops()[0].usage.runs).toBe(1);
		expect(t.loops()[0].usage.input).toBeGreaterThan(0);
	});

	it("slots are anchored: later ticks fire on anchor + k x period and never burst", async () => {
		const t = await setup();
		t.replies(5);
		await t.harness.session.prompt("/loop 5m check");
		await t.idle();
		await t.clock.advance(4 * MIN);
		expect(t.calls()).toBe(1);
		await t.clock.advance(MIN);
		await t.idle();
		expect(t.calls()).toBe(2);
		expect(t.loops()[0]).toMatchObject({ iterations: 2, nextAt: START + 10 * MIN });
		// a long gap (the machine slept): the missed slots make one tick, and the next is the first slot after now
		await t.clock.advance(3 * MIN);
		t.clock.set(START + 37 * MIN);
		await t.clock.advance(0);
		await t.idle();
		expect(t.calls()).toBe(3);
		expect(t.loops()[0].nextAt).toBe(START + 40 * MIN);
		await t.clock.advance(3 * MIN);
		await t.idle();
		expect(t.calls()).toBe(4);
		expect(t.loops()[0].nextAt).toBe(START + 45 * MIN);
	});

	it("a user message does not end the loop", async () => {
		const t = await setup();
		t.replies(4);
		await t.harness.session.prompt("/loop 5m check");
		await t.idle();
		await t.harness.session.prompt("what is going on?");
		await t.idle();
		expect(t.loops()[0].state).toBe("active");
		await t.clock.advance(5 * MIN);
		await t.idle();
		expect(t.ticks()).toHaveLength(2);
	});

	it("sums the usage of the tick's run, with the person's follow-up in it", async () => {
		const t = await setup();
		t.replies(3);
		await t.harness.session.prompt("/loop 5m check");
		await t.idle();
		const after1 = t.loops()[0].usage.runs;
		expect(after1).toBe(1);
		await t.clock.advance(5 * MIN);
		await t.idle();
		expect(t.loops()[0].usage.runs).toBe(2);
	});

	it("ended loops do not come back after /tree", async () => {
		const t = await setup();
		t.replies(2);
		await t.harness.session.prompt("/loop 5m check");
		await t.idle();
		await t.harness.session.prompt("/loop stop");
		const first = t.harness.sessionManager.getBranch()[0];
		t.harness.sessionManager.branch(first.id);
		expect(t.loops()[0].state).toBe("ended");
	});
});

describe("/loop: what may be looped", () => {
	it("refuses an extension command, a built-in and an unknown name; arms nothing", async () => {
		const t = await setup({ extension: true });
		await t.harness.session.prompt("/loop 5m /review");
		expect(t.notes.at(-1)).toBe(
			`/loop: "/review" is an extension command; a loop repeats prompts, skills and prompt templates only.`,
		);
		await t.harness.session.prompt("/loop 5m /compact");
		expect(t.notes.at(-1)).toBe(
			`/loop: "/compact" is a built-in command; a loop repeats prompts, skills and prompt templates only.`,
		);
		await t.harness.session.prompt("/loop 5m /nosuch");
		expect(t.notes.at(-1)).toBe(`/loop: no command, skill or template named "nosuch".`);
		await t.harness.session.prompt("/loop 5m /loop 1m x");
		expect(t.notes.at(-1)).toContain("is an extension command");
		expect(t.loops()).toEqual([]);
		expect(t.calls()).toBe(0);
	});

	it("a skill tick passes through input with source extension; the header is a prefix of its arguments and survives", async () => {
		const sources: string[] = [];
		const texts: string[] = [];
		const t = await setup({
			skill: true,
			extra: (pi) =>
				void pi.on("input", (event) => {
					sources.push(event.source);
					texts.push(event.text);
					return { action: "continue" };
				}),
		});
		t.replies(2);
		await t.harness.session.prompt("/loop 5m /skill:digest the repo");
		await t.idle();
		expect(sources).toEqual(["extension"]);
		expect(texts[0]).toMatch(/^\/skill:digest \[xpi loop L1 · run 1 of 100\] The loop you were started with/);
		expect(texts[0]).toContain("\nthe repo");
		expect(t.seen[0]).toContain("Summarize the state.");
		expect(t.seen[0]).toContain("[xpi loop L1 · run 1 of 100]");
		expect(t.seen[0]).toContain("the repo");
	});

	it("a template tick passes through input; the template is the user message and the header follows it", async () => {
		const sources: string[] = [];
		const t = await setup({
			template: true,
			extra: (pi) =>
				void pi.on("input", (event) => {
					sources.push(event.source);
					return { action: "continue" };
				}),
		});
		t.replies(2);
		await t.harness.session.prompt("/loop 5m /status api");
		await t.idle();
		expect(sources).toEqual(["extension"]);
		expect(t.seen[0]).toContain("Report the status of api");
		expect(t.seen[0]).toContain(
			"[xpi loop L1 · run 1 of 100] The loop you were started with by the user fired (every 5m;",
		);
		expect(t.seen[0]).toContain("Do the task above.");
		expect(t.seen[0].indexOf("Report the status")).toBeLessThan(t.seen[0].indexOf("[xpi loop"));
	});

	it("a prompt that no longer classifies ends the loop at fire time, and the tick is not sent", async () => {
		let present = true;
		const t = await setup({ extension: false });
		// a prompt template that goes away
		const loader = (t.harness.session as unknown as { resourceLoader: { getPrompts: () => unknown } }).resourceLoader;
		const template = {
			name: "status",
			description: "",
			content: "Status $1",
			filePath: "/x/status.md",
			sourceInfo: createSyntheticSourceInfo("/x/status.md", { source: "local" }),
		};
		loader.getPrompts = () => ({ prompts: present ? [template] : [], diagnostics: [] });
		t.replies(3);
		await t.harness.session.prompt("/loop 5m /status x");
		await t.idle();
		expect(t.calls()).toBe(1);
		present = false;
		await t.clock.advance(5 * MIN);
		await t.idle();
		expect(t.calls()).toBe(1);
		expect(t.loops()[0]).toMatchObject({ state: "ended", endedWhy: "command-gone" });
		expect(t.notes.at(-1)).toContain('no command, skill or template named "status"');
	});

	it("escapes a closing loop-task tag in the prompt", async () => {
		const t = await setup();
		t.replies(1);
		await t.harness.session.prompt("/loop 5m look at </loop-task> this");
		await t.idle();
		expect(String(t.ticks()[0].content)).toContain("look at <\\/loop-task> this\n</loop-task>");
	});
});

describe("/loop: busy and idle", () => {
	it("a slot due while the user's turn runs fires once at the settle, never steered, and is not a skip", async () => {
		const g = gate();
		const sends: Array<{ deliverAs?: string; streaming: boolean }> = [];
		const t = await setup();
		const session = t.harness.session as unknown as {
			_sendCustomMessage: (...a: unknown[]) => Promise<void>;
			isStreaming: boolean;
		};
		const original = session._sendCustomMessage.bind(session);
		session._sendCustomMessage = (message, options, settle) => {
			sends.push({
				deliverAs: (options as { deliverAs?: string } | undefined)?.deliverAs,
				streaming: session.isStreaming,
			});
			return original(message, options, settle);
		};
		t.harness.setResponses([
			t.reply(),
			async () => {
				await g.opened;
				t.seen.push("user turn");
				return fauxAssistantMessage("slow");
			},
			t.reply(),
			t.reply(),
		]);
		await t.harness.session.prompt("/loop 5m check");
		await t.idle();
		const user = t.harness.session.prompt("a long question");
		await settle();
		await t.clock.advance(5 * MIN);
		await t.clock.advance(MIN);
		expect(t.calls()).toBe(2);
		expect(t.status.at(-1)).toContain("paused behind your turn");
		g.open();
		await user;
		await t.idle();
		expect(t.calls()).toBe(3);
		expect(t.ticks()).toHaveLength(2);
		expect(sends).toEqual([
			{ deliverAs: undefined, streaming: false },
			{ deliverAs: undefined, streaming: false },
		]);
		expect(t.loops()[0]).toMatchObject({ iterations: 2, skipped: 0 });
		// the slot after the late tick: the first one after now
		expect(t.loops()[0].nextAt).toBe(START + 10 * MIN);
	});

	it("a slot due while the previous tick's run still goes is skipped, not queued; the next tick says so", async () => {
		const g = gate();
		const t = await setup();
		t.harness.setResponses([
			async () => {
				await g.opened;
				return fauxAssistantMessage("slow tick");
			},
			t.reply(),
			t.reply(),
		]);
		await t.harness.session.prompt("/loop 5m check");
		await settle();
		expect(t.status.at(-1)).toContain("running");
		await t.clock.advance(5 * MIN);
		expect(t.loops()[0]).toMatchObject({ iterations: 1, skipped: 1, nextAt: START + 10 * MIN });
		expect(t.notes.at(-1)).toBe("Loop L1: skipped a run (the previous run is still going).");
		g.open();
		await t.idle();
		expect(t.calls()).toBe(1);
		await t.clock.advance(5 * MIN);
		await t.idle();
		expect(t.calls()).toBe(2);
		expect(String(t.ticks()[1].content)).toContain("(the previous run was still going; 1 run was skipped)");
	});

	it("an open dialog holds the tick; it goes when the dialog closes", async () => {
		const t = await setup();
		t.replies(3);
		await t.harness.session.prompt("/loop 5m check");
		await t.idle();
		const runner = t.harness.session.extensionRunner;
		await runner.emit({ type: "ui_prompt_start", reason: "ui_prompt", kind: "input" });
		await t.clock.advance(5 * MIN);
		await t.clock.advance(RETRY);
		expect(t.calls()).toBe(1);
		await runner.emit({ type: "ui_prompt_end", reason: "ui_prompt", kind: "input" });
		await settle();
		await t.idle();
		expect(t.calls()).toBe(2);
	});

	it("ticks hold during a /bg hand-off and fire once when it is over (S7)", async () => {
		const t = await setup();
		t.replies(3);
		await t.harness.session.prompt("/loop 5m check");
		await t.idle();
		t.api.events.emit(SESSION_BLOCKED_EVENT, { blocked: true });
		await t.clock.advance(5 * MIN);
		await t.clock.advance(RETRY);
		expect(t.calls()).toBe(1);
		t.api.events.emit(SESSION_BLOCKED_EVENT, { blocked: false });
		await settle();
		await t.idle();
		expect(t.calls()).toBe(2);
		expect(t.loops()[0].skipped).toBe(0);
	});

	it("no tick is sent while a wait is pending (either class), and the wait is not ended by it; the due slot fires once after", async () => {
		const t = await setup({ skill: true });
		t.replies(4);
		await t.harness.session.prompt("/loop 5m /skill:digest x");
		await t.idle();
		expect(t.calls()).toBe(1);
		const waitId = "w1";
		t.harness.sessionManager.appendCustomEntry(WAIT_CUSTOM_TYPE, {
			id: waitId,
			at: START,
			wakeAt: START + HOUR,
			reason: "ci",
		});
		await t.clock.advance(5 * MIN);
		await t.clock.advance(RETRY);
		expect(t.calls()).toBe(1);
		// the wait ends (its wake entry), and wait's event tells the loop
		t.harness.sessionManager.appendCustomEntry("xpi.wake", { id: waitId, at: START, why: "due" });
		t.api.events.emit("xpi.wait", { id: waitId, ended: true });
		await settle();
		await t.idle();
		expect(t.calls()).toBe(2);
		expect(t.loops()[0].skipped).toBe(0);
	});
});

describe("/loop: send results (B3)", () => {
	it("a tick whose run does not start does not claim the run: re-armed, later slots are not skipped; three in a row end the loop", async () => {
		const t = await setup();
		// no model: the user path fails; use a plain tick whose _startRun throws
		const session = t.harness.session as unknown as { _prepareRun: () => Promise<never> };
		const original = session._prepareRun.bind(session);
		session._prepareRun = async () => {
			throw new Error("no auth");
		};
		await t.harness.session.prompt("/loop 5m check");
		await t.idle();
		expect(t.notes.some((n) => n.startsWith("Loop L1: run 1 did not start (no auth); next run"))).toBe(true);
		expect(t.loops()[0]).toMatchObject({ iterations: 0, skipped: 1, state: "active" });
		await t.clock.advance(5 * MIN);
		expect(t.loops()[0]).toMatchObject({ iterations: 0, skipped: 2, state: "active" });
		await t.clock.advance(5 * MIN);
		expect(t.loops()[0]).toMatchObject({ state: "ended", endedWhy: "error" });
		expect(t.notes.at(-1)).toContain("3 times in a row");
		session._prepareRun = original as never;
	});

	it("a deliberately slow start is not a failure: its late start is claimed and the slot is skipped as for any running tick", async () => {
		const g = gate();
		const t = await setup({
			extra: (pi) =>
				void pi.on("before_agent_start", async () => {
					await g.opened;
					return undefined;
				}),
		});
		t.replies(3);
		await t.harness.session.prompt("/loop 5m check");
		await settle();
		await t.clock.advance(20_000);
		// still starting after 20 s: not a failure
		expect(t.notes.some((n) => n.includes("did not start"))).toBe(false);
		expect(t.status.at(-1)).toContain("running");
		g.open();
		await t.idle();
		expect(t.loops()[0].iterations).toBe(1);
		expect(t.notes.some((n) => n.includes("did not start"))).toBe(false);
	});
});

describe("/loop: send backstop, template header, disabled, deferred restore", () => {
	it("a start that stays busy past 60 s (an auto-compaction before the run) is not failed; the run is claimed", async () => {
		const g = gate();
		const t = await setup({
			extra: (pi) =>
				void pi.on("before_agent_start", async () => {
					await g.opened;
					return undefined;
				}),
		});
		t.replies(3);
		await t.harness.session.prompt("/loop 5m check");
		await settle();
		await t.clock.advance(150_000);
		expect(t.notes.some((n) => n.includes("did not start"))).toBe(false);
		g.open();
		await t.idle();
		expect(t.loops()[0]).toMatchObject({ iterations: 1, skipped: 0 });
		expect(t.loops()[0].usage.runs).toBe(1);
	});

	it("a failed template tick leaves no header for the person's next message", async () => {
		const t = await setup({ template: true });
		const session = t.harness.session as unknown as { _prepareRun: () => Promise<unknown> };
		const original = session._prepareRun.bind(session);
		session._prepareRun = async () => {
			throw new Error("no auth");
		};
		await t.harness.session.prompt("/loop 5m /status api");
		await t.idle();
		expect(t.notes.some((n) => n.includes("did not start"))).toBe(true);
		session._prepareRun = original;
		t.replies(2);
		await t.harness.session.prompt("hello there");
		await t.idle();
		expect(t.seen[0]).toContain("hello there");
		expect(t.seen[0]).not.toContain("[xpi loop");
		expect(t.ticks()).toHaveLength(0);
	});

	it("loop.enabled false still allows /loop list and /loop stop", async () => {
		const t = await setup({ settings: { loop: { enabled: false } } });
		await t.harness.session.prompt("/loop list");
		expect(t.notes.at(-1)).toBe("No loops in this session. /loop <interval> <prompt> starts one.");
		await t.harness.session.prompt("/loop stop");
		expect(t.notes.at(-1)).toBe("No loop is running.");
	});

	it("a restore tick deferred at open keeps its missed-slot note", async () => {
		const first = await setup();
		first.replies(1);
		await first.harness.session.prompt("/loop 5m check");
		await first.idle();
		const clock = fakeClock(START + 17 * MIN);
		const t = await setup({
			sessionManager: reopened(first),
			clock,
			extra: (pi) =>
				void pi.on("session_start", () => void pi.events.emit(SESSION_BLOCKED_EVENT, { blocked: true })),
		});
		t.replies(2);
		await settle();
		expect(t.calls()).toBe(0);
		t.api.events.emit(SESSION_BLOCKED_EVENT, { blocked: false });
		await settle();
		await t.idle();
		expect(t.calls()).toBe(1);
		expect(String(t.ticks().at(-1)?.content)).toContain("2 runs were missed");
	});
});

describe("/loop: stop and list", () => {
	it("/loop stop ends it and lets the run finish", async () => {
		const g = gate();
		const t = await setup();
		t.harness.setResponses([
			async () => {
				await g.opened;
				return fauxAssistantMessage("done");
			},
			t.reply(),
		]);
		await t.harness.session.prompt("/loop 5m check");
		await settle();
		await t.harness.session.prompt("/loop stop");
		expect(t.notes.at(-1)).toBe("Loop L1 stopped after 1 run (it was running one now; that run finishes).");
		expect(t.loops()[0]).toMatchObject({ state: "ended", endedWhy: "stopped" });
		g.open();
		await t.idle();
		expect(t.harness.session.isStreaming).toBe(false);
		expect(t.loops()[0]).toMatchObject({ state: "ended", endedWhy: "stopped" });
		expect(t.loops()[0].usage.runs).toBe(1);
		await t.clock.advance(HOUR);
		expect(t.calls()).toBe(1);
		expect(t.status.at(-1)).toBeUndefined();
	});

	it("/loop stop <id> and nothing to stop", async () => {
		const t = await setup();
		await t.harness.session.prompt("/loop stop");
		expect(t.notes.at(-1)).toBe("No loop is running.");
		t.replies(1);
		await t.harness.session.prompt("/loop 5m check");
		await t.idle();
		await t.harness.session.prompt("/loop stop L9");
		expect(t.notes.at(-1)).toBe("/loop: no active loop L9.");
		await t.harness.session.prompt("/loop stop L1");
		expect(t.loops()[0].endedWhy).toBe("stopped");
		await t.harness.session.prompt("/loop stop the deploy");
		expect(t.notes.at(-1)).toContain("stop takes an id");
	});

	it("/loop list shows loops with their state, ended ones too", async () => {
		const t = await setup();
		await t.harness.session.prompt("/loop list");
		expect(t.notes.at(-1)).toBe("No loops in this session. /loop <interval> <prompt> starts one.");
		t.replies(3);
		await t.harness.session.prompt("/loop 5m check the deploy");
		await t.idle();
		await t.harness.session.prompt("/loop list");
		expect(t.notes.at(-1)).toMatch(/^L1 {2}fixed 5m +"check the deploy" +run 1\/100 +next 12:05 +skipped 0 +cost \$/);
		await t.harness.session.prompt("/loop stop");
		await t.harness.session.prompt("/loop list");
		expect(t.notes.at(-1)).toMatch(/^L1 {2}fixed 5m +"check the deploy" +ended: stopped, after 1 run, 12:00/);
	});
});

describe("/loop: caps", () => {
	it("--max ends the loop after N ticks and marks the last tick", async () => {
		const t = await setup();
		t.replies(4);
		await t.harness.session.prompt("/loop 5m --max 2 check");
		await t.idle();
		await t.clock.advance(5 * MIN);
		await t.idle();
		expect(t.ticks()).toHaveLength(2);
		expect(String(t.ticks()[0].content)).not.toContain("last run");
		expect(String(t.ticks()[1].content)).toContain("(this is the last run of this loop)");
		expect(t.loops()[0]).toMatchObject({ state: "ended", endedWhy: "max", iterations: 2 });
		await t.clock.advance(HOUR);
		expect(t.calls()).toBe(2);
		expect(t.status.at(-1)).toBeUndefined();
	});

	it("the loop.maxIterations default applies when no flag is given", async () => {
		const t = await setup({ settings: { loop: { maxIterations: 1 } } });
		t.replies(2);
		await t.harness.session.prompt("/loop 5m check");
		await t.idle();
		expect(t.loops()[0]).toMatchObject({ state: "ended", endedWhy: "max", maxIterations: 1 });
	});

	it("maxActive refuses a second loop", async () => {
		const t = await setup();
		t.replies(2);
		await t.harness.session.prompt("/loop 5m check");
		await t.idle();
		await t.harness.session.prompt("/loop 10m other");
		expect(t.notes.at(-1)).toBe("/loop: L1 is already running (/loop stop first).");
		expect(t.loops()).toHaveLength(1);
	});

	it("a loop expires: no tick runs at or after expiresAt", async () => {
		const t = await setup();
		t.replies(4);
		await t.harness.session.prompt("/loop 5m --for 10m check");
		await t.idle();
		await t.clock.advance(5 * MIN);
		await t.idle();
		expect(t.calls()).toBe(2);
		await t.clock.advance(5 * MIN);
		await t.idle();
		expect(t.calls()).toBe(2);
		expect(t.loops()[0]).toMatchObject({ state: "ended", endedWhy: "expired" });
	});

	it("rejects an interval under the minimum, from the settings too", async () => {
		const t = await setup({ settings: { loop: { minIntervalSeconds: 300 } } });
		await t.harness.session.prompt("/loop 2m check");
		expect(t.notes.at(-1)).toContain("2m is shorter than the minimum of 5m");
		expect(t.loops()).toEqual([]);
	});

	it("loop.enabled false turns /loop off", async () => {
		const t = await setup({ settings: { loop: { enabled: false } } });
		await t.harness.session.prompt("/loop 5m check");
		expect(t.notes.at(-1)).toBe("/loop is turned off (loop.enabled is false); /loop list and /loop stop still work.");
		expect(t.loops()).toEqual([]);
	});
});

describe("/loop: self-paced, print mode, subagents", () => {
	it("a self-paced loop is refused in this part", async () => {
		const t = await setup();
		await t.harness.session.prompt("/loop check the deploy");
		expect(t.notes.at(-1)).toBe(
			"/loop: self-paced loops come in the next step. Give an interval for now, as /loop 5m <prompt>.",
		);
		expect(t.loops()).toEqual([]);
		expect(t.calls()).toBe(0);
	});

	it("print mode refuses a start and arms nothing, but list and stop work", async () => {
		const out: string[] = [];
		vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
			out.push(String(chunk));
			return true;
		});
		const t = await setup({ mode: "print", noUi: true });
		await t.harness.session.prompt("/loop 5m check");
		expect(out.join("")).toContain("/loop needs an open session: a print-mode process ends when its run ends.");
		expect(t.loops()).toEqual([]);
		await t.harness.session.prompt("/loop list");
		expect(out.join("")).toContain("No loops in this session.");
		await t.harness.session.prompt("/loop stop");
		expect(out.join("")).toContain("No loop is running.");
		expect(t.calls()).toBe(0);
	});

	it("print mode ends an active loop on /loop stop and says a loop it did not arm is paused", async () => {
		const first = await setup();
		first.replies(1);
		await first.harness.session.prompt("/loop 5m check");
		await first.idle();
		const out: string[] = [];
		vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
			out.push(String(chunk));
			return true;
		});
		const t = await setup({
			mode: "print",
			noUi: true,
			sessionManager: reopened(first),
			clock: fakeClock(START + 6 * MIN),
		});
		await settle();
		expect(out.join("")).toContain("Loop L1 is paused: it runs only in an open session (xpi -c to continue it).");
		await t.clock.advance(HOUR);
		expect(t.calls()).toBe(0);
		await t.harness.session.prompt("/loop stop");
		expect(t.loops()[0]).toMatchObject({ state: "ended", endedWhy: "stopped" });
	});

	it("a subagent (XPI_SUBAGENT_DEPTH) has no /loop", async () => {
		process.env.XPI_SUBAGENT_DEPTH = "1";
		const t = await setup();
		expect(t.harness.session.extensionRunner.getCommand("loop")).toBeUndefined();
	});

	it("rpc mode arms like a tui", async () => {
		const t = await setup({ mode: "rpc" });
		t.replies(2);
		await t.harness.session.prompt("/loop 5m check");
		await t.idle();
		expect(t.calls()).toBe(1);
	});
});

describe("/loop: restore", () => {
	async function started() {
		const first = await setup();
		first.replies(1);
		await first.harness.session.prompt("/loop 5m check");
		await first.idle();
		return first;
	}

	it("not due: re-arms and says when the next run is, with no tick", async () => {
		const first = await started();
		const t = await setup({ sessionManager: reopened(first), clock: fakeClock(START + 2 * MIN) });
		t.replies(2);
		await settle();
		expect(t.notes.at(-1)).toBe("Loop L1 resumes: every 5m, next run 12:05, run 1 of 100. (/loop stop to end it.)");
		expect(t.calls()).toBe(0);
		await t.clock.advance(3 * MIN);
		await t.idle();
		expect(t.calls()).toBe(1);
		expect(t.loops()[0].iterations).toBe(2);
	});

	it("due: one tick at once with the missed count, nextAt the first slot after now", async () => {
		const first = await started();
		const t = await setup({ sessionManager: reopened(first), clock: fakeClock(START + 17 * MIN) });
		t.replies(3);
		await settle();
		await t.idle();
		expect(t.calls()).toBe(1);
		expect(String(t.ticks().at(-1)?.content)).toContain(
			"(the session was closed; 2 runs were missed and are not made up)",
		);
		expect(t.loops()[0]).toMatchObject({ iterations: 2, nextAt: START + 20 * MIN, skipped: 0 });
	});

	it("an on-time wake has no restore note (S5)", async () => {
		const first = await started();
		const t = await setup({ sessionManager: reopened(first), clock: fakeClock(START + 5 * MIN + 1000) });
		t.replies(2);
		await settle();
		await t.idle();
		expect(t.calls()).toBe(1);
		expect(String(t.ticks().at(-1)?.content)).not.toContain("missed");
		expect(String(t.ticks().at(-1)?.content)).not.toContain("session was closed");
	});

	it("an expired loop is ended at open, with no tick", async () => {
		const first = await started();
		const t = await setup({ sessionManager: reopened(first), clock: fakeClock(START + 25 * HOUR) });
		t.replies(1);
		await settle();
		expect(t.calls()).toBe(0);
		expect(t.loops()[0]).toMatchObject({ state: "ended", endedWhy: "expired" });
	});

	it("a copy of another session's loop is ended as forked, also when it opens with startup (S6)", async () => {
		const first = await setup();
		first.harness.sessionManager.appendCustomEntry(LOOP_CUSTOM_TYPE, sample());
		const t = await setup({ sessionManager: reopened(first), clock: fakeClock(START + 6 * MIN) });
		t.replies(1);
		await settle();
		expect(t.notes.at(-1)).toBe("Loop L1 stays with the original session; start it again here with /loop.");
		expect(t.loops()[0]).toMatchObject({ state: "ended", endedWhy: "forked" });
		await t.clock.advance(HOUR);
		expect(t.calls()).toBe(0);
	});

	it("the owner's own reopen keeps the loop (same session id)", async () => {
		const first = await started();
		const t = await setup({ sessionManager: reopened(first), clock: fakeClock(START + HOUR) });
		expect(t.loops()[0].owner).toBe(first.harness.sessionManager.getSessionId());
		expect(t.loops()[0].state).toBe("active");
	});

	it("a self-paced loop with no nextAt is re-paced from lastDelayMs, with a notice, and does not fire at once (B2)", async () => {
		const first = await setup();
		first.harness.sessionManager.appendCustomEntry(
			LOOP_CUSTOM_TYPE,
			sample({
				kind: "self",
				everyMs: undefined,
				periodMs: undefined,
				anchor: undefined,
				nextAt: undefined,
				lastDelayMs: 4 * MIN,
				owner: first.harness.sessionManager.getSessionId(),
			}),
		);
		const t = await setup({ sessionManager: reopened(first), clock: fakeClock(START + 6 * MIN) });
		t.replies(1);
		await settle();
		expect(t.notes.at(-1)).toBe("Loop L1: its last run was cut off; next run 12:10.");
		expect(t.loops()[0].nextAt).toBe(START + 10 * MIN);
		expect(t.calls()).toBe(0);
	});

	it("with no lastDelayMs the fallback is 10 minutes", async () => {
		const first = await setup();
		first.harness.sessionManager.appendCustomEntry(
			LOOP_CUSTOM_TYPE,
			sample({ kind: "self", nextAt: undefined, owner: first.harness.sessionManager.getSessionId() }),
		);
		const t = await setup({ sessionManager: reopened(first), clock: fakeClock(START) });
		await settle();
		expect(t.loops()[0].nextAt).toBe(START + 10 * MIN);
	});

	it("a self-paced loop whose loop_next tool is not active ends as error when it comes due (S10)", async () => {
		const first = await setup();
		first.harness.sessionManager.appendCustomEntry(
			LOOP_CUSTOM_TYPE,
			sample({ kind: "self", nextAt: START + MIN, owner: first.harness.sessionManager.getSessionId() }),
		);
		const t = await setup({ sessionManager: reopened(first), clock: fakeClock(START + 2 * MIN) });
		await settle();
		expect(t.calls()).toBe(0);
		expect(t.loops()[0]).toMatchObject({ state: "ended", endedWhy: "error" });
		expect(t.notes.at(-1)).toContain("loop_next tool is not active");
	});
});

describe("/loop: compaction", () => {
	it("a session holding 20 ticks keeps its loop state when it is compacted (state is entries, not messages)", async () => {
		const usage = {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		const t = await setup({
			settings: { compaction: { keepRecentTokens: 1 } },
			extra: (pi) =>
				void pi.on("session_before_compact", async (event) => ({
					compaction: {
						summary: "summary",
						firstKeptEntryId: event.preparation.firstKeptEntryId,
						tokensBefore: event.preparation.tokensBefore,
						usage,
					},
				})),
		});
		t.replies(30);
		await t.harness.session.prompt("/loop 5m check");
		await t.idle();
		for (let i = 0; i < 19; i++) {
			await t.clock.advance(5 * MIN);
			await t.idle();
		}
		expect(t.ticks()).toHaveLength(20);
		const before = t.loops()[0];
		await t.harness.session.compact();
		expect(t.harness.sessionManager.getEntries().some((e) => e.type === "compaction")).toBe(true);
		expect(t.loops()[0]).toEqual(before);
		await t.clock.advance(5 * MIN);
		await t.idle();
		expect(t.loops()[0]).toMatchObject({ state: "active", iterations: 21 });
	});
});

describe("/session lines and cache safety", () => {
	it("registers a Loops section for /session with the per-loop usage", async () => {
		const t = await setup();
		t.replies(2);
		expect(t.harness.session.extensionRunner.getSessionInfo()).toEqual([]);
		await t.harness.session.prompt("/loop 5m check");
		await t.idle();
		const [section] = t.harness.session.extensionRunner.getSessionInfo();
		expect(section.key).toBe("Loops");
		expect(section.lines[0]).toBe("L1  fixed 5m · run 1 of 100 · next 12:05 · skipped 0");
		expect(section.lines[1]).toMatch(
			/^ {4}tokens in [\d,]+ .*· out [\d,]+ · cost \$[\d.]+ · 1 run, \$[\d.]+ per run$/,
		);
	});

	it("the request after /loop has the same system prompt and tool list as before it", async () => {
		const t = await setup();
		const prompts: string[] = [];
		const tools: string[] = [];
		const record: FauxResponseStep = (context) => {
			prompts.push(getCurrentSystemPrompt(context.messages) ?? "");
			tools.push(JSON.stringify(t.harness.session.getActiveToolNames()));
			return fauxAssistantMessage("ok");
		};
		t.harness.setResponses([record, record, record]);
		await t.harness.session.prompt("hello");
		await t.idle();
		await t.harness.session.prompt("/loop 5m check");
		await t.idle();
		await t.clock.advance(5 * MIN);
		await t.idle();
		expect(prompts).toHaveLength(3);
		expect(new Set(prompts).size).toBe(1);
		expect(new Set(tools).size).toBe(1);
	});

	it("the wrapper text is byte-stable: only counters and the clock differ between ticks", async () => {
		const t = await setup();
		t.replies(3);
		await t.harness.session.prompt("/loop 5m check");
		await t.idle();
		await t.clock.advance(5 * MIN);
		await t.idle();
		const a = String(t.ticks()[0].content);
		const b = String(t.ticks()[1].content);
		expect(a.replace("run 1 of", "run N of")).toBe(b.replace("run 2 of", "run N of"));
		expect(existsSync(t.dir)).toBe(true);
	});
});

const RETRY = 5_000;

function expectedEnd(): string {
	const end = new Date(START + 24 * HOUR);
	const hm = `${String(end.getHours()).padStart(2, "0")}:${String(end.getMinutes()).padStart(2, "0")}`;
	return `${end.toLocaleString("en-US", { month: "short", day: "numeric" })} ${hm}`;
}
