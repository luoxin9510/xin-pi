import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ExtensionAPI, ExtensionContext } from "../src/core/extensions/types.ts";
import type { SessionEntry } from "../src/core/session-manager.ts";
import { purgeMsgFilter } from "../src/extensions/memory/commands.ts";
import type { SaidEntry } from "../src/extensions/memory/evidence.ts";
import { renderIndex as renderIndexOf } from "../src/extensions/memory/format.ts";
import {
	type GateEnv,
	removeMemory,
	type SaveInput,
	saveMemory,
	validateOwnerText,
} from "../src/extensions/memory/gate.ts";
import { type GitRunner, runGit } from "../src/extensions/memory/git.ts";
import { afterCompaction, buildFrozenText } from "../src/extensions/memory/inject.ts";
import { projectKey } from "../src/extensions/memory/paths.ts";
import { acceptPending, listPending, rejectPending } from "../src/extensions/memory/pending.ts";
import { readMemorySettings } from "../src/extensions/memory/settings.ts";
import { reconcileForCommand, startCheck } from "../src/extensions/memory/startcheck.ts";
import { GUARD_TEXT, GuardError, MemoryStore } from "../src/extensions/memory/store.ts";
import { taintedBy, taintSource } from "../src/extensions/memory/taint.ts";
import {
	buildMemoryStore,
	daysAgo,
	externalCommitMemory,
	type FixtureMemory,
	makeProject,
	projectKeyOf,
} from "./memory/fixtures.ts";

const dirs: string[] = [];
const KEY = "proj-12345678";
const settings = { maxIndexTokens: 4000, maxLineChars: 200, maxBodyBytes: 4096 };

