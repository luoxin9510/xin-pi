// The start check and the command-time question (spec 02 section 4 step 2a and 8.3, decisions 18, 19): history that
// moved outside this program, and uncommitted changes, are the owner's edits only when the owner confirms them. The
// model is shown only text an owner confirmed or this extension committed.

import { join } from "node:path";
import type { ExtensionContext } from "../../core/extensions/types.ts";
import { parseMemory, renderIndex } from "./format.ts";
import { commitMessage } from "./git.ts";
import type { Layer } from "./paths.ts";
import { atomicWrite, type MemoryStore } from "./store.ts";

/** Validates the text of one changed file with the owner-edit stages; returns the problem or undefined. */
export type FileValidator = (text: string) => string | undefined;

export interface Accepted {
	/** The commit the frozen text is built from; undefined for an empty store (or nothing may be loaded). */
	sha: string | undefined;
	/** Relative paths never loaded (invalid, or uncommitted and not confirmed). */
	skip: Set<string>;
	/** Lines for the owner: what was found. */
	notices: string[];
	/** The store has history but nothing may be loaded from it (the recorded commit is gone, or there was no record). */
	loadNothing?: boolean;
}

const LAYER_FILE = /^(global|projects\/[^/]+)\/([^/]+\.md)$/;

function isMemoryPath(path: string): boolean {
	const match = LAYER_FILE.exec(path);
	return match !== null && match[2] !== "MEMORY.md";
}

async function changedBetween(store: MemoryStore, from: string | undefined, to: string): Promise<string[]> {
	const result = from
		? await store.run(["diff", "--name-only", `${from}`, to])
		: await store.run(["ls-tree", "-r", "--name-only", to]);
	return result.code === 0 ? result.stdout.split("\n").filter((line) => line.trim() !== "") : [];
}

async function validateAt(
	store: MemoryStore,
	rev: string,
	paths: string[],
	validate: FileValidator,
	skip: Set<string>,
	notices: string[],
) {
	for (const path of paths.filter(isMemoryPath)) {
		const shown = await store.run(["show", `${rev}:${path}`]);
		if (shown.code !== 0) continue;
		const problem = validate(shown.stdout);
		if (problem !== undefined) {
			skip.add(path);
			notices.push(`memory: ${path} is not loaded: ${problem}`);
		}
	}
}

export async function movedSummary(store: MemoryStore, from: string | undefined, head: string): Promise<string> {
	if (from === undefined || !(await store.hasCommit(from))) return "The earlier state of the store is not known.";
	const log = await store.run(["log", "--stat", "--format=%h %s", `${from}..${head}`]);
	const lines = log.stdout.split("\n").filter((line) => line.trim() !== "");
	return lines.length > 20
		? `${lines.slice(0, 20).join("\n")}\n... and ${lines.length - 20} more lines`
		: lines.join("\n");
}

/** Marks HEAD as accepted: validates the changed files, moves the record. Returns paths to skip. */
export async function adoptHead(
	store: MemoryStore,
	validate: FileValidator,
): Promise<{ skip: Set<string>; notices: string[] }> {
	const skip = new Set<string>();
	const notices: string[] = [];
	const head = await store.head();
	if (head === undefined) return { skip, notices };
	const record = store.readRecord();
	const from = record && (await store.hasCommit(record.head)) ? record.head : undefined;
	await validateAt(store, head, await changedBetween(store, from, head), validate, skip, notices);
	await store.withLock(async () => store.writeRecord(head));
	return { skip, notices };
}

async function porcelain(store: MemoryStore): Promise<Array<{ code: string; path: string }>> {
	const result = await store.run(["status", "--porcelain", "-uall"]);
	if (result.code !== 0) return [];
	return result.stdout
		.split("\n")
		.filter((line) => line.length > 3)
		.map((line) => ({ code: line.slice(0, 2), path: line.slice(3).replace(/^"|"$/g, "") }));
}

/** Commits the owner's uncommitted edits (valid files only), regenerating the derived `MEMORY.md` of their layers. */
export async function commitDirty(store: MemoryStore, paths: string[]): Promise<string | undefined> {
	return store.withLock(async () => {
		const files = new Set(paths);
		const layers = new Set<string>();
		for (const path of paths) {
			const match = LAYER_FILE.exec(path);
			if (match) layers.add(match[1] as string);
		}
		for (const rel of layers) {
			const layer: Layer = rel === "global" ? "global" : "project";
			if (layer === "project" && `projects/${store.key}` !== rel) continue;
			const contents = await store.readLayer(layer);
			atomicWrite(join(store.root, rel, "MEMORY.md"), renderIndex(contents.memories));
			files.add(`${rel}/MEMORY.md`);
		}
		const list = [...files];
		await store.run(["add", "-A", "--", ...list]);
		const name = paths[0]?.replace(/\.md$/, "") ?? "store";
		const commit = await store.run([
			"commit",
			"-q",
			"--no-verify",
			"-m",
			commitMessage(`edit ${name}: uncommitted change at session start`, { Origin: "owner" }),
			"--",
			...list,
		]);
		if (commit.code !== 0) return undefined;
		const sha = await store.head();
		if (sha) store.writeRecord(sha);
		return sha;
	});
}

