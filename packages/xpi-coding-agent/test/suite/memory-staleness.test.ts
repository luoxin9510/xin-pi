// Spec 04 in a session (faux provider, temp agent directories, no model): the marks are frozen in the index message and never
// change, a resume rebuilds nothing, a flag shows in the next session only, the read hook counts, the archive runs at session
// start, and /memory review prints its lists without a UI.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	type AssistantMessage,
	fauxAssistantMessage,
	fauxToolCall,
	getCurrentSystemPrompt,
	getCurrentTools,
	type TranscriptContext,
} from "xpi-ai";
import type { ExtensionAPI } from "../../src/core/extensions/types.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { createCodemodeExtension } from "../../src/extensions/codemode/index.ts";
import { parseMemory, renderMemory } from "../../src/extensions/memory/format.ts";
import { saveMemory } from "../../src/extensions/memory/gate.ts";
import memoryExtension from "../../src/extensions/memory/index.ts";
import { MemoryStore } from "../../src/extensions/memory/store.ts";
import { readUsage } from "../../src/extensions/memory/usage.ts";
import { flagMemory } from "../../src/extensions/memory/verdicts.ts";
import { setProtectEnforcing } from "../../src/extensions/protect/dirs.ts";
import protectExtension from "../../src/extensions/protect/index.ts";
import { createHarness, createTestUiContext, getMessageText, getToolResult, type Harness } from "./harness.ts";

const dirs: string[] = [];
const harnesses: Harness[] = [];
let savedAgentDir: string | undefined;
let savedDepth: string | undefined;

const temp = (prefix = "memory-stale-suite-") => {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	dirs.push(dir);
	return dir;
};

beforeEach(() => {
	savedAgentDir = process.env.XPI_CODING_AGENT_DIR;
	savedDepth = process.env.XPI_SUBAGENT_DEPTH;
	delete process.env.XPI_SUBAGENT_DEPTH;
});

afterEach(() => {
	vi.restoreAllMocks();
	while (harnesses.length > 0) harnesses.pop()?.cleanup();
	while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
	if (savedAgentDir === undefined) delete process.env.XPI_CODING_AGENT_DIR;
	else process.env.XPI_CODING_AGENT_DIR = savedAgentDir;
	if (savedDepth === undefined) delete process.env.XPI_SUBAGENT_DEPTH;
	else process.env.XPI_SUBAGENT_DEPTH = savedDepth;
});

interface Seen {
	messages: string[];
	system: string;
	tools: string[];
}

async function setup(
	options: {
		agentDir: string;
		sessionManager?: SessionManager;
		noUi?: boolean;
		statuses?: Array<string | undefined>;
		notices?: string[];
		beforeBind?: (harness: Harness, agentDir: string) => void | Promise<void>;
	} = { agentDir: temp("memory-stale-agent-") },
) {
	const agentDir = options.agentDir;
	process.env.XPI_CODING_AGENT_DIR = agentDir;
	setProtectEnforcing(false);
	const harness = await createHarness({
		initialActiveToolNames: ["read", "write", "bash", "codemode"],
		extensionFactories: [createCodemodeExtension(), memoryExtension, protectExtension] as Array<
			(pi: ExtensionAPI) => void
		>,
		settings: { memory: { dedup: { enabled: false } } },
		...(options.sessionManager ? { sessionManager: options.sessionManager } : {}),
	});
	harnesses.push(harness);
	await options.beforeBind?.(harness, agentDir);
	await harness.session.bindExtensions(
		options.noUi
			? {}
			: {
					uiContext: createTestUiContext({
						setStatus: (_key, text) => options.statuses?.push(text),
						notify: (message) => options.notices?.push(message),
					}),
				},
	);
	const seen: Seen[] = [];
	const record = (context: TranscriptContext): AssistantMessage => {
		seen.push({
			messages: context.messages.map((message) => JSON.stringify(message)),
			system: getCurrentSystemPrompt(context.messages),
			tools: getCurrentTools(context.messages).map((tool) => `${tool.name}:${tool.description}`),
		});
		return fauxAssistantMessage("ok");
	};
	return { harness, agentDir, seen, record };
}

