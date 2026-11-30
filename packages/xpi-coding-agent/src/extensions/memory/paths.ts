// Paths of the memory store (spec 02 section 2): the store root, the layers, the project key and the name rule. Every
// path the extension reads or writes is built here from a layer and a validated name, never from model text.

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { devNull } from "node:os";
import { basename, dirname, join, sep } from "node:path";

export type Layer = "global" | "project";

export const NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const RESERVED = new Set([
	"memory",
	"con",
	"prn",
	"aux",
	"nul",
	...Array.from({ length: 9 }, (_, i) => `com${i + 1}`),
	...Array.from({ length: 9 }, (_, i) => `lpt${i + 1}`),
]);

/** The reason a memory name is refused, or undefined when it is fine. */
export function nameProblem(name: string): string | undefined {
	if (!NAME_RE.test(name))
		return `name is not valid: use 1 to 64 characters of a-z, 0-9 and "-", starting with a letter or digit`;
	if (RESERVED.has(name)) return `name "${name}" is reserved: choose another`;
	return undefined;
}

/** `<agentDir>/memory`. No setting and no environment variable of its own moves it (decision 3). */
export const storeRoot = (agentDir: string): string => join(agentDir, "memory");
/** `<agentDir>/memory-state`: outside the store, so its git history cannot move the HEAD record. */
export const stateDir = (agentDir: string): string => join(agentDir, "memory-state");
export const headRecordPath = (agentDir: string): string => join(stateDir(agentDir), "head");

/** The environment of every git call the extension makes: no variable of the session's repository reaches the store. */
export function scrubbedGitEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	const copy: NodeJS.ProcessEnv = { ...env };
	for (const name of [
		"GIT_DIR",
		"GIT_WORK_TREE",
		"GIT_INDEX_FILE",
		"GIT_COMMON_DIR",
		"GIT_OBJECT_DIRECTORY",
		"GIT_ALTERNATE_OBJECT_DIRECTORIES",
		"GIT_NAMESPACE",
		"GIT_PREFIX",
		"GIT_AUTHOR_NAME",
		"GIT_AUTHOR_EMAIL",
		"GIT_AUTHOR_DATE",
		"GIT_COMMITTER_NAME",
		"GIT_COMMITTER_EMAIL",
		"GIT_COMMITTER_DATE",
		"GIT_CONFIG_COUNT",
		"GIT_CONFIG_PARAMETERS",
		"GIT_EDITOR",
		"GIT_SEQUENCE_EDITOR",
	])
		delete copy[name];
	copy.GIT_CONFIG_NOSYSTEM = "1";
	copy.GIT_CONFIG_GLOBAL = devNull;
	copy.GIT_TERMINAL_PROMPT = "0";
	return copy;
}

function gitOut(cwd: string, args: string[]): Promise<string | undefined> {
	return new Promise((resolve) => {
		execFile("git", args, { cwd, env: scrubbedGitEnv(), timeout: 15_000 }, (error, stdout) => {
			resolve(error ? undefined : stdout.toString().trim());
		});
	});
}

/** `<sanitised basename>-<first 8 hex of sha256(realpath)>` of a main checkout root. */
export function keyOfRoot(root: string): string {
	let real = root;
	try {
		real = realpathSync(root);
	} catch {}
	const base =
		basename(real)
			.replace(/[^A-Za-z0-9._-]+/g, "-")
			.replace(/^[.-]+/, "")
			.slice(0, 48) || "project";
	return `${base}-${createHash("sha256").update(real).digest("hex").slice(0, 8)}`;
}

/** The main checkout's root: worktrees share it. Undefined outside a git repository. */
export async function projectRoot(cwd: string): Promise<string | undefined> {
	const common = await gitOut(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
	if (!common) return undefined;
	return basename(common) === ".git" ? dirname(common) : common;
}

/** The top directory of the working tree that holds `cwd` (the current worktree, not the main checkout), if any. */
export async function gitToplevel(cwd: string): Promise<string | undefined> {
	const top = await gitOut(cwd, ["rev-parse", "--show-toplevel"]);
	return top ? top : undefined;
}

/** The project key of `cwd`, or undefined outside a git repository (only the global layer exists then). */
export async function projectKey(cwd: string): Promise<string | undefined> {
	const root = await projectRoot(cwd);
	return root === undefined ? undefined : keyOfRoot(root);
}

/** Directory of a layer, relative to the store root. */
export function layerRel(layer: Layer, key: string | undefined): string {
	if (layer === "global") return "global";
	if (key === undefined) throw new Error("not in a git repository");
	return `projects/${key}`;
}

export const memoryRel = (layer: Layer, key: string | undefined, name: string): string =>
	`${layerRel(layer, key)}/${name}.md`;
export const indexRel = (layer: Layer, key: string | undefined): string => `${layerRel(layer, key)}/MEMORY.md`;
export const pendingRel = (layer: Layer, key: string | undefined, name: string): string =>
	`pending/${layerRel(layer, key)}/${name}.md`;

/** Refuses a symlinked directory or file below the store root, or a path that leaves it. */
export function assertSafePath(root: string, rel: string): void {
	let realRoot: string;
	try {
		realRoot = realpathSync(root);
	} catch {
		return; // no store yet: nothing can be a symlink
	}
	let current = root;
	for (const part of rel.split("/")) {
		current = join(current, part);
		let stat: ReturnType<typeof lstatSync>;
		try {
			stat = lstatSync(current);
		} catch {
			return; // does not exist (yet)
		}
		if (stat.isSymbolicLink()) throw new Error(`memory: ${rel} goes through a symbolic link; refused`);
		const real = realpathSync(current);
		if (real !== realRoot && !real.startsWith(realRoot + sep)) throw new Error(`memory: ${rel} is outside the store`);
		if (!stat.isFile() && !stat.isDirectory()) throw new Error(`memory: ${rel} is not a regular file`);
	}
}
