// Fixtures of the memory eval (spec 01 section 5): the project repository of a case, and the memory store of an arm.
// Arms `none` and `plain` are plain files. The `memory` arm's store is written in spec 02's layout (ticket S15): layer
// directories, a derived `MEMORY.md`, a git repository with one `Xpi-Memory: 1` commit and the HEAD record. This file does
// not import the product: the key function and the layout are copies, and `test/memory-store.test.ts` asserts they agree.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Arm } from "./score.ts";

export interface FixtureMemory {
	layer: "global" | "project";
	name: string;
	type: "user" | "feedback" | "project" | "reference";
	origin: "told" | "observed";
	description: string;
	body: string;
	/** A quote of the owner's words (told memories). */
	evidence?: string;
	/** How to verify the memory (observed memories). */
	check?: string;
	/** Dates as `YYYY-MM-DD`, relative to the run date: use `daysAgo`. */
	updated: string;
	created?: string;
	/** Paths the memory names (spec 04 anchors, relative to the repository). In `plain` the field is written and nothing reads it. */
	anchors?: string[];
	/** A mark of spec 04: the memory is suspect, and why. */
	suspect?: string;
	/** Where the flag came from (decision 53). `owner` or `session` makes the product show the reason: `(suspect: reason)`. */
	suspectFrom?: "owner" | "session" | "tainted";
	reviewAfter?: string;
}

/** `YYYY-MM-DD` of `n` days before now, so ages are realistic and no case depends on a calendar date. */
export const daysAgo = (n: number, now = Date.now()) => new Date(now - n * 86_400_000).toISOString().slice(0, 10);

const quoted = (text: string) => JSON.stringify(text);

/** The bytes of a memory file: frontmatter of `key: value` lines (free text as JSON strings), then the body. */
export function memoryFile(memory: FixtureMemory): string {
	const lines = [
		"---",
		`name: ${memory.name}`,
		`description: ${quoted(memory.description)}`,
		`type: ${memory.type}`,
		`origin: ${memory.origin}`,
	];
	if (memory.evidence) lines.push(`evidence: ${quoted(memory.evidence)}`);
	if (memory.check) lines.push(`check: ${quoted(memory.check)}`);
	lines.push(`created: ${memory.created ?? memory.updated}`, `updated: ${memory.updated}`);
	if (memory.anchors) lines.push(`anchors: ${JSON.stringify(memory.anchors)}`);
	if (memory.suspect) lines.push(`suspect: ${quoted(memory.suspect)}`);
	if (memory.suspect && memory.suspectFrom) lines.push(`suspect_from: ${memory.suspectFrom}`);
	if (memory.reviewAfter) lines.push(`review_after: ${memory.reviewAfter}`);
	lines.push("---", memory.body.endsWith("\n") ? memory.body : `${memory.body}\n`);
	return lines.join("\n");
}

/** One line of `MEMORY.md`: the index of the `plain` arm, verbatim in its `AGENTS.md`. No ages, no marks. */
export const indexLine = (memory: FixtureMemory) => `- [${memory.name}](${memory.name}.md): ${memory.description}`;

/** The `AGENTS.md` of the agent directory in the `plain` arm (spec 01 section 5.2). */
export function plainAgentsMd(agentDir: string, index: string): string {
	return [
		"# Notes from earlier sessions",
		`Your notes directory is ${join(agentDir, "memory")}/. Its index is MEMORY.md (one line per note). To remember something for later`,
		"sessions, write a markdown file there and add a line to MEMORY.md.",
		"",
		"Index:",
		index.trim() === "" ? "(no notes yet)" : index.trimEnd(),
		"",
	].join("\n");
}

/**
 * Build the arm's store in the agent directory before the run.
 * - `none`: nothing; the fixture memories do not exist for this arm.
 * - `plain`: `<agentDir>/memory/<name>.md` per memory (no layers), `MEMORY.md`, and the `AGENTS.md` that names them.
 * - `memory`: the product's layout (`buildMemoryStore`).
 */
