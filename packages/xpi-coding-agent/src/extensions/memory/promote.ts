// `/memory promote <name>` (spec 03 section 9, decision 8): a memory that has proved itself becomes a rule in an
// instruction file the owner reviews and versions, and leaves the store. Owner-run only; the model cannot promote.

import { closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { getAgentDir } from "../../config.ts";
import type { ExtensionAPI, ExtensionCommandContext } from "../../core/extensions/types.ts";
import { INSTRUCTION_FILES } from "./audience.ts";
import { renderIndex, type Stored } from "./format.ts";
import { validateOwnerText } from "./gate.ts";
import { subjectOf } from "./git.ts";
import { announce } from "./inject.ts";
import { type ContextFile, coveredBy, refusalText } from "./instruction-files.ts";
import { neutralise, textProblem } from "./neutralise.ts";
import { gitToplevel, indexRel, memoryRel } from "./paths.ts";
import { afterWrite, gateEnv, type Runtime, say } from "./runtime.ts";
import { secretProblem } from "./secrets.ts";
import { reconcileForCommand } from "./startcheck.ts";

export const PROMOTE_HEADING = "## Rules from memory";

const HOW = /^\s*(?:\*\*)?How to apply:(?:\*\*)?\s*(.*)$/i;

/** One bullet from the description, then the body's How to apply line when there is one. */
export function draftRule(memory: Pick<Stored, "description" | "body">): string {
	const how = memory.body
		.split("\n")
		.map((line) => HOW.exec(line)?.[1]?.trim())
		.find((text) => text !== undefined && text !== "");
	return `- ${memory.description}${how ? `\n  How to apply: ${how}` : ""}`;
}

/** The text with `rule` added at the end of the `## Rules from memory` section (created at the end when absent). */
export function appendRule(content: string, rule: string): string {
	const lines = content.split("\n");
	const at = lines.findIndex((line) => line.trim() === PROMOTE_HEADING);
	const bullet = rule.trimEnd();
	if (at === -1) {
		const base = content.trimEnd();
		return `${base === "" ? "" : `${base}\n\n`}${PROMOTE_HEADING}\n\n${bullet}\n`;
	}
	let end = lines.length;
	for (let i = at + 1; i < lines.length; i++) {
		if (/^#{1,2}\s/.test(lines[i] ?? "")) {
			end = i;
			break;
		}
	}
	const before = lines.slice(0, end);
	while (before.length > at + 1 && (before[before.length - 1] ?? "").trim() === "") before.pop();
	const after = lines.slice(end);
	return `${[...before, bullet, ...(after.length > 0 ? ["", ...after] : [""])].join("\n").replace(/\n*$/, "\n")}`;
}

function contextFilesOf(rt: Runtime, ctx: ExtensionCommandContext): ContextFile[] {
	try {
		return ctx.getSystemPromptOptions().contextFiles ?? rt.contextFiles ?? [];
	} catch {
		return rt.contextFiles ?? [];
	}
}

/** The directory a layer promotes into: the project root (project layer) or the agent directory (global layer). */
export const targetDir = (layer: Stored["layer"], cwd: string): string => (layer === "global" ? getAgentDir() : cwd);

/** True when `path` is a symbolic link (a link is never written through). */
export function isSymlink(path: string): boolean {
	try {
		return lstatSync(path).isSymbolicLink();
	} catch {
		return false;
	}
}

/**
 * The files a memory can be promoted into (decision 47): the instruction files that exist in the layer's directory, the
 * one the session loads first on top; `AGENTS.md` there when none exists. Symlinks are not offered.
 */
export function promoteTargets(layer: Stored["layer"], cwd: string): string[] {
	const dir = targetDir(layer, cwd);
	const found = INSTRUCTION_FILES.map((name) => join(dir, name)).filter(
		(path) => existsSync(path) && !isSymlink(path),
	);
	return found.length > 0 ? found : [join(dir, "AGENTS.md")];
}

/** The default target: the project root's instruction file (global memories: the agent directory's AGENTS.md). */
export const defaultTarget = (layer: Stored["layer"], cwd: string): string => promoteTargets(layer, cwd)[0] as string;

/** Writes `text` to `path` without following a symbolic link at `path` (one swapped in while the owner was editing). */
export function writeNoFollow(path: string, text: string): void {
	const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o644);
	try {
		writeSync(fd, text);
	} finally {
		closeSync(fd);
	}
}

