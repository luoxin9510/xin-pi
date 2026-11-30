// `audience` (spec 03 section 3, decision 29): a project memory says whether it is the owner's own or a rule for everyone
// who works on the repository. A rule for everyone belongs in the instruction file, so the save is refused with a pointer.

import { basename, dirname, resolve } from "node:path";
import { GateError } from "./errors.ts";
import type { SaveContext } from "./gate.ts";
import type { ContextFile } from "./instruction-files.ts";

/** The candidate order of the resource loader (`core/resource-loader.ts`). */
export const INSTRUCTION_FILES = ["AGENTS.override.md", "AGENTS.md", "CLAUDE.md"] as const;

/** The project's instruction file: the first candidate among the loaded files that lives at the project root, else AGENTS.md. */
export function instructionFileName(files: readonly ContextFile[] | undefined, root: string | undefined): string {
	if (files !== undefined && root !== undefined) {
		const here = resolve(root);
		for (const name of INSTRUCTION_FILES) {
			if (files.some((f) => basename(f.path) === name && resolve(dirname(f.path)) === here)) return name;
		}
	}
	return "AGENTS.md";
}

export const AUDIENCE_MISSING =
	'a project memory needs `audience`: "owner" (the owner\'s own preference or knowledge, true whoever else works on this repository) or "everyone" (a rule any contributor should follow)';

export function stageAudience(c: SaveContext): void {
	if (c.layer !== "project") return;
	const audience = c.input.audience;
	if (audience === undefined) throw new GateError(AUDIENCE_MISSING);
	if (audience !== "owner" && audience !== "everyone") throw new GateError(AUDIENCE_MISSING);
	if (audience === "owner") return;
	const file = instructionFileName(c.env.contextFiles, c.env.projectRoot);
	throw new GateError(
		`This is a rule for everyone who works on this repository, so it does not belong in the owner's memory. Propose it to the owner as a line for ${file}: "${c.input.description}". Do not save it.`,
	);
}