/** Reads the working tree's changes: valid memory files and the problems of the others. */
async function dirtyFiles(store: MemoryStore, validate: FileValidator) {
	const valid: string[] = [];
	const skip = new Set<string>();
	const notices: string[] = [];
	for (const { path } of await porcelain(store)) {
		if (!isMemoryPath(path)) continue;
		skip.add(path);
		const text = store.readFile(path);
		if (text === null) continue; // a deletion: valid, committed on yes
		const problem = validate(text);
		if (problem !== undefined) notices.push(`memory: ${path} is not loaded: ${problem}`);
		else valid.push(path);
	}
	return { valid, skip, notices };
}

/**
 * Session start (spec 02 section 8.3): decides which commit the frozen text is built from. Foreground sessions ask;
 * background and print sessions load the recorded commit and leave the question for the next foreground session.
 */
export async function startCheck(
	store: MemoryStore,
	ctx: ExtensionContext,
	validate: FileValidator,
): Promise<Accepted> {
	const result = await startCheckInner(store, ctx, validate);
	result.loadNothing = result.sha === undefined && (await store.head()) !== undefined;
	return result;
}

async function startCheckInner(store: MemoryStore, ctx: ExtensionContext, validate: FileValidator): Promise<Accepted> {
	const accepted: Accepted = { sha: undefined, skip: new Set(), notices: [] };
	const head = await store.head();
	if (head === undefined) return accepted;
	const record = store.readRecord();
	const recordKnown = record !== undefined && (await store.hasCommit(record.head));
	accepted.sha = recordKnown ? record.head : undefined;
	if (record === undefined || record.head !== head) {
		if (ctx.hasUI) {
			const summary = await movedSummary(store, record?.head, head);
			const yes = await ctx.ui.confirm(
				"memory: the store's history changed outside this program",
				`${summary}\n\nLoad these changes?`,
			);
			if (yes) {
				const adopted = await adoptHead(store, validate);
				accepted.sha = head;
				for (const path of adopted.skip) accepted.skip.add(path);
				accepted.notices.push(...adopted.notices);
			} else if (!recordKnown)
				accepted.notices.push("memory: the earlier state of the store is gone; no memory is loaded this session");
		} else {
			accepted.notices.push(
				"memory: the store's history changed outside this program; the next interactive session asks",
			);
		}
	}
	if (accepted.sha !== head) return accepted; // the working tree is judged against HEAD only when HEAD is accepted
	const dirty = await dirtyFiles(store, validate);
	if (dirty.skip.size === 0) return accepted;
	accepted.notices.push(...dirty.notices);
	if (ctx.hasUI && dirty.valid.length > 0) {
		const yes = await ctx.ui.confirm(
			"memory: changes in the store were not committed",
			`${dirty.valid.join("\n")}\n\nCommit and load them as your own edit?`,
		);
		if (yes) {
			const sha = await commitDirty(store, dirty.valid);
			if (sha) {
				accepted.sha = sha;
				for (const path of dirty.valid) dirty.skip.delete(path);
			}
		}
	} else if (dirty.valid.length > 0) {
		accepted.notices.push("memory: the store has uncommitted changes; the next interactive session asks");
	}
	for (const path of dirty.skip) accepted.skip.add(path);
	return accepted;
}

/**
 * Before a command writes: when the guard fails, a UI session is asked once; yes adopts the history and commits the touched
 * dirty files as the owner's edit. Returns a refusal text, or undefined when the command may go on.
 */
export async function reconcileForCommand(
	store: MemoryStore,
	ctx: ExtensionContext,
	touched: readonly string[],
	validate: FileValidator,
): Promise<string | undefined> {
	if (!store.isRepo()) return undefined;
	const problem = await store.guardProblem(touched);
	if (problem === undefined) return undefined;
	if (!ctx.hasUI)
		return "memory: the store was changed outside this program; run /memory in an interactive session to review it. Nothing was written.";
	const head = await store.head();
	const record = store.readRecord();
	if (head !== undefined && (record === undefined || record.head !== head)) {
		const summary = await movedSummary(store, record?.head, head);
		const yes = await ctx.ui.confirm(
			"memory: the store's history changed outside this program",
			`${summary}\n\nAccept these changes and go on?`,
		);
		if (!yes) return "memory: cancelled; nothing was written.";
		const adopted = await adoptHead(store, validate);
		if (adopted.skip.size > 0)
			return `${adopted.notices.join("\n")}\nmemory: the changes include invalid files; fix them first.`;
	}
	const dirty = (await porcelain(store)).filter((item) => touched.includes(item.path));
	if (dirty.length > 0) {
		const yes = await ctx.ui.confirm(
			"memory: uncommitted changes",
			`${dirty.map((item) => item.path).join("\n")}\n\nCommit them as your own edit and go on?`,
		);
		if (!yes) return "memory: cancelled; nothing was written.";
		for (const item of dirty) {
			const text = store.readFile(item.path);
			const problem2 = text === null ? undefined : validate(text);
			if (problem2 !== undefined) return `memory: ${item.path} is not valid: ${problem2}`;
		}
		await commitDirty(
			store,
			dirty.map((item) => item.path),
		);
	}
	return (await store.guardProblem(touched)) === undefined
		? undefined
		: "memory: the store is still not clean; nothing was written.";
}

export { parseMemory };