export async function promoteMemory(
	pi: ExtensionAPI,
	rt: Runtime,
	ctx: ExtensionCommandContext,
	found: Stored,
): Promise<void> {
	if (!ctx.hasUI) return say(ctx, "promote is the owner's act: it needs an interactive session", "warning");
	const env = gateEnv(rt, ctx);
	const ref = `${found.layer}/${found.name}`;
	const root = (await gitToplevel(ctx.cwd)) ?? ctx.cwd;
	const choices = promoteTargets(found.layer, root);
	const first = choices[0] as string;
	const target =
		choices.length === 1 ? first : await ctx.ui.select(`memory promote ${ref}: add to which file?`, choices);
	if (target === undefined) return say(ctx, "cancelled");
	if (isSymlink(target)) return say(ctx, `${target} is a symbolic link: it is not changed`, "warning");
	const projectFile = found.layer === "project";
	if (projectFile && !ctx.isProjectTrusted())
		return say(ctx, "this folder is not trusted: a project instruction file is not changed", "warning");
	const rule = await ctx.ui.editor(`memory promote ${ref} -> ${basename(target)}`, draftRule(found));
	if (rule === undefined || rule.trim() === "") return say(ctx, "cancelled");
	const problem = textProblem("rule", rule) ?? secretProblem("rule", rule);
	if (problem) return say(ctx, `not promoted: ${problem}`, "warning");
	const existing = existsSync(target) ? readFileSync(target, "utf8") : "";
	const files: ContextFile[] = [
		{ path: target, content: existing },
		...contextFilesOf(rt, ctx).filter((f) => resolve(f.path) !== resolve(target)),
	];
	const overlap = coveredBy(rule, files, rt.settings.instructionOverlap ?? 0.85);
	if (overlap) {
		say(ctx, refusalText(overlap).replace(" Do not save it. If it needs changing, tell the owner.", ""), "warning");
		const drop = await ctx.ui.confirm(
			"memory promote",
			`${basename(overlap.file.path)} already says this. Remove ${ref} from the memory?`,
		);
		if (!drop) return say(ctx, "cancelled");
	}
	const file = memoryRel(found.layer, env.store.key, found.name);
	const index = indexRel(found.layer, env.store.key);
	const refused = await reconcileForCommand(env.store, ctx, [file, index], (text) =>
		validateOwnerText(rt.settings, text),
	);
	if (refused) return say(ctx, refused, "warning");
	if (!overlap) {
		mkdirSync(dirname(target), { recursive: true });
		try {
			writeNoFollow(target, appendRule(existing, rule));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ELOOP" || isSymlink(target))
				return say(ctx, `${target} is a symbolic link: it is not changed`, "warning");
			throw error;
		}
	}
	// Only after the rule is in the file: the memory leaves the store.
	const done = await env.store.transact([file, index], async () => {
		const contents = await env.store.readLayer(found.layer);
		if (!contents.memories.some((m) => m.name === found.name)) throw new Error(`${ref} no longer exists`);
		return {
			changes: [
				{ path: file, content: null },
				{ path: index, content: renderIndex(contents.memories.filter((m) => m.name !== found.name)) },
			],
			subject: subjectOf("promote", ref, found.description),
			trailers: {
				Origin: "owner",
				Session: env.sessionId,
				"Promoted-To": target,
				...(found.origin === "told" && found.evidence ? { Evidence: `"${found.evidence}"` } : {}),
			},
			result: undefined,
		};
	});
	afterWrite(rt, ctx, {
		op: "promote",
		layer: found.layer,
		name: found.name,
		commit: done.commit,
		origin: "owner",
		by: "owner",
	});
	announce(pi, [`- removed ${ref} (promoted to ${neutralise(basename(target))})`]);
	if (projectFile) say(ctx, `${target} is changed and not committed: review it and commit it with the repository`);
}