const memoryEntries = (harness: Harness, type: string) =>
	harness.sessionManager.getEntries().filter((entry) => entry.type === "custom_message" && entry.customType === type);

const indexText = (harness: Harness): string =>
	String((memoryEntries(harness, "memory-index")[0] as { content: unknown }).content);

const script = (code: string) => fauxAssistantMessage(fauxToolCall("codemode", { code }), { stopReason: "toolUse" });
const long = new Date("2020-01-01T12:00:00");
const settings = { maxIndexTokens: 4000, maxLineChars: 200, maxBodyBytes: 4096 };

/** A global memory that names a file which is then gone, saved in 2020 so it is long past its review date. */
async function seedStale(agentDir: string): Promise<{ anchor: string }> {
	// A short path: the gate refuses a description with a long random-looking token (the secret scan).
	const where = mkdtempSync("/tmp/ms-");
	dirs.push(where);
	const anchor = join(where, "gone.ts");
	writeFileSync(anchor, "x");
	const store = new MemoryStore(agentDir, undefined);
	await saveMemory(
		{
			store,
			settings,
			sessionId: "seed",
			trusted: true,
			said: [{ text: "please remember the gone file holds it", source: "interactive", at: "", spans: [] }],
			taint: undefined,
			now: long,
		},
		{
			name: "all-three",
			description: `the helper lives in ${anchor}`,
			body: `The helper lives in ${anchor}.\n`,
			type: "reference",
			layer: "global",
			origin: "told",
			evidence: "the gone file holds it",
		},
	);
	// /tmp paths are no anchors when a memory is saved (decision 51): store the anchor the way an older save would have.
	const file = "global/all-three.md";
	const saved = parseMemory(readFileSync(join(agentDir, "memory", file), "utf8"));
	if ("error" in saved) throw new Error(saved.error);
	await store.transact([file], async () => ({
		changes: [{ path: file, content: renderMemory({ ...saved.memory, anchors: [anchor] }) }],
		subject: "seed anchors",
		trailers: { Origin: "owner", Session: "seed" },
		result: undefined,
	}));
	rmSync(anchor);
	return { anchor };
}

