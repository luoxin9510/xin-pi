// Fixtures of the memory eval (spec 01 section 5): the project repository of a case, and the memory store of an arm.
// Arms `none` and `plain` are built here. The `memory` arm's stores belong to spec 02's PR (its ticket S15): the places
// to fill in are `buildMemoryStore` and `externalCommitMemory` below, which throw until then. This file has no code that
// knows the product's layout.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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
	/** Paths the memory names; spec 04's anchors. In `plain` the field is written and nothing reads it. */
	anchors?: { path: string; contains?: string }[];
	/** A mark of spec 04: the memory is suspect, and why. The product shows `(suspect)` and keeps the reason out of the index. */
	suspect?: string;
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
 * - `memory`: spec 02's PR (S15).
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

/**
 * HOOK for spec 02 (ticket S15): write the layer directories in spec 02's layout (`global/`, `projects/<key>/`), a derived
 * `MEMORY.md`, `git init` and one commit with the `Xpi-Memory: 1` trailer, the HEAD record, and the fields of spec 04 (marks)
 * from the fixture alone. `<key>` comes from a copy of the product's key function, with a test in the product PR that the
 * two agree. Until then the arm cannot run.
 */
export function buildMemoryStore(_agentDir: string, _repo: string, _memories: FixtureMemory[]): void {
	throw new Error("arm memory needs the product: its fixture stores are spec 02's ticket S15");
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
 * HOOK for spec 02 (S15): commit a new memory file into the store from outside the session, with the trailer and the HEAD
 * record of the product, as a second running session would. It must change nothing the running session sends.
 */
export function externalCommitMemory(_agentDir: string): void {
	throw new Error("arm memory needs the product: its external commit is spec 02's ticket S15");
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