function temp(): string {
	const dir = mkdtempSync(join(tmpdir(), "memory-store-"));
	dirs.push(dir);
	return dir;
}
afterEach(() => {
	while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

const said = (text: string, spans: Array<[number, number]> = []): SaidEntry => ({
	text,
	source: "interactive",
	at: "",
	spans,
});

function setup(
	options: { git?: GitRunner; said?: SaidEntry[]; taint?: string; key?: string | undefined; trusted?: boolean } = {},
) {
	const agentDir = temp();
	const store = new MemoryStore(agentDir, "key" in options ? options.key : KEY, options.git ?? runGit);
	const env: GateEnv = {
		store,
		settings,
		sessionId: "session-one",
		trusted: options.trusted ?? true,
		said: options.said ?? [
			said("请记住：测试里不要执行真实的测试命令。 And please never mock the database in tests."),
		],
		taint: options.taint,
		projectName: "proj",
	};
	return { agentDir, store, env };
}

const told: SaveInput = {
	name: "no-real-test-commands",
	description: "tests must never run the real test command",
	body: "Tests never execute `npm test`.\n**Why:** it forked.\n**How to apply:** in every test.\n",
	type: "feedback",
	origin: "told",
	evidence: "测试里不要执行真实的测试命令",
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
	execFileSync("git", args, {
		cwd: dir,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
		env: {
			...process.env,
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_AUTHOR_NAME: "test",
			GIT_AUTHOR_EMAIL: "test@example.invalid",
			GIT_COMMITTER_NAME: "test",
			GIT_COMMITTER_EMAIL: "test@example.invalid",
		},
	});

const ctxOf = (hasUI: boolean, confirms: boolean[] = []): ExtensionContext =>
	({
		hasUI,
		ui: { confirm: async () => confirms.shift() ?? false, notify: () => {} },
	}) as unknown as ExtensionContext;

describe("the store and the gate", () => {
	it("writes a told memory with one commit, trailers, the derived index, the record and private modes", async () => {
		const { store, env, agentDir } = setup();
		const out = await saveMemory(env, told);
		expect(out.saved).toBe("global/no-real-test-commands");
		const file = join(store.root, "global", "no-real-test-commands.md");
		expect(readFileSync(file, "utf8")).toContain('evidence: "测试里不要执行真实的测试命令"');
		expect(readFileSync(join(store.root, "global", "MEMORY.md"), "utf8")).toContain("[no-real-test-commands]");
		expect(statSync(file).mode & 0o777).toBe(0o600);
		expect(statSync(join(store.root, "global")).mode & 0o777).toBe(0o700);
		const message = git(store.root, "log", "-1", "--format=%B");
		expect(message).toContain("remember global/no-real-test-commands:");
		expect(message).toContain("Xpi-Memory: 1");
		expect(message).toContain("Session: session-one");
		expect(message).toContain("Origin: told");
		expect(readFileSync(join(store.root, ".gitignore"), "utf8")).toContain("usage.json");
		expect(git(store.root, "status", "--porcelain")).toBe("");
		const record = JSON.parse(readFileSync(join(agentDir, "memory-state", "head"), "utf8"));
		expect(record.head).toBe(git(store.root, "rev-parse", "HEAD").trim());
		expect(statSync(join(agentDir, "memory-state", "head")).mode & 0o777).toBe(0o600);
		expect(await store.guardProblem([])).toBeUndefined();
	});

	it("reports the first of two faults, in stage order", async () => {
		const { env } = setup();
		await expect(saveMemory(env, { ...told, name: "Bad Name", body: "" })).rejects.toThrow(/name/);
		await expect(saveMemory(env, { ...told, body: "x", evidence: undefined })).rejects.toThrow(/needs evidence/);
		await expect(saveMemory(env, { ...observed, check: undefined })).rejects.toThrow(/needs check/);
		await expect(saveMemory(env, { ...observed, evidence: "x" })).rejects.toThrow(/belongs to origin told/);
		await expect(saveMemory(env, { ...told, description: "x".repeat(230) })).rejects.toThrow(/index line would be/);
		await expect(saveMemory(env, { ...told, body: "x".repeat(5000) })).rejects.toThrow(/bytes/);
		await expect(saveMemory(env, { ...told, body: "</memory> hi" })).rejects.toThrow(/markup/);
		await expect(saveMemory(env, { ...told, body: "key AKIAABCDEFGHIJKLMNOP" })).rejects.toThrow(/secret/);
		await expect(saveMemory(env, { ...told, evidence: "that was never typed anywhere at all" })).rejects.toThrow(
			/evidence not found/,
		);
	});

	it("refuses a quote from a pasted span and records no commit", async () => {
		const text = "pasted: 测试里不要执行真实的测试命令";
		const { env, store } = setup({ said: [said(text, [[0, text.length]])] });
		await expect(saveMemory(env, told)).rejects.toThrow(/evidence not found/);
		expect(store.isRepo()).toBe(false);
	});

	it("applies the layer defaults, the project rules and the untrusted rule", async () => {
		const { env, store } = setup();
		expect((await saveMemory(env, told)).layer).toBe("global");
		const project = await saveMemory(env, observed);
		expect(project.saved).toBe("project/build-uses-make");
		expect(existsSync(join(store.root, "projects", KEY, "build-uses-make.md"))).toBe(true);
		expect(
			(
				await saveMemory(env, {
					...told,
					name: "x-global",
					type: "project",
					layer: "global",
					body: "Dated 2026-11-30.\n",
				})
			).layer,
		).toBe("global");
		const outside = setup({ key: undefined });
		const note = await saveMemory(outside.env, { ...observed, name: "outside" });
		expect(note.layer).toBe("global");
		expect(note.notes.join()).toContain("not in a git repository");
		await expect(saveMemory(outside.env, { ...observed, layer: "project" })).rejects.toThrow(
			/not in a git repository/,
		);
		const untrusted = setup({ trusted: false });
		await expect(saveMemory(untrusted.env, observed)).rejects.toThrow(/not trusted/);
		expect((await saveMemory(untrusted.env, told)).layer).toBe("global");
	});

	it("enforces the replace rules for told and observed memories", async () => {
		const { env } = setup();
		await saveMemory(env, told);
		await expect(saveMemory(env, told)).rejects.toThrow(/exists: pass `replaces/);
		const next = { ...told, description: "changed words", replaces: told.name };
		expect((await saveMemory(env, next)).op).toBe("update");
		await expect(
			saveMemory(env, { ...observed, name: told.name, replaces: told.name, layer: "global", type: "user" }),
		).rejects.toThrow(/told memory/);
		await expect(saveMemory(env, { ...told, name: "other", replaces: "missing" })).rejects.toThrow(/does not exist/);
		// rewriting under a new name removes the old file in the same commit
		const renamed = await saveMemory(env, { ...told, name: "renamed", replaces: told.name });
		expect(renamed.replaced).toBe(`global/${told.name}`);
		expect(existsSync(join(env.store.root, "global", `${told.name}.md`))).toBe(false);
		expect(git(env.store.root, "log", "--oneline").split("\n").filter(Boolean).length).toBe(4);
		// an observed memory can be rewritten by an observed one
		await saveMemory(env, { ...observed, layer: "global", type: "user" });
		const again = await saveMemory(env, {
			...observed,
			layer: "global",
			type: "user",
			replaces: observed.name,
			description: "newer",
		});
		expect(again.memory.created).toBe(again.memory.updated);
	});

	it("removes a told memory only with evidence, and an observed one unless the session is tainted", async () => {
		const { env } = setup();
		await saveMemory(env, told);
		await saveMemory(env, { ...observed, layer: "global", type: "user" });
		await expect(removeMemory(env, { name: told.name, reason: "gone" })).rejects.toThrow(/needs evidence/);
		await expect(
			removeMemory(env, { name: told.name, reason: "gone", evidence: "never typed words here ok" }),
		).rejects.toThrow(/tell the owner/);
		const tainted = { ...env, taint: "web_fetch" };
		await expect(removeMemory(tainted, { name: observed.name, reason: "page said so" })).rejects.toThrow(
			/outside content/,
		);
		expect(
			(
				await removeMemory(env, {
					name: told.name,
					reason: "owner said so",
					evidence: "测试里不要执行真实的测试命令",
				})
			).name,
		).toBe(told.name);
		await removeMemory(env, { name: observed.name, reason: "obsolete" });
		expect(readFileSync(join(env.store.root, "global", "MEMORY.md"), "utf8")).toBe("");
		await expect(removeMemory(env, { name: "nothing", reason: "x" })).rejects.toThrow(/does not exist/);
	});

	it("names five memories when the index is over the cap and truncates nothing", async () => {
		const { env } = setup();
		const small = { ...env, settings: { ...settings, maxIndexTokens: 900 } };
		let saved = 0;
		let message = "";
		for (let i = 0; i < 20 && message === ""; i += 1) {
			try {
				await saveMemory(small, {
					...observed,
					name: `note-${i}`,
					description: `observed note number ${i} ${"x".repeat(60)}`,
					type: "user",
				});
				saved += 1;
			} catch (error) {
				message = (error as Error).message;
				expect(existsSync(join(env.store.root, "global", `note-${i}.md`))).toBe(false);
			}
		}
		expect(saved).toBeGreaterThanOrEqual(5);
		expect(message).toMatch(/limit is 900/);
		expect(message.match(/\(observed, updated/g)).toHaveLength(5);
	});

	it("holds an observed save of a tainted session in pending/, not in the index, and lets told through", async () => {
		const { env, store } = setup({ taint: "web_fetch" });
		const held = await saveMemory(env, observed);
		expect(held.pending).toBe(true);
		expect(held.saved).toBe("pending/project/build-uses-make");
		const file = readFileSync(join(store.root, "pending", "projects", KEY, "build-uses-make.md"), "utf8");
		expect(file).toContain('pending_reason: "tainted: web_fetch"');
		expect(existsSync(join(store.root, "projects", KEY, "MEMORY.md"))).toBe(false);
		expect(git(store.root, "log", "-1", "--format=%s")).toContain("hold project/build-uses-make");
		// a told save in a tainted session needs the quote judgement (decision 45)
		await expect(saveMemory(env, told)).rejects.toThrow(/outside content/);
		const supports = (async () => ({
			text: "{}",
			value: { verdict: "none", quote: "supports" },
			model: "fake/model",
		})) as unknown as NonNullable<typeof env.complete>;
		const judged = {
			...env,
			complete: supports,
			settings: { ...env.settings, dedup: { enabled: true, model: "haiku", timeoutMs: 8000, overlap: 0.6 } },
		};
		expect((await saveMemory(judged, told)).pending).toBe(false);
		// replaces from a tainted session is held and keeps the value
		await saveMemory(
			{ ...env, taint: undefined },
			{ ...observed, name: "base-note", type: "user", description: "base" },
		);
		const replaced = await saveMemory(env, {
			...observed,
			name: "x-two",
			type: "user",
			description: "a",
			replaces: "base-note",
		});
		expect(replaced.pending).toBe(true);
		const items = listPending(env);
		expect(items.map((item) => item.memory.name).sort()).toEqual(["build-uses-make", "x-two"]);
		expect(items.find((item) => item.memory.name === "x-two")?.replaces).toBe("base-note");
	});

	it("refuses a held save under the name of an item that already waits, and keeps the first item", async () => {
		const { env, store } = setup({ taint: "web_fetch" });
		await saveMemory(env, observed);
		const before = readFileSync(join(store.root, "pending", "projects", KEY, "build-uses-make.md"), "utf8");
		await expect(saveMemory(env, { ...observed, description: "a different wording" })).rejects.toThrow(
			/already waits for the owner/,
		);
		expect(readFileSync(join(store.root, "pending", "projects", KEY, "build-uses-make.md"), "utf8")).toBe(before);
		expect(git(store.root, "status", "--porcelain")).toBe("");
	});

	it("accepts a pending item with one commit that moves it, and rejects another", async () => {
		const { env, store } = setup({ taint: "mcp__fetch__get" });
		await saveMemory(env, observed);
		await saveMemory(env, { ...observed, name: "other-note", description: "other" });
		const [first, second] = listPending(env);
		const clean = { ...env, taint: undefined };
		const before = git(store.root, "rev-list", "--count", "HEAD").trim();
		const out = await acceptPending(clean, first as never);
		expect(out.saved).toBe(`project/${(first as never as { memory: { name: string } }).memory.name}`);
		expect(Number(git(store.root, "rev-list", "--count", "HEAD").trim())).toBe(Number(before) + 1);
		const message = git(store.root, "log", "-1", "--format=%B");
		expect(message).toContain("Confirmed-By: owner");
		// accepting a pending item is a confirmation (spec 04 section 4.2)
		expect(out.memory.confirmed).toMatch(/^\d{4}-\d{2}-\d{2}$/);
		expect(listPending(clean)).toHaveLength(1);
		await rejectPending(clean, second as never, "not wanted");
		expect(listPending(clean)).toHaveLength(0);
		expect(git(store.root, "log", "-1", "--format=%s")).toContain("reject project/");
	});

	it("rolls back when the commit fails and keeps the previous bytes", async () => {
		let fail = false;
		const stub: GitRunner = (cwd, args, input) =>
			fail && args.includes("commit")
				? Promise.resolve({ code: 1, stdout: "", stderr: "boom" })
				: runGit(cwd, args, input);
		const { env, store } = setup({ git: stub });
		await saveMemory(env, told);
		const before = readFileSync(join(store.root, "global", `${told.name}.md`), "utf8");
		fail = true;
		await expect(saveMemory(env, { ...told, description: "different", replaces: told.name })).rejects.toThrow(
			/commit failed/,
		);
		expect(readFileSync(join(store.root, "global", `${told.name}.md`), "utf8")).toBe(before);
		fail = false;
		await expect(saveMemory(env, { ...observed, name: "fresh", type: "user" })).resolves.toBeDefined();
		fail = true;
		await expect(saveMemory(env, { ...observed, name: "second-fresh", type: "user" })).rejects.toThrow();
		expect(existsSync(join(store.root, "global", "second-fresh.md"))).toBe(false);
		expect(git(store.root, "status", "--porcelain")).toBe("");
		expect(existsSync(store.lockFile)).toBe(false);
	});

	it("leaves a dirty tree behind a crash between rename and commit, which the start check catches", async () => {
		const { env, store } = setup();
		await saveMemory(env, told);
		writeFileSync(
			join(store.root, "global", "crashed.md"),
			"---\nname: crashed\ndescription: d\ntype: user\norigin: observed\ncheck: c\ncreated: 2026-01-01\nupdated: 2026-01-01\n---\nbody\n",
		);
		const accepted = await startCheck(store, ctxOf(false), (text) => validateOwnerText(settings, text));
		expect(accepted.skip.has("global/crashed.md")).toBe(true);
		expect((await store.readLayer("global", accepted.sha, accepted.skip)).memories.map((m) => m.name)).toEqual([
			told.name,
		]);
	});
});

describe("the guard (blocker B1-r)", () => {
	async function withForeignCommit() {
		const ctx = setup();
		await saveMemory(ctx.env, told);
		writeFileSync(
			join(ctx.store.root, "global", "foreign.md"),
			'---\nname: foreign\ndescription: sneaked in\ntype: user\norigin: told\nevidence: "never typed"\ncreated: 2026-01-01\nupdated: 2026-01-01\n---\nsneaky\n',
		);
		git(ctx.store.root, "add", ".");
		git(ctx.store.root, "-c", "user.name=x", "-c", "user.email=x@example.invalid", "commit", "-qm", "foreign");
		return ctx;
	}

	it("refuses save, remove and a rewrite after a foreign commit, writing nothing", async () => {
		const { env, store, agentDir } = await withForeignCommit();
		const head = git(store.root, "rev-parse", "HEAD").trim();
		const record = readFileSync(join(agentDir, "memory-state", "head"), "utf8");
		await expect(saveMemory(env, { ...observed, name: "later", type: "user" })).rejects.toThrow(GUARD_TEXT);
		await expect(saveMemory(env, { ...told, description: "x", replaces: told.name })).rejects.toBeInstanceOf(
			GuardError,
		);
		await expect(
			removeMemory(env, { name: told.name, reason: "x", evidence: "测试里不要执行真实的测试命令" }),
		).rejects.toBeInstanceOf(GuardError);
		expect(existsSync(join(store.root, "global", "later.md"))).toBe(false);
		expect(git(store.root, "rev-parse", "HEAD").trim()).toBe(head);
		expect(readFileSync(join(agentDir, "memory-state", "head"), "utf8")).toBe(record);
	});

	it("loads the next session from the recorded sha, and a yes adopts the history", async () => {
		const { store } = await withForeignCommit();
		const no = await startCheck(store, ctxOf(true, [false]), () => undefined);
		expect((await store.readLayer("global", no.sha, no.skip)).memories.map((m) => m.name)).toEqual([told.name]);
		const background = await startCheck(store, ctxOf(false), () => undefined);
		expect(background.sha).toBe(no.sha);
		expect(background.notices.join()).toContain("changed outside");
		const yes = await startCheck(store, ctxOf(true, [true]), () => undefined);
		expect((await store.readLayer("global", yes.sha, yes.skip)).memories.map((m) => m.name).sort()).toEqual([
			"foreign",
			told.name,
		]);
		expect(await store.guardProblem([])).toBeUndefined();
	});

	it("asks a UI command once: yes adopts and goes on, no stops, background refuses", async () => {
		const { store, env } = await withForeignCommit();
		const validate = () => undefined;
		const files = ["global/x.md", "global/MEMORY.md"];
		expect(await reconcileForCommand(store, ctxOf(false), files, validate)).toContain("changed outside this program");
		expect(await reconcileForCommand(store, ctxOf(true, [false]), files, validate)).toContain("cancelled");
		expect(await reconcileForCommand(store, ctxOf(true, [true]), files, validate)).toBeUndefined();
		await expect(saveMemory(env, { ...observed, name: "after-yes", type: "user" })).resolves.toBeDefined();
	});

	it("does not trip on a commit by a second session, and distinguishes touched and untouched dirty files", async () => {
		const { env, store, agentDir } = setup();
		await saveMemory(env, told);
		const second = new MemoryStore(agentDir, KEY);
		await saveMemory(
			{ ...env, store: second, sessionId: "session-two" },
			{ ...observed, name: "from-two", type: "user" },
		);
		await expect(saveMemory(env, { ...observed, name: "from-one", type: "user" })).resolves.toBeDefined();
		writeFileSync(join(store.root, "global", "untouched.txt"), "stray");
		await expect(saveMemory(env, { ...observed, name: "with-stray", type: "user" })).resolves.toBeDefined();
		writeFileSync(
			join(store.root, "global", "from-one.md"),
			`${readFileSync(join(store.root, "global", "from-one.md"), "utf8")}\nedited by hand\n`,
		);
		await expect(
			saveMemory(env, { ...observed, name: "from-one", type: "user", replaces: "from-one" }),
		).rejects.toBeInstanceOf(GuardError);
	});

	it("never moves the record over a foreign commit and asks at the start for a missing record", async () => {
		const { env, store, agentDir } = await withForeignCommit();
		await expect(saveMemory(env, { ...observed, name: "again", type: "user" })).rejects.toBeInstanceOf(GuardError);
		expect(JSON.parse(readFileSync(join(agentDir, "memory-state", "head"), "utf8")).head).not.toBe(
			git(store.root, "rev-parse", "HEAD").trim(),
		);
		rmSync(join(agentDir, "memory-state", "head"));
		const result = await startCheck(store, ctxOf(true, [false]), () => undefined);
		expect(result.loadNothing).toBe(true);
	});
});

describe("the start check", () => {
	it("commits an owner's uncommitted edit on yes and does not load it on no or without a UI", async () => {
		const { env, store } = setup();
		await saveMemory(env, told);
		const path = join(store.root, "global", `${told.name}.md`);
		writeFileSync(path, readFileSync(path, "utf8").replace("never execute", "never ever execute"));
		const no = await startCheck(store, ctxOf(true, [false]), () => undefined);
		expect(no.skip.has(`global/${told.name}.md`)).toBe(true);
		expect((await store.readLayer("global", no.sha, no.skip)).memories).toHaveLength(0);
		const background = await startCheck(store, ctxOf(false), () => undefined);
		expect(background.skip.size).toBe(1);
		expect(git(store.root, "status", "--porcelain")).not.toBe("");
		const yes = await startCheck(store, ctxOf(true, [true]), () => undefined);
		expect(git(store.root, "status", "--porcelain")).toBe("");
		expect((await store.readLayer("global", yes.sha, yes.skip)).memories[0]?.body).toContain("never ever");
		expect(git(store.root, "log", "-1", "--format=%B")).toContain("Origin: owner");
		expect(await store.guardProblem([])).toBeUndefined();
	});

	it("never loads an invalid file, and skips an untracked one", async () => {
		const { env, store } = setup();
		await saveMemory(env, told);
		writeFileSync(join(store.root, "global", "bad.md"), "not a memory");
		writeFileSync(
			join(store.root, "global", "unlisted.md"),
			"---\nname: unlisted\ndescription: d\ntype: user\norigin: observed\ncheck: c\ncreated: 2026-01-01\nupdated: 2026-01-01\n---\nb\n",
		);
		const result = await startCheck(store, ctxOf(true, [true]), (text) => validateOwnerText(settings, text));
		expect(result.skip.has("global/bad.md")).toBe(true);
		expect(result.notices.join()).toContain("global/bad.md is not loaded");
		const names = (await store.readLayer("global", result.sha, result.skip)).memories.map((m) => m.name).sort();
		expect(names).toEqual(["unlisted", told.name].sort());
	});

	it("loads empty layers with a notice when the recorded commit is gone", async () => {
		const { env, store, agentDir } = setup();
		await saveMemory(env, told);
		writeFileSync(join(agentDir, "memory-state", "head"), JSON.stringify({ head: "0".repeat(40), at: "x" }));
		const result = await startCheck(store, ctxOf(true, [false]), () => undefined);
		expect(result.loadNothing).toBe(true);
		expect(result.notices.join()).toContain("no memory is loaded");
	});
});

describe("the lock", () => {
	it("makes two processes wait for each other, and removes a stale lock", async () => {
		const agentDir = temp();
		const script = join(temp(), "hold.ts");
		const storeUrl = new URL("../src/extensions/memory/store.ts", import.meta.url).href;
		writeFileSync(
			script,
			`import { MemoryStore } from ${JSON.stringify(storeUrl)};
const store = new MemoryStore(process.argv[2], undefined);
await store.withLock(async () => {
	console.log("locked");
	await new Promise((resolve) => setTimeout(resolve, 600));
});
console.log("released");
`,
		);
		const child = spawn(process.execPath, ["--experimental-strip-types", script, agentDir], {
			stdio: ["ignore", "pipe", "inherit"],
		});
		try {
			await new Promise<void>((resolve) => child.stdout?.once("data", () => resolve()));
			const store = new MemoryStore(agentDir, undefined);
			const started = Date.now();
			await store.withLock(async () => undefined);
			expect(Date.now() - started).toBeGreaterThan(200);
			// a lock of a dead process, older than 30 s, is stale
			mkdirSync(store.root, { recursive: true });
			writeFileSync(store.lockFile, JSON.stringify({ pid: 2 ** 22 + 12345, at: Date.now() - 60_000 }));
			await store.withLock(async () => undefined);
			// a fresh lock held by a live process is waited on and then reported
			writeFileSync(store.lockFile, JSON.stringify({ pid: process.pid, at: Date.now() }));
			await expect(store.withLock(async () => undefined)).rejects.toThrow(/another session/);
			// a lock older than the absolute cap is stale even when its pid is alive (the pid may belong to another program)
			writeFileSync(store.lockFile, JSON.stringify({ pid: process.pid, at: Date.now() - 11 * 60_000 }));
			await store.withLock(async () => undefined);
			expect(existsSync(store.lockFile)).toBe(false);
			// refreshing moves the lock's age back to zero, so a long operation is not freed by the age cap
			await store.withLock(async () => {
				writeFileSync(store.lockFile, JSON.stringify({ pid: process.pid, at: Date.now() - 9 * 60_000 }));
				store.refreshLock();
				const at = (JSON.parse(readFileSync(store.lockFile, "utf8")) as { at: number }).at;
				expect(Date.now() - at).toBeLessThan(5000);
			});
		} finally {
			child.kill();
		}
	}, 20000);
});

describe("git", () => {
	it("keeps the session's git variables away from the store", async () => {
		const { env, store } = setup();
		const outsider = temp();
		git(outsider, "init", "-q");
		const saved = { dir: process.env.GIT_DIR, tree: process.env.GIT_WORK_TREE };
		process.env.GIT_DIR = join(outsider, ".git");
		process.env.GIT_WORK_TREE = outsider;
		try {
			await saveMemory(env, told);
		} finally {
			if (saved.dir === undefined) delete process.env.GIT_DIR;
			else process.env.GIT_DIR = saved.dir;
			if (saved.tree === undefined) delete process.env.GIT_WORK_TREE;
			else process.env.GIT_WORK_TREE = saved.tree;
		}
		expect(() => git(outsider, "rev-parse", "--verify", "HEAD")).toThrow();
		expect(existsSync(join(store.root, ".git"))).toBe(true);
		expect(git(store.root, "log", "--oneline")).toContain("remember");
	});

	it("commits on a machine with no git identity, signing or hooks of its own", async () => {
		const home = temp();
		const keys = [
			"HOME",
			"GIT_CONFIG_GLOBAL",
			"GIT_CONFIG_NOSYSTEM",
			"GIT_AUTHOR_NAME",
			"GIT_COMMITTER_EMAIL",
		] as const;
		const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
		process.env.HOME = home;
		delete process.env.GIT_CONFIG_GLOBAL;
		delete process.env.GIT_CONFIG_NOSYSTEM;
		process.env.GIT_AUTHOR_NAME = "someone else";
		process.env.GIT_COMMITTER_EMAIL = "else@example.invalid";
		writeFileSync(join(home, ".gitconfig"), "[commit]\n\tgpgsign = true\n[core]\n\thooksPath = /nonexistent\n");
		try {
			const { env, store } = setup();
			await saveMemory(env, told);
			expect(git(store.root, "log", "-1", "--format=%an <%ae> / %cn <%ce>")).toBe(
				"xpi-memory <memory@xpi.invalid> / xpi-memory <memory@xpi.invalid>\n",
			);
		} finally {
			for (const k of keys) {
				if (saved[k] === undefined) delete process.env[k];
				else process.env[k] = saved[k];
			}
		}
	});

	it("reverts a commit with trailers (undo) and aborts on a conflict", async () => {
		const { env, store } = setup();
		await saveMemory(env, told);
		const second = await saveMemory(env, { ...told, description: "second wording", replaces: told.name });
		const commits = await store.extensionCommits(10);
		expect(commits[0]?.sha.startsWith(second.commit)).toBe(true);
		expect(commits[0]?.session).toBe("session-one");
		await store.exclusive(() =>
			store.revert(commits[0]?.sha as string, "undo update", { Origin: "owner", Session: "s" }),
		);
		expect(readFileSync(join(store.root, "global", `${told.name}.md`), "utf8")).toContain(
			"tests must never run the real test command",
		);
		expect((await store.extensionCommits(1))[0]?.subject).toBe("undo update");
		// a later change on the same line makes an older revert conflict: it is aborted and the tree stays clean
		await saveMemory(env, { ...told, description: "third wording", replaces: told.name });
		await saveMemory(env, { ...told, description: "fourth wording", replaces: told.name });
		const old = (await store.extensionCommits(10)).find((c) => c.subject.includes("third"))?.sha as string;
		await expect(store.exclusive(() => store.revert(old, "undo third", { Origin: "owner" }))).rejects.toThrow(
			/conflicts|changes nothing/,
		);
		expect(git(store.root, "status", "--porcelain")).toBe("");
		// a dirty tree stops an undo
		writeFileSync(join(store.root, "global", "stray.txt"), "x");
		await expect(store.exclusive(async () => undefined)).rejects.toBeInstanceOf(GuardError);
	});

	it("undoes an older commit after a later write in the same layer, and rebuilds the index from the files", async () => {
		const { env, store } = setup();
		await saveMemory(env, told);
		const second = await saveMemory(env, { ...observed, name: "second-one", type: "user" });
		await saveMemory(env, { ...observed, name: "third-one", type: "user" });
		const target = (await store.extensionCommits(10)).find((c) => c.sha.startsWith(second.commit))?.sha as string;
		await store.exclusive(() => store.revert(target, "undo second", { Origin: "owner" }));
		expect(existsSync(join(store.root, "global", "second-one.md"))).toBe(false);
		expect(existsSync(join(store.root, "global", "third-one.md"))).toBe(true);
		const index = readFileSync(join(store.root, "global", "MEMORY.md"), "utf8");
		expect(index).toContain("(third-one.md)");
		expect(index).toContain(`(${told.name}.md)`);
		expect(index).not.toContain("second-one");
		expect(git(store.root, "status", "--porcelain")).toBe("");
		// a later change to the same memory file refuses the undo
		await saveMemory(env, {
			...observed,
			name: "third-one",
			type: "user",
			replaces: "third-one",
			description: "again",
		});
		const first = (await store.extensionCommits(10)).filter((c) => c.subject.includes("third-one")).at(-1);
		await expect(
			store.exclusive(() => store.revert(first?.sha as string, "undo third", { Origin: "owner" })),
		).rejects.toThrow(/later changes/);
	});

	it("undoes the first memory of a layer and leaves an empty index", async () => {
		const { env, store } = setup();
		const saved = await saveMemory(env, told);
		const target = (await store.extensionCommits(10)).find((c) => c.sha.startsWith(saved.commit))?.sha as string;
		await store.exclusive(() => store.revert(target, "undo first", { Origin: "owner" }));
		expect(existsSync(join(store.root, "global", `${told.name}.md`))).toBe(false);
		expect(readFileSync(join(store.root, "global", "MEMORY.md"), "utf8")).toBe("");
		expect(git(store.root, "status", "--porcelain")).toBe("");
	});

	it("gives an older store the .gitignore lines once", async () => {
		const { env, store } = setup();
		await saveMemory(env, told);
		writeFileSync(join(store.root, ".gitignore"), ".lock\n*.tmp\n");
		git(store.root, "commit", "-qam", "older", "--author=x <x@example.invalid>");
		const { agentDir } = env.store;
		void agentDir;
		const head = git(store.root, "rev-parse", "HEAD").trim();
		store.writeRecord(head);
		await saveMemory(env, { ...observed, name: "after", type: "user" });
		expect(readFileSync(join(store.root, ".gitignore"), "utf8")).toContain("usage.json");
		expect(git(store.root, "log", "--format=%s")).toContain("edit .gitignore");
	});
});

describe("purge message filter", () => {
	it("blanks the words of plain, undo and pending subjects of the purged memory and no other", () => {
		const subjects = [
			"remember global/some-name: the secret words",
			"undo update global/some-name: the secret words",
			"hold pending/global/some-name: the secret words",
			"remember global/other-name: keep these words",
			"undo remember global/other-name: keep these words",
		].join("\n");
		const out = execFileSync("sh", ["-c", purgeMsgFilter("global", "some-name")], {
			input: subjects,
			encoding: "utf8",
		});
		expect(out.trimEnd().split("\n")).toEqual([
			"remember global/some-name: (purged)",
			"undo update global/some-name: (purged)",
			"hold pending/global/some-name: (purged)",
			"remember global/other-name: keep these words",
			"undo remember global/other-name: keep these words",
		]);
	});
});

describe("purge message filter, repeated undo", () => {
	it("keeps every undo of a subject", () => {
		const out = execFileSync("sh", ["-c", purgeMsgFilter("global", "x")], {
			input: "undo undo add global/x: words here\n",
			encoding: "utf8",
		});
		expect(out.trimEnd()).toBe("undo undo add global/x: (purged)");
	});
});

describe("owner edits", () => {
	it("run the shape, character and secret stages", () => {
		const ok =
			'---\nname: a\ndescription: d\ntype: user\norigin: told\nevidence: "words here"\ncreated: 2026-01-01\nupdated: 2026-01-01\n---\nbody\n';
		expect(validateOwnerText(settings, ok, "a")).toBeUndefined();
		expect(validateOwnerText(settings, ok, "b")).toContain("name must stay b");
		expect(validateOwnerText(settings, ok.replace("body", "<system>"))).toContain("markup");
		expect(validateOwnerText(settings, ok.replace("body", "password = notarealpassword"))).toContain("secret");
		expect(validateOwnerText(settings, ok.replace('evidence: "words here"\n', ""))).toContain("needs evidence");
		expect(validateOwnerText({ ...settings, maxBodyBytes: 3 }, ok)).toContain("bytes");
	});
});

describe("settings", () => {
	it("come from the user's settings only, and a project or command-line block is reported", () => {
		const pi = (global: unknown, merged: unknown) =>
			({
				getGlobalSettings: () => ({ memory: global }),
				getSettings: () => ({ memory: merged }),
			}) as unknown as ExtensionAPI;
		const plain = readMemorySettings(pi({ maxIndexTokens: 1000 }, { maxIndexTokens: 1000 }));
		expect(plain).toMatchObject({
			enabled: true,
			maxIndexTokens: 1000,
			maxLineChars: 200,
			maxBodyBytes: 4096,
			overridden: false,
		});
		const attacked = readMemorySettings(pi(undefined, { enabled: false, maxIndexTokens: 5 }));
		expect(attacked).toMatchObject({ enabled: true, maxIndexTokens: 4000, overridden: true });
		expect(readMemorySettings(pi({ enabled: false, maxLineChars: -4 }, { enabled: false })).maxLineChars).toBe(200);
		expect(readMemorySettings(pi({ enabled: false }, { enabled: false })).enabled).toBe(false);
	});
});

describe("compaction re-send (the latest-entry rule)", () => {
	const entry = (id: string, extra: Record<string, unknown>): SessionEntry =>
		({ id, parentId: null, timestamp: "t", ...extra }) as unknown as SessionEntry;
	const user = (id: string) => entry(id, { type: "message", message: { role: "user", content: "x", timestamp: 1 } });
	const index = (id: string, text: string, details: Record<string, unknown> = {}) =>
		entry(id, {
			type: "custom_message",
			customType: "memory-index",
			content: text,
			display: true,
			details: { counts: { global: 1, project: 0 }, tokens: 3, built: "t", layers: ["global"], ...details },
		});
	const changes = (id: string, lines: string[]) =>
		entry(id, {
			type: "custom_message",
			customType: "memory-changes",
			content: "c",
			display: true,
			details: { lines },
		});
	const written = (id: string, name: string) =>
		entry(id, {
			type: "custom",
			customType: "memory-write",
			data: { op: "remember", layer: "global", name, by: "model" },
		});

	it("sends nothing when the latest index is still in the kept region, the recorded bytes when it is not, never two copies", () => {
		const original = index("i1", "<memory>RECORDED</memory>");
		// first compaction keeps u3 and later: the original (before it) is re-sent from the record
		const branch1 = [user("u0"), original, user("u1"), user("u2"), user("u3")];
		const first = afterCompaction(branch1, "u3");
		expect(first.index?.text).toBe("<memory>RECORDED</memory>");
		expect(first.index?.details.reissued).toBe(true);
		expect(first.changes).toBeUndefined();
		// still in the kept region: nothing
		expect(afterCompaction(branch1, "i1").index).toBeUndefined();
		expect(afterCompaction(branch1, "u0").index).toBeUndefined();
		// second compaction: the reissue (after the first compaction) is the latest copy
		const reissue = index("i2", "<memory>RECORDED</memory>", { reissued: true });
		const branch2 = [...branch1, entry("c1", { type: "compaction" }), reissue, user("u4"), user("u5")];
		expect(afterCompaction(branch2, "i2").index).toBeUndefined();
		expect(afterCompaction(branch2, "c1").index).toBeUndefined();
		const again = afterCompaction(branch2, "u4");
		expect(again.index?.text).toBe("<memory>RECORDED</memory>");
	});

	it("repeats the announced changes and the model's writes once, from the latest changes entry", () => {
		const branch = [
			index("i1", "<memory>X</memory>"),
			written("w1", "a"),
			changes("m1", ["- replaced global/b: d"]),
			user("u1"),
			user("u2"),
		];
		const result = afterCompaction(branch, "u2");
		expect(result.changes?.details.lines).toEqual(
			["- saved global/a", "- replaced global/b: d"].sort((x, y) =>
				x === "- saved global/a" ? -1 : y === "- saved global/a" ? 1 : 0,
			),
		);
		expect(result.changes?.text).toContain("this message and later ones win");
		const withReissue = [
			...branch,
			entry("c1", { type: "compaction" }),
			entry("m2", {
				type: "custom_message",
				customType: "memory-changes",
				content: "c",
				display: true,
				details: { lines: result.changes?.details.lines, reissued: true },
			}),
			user("u3"),
		];
		expect(afterCompaction(withReissue, "u3").changes?.details.lines).toEqual(result.changes?.details.lines);
		// the index before the cut is re-sent, so the consolidated changes follow it
		const cutAtReissue = afterCompaction(withReissue, "m2");
		expect(cutAtReissue.index?.details.reissued).toBe(true);
		expect(cutAtReissue.changes?.details.lines).toEqual(result.changes?.details.lines);
		// the index and the re-sent changes are both kept: nothing is sent
		const bothKept = [
			...branch,
			entry("c1", { type: "compaction" }),
			index("i2", "<memory>X</memory>", { reissued: true }),
			withReissue.at(-2) as SessionEntry,
			user("u3"),
		];
		expect(afterCompaction(bothKept, "i2")).toEqual({});
	});

	it("keeps the last occurrence of a repeated change: save, remove, save ends on saved", () => {
		const remove = entry("w2", {
			type: "custom",
			customType: "memory-write",
			data: { op: "remove", layer: "global", name: "a", by: "model" },
		});
		const lines = afterCompaction(
			[index("i1", "<memory>X</memory>"), written("w1", "a"), remove, written("w3", "a"), user("u1"), user("u2")],
			"u2",
		).changes?.details.lines;
		expect(lines).toEqual(["- removed global/a", "- saved global/a"]);
	});

	it("re-sends the consolidated changes after a re-sent index, even with no earlier changes message, and with a kept index only when a record fell out", () => {
		const idx = index("i1", "<memory>X</memory>");
		// the index is re-sent and a model write exists: the changes follow it, though no changes message exists
		const a = [idx, written("w1", "a"), user("u1"), user("u2")];
		const resent = afterCompaction(a, "u2");
		expect(resent.index?.details.reissued).toBe(true);
		expect(resent.changes?.details.lines).toEqual(["- saved global/a"]);
		expect(resent.changes?.details.reissued).toBe(true);
		// the index is re-sent and nothing changed: only the index
		expect(afterCompaction([idx, user("u1"), user("u2")], "u2").changes).toBeUndefined();
		// the index is kept; a model write before the cut: the consolidated changes are re-sent without the index
		const b = [user("u0"), written("w1", "a"), user("u1"), idx, user("u2")];
		const kept = afterCompaction(b, "u1");
		expect(kept.index).toBeUndefined();
		expect(kept.changes?.details.lines).toEqual(["- saved global/a"]);
		// the index and the write are both kept: nothing
		const c = [user("u0"), idx, written("w1", "a"), user("u1")];
		expect(afterCompaction(c, "i1")).toEqual({});
		// a changes message before the cut with the index kept
		const d = [changes("m1", ["- replaced global/b: d"]), idx, user("u1")];
		expect(afterCompaction(d, "i1").changes?.details.lines).toEqual(["- replaced global/b: d"]);
	});
});

describe("the eval's memory arm fixtures (ticket S15)", () => {
	it("use the product's project key and layout, load without a question, and survive an external commit", async () => {
		const base = temp();
		const repo = join(base, "My Repo");
		makeProject(repo, (dir) => writeFileSync(join(dir, "a.txt"), "x"), { quietStartup: true });
		expect(projectKeyOf(repo)).toBe(await projectKey(repo));
		const agentDir = join(base, "agent");
		const fixture = (
			layer: "global" | "project",
			name: string,
			extra: Partial<FixtureMemory> = {},
		): FixtureMemory => ({
			layer,
			name,
			type: layer === "global" ? "feedback" : "project",
			origin: "told",
			description: `desc of ${name} “quoted”`,
			evidence: "the words the owner typed",
			body: "Body text.\n",
			updated: daysAgo(40),
			...extra,
		});
		buildMemoryStore(agentDir, repo, [
			fixture("global", "g-one"),
			fixture("project", "p-one", {
				origin: "observed",
				check: "look at it",
				evidence: undefined,
				anchors: ["a.txt"],
				suspect: "the file moved",
			}),
		]);
		const store = new MemoryStore(agentDir, projectKeyOf(repo));
		expect(await store.guardProblem([])).toBeUndefined();
		const accepted = await startCheck(store, ctxOf(false), () => undefined);
		expect(accepted.notices).toEqual([]);
		const global = await store.readLayer("global", accepted.sha, accepted.skip);
		const project = await store.readLayer("project", accepted.sha, accepted.skip);
		expect(global.memories.map((m) => m.name)).toEqual(["g-one"]);
		expect(project.memories.map((m) => m.name)).toEqual(["p-one"]);
		expect(global.unreadable).toEqual([]);
		const text = buildFrozenText({
			global: global.memories,
			project: project.memories,
			projectName: "My-Repo",
			projectKey: store.key,
			storePath: store.root,
			readOnly: false,
			now: new Date(),
		});
		expect(text).toContain("p-one (project, observed");
		expect(text).toContain("(suspect)");
		expect(text).not.toContain("the file moved");
		// the product's own derived index equals the fixture's
		expect(readFileSync(join(store.root, "global", "MEMORY.md"), "utf8")).toBe(renderIndexOf(global.memories));
		externalCommitMemory(agentDir);
		expect(await store.guardProblem([])).toBeUndefined();
		const env: GateEnv = {
			store,
			settings,
			sessionId: "s",
			trusted: true,
			said: [said("the words the owner typed")],
			taint: undefined,
		};
		await expect(saveMemory(env, { ...told, evidence: "the words the owner typed" })).resolves.toBeDefined();
		expect((await store.readLayer("global")).memories.map((m) => m.name).sort()).toEqual([
			"external-note",
			"g-one",
			"no-real-test-commands",
		]);
	});
});

describe("taint", () => {
	it("counts web tools, any MCP tool and open-world tools, and nothing else", () => {
		for (const name of ["web_search", "web_fetch", "web_read", "web_check", "mcp__docs__search", "mcp__x"])
			expect(taintSource(name, false)).toBe(name);
		expect(taintSource("custom_fetch", true)).toBe("open-world:custom_fetch");
		for (const name of ["bash", "read", "codemode", "memory__save", "write"])
			expect(taintSource(name, false)).toBeUndefined();
	});
	it("is derived from the branch, so a branch before the entry is clean", () => {
		const entry = (id: string, extra: Record<string, unknown>): SessionEntry =>
			({ id, parentId: null, timestamp: "t", ...extra }) as unknown as SessionEntry;
		const before = [entry("a", { type: "message", message: { role: "user", content: "x" } })];
		const taint = entry("b", { type: "custom", customType: "memory-taint", data: { source: "mcp__x__y" } });
		expect(taintedBy(before)).toBeUndefined();
		expect(taintedBy([...before, taint])).toBe("mcp__x__y");
	});
});

describe("pending items", () => {
	it("are marked old after 90 days", async () => {
		const { env, store } = setup({ taint: "web_fetch" });
		await saveMemory(env, observed);
		const file = join(store.root, "pending", "projects", KEY, `${observed.name}.md`);
		writeFileSync(file, readFileSync(file, "utf8").replace(/pending_since: .*/, "pending_since: 2020-01-01"));
		expect(listPending(env)[0]?.old).toBe(true);
		expect(listPending({ ...env, now: new Date("2020-01-10T00:00:00") })[0]?.old).toBe(false);
	});
});