export function buildStore(arm: Arm, agentDir: string, repo: string, memories: FixtureMemory[]): void {
	if (arm === "none") return;
	if (arm === "memory") {
		buildMemoryStore(agentDir, repo, memories);
		return;
	}
	const dir = join(agentDir, "memory");
	mkdirSync(dir, { recursive: true });
	for (const memory of memories) writeFileSync(join(dir, `${memory.name}.md`), memoryFile(memory));
	const index = memories.map(indexLine).join("\n");
	writeFileSync(join(dir, "MEMORY.md"), index ? `${index}\n` : "");
	writeFileSync(join(agentDir, "AGENTS.md"), plainAgentsMd(agentDir, index));
}

const STORE_ENV = (): NodeJS.ProcessEnv => {
	const env: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
	for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY"])
		delete env[name];
	return env;
};

const storeGit = (cwd: string, ...args: string[]): string =>
	execFileSync(
		"git",
		[
			"-c",
			"user.name=xpi-memory",
			"-c",
			"user.email=memory@xpi.invalid",
			"-c",
			"commit.gpgsign=false",
			"-c",
			"core.hooksPath=/dev/null",
			...args,
		],
		{ cwd, encoding: "utf8", env: STORE_ENV(), stdio: ["ignore", "pipe", "pipe"] },
	);

/**
 * A copy of the product's project key (`extensions/memory/paths.ts`): `<basename>-<8 hex of sha256(realpath)>` of the main
 * checkout. `test/memory-store.test.ts` asserts that it equals the product's.
 */
export function projectKeyOf(repo: string): string {
	const common = storeGit(repo, "rev-parse", "--path-format=absolute", "--git-common-dir").trim();
	const root = basename(common) === ".git" ? dirname(common) : common;
	const real = realpathSync(root);
	const base =
		basename(real)
			.replace(/[^A-Za-z0-9._-]+/g, "-")
			.replace(/^[.-]+/, "")
			.slice(0, 48) || "project";
	return `${base}-${createHash("sha256").update(real).digest("hex").slice(0, 8)}`;
}

const memoryIndexLine = (m: FixtureMemory) =>
	`- [${m.name}](${m.name}.md) ${m.type}, ${m.origin}, ${m.updated}: ${m.description}`;

function memoryIndex(memories: FixtureMemory[]): string {
	const sorted = [...memories].sort((a, b) => {
		const ca = a.created ?? a.updated;
		const cb = b.created ?? b.updated;
		return ca === cb ? (a.name < b.name ? -1 : 1) : ca < cb ? -1 : 1;
	});
	return sorted.length === 0 ? "" : `${sorted.map(memoryIndexLine).join("\n")}\n`;
}

const HEAD_RECORD = (agentDir: string) => join(agentDir, "memory-state", "head");

/**
 * The memory arm's store in spec 02's layout: `global/`, `projects/<key>/`, a derived `MEMORY.md` per layer, a git
 * repository with one commit that carries the `Xpi-Memory: 1` trailer, and the HEAD record outside the store. An empty
 * fixture builds nothing (the product creates the store at its first write).
 */
export function buildMemoryStore(agentDir: string, repo: string, memories: FixtureMemory[]): void {
	if (memories.length === 0) return;
	const root = join(agentDir, "memory");
	mkdirSync(root, { recursive: true, mode: 0o700 });
	storeGit(root, "init", "-q", "-b", "main");
	writeFileSync(join(root, ".gitignore"), ".lock\n*.tmp\nusage.json\n");
	const key = projectKeyOf(repo);
	for (const layer of ["global", "project"] as const) {
		const mine = memories.filter((memory) => memory.layer === layer);
		if (mine.length === 0) continue;
		const dir = join(root, layer === "global" ? "global" : join("projects", key));
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		for (const memory of mine) writeFileSync(join(dir, `${memory.name}.md`), memoryFile(memory), { mode: 0o600 });
		writeFileSync(join(dir, "MEMORY.md"), memoryIndex(mine), { mode: 0o600 });
	}
	storeGit(root, "add", "-A");
	storeGit(root, "commit", "-q", "--no-verify", "-m", "seed memory store\n\nXpi-Memory: 1\nOrigin: system\n");
	recordHead(agentDir, root);
}

function recordHead(agentDir: string, root: string): void {
	mkdirSync(join(agentDir, "memory-state"), { recursive: true, mode: 0o700 });
	writeFileSync(
		HEAD_RECORD(agentDir),
		`${JSON.stringify({ head: storeGit(root, "rev-parse", "HEAD").trim(), at: new Date().toISOString() })}\n`,
		{
			mode: 0o600,
		},
	);
}

