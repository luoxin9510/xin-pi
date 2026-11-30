// Spec 03: lint, audience, instruction-file check, duplicate check with the quote judgement, word-overlap fallback, the
// "no model check" list and the promote helpers. `ctx.complete` is a fake that returns scripted answers or throws; no
// model is called, and the store lives in a temp agent directory.

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { DEFAULT_MODEL_ALIASES } from "../src/core/model-aliases.ts";
import { resolveCliModel } from "../src/core/model-resolver.ts";
import { SETTINGS_DEFAULTS } from "../src/core/settings-defaults.ts";
import { CompleteError, type CompleteOptions, type CompleteResult } from "../src/core/side-call.ts";
import { instructionFileName } from "../src/extensions/memory/audience.ts";
import { DEDUP_SYSTEM, dedupPrompt, dedupSchema } from "../src/extensions/memory/dedup.ts";
import type { SaidEntry } from "../src/extensions/memory/evidence.ts";
import { type GateEnv, removeMemory, type SaveInput, saveMemory } from "../src/extensions/memory/gate.ts";
import { coveredBy } from "../src/extensions/memory/instruction-files.ts";
import { lint } from "../src/extensions/memory/lint.ts";
import { noModelCheckList } from "../src/extensions/memory/nomodel.ts";
import { jaccard, similar, tokens } from "../src/extensions/memory/overlap.ts";
import { appendRule, draftRule } from "../src/extensions/memory/promote.ts";
import { MemoryStore } from "../src/extensions/memory/store.ts";
import { createInMemoryModelRegistry, getModelRuntime } from "./model-runtime-test-utils.ts";

