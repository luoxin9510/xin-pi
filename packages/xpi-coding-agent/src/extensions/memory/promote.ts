// `/memory promote <name>` (spec 03 section 9, decision 8): a memory that has proved itself becomes a rule in an
// instruction file the owner reviews and versions, and leaves the store. Owner-run only; the model cannot promote.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { getAgentDir } from "../../config.ts";
import type { ExtensionAPI, ExtensionCommandContext } from "../../core/extensions/types.ts";
import { INSTRUCTION_FILES } from "./audience.ts";
import { renderIndex, type Stored } from "./format.ts";
import { validateOwnerText } from "./gate.ts";
import { subjectOf } from "./git.ts";
import { announce } from "./inject.ts";
import { type ContextFile, coveredBy, refusalText } from "./instruction-files.ts";
import { neutralise, textProblem } from "./neutralise.ts";
import { indexRel, memoryRel } from "./paths.ts";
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

/** The default target: the project root's instruction file (global memories: the agent directory's AGENTS.md). */
export function defaultTarget(layer: Stored["layer"], cwd: string): string {
	if (layer === "global") return join(getAgentDir(), "AGENTS.md");
	for (const name of INSTRUCTION_FILES) if (existsSync(join(cwd, name))) return join(cwd, name);
	return join(cwd, "AGENTS.md");
}

const insideAgentDir = (path: string): boolean => {
	const rel = relative(resolve(getAgentDir()), resolve(path));
	return rel !== "" && !rel.startsWith("..") && !rel.startsWith("/");
};

export async function promoteMemory(
	pi: ExtensionAPI,
	rt: Runtime,
	ctx: ExtensionCommandContext,
	found: Stored,
): Promise<void> {
	if (!ctx.hasUI) return say(ctx, "promote is the owner's act: it needs an interactive session", "warning");
	const env = gateEnv(rt, ctx);
	const ref = `${found.layer}/${found.name}`;
	const loaded = contextFilesOf(rt, ctx).map((f) => f.path);
	const first = defaultTarget(found.layer, ctx.cwd);
	const choices = [...new Set([first, ...loaded])];
	const target =
		choices.length === 1 ? first : await ctx.ui.select(`memory promote ${ref}: add to which file?`, choices);
	if (target === undefined) return say(ctx, "cancelled");
	const projectFile = !insideAgentDir(target);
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
		writeFileSync(target, appendRule(existing, rule));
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
