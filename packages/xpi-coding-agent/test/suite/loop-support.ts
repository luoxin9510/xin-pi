// Shared by the loop suites: fake clock, gate, and a session set up with the loop extension and a faux model.

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, vi } from "vitest";
import { type FauxModelDefinition, type FauxResponseStep, fauxAssistantMessage } from "xpi-ai";
import type { ExtensionAPI } from "../../src/core/extensions/types.ts";
import { LOOP_TICK_TYPE, type LoopData, loopsOf } from "../../src/core/loops.ts";
import type { PromptTemplate } from "../../src/core/prompt-templates.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { createSyntheticSourceInfo } from "../../src/core/source-info.ts";
import { createLoopExtension, type LoopClock } from "../../src/extensions/loop/index.ts";
import { createTestExtensionsResult, createTestResourceLoader } from "../utilities.ts";
import { createHarness, createTestUiContext, getMessageText, type Harness } from "./harness.ts";

export const START = new Date(2026, 11, 3, 12, 0, 0).getTime();
export const MIN = 60_000;
export const HOUR = 60 * MIN;

export function fakeClock(start = START) {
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
export async function settle() {
	for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
}

/** A promise a test settles by hand: a faux response that waits on it keeps its run going. */
export function gate() {
	let open!: () => void;
	const opened = new Promise<void>((resolve) => {
		open = resolve;
	});
	return { opened, open };
}

export const harnesses: Harness[] = [];
const dirs: string[] = [];
const envBefore = process.env.XPI_SUBAGENT_DEPTH;
afterEach(() => {
	while (harnesses.length > 0) harnesses.pop()?.cleanup();
	while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
	if (envBefore === undefined) delete process.env.XPI_SUBAGENT_DEPTH;
	else process.env.XPI_SUBAGENT_DEPTH = envBefore;
	vi.restoreAllMocks();
});

export interface SetupOptions {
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
	/** The active tools (default: all). */
	tools?: string[];
	excludedTools?: string[];
	editorFocused?: boolean;
	/** How long an until or while check may run (default 2 minutes). */
	checkTimeoutMs?: number;
	/** What the prompt editor holds (Esc acts only on an empty one). */
	editorText?: string;
	/** Faux model definitions (a model with a cache lifetime). */
	models?: FauxModelDefinition[];
}

export async function setup(options: SetupOptions = {}) {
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
			createLoopExtension(clock, {
				editorFocused: () => options.editorFocused ?? true,
				...(options.checkTimeoutMs ? { checkTimeoutMs: options.checkTimeoutMs } : {}),
			}),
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
		...(options.tools ? { initialActiveToolNames: options.tools } : {}),
		...(options.excludedTools ? { excludedToolNames: options.excludedTools } : {}),
		...(options.models ? { models: options.models } : {}),
		...(options.sessionManager ? { sessionManager: options.sessionManager } : {}),
		...(options.settings ? { settings: options.settings as never } : {}),
	});
	harnesses.push(harness);
	const notes: string[] = [];
	const status: Array<string | undefined> = [];
	/** The terminal input handlers the extensions registered. */
	const keys: Array<(data: string) => { consume?: boolean } | undefined> = [];
	await harness.session.bindExtensions({
		mode: options.mode ?? "tui",
		...(options.noUi
			? {}
			: {
					uiContext: createTestUiContext({
						notify: (message) => notes.push(message),
						onTerminalInput: (handler) => {
							keys.push(handler as never);
							return () => {};
						},
						getEditorText: () => options.editorText ?? "",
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
	return { harness, clock, notes, status, keys, seen, reply, replies, loops, idle, ticks, calls, api, dir };
}

/** A session reopened from `first`'s entries. */
export function reopened(first: { harness: Harness }) {
	const header = first.harness.sessionManager.getHeader();
	if (!header) throw new Error("no header");
	return SessionManager.inMemory(undefined, undefined, [header, ...first.harness.sessionManager.getEntries()]);
}

export const sample = (over: Partial<LoopData> = {}): LoopData => ({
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

export const RETRY = 5_000;

export function expectedEnd(): string {
	const end = new Date(START + 24 * HOUR);
	const hm = `${String(end.getHours()).padStart(2, "0")}:${String(end.getMinutes()).padStart(2, "0")}`;
	return `${end.toLocaleString("en-US", { month: "short", day: "numeric" })} ${hm}`;
}

/** The tick header's end: the time now, the time left and the time it ends (a small model reads "ends Dec 4 11:28" as past). */
export function expectedTickEnd(): string {
	const hm = (d: Date): string =>
		`${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
	return `now ${hm(new Date(START))}, ends in 24h at ${expectedEnd()}`;
}