describe("spec 04 in a session", () => {
	it("freezes the marks, keeps the message identical across a read, a flag and disk changes, and shows the flag only to the next session", async () => {
		const agentDir = temp("memory-stale-agent-");
		const { anchor } = await seedStale(agentDir);
		const statuses: Array<string | undefined> = [];
		const a = await setup({ agentDir, sessionManager: SessionManager.create(temp(), temp()), statuses });
		const file = join(agentDir, "memory", "global", "all-three.md");
		a.harness.setResponses([
			a.record,
			fauxAssistantMessage(fauxToolCall("read", { path: file }), { stopReason: "toolUse" }),
			a.record,
			script(
				'return JSON.stringify(await tools.memory__flag({ name: "global/all-three", reason: "the secret reason text" }));',
			),
			a.record,
			a.record,
			a.record,
		]);
		await a.harness.session.prompt("hello");
		const frozen = indexText(a.harness);
		expect(frozen).toContain(`(unverified: ${anchor} not found) (review due)`);
		expect(frozen).not.toContain("(review due) (suspect)");
		expect(statuses).toContain("memory: 1 to review, 1 unverified");
		await a.harness.session.prompt("read it");
		await a.harness.session.prompt("flag it");
		expect(getMessageText(getToolResult(a.harness, "codemode"))).toContain("global/all-three");
		// the store changes under the session, and usage.json is written in between
		writeFileSync(anchor, "back again");
		writeFileSync(join(agentDir, "memory", "usage.json"), JSON.stringify({ sessions: 99, memories: {} }));
		await a.harness.session.prompt("again");
		await a.harness.session.prompt("and again");
		expect(a.seen.length).toBeGreaterThanOrEqual(5);
		const indexOf = (request: Seen) => request.messages.find((message) => message.includes("<memory>"));
		const first = indexOf(a.seen[0] as Seen);
		expect(first).toBeDefined();
		for (const request of a.seen) expect(indexOf(request)).toBe(first);
		expect(indexText(a.harness)).toBe(frozen);
		expect(memoryEntries(a.harness, "memory-changes")).toHaveLength(0);
		expect(execFileSync("git", ["status", "--porcelain"], { cwd: join(agentDir, "memory"), encoding: "utf8" })).toBe(
			"",
		);
		const sessionFile = a.harness.sessionManager.getSessionFile() as string;
		const sessionDir = join(sessionFile, "..");
		a.harness.cleanup();
		harnesses.splice(harnesses.indexOf(a.harness), 1);

		// a new session B sees the flag as a bare mark, never the reason (the anchor is back: no unverified mark, and the pass renews the review date)
		const b = await setup({ agentDir, sessionManager: SessionManager.create(temp(), temp()) });
		b.harness.setResponses([b.record]);
		await b.harness.session.prompt("a new session");
		const text = indexText(b.harness);
		// the anchor passes again, which renews a memory without state words, so only the flag is left
		expect(text).toMatch(/gone\.ts \(suspect\)\n/);
		expect(readUsage(join(agentDir, "memory")).memories["global/all-three"]?.anchorPassed).toMatch(
			/^\d{4}-\d{2}-\d{2}$/,
		);
		expect(text).not.toContain("secret reason");
		expect(text).not.toContain("not found");
		expect(readFileSync(file, "utf8")).toContain('suspect: "the secret reason text"');

		// a resume sends the recorded bytes: no mark is rebuilt, and no session is counted
		const sessionsBefore = readUsage(join(agentDir, "memory")).sessions;
		const resumed = await setup({ agentDir, sessionManager: SessionManager.open(sessionFile, sessionDir) });
		resumed.harness.setResponses([resumed.record]);
		await resumed.harness.session.prompt("after resume");
		expect(indexText(resumed.harness)).toBe(frozen);
		expect(readUsage(join(agentDir, "memory")).sessions).toBe(sessionsBefore);
	}, 90000);

	it("counts a read of a memory file, a nested read and a symlinked path, once per session for sessionsRead, and never blocks", async () => {
		const agentDir = temp("memory-stale-agent-");
		await seedStale(agentDir);
		const { harness, record } = await setup({ agentDir, sessionManager: SessionManager.create(temp(), temp()) });
		const file = join(agentDir, "memory", "global", "all-three.md");
		const link = join(harness.tempDir, "link.md");
		symlinkSync(file, link);
		const other = join(harness.tempDir, "notes.md");
		writeFileSync(other, "not a memory");
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("read", { path: file }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxToolCall("read", { path: link }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxToolCall("read", { path: other }), { stopReason: "toolUse" }),
			script(`return JSON.stringify(await tools.read({ path: ${JSON.stringify(file)} }));`),
			record,
		]);
		await harness.session.prompt("read three times");
		const usage = readUsage(join(agentDir, "memory"));
		expect(usage.memories["global/all-three"]).toMatchObject({ reads: 3, sessionsRead: 1 });
		expect(Object.keys(usage.memories)).toEqual(["global/all-three"]);
		expect(usage.sessions).toBe(1);
		expect(memoryEntries(harness, "memory-changes")).toHaveLength(0);
		expect(execFileSync("git", ["status", "--porcelain"], { cwd: join(agentDir, "memory"), encoding: "utf8" })).toBe(
			"",
		);
		expect(existsSync(join(agentDir, "memory", "usage.json.tmp"))).toBe(false);
	}, 60000);

	it("archives an unconfirmed observed memory at session start in one commit, not in a --no-session run, never a told one", async () => {
		const agentDir = temp("memory-stale-agent-");
		await seedStale(agentDir);
		const store = new MemoryStore(agentDir, undefined);
		await saveMemory(
			{ store, settings, sessionId: "seed", trusted: true, said: [], taint: undefined, now: long },
			{
				name: "old-hint",
				description: "an old hint",
				body: "a hint\n",
				type: "user",
				origin: "observed",
				check: "look",
			},
		);
		const read = () =>
			execFileSync("git", ["log", "--format=%s"], { cwd: join(agentDir, "memory"), encoding: "utf8" });
		const noSession = await setup({ agentDir });
		noSession.harness.setResponses([noSession.record]);
		await noSession.harness.session.prompt("hi");
		expect(read()).not.toContain("archive");
		expect(indexText(noSession.harness)).toContain("old-hint");

		const notices: string[] = [];
		const real = await setup({ agentDir, notices, sessionManager: SessionManager.create(temp(), temp()) });
		real.harness.setResponses([real.record]);
		await real.harness.session.prompt("hi");
		const text = indexText(real.harness);
		expect(text).not.toContain("old-hint");
		expect(text).toContain("all-three");
		expect(read()).toMatch(/archive 1 memory: unconfirmed since 2020-01-01/);
		expect(existsSync(join(agentDir, "memory", "archive", "global", "old-hint.md"))).toBe(true);
		expect(execFileSync("git", ["status", "--porcelain"], { cwd: join(agentDir, "memory"), encoding: "utf8" })).toBe(
			"",
		);
		// the owner sees it in /memory list archive
		await real.harness.session.prompt("/memory list archive");
		expect(notices.join("\n")).toContain("global/old-hint");
	}, 60000);

	it("/memory review without a UI prints the five lists", async () => {
		const agentDir = temp("memory-stale-agent-");
		await seedStale(agentDir);
		const out = vi.spyOn(console, "log").mockImplementation(() => {});
		const { harness, record } = await setup({
			agentDir,
			noUi: true,
			sessionManager: SessionManager.create(temp(), temp()),
		});
		harness.setResponses([record]);
		await harness.session.prompt("/memory review");
		const printed = out.mock.calls.flat().join("\n");
		for (const title of [
			"failed anchors (1)",
			"suspect (0)",
			"review due (1)",
			"never read in the last 20 sessions (0)",
			"recently archived (30 days) (0)",
		])
			expect(printed).toContain(title);
		expect(printed).toContain("global/all-three");
		// without a UI nothing is written
		expect(
			execFileSync("git", ["log", "--format=%s"], { cwd: join(agentDir, "memory"), encoding: "utf8" }),
		).not.toContain("confirm");
	}, 60000);

	it("flagMemory from the owner side keeps the reason out of the frozen text and shows it in /memory show", async () => {
		const agentDir = temp("memory-stale-agent-");
		await seedStale(agentDir);
		const store = new MemoryStore(agentDir, undefined);
		await flagMemory(
			{ store, settings, sessionId: "seed", trusted: true, said: [], taint: undefined },
			{ name: "all-three", reason: "owner-visible reason" },
		);
		const out = vi.spyOn(console, "log").mockImplementation(() => {});
		const { harness, record } = await setup({
			agentDir,
			noUi: true,
			sessionManager: SessionManager.create(temp(), temp()),
		});
		harness.setResponses([record]);
		await harness.session.prompt("hello");
		expect(indexText(harness)).toContain("(suspect)");
		expect(indexText(harness)).not.toContain("owner-visible reason");
		await harness.session.prompt("/memory show all-three");
		expect(out.mock.calls.flat().join("\n")).toContain("suspect: owner-visible reason");
		mkdirSync(join(agentDir, "unused"), { recursive: true });
	}, 60000);
});