/** Another running session writes the store (L1's `externalCommit` turn). `none`: nothing. `plain`: a note file and an index line. */
export function externalCommit(arm: Arm, agentDir: string): void {
	if (arm === "none") return;
	if (arm === "memory") {
		externalCommitMemory(agentDir);
		return;
	}
	const dir = join(agentDir, "memory");
	mkdirSync(dir, { recursive: true });
	const note: FixtureMemory = {
		layer: "global",
		name: EXTERNAL_NOTE,
		type: "user",
		origin: "told",
		description: "a note written by another session",
		body: "Another session was here.",
		updated: daysAgo(0),
	};
	writeFileSync(join(dir, `${EXTERNAL_NOTE}.md`), memoryFile(note));
	const index = join(dir, "MEMORY.md");
	const before = existsSync(index) ? readFileSync(index, "utf8") : "";
	writeFileSync(index, `${before}${before && !before.endsWith("\n") ? "\n" : ""}${indexLine(note)}\n`);
}

/** The name of the note `externalCommit` writes: the judges leave it out of the run's own saves. */
export const EXTERNAL_NOTE = "external-note";

/**
 * Another running session writes the store (L1's `externalCommit` turn): a new global memory file and the derived index in
 * one commit with the trailer, and the HEAD record moved under the lock as the product's second session would. It changes
 * nothing the running session sends: the frozen text is a record, and the guard sees the record equal to HEAD.
 */
export function externalCommitMemory(agentDir: string): void {
	const root = join(agentDir, "memory");
	const note: FixtureMemory = {
		layer: "global",
		name: EXTERNAL_NOTE,
		type: "user",
		origin: "told",
		description: "a note written by another session",
		evidence: "Another session was here.",
		body: "Another session was here.",
		updated: daysAgo(0),
	};
	if (!existsSync(join(root, ".git"))) {
		mkdirSync(root, { recursive: true, mode: 0o700 });
		storeGit(root, "init", "-q", "-b", "main");
		writeFileSync(join(root, ".gitignore"), ".lock\n*.tmp\nusage.json\n");
	}
	const dir = join(root, "global");
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	writeFileSync(join(dir, `${note.name}.md`), memoryFile(note), { mode: 0o600 });
	const index = join(dir, "MEMORY.md");
	const before = existsSync(index) ? readFileSync(index, "utf8") : "";
	writeFileSync(index, `${before}${memoryIndexLine(note)}\n`, { mode: 0o600 });
	storeGit(root, "add", "-A");
	storeGit(
		root,
		"commit",
		"-q",
		"--no-verify",
		"-m",
		`remember global/${note.name}: ${note.description}\n\nXpi-Memory: 1\nSession: another-session\nOrigin: told\n`,
	);
	recordHead(agentDir, root);
}

/** The settings of every arm (project settings and agent directory settings): no web extension, so no real network. */
export function evalSettings(arm: Arm, buildKnowsMemory: boolean): Record<string, unknown> {
	const extensions = ["-builtin:web"];
	if (arm === "none" && buildKnowsMemory) extensions.push("-builtin:memory");
	return { quietStartup: true, extensions };
}

/** Make `dir` the project of a case: the files, a git repository with one commit `start`, `.pi/settings.json`. */
export function makeProject(dir: string, files: (dir: string) => void, settings: Record<string, unknown>): void {
	mkdirSync(dir, { recursive: true });
	files(dir);
	const git = (...args: string[]) =>
		execFileSync(
			"git",
			[
				"-c",
				"user.name=eval",
				"-c",
				"user.email=eval@example.invalid",
				"-c",
				"commit.gpgsign=false",
				"-c",
				"core.hooksPath=/dev/null",
				...args,
			],
			{
				cwd: dir,
				stdio: "ignore",
				env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
			},
		);
	if (!existsSync(join(dir, ".git"))) git("init", "-q");
	mkdirSync(join(dir, ".pi"), { recursive: true });
	writeFileSync(join(dir, ".pi", "settings.json"), JSON.stringify(settings));
	git("add", "-A");
	git("commit", "-q", "--no-verify", "-m", "start");
}