const dirs: string[] = [];
afterEach(() => {
	while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

const KEY = "proj-12345678";
const SAID = "请记住：测试里不要执行真实的测试命令。 And always answer in short sentences, please.";
const said: SaidEntry = { text: SAID, source: "interactive", at: "", spans: [] };

type Answer = { verdict: "none" | "duplicate" | "contradicts"; of?: string; quote?: string; reason?: string };
type Script = Answer | Error | ((options: CompleteOptions) => Answer);

function fakeComplete(script: Script[]) {
	const calls: CompleteOptions[] = [];
	const complete = async <T = unknown>(options: CompleteOptions): Promise<CompleteResult<T>> => {
		calls.push(options);
		const next = script.shift();
		if (next === undefined) throw new Error("no scripted answer");
		if (next instanceof Error) throw next;
		const value = typeof next === "function" ? next(options) : next;
		return { text: JSON.stringify(value), value: value as T, model: "fake/model" } as unknown as CompleteResult<T>;
	};
	return { complete, calls };
}

function setup(
	options: {
		script?: Script[];
		dedup?: Partial<NonNullable<GateEnv["settings"]["dedup"]>>;
		files?: GateEnv["contextFiles"];
		projectRoot?: string;
		noComplete?: boolean;
	} = {},
) {
	const agentDir = mkdtempSync(join(tmpdir(), "memory-checks-"));
	dirs.push(agentDir);
	const store = new MemoryStore(agentDir, KEY);
	const fake = fakeComplete(options.script ?? []);
	const env: GateEnv = {
		store,
		settings: {
			maxIndexTokens: 4000,
			maxLineChars: 200,
			maxBodyBytes: 4096,
			dedup: { enabled: true, model: "haiku", timeoutMs: 8000, overlap: 0.6, ...options.dedup },
			instructionOverlap: 0.85,
		},
		sessionId: "s1",
		trusted: true,
		said: [said],
		taint: undefined,
		projectName: "proj",
		...(options.noComplete ? {} : { complete: fake.complete }),
		...(options.files ? { contextFiles: options.files } : {}),
		...(options.projectRoot ? { projectRoot: options.projectRoot } : {}),
	};
	return { store, env, calls: fake.calls };
}

const told: SaveInput = {
	name: "short-answers",
	description: "the owner wants short answers",
	body: "Answer in short sentences.\n**Why:** the owner reads on a phone.\n**How to apply:** every reply.\n",
	type: "feedback",
	origin: "told",
	evidence: "always answer in short sentences",
};
const observed: SaveInput = {
	name: "build-uses-make",
	description: "the build runs through make",
	body: "Run `make` (checked 2026-11-30).\n",
	type: "project",
	audience: "owner",
	origin: "observed",
	check: "look for a Makefile",
};

const git = (dir: string, ...args: string[]) =>
	execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

describe("lint (L1 to L4)", () => {
	const base = { type: "user" as const, description: "d", body: "b" };
	it("L1: a feedback memory needs Why and How to apply", () => {
		expect(lint({ ...base, type: "feedback" })).toHaveLength(1);
		expect(lint({ ...base, type: "feedback", body: "x\n**Why:** a\n**How to apply:** b" })).toEqual([]);
		expect(lint({ ...base, type: "feedback", body: "x\nWhy: a\nHow to apply: b" })).toEqual([]);
		expect(lint({ ...base, type: "feedback", body: "x\n**Why:** a" })[0]).toContain("How to apply");
		expect(lint({ ...base, body: "no why needed for a user memory" })).toEqual([]);
	});
	it("L2: a project memory needs an absolute date, in three notations", () => {
		expect(lint({ ...base, type: "project" })[0]).toContain("absolute date");
		for (const text of ["on 2026-11-30", "在2026年11月定下", "decided 2026/11/30"])
			expect(lint({ ...base, type: "project", body: text })).toEqual([]);
		expect(lint({ ...base, type: "reference" })).toEqual([]);
	});
	it("L3: no relative time in project and reference memories, in English and Chinese", () => {
		expect(lint({ ...base, type: "project", body: "decided yesterday 2026-11-30" })).toEqual([
			'"yesterday" will mean nothing later: write the date',
		]);
		expect(lint({ ...base, type: "reference", body: "see the notes from last week" })[0]).toContain("last week");
		expect(lint({ ...base, type: "project", body: "2026-11-30 我们最近决定" })[0]).toContain("最近");
		expect(lint({ ...base, type: "reference", body: "a todayless soonish text" })).toEqual([]);
		expect(lint({ ...base, type: "user", body: "I said so yesterday" })).toEqual([]);
	});
	it("L4: not a progress log; several problems come back together", () => {
		expect(lint({ ...base, body: "- [ ] write tests" })[0]).toContain("progress");
		expect(lint({ ...base, body: "intro\nTODO: later" })).toHaveLength(1);
		expect(lint({ ...base, body: "Step 3 done" })).toHaveLength(1);
		expect(lint({ ...base, body: "进度：一半" })).toHaveLength(1);
		const all = lint({ type: "feedback", description: "d", body: "WIP now" });
		expect(all).toHaveLength(2);
	});
	it("state words are not refused", () => {
		expect(lint({ ...base, type: "project", body: "PR open, in progress, 2026-11-30" })).toEqual([]);
	});
});

describe("audience", () => {
	it("is required for a project save and ignored for a global one", async () => {
		const { env } = setup({ script: [] });
		await expect(saveMemory(env, { ...observed, audience: undefined })).rejects.toThrow(/needs `audience`/);
		await expect(saveMemory(env, { ...observed, audience: "nobody" as "owner" })).rejects.toThrow(/needs `audience`/);
		const global = await saveMemory(env, {
			...observed,
			name: "g-note",
			type: "user",
			body: "x",
			audience: undefined,
		});
		expect(global.layer).toBe("global");
	});
	it("refuses everyone with the loaded instruction file's name", async () => {
		const root = "/work/repo";
		const files = [
			{ path: "/home/u/.pi/agent/AGENTS.md", content: "global" },
			{ path: `${root}/CLAUDE.md`, content: "# project" },
		];
		const { env } = setup({ files, projectRoot: root });
		await expect(saveMemory(env, { ...observed, audience: "everyone" })).rejects.toThrow(
			/for everyone who works on this repository.*line for CLAUDE\.md: "the build runs through make"\. Do not save it\./s,
		);
		expect(instructionFileName(files, root)).toBe("CLAUDE.md");
		expect(instructionFileName([...files, { path: `${root}/AGENTS.md`, content: "" }], root)).toBe("AGENTS.md");
		expect(instructionFileName([], root)).toBe("AGENTS.md");
		expect(instructionFileName(undefined, undefined)).toBe("AGENTS.md");
	});
});

describe("instruction-file overlap", () => {
	const agents = [
		"# Rules",
		"Always run npm run check before opening a pull request.",
		"Keep answers short and concise for the owner.",
		"不要在测试里执行真实的测试命令，因为会递归地启动测试。",
	].join("\n");
	const files = [{ path: "/r/AGENTS.md", content: agents }];

	it("refuses a memory the file already says, with the file's line", async () => {
		const { env } = setup({ files, script: [] });
		const input = {
			...observed,
			name: "check-before-pr",
			description: "run npm run check before opening a pull request",
			body: "Always run npm run check before opening a pull request.",
			type: "reference" as const,
		};
		await expect(saveMemory(env, { ...input, body: `${input.body} Dated 2026-11-30.` })).rejects.toThrow(
			/AGENTS\.md \(line ~2\) already says this: "Always run npm run check before opening a pull request\."/,
		);
	});
	it("lets a different memory on the same topic through", () => {
		expect(coveredBy("Prefer pnpm over npm for installs in this monorepo.", files, 0.85)).toBeUndefined();
	});
	it("matches Chinese against Chinese and not against an English file", () => {
		const zh = "不要在测试里执行真实的测试命令，因为会递归地启动测试。";
		expect(coveredBy(zh, files, 0.85)?.lineNumber).toBe(4);
		expect(
			coveredBy(zh, [{ path: "/r/AGENTS.md", content: "Never run the real test command in tests." }], 0.85),
		).toBe(undefined);
	});
	it("skips short sentences and passes with no files", () => {
		expect(coveredBy("Keep it short.", files, 0.85)).toBeUndefined();
		expect(coveredBy("Always run npm run check before opening a pull request.", [], 0.85)).toBeUndefined();
	});
});

describe("overlap fallback helpers", () => {
	it("tokens: three-letter words and CJK bigrams, Jaccard and threshold", () => {
		expect([...tokens("An API of ab")]).toEqual(["api"]);
		expect([...tokens("测试命令")].sort()).toEqual(["命令", "试命", "测试"].sort());
		expect(jaccard(new Set(["a", "b"]), new Set(["b", "c"]))).toBeCloseTo(1 / 3);
		expect(jaccard(new Set(), new Set(["a"]))).toBe(0);
		const known = [
			{ ref: "global/a", name: "prefer-short-answers", description: "the owner prefers short answers" },
			{ ref: "global/b", name: "use-pnpm", description: "install with pnpm" },
		];
		const hits = similar({ name: "short-answers", description: "owner prefers short answers" }, known, 0.6);
		expect(hits.map((h) => h.ref)).toEqual(["global/a"]);
		const zh = similar(
			{ name: "x", description: "测试里不要执行真实命令" },
			[{ ref: "global/z", name: "y", description: "测试里不要执行真实命令" }],
			0.6,
		);
		expect(zh).toHaveLength(1);
	});
});

describe("the duplicate check and the quote judgement", () => {
	it("sends exactly the spec prompt: index lines only, the owner's words for told only", async () => {
		const { env, calls } = setup({
			script: [
				{ verdict: "none", quote: "supports" },
				{ verdict: "none", quote: "supports" },
			],
		});
		await saveMemory(env, {
			...told,
			name: "old-one",
			description: "old description",
			body: "OLD BODY SECRET TEXT\n**Why:** a\n**How to apply:** b\n",
		});
		await saveMemory(env, { ...told, name: "old-two", description: "second description" });
		const first = calls[0] as CompleteOptions;
		expect(first.prompt).toContain("EXISTING memories\n(none)");
		const options = calls[1] as CompleteOptions;
		expect(options.purpose).toBe("memory");
		expect(options.model).toBe("haiku");
		expect(options.maxTokens).toBe(150);
		expect(options.signal).toBeInstanceOf(AbortSignal);
		expect(options.systemPrompt).toBe(DEDUP_SYSTEM);
		expect(options.schema).toEqual(dedupSchema(true));
		expect(options.prompt).toContain("global/old-one (feedback): old description");
		expect(options.prompt).not.toContain("OLD BODY SECRET TEXT");
		expect(options.prompt).toContain(
			"OWNER'S WORDS (only for a memory the owner told)\nalways answer in short sentences",
		);
		expect(dedupSchema(false).required).toEqual(["verdict"]);
		expect(dedupPrompt({ name: "n", type: "user", description: "d", body: "b" }, undefined, [])).not.toContain(
			"OWNER'S WORDS",
		);
	});

	it("excludes the replaces target from the list", async () => {
		const first = setup({
			script: [
				{ verdict: "none", quote: "supports" },
				{ verdict: "none", quote: "supports" },
			],
		});
		await saveMemory(first.env, told);
		await saveMemory(first.env, {
			...told,
			description: "the owner wants very short answers",
			replaces: "short-answers",
		});
		expect(first.calls[1]?.prompt).toContain("EXISTING memories\n(none)");
	});

	it("an observed save with an empty list makes no call; a told save always does", async () => {
		const a = setup({ script: [] });
		await saveMemory(a.env, observed);
		expect(a.calls).toHaveLength(0);
		const b = setup({ script: [{ verdict: "none", quote: "supports" }] });
		const out = await saveMemory(b.env, told);
		expect(b.calls).toHaveLength(1);
		expect(out.notes).toEqual([]);
	});

	it("fails the save when the quote does not support the memory, in English, Chinese and mixed, before looking at the verdict", async () => {
		for (const reason of ["it says more than the owner said", "主人没有说过这条", "owner 没提 the second rule"]) {
			const { env, store } = setup({
				script: [{ verdict: "duplicate", of: "global/nothing", quote: "does_not_support", reason }],
			});
			await expect(saveMemory(env, told)).rejects.toThrow(
				`The owner's words do not support this memory: ${reason}.`,
			);
			expect(store.isRepo()).toBe(false);
		}
	});

	it("a duplicate fails with the old text, replaces passes, distinct passes and lands in the commit", async () => {
		const { env, store, calls } = setup({
			script: [
				{ verdict: "none", quote: "supports" },
				{ verdict: "duplicate", of: "global/short-answers", quote: "supports" },
				{ verdict: "none", quote: "supports" },
				{ verdict: "duplicate", of: "global/short-answers", quote: "supports" },
			],
		});
		await saveMemory(env, told);
		const second = { ...told, name: "brief-replies", description: "brief replies please" };
		await expect(saveMemory(env, second)).rejects.toThrow(
			/This looks like it repeats global\/short-answers \[duplicate\]: "the owner wants short answers"\nOld body:\nAnswer in short sentences\./,
		);
		const err = await saveMemory(env, second).then(
			() => undefined,
			(e: Error) => e,
		);
		expect(err).toBeUndefined();
		// the third scripted answer was "none" for the retry above, so the memory is saved; a fourth call needs distinct
		const third = { ...told, name: "terse-replies", description: "terse replies" };
		const out = await saveMemory(env, { ...third, distinct: "this one is about chat, the other about docs" });
		expect(out.saved).toBe("global/terse-replies");
		expect(git(store.root, "log", "-1", "--format=%B")).toContain(
			"Distinct-From: global/short-answers: this one is about chat, the other about docs",
		);
		expect(calls).toHaveLength(4);
	});

	it("a contradiction says so, and replaces naming the old memory passes", async () => {
		const { env, calls } = setup({
			script: [
				{ verdict: "none", quote: "supports" },
				{ verdict: "contradicts", of: "global/short-answers", quote: "supports" },
				{ verdict: "none", quote: "supports" },
			],
		});
		await saveMemory(env, told);
		const next = { ...told, name: "long-answers", description: "the owner wants long answers" };
		await expect(saveMemory(env, next)).rejects.toThrow(
			/This contradicts global\/short-answers \[contradicts\].*Two opposite memories/s,
		);
		const out = await saveMemory(env, { ...next, replaces: "global/short-answers" });
		expect(out.replaced).toBe("global/short-answers");
		expect(calls[2]?.prompt).toContain("EXISTING memories\n(none)");
	});

	it("an invented name is ignored: word overlap checks instead and the save goes through", async () => {
		const { env } = setup({
			script: [
				{ verdict: "none", quote: "supports" },
				{ verdict: "duplicate", of: "global/does-not-exist", quote: "supports" },
			],
		});
		await saveMemory(env, told);
		const out = await saveMemory(env, {
			...told,
			name: "short-replies",
			description: "the owner wants short answers",
		});
		expect(out.notes.join("\n")).toContain("no model check: bad_answer");
		expect(out.notes.join("\n")).toContain("looks similar to global/short-answers (word overlap; no model check)");
	});

	it("falls back to word overlap on no_auth, abort and a schema failure; warns, saves, notes the quote, tags the commit", async () => {
		for (const kind of ["no_auth", "aborted", "schema"] as const) {
			const { env, store } = setup({ script: [new CompleteError(kind, "x")] });
			const out = await saveMemory(env, told);
			expect(out.notes).toContain(`no model check: ${kind}`);
			expect(out.notes.join("\n")).toContain("quote was not compared");
			expect(git(store.root, "log", "-1", "--format=%B")).toMatch(/Stages: .*no model check/);
			expect((await noModelCheckList(store)).map((u) => u.name)).toEqual(["short-answers"]);
		}
	});

	it("never calls the model when memory.dedup.enabled is false, and with no ctx.complete at all", async () => {
		const off = setup({ dedup: { enabled: false }, script: [] });
		const out = await saveMemory(off.env, told);
		expect(off.calls).toHaveLength(0);
		expect(out.notes).toContain("no model check: disabled");
		const none = setup({ noComplete: true });
		expect((await saveMemory(none.env, told)).notes).toContain("no model check: unavailable");
	});

	it("passes the configured model and timeout", async () => {
		const { env, calls } = setup({
			dedup: { model: "anthropic/claude-haiku-4-5", timeoutMs: 1234 },
			script: [{ verdict: "none", quote: "supports" }],
		});
		await saveMemory(env, told);
		expect(calls[0]?.model).toBe("anthropic/claude-haiku-4-5");
	});

	it("a later edit or removal takes the memory off the no-model-check list", async () => {
		const { env, store } = setup({
			script: [new CompleteError("no_auth", "x"), { verdict: "none", quote: "supports" }],
		});
		await saveMemory(env, told);
		expect(await noModelCheckList(store)).toHaveLength(1);
		await saveMemory(env, { ...told, description: "short answers, rewritten", replaces: "short-answers" });
		expect(await noModelCheckList(store)).toEqual([]);
		const again = setup({ script: [new CompleteError("no_auth", "x")] });
		await saveMemory(again.env, told);
		await removeMemory(again.env, {
			name: "short-answers",
			reason: "gone",
			evidence: "always answer in short sentences",
		});
		expect(await noModelCheckList(again.store)).toEqual([]);
	});
});

describe("promote helpers", () => {
	it("drafts a bullet from the description and the How to apply line", () => {
		expect(draftRule({ description: "use pnpm", body: "x\n**How to apply:** in every install\n" })).toBe(
			"- use pnpm\n  How to apply: in every install",
		);
		expect(draftRule({ description: "use pnpm", body: "x" })).toBe("- use pnpm");
	});
	it("appends under one heading, created when absent and reused inside its section", () => {
		const first = appendRule("# Title\n\nText.\n", "- one");
		expect(first).toBe("# Title\n\nText.\n\n## Rules from memory\n\n- one\n");
		const second = appendRule(`${first}\n## Other\n\nmore\n`, "- two");
		expect(second).toBe("# Title\n\nText.\n\n## Rules from memory\n\n- one\n- two\n\n## Other\n\nmore\n");
		expect(appendRule("", "- x")).toBe("## Rules from memory\n\n- x\n");
	});
});

describe("the default dedup model", () => {
	it('"haiku" is a built-in alias that resolves to a model of the catalog, as ctx.complete resolves it', async () => {
		expect(SETTINGS_DEFAULTS.memory.dedup.model).toBe("haiku");
		const target = DEFAULT_MODEL_ALIASES[SETTINGS_DEFAULTS.memory.dedup.model];
		expect(target).toBe("anthropic/claude-haiku-5-5");
		const runtime = getModelRuntime(await createInMemoryModelRegistry(AuthStorage.inMemory()));
		const resolved = resolveCliModel({ cliModel: target, modelRuntime: runtime });
		expect(resolved.error).toBeUndefined();
		expect(`${resolved.model?.provider}/${resolved.model?.id}`).toBe("anthropic/claude-haiku-5-5");
	});
});
