// The bash check of the protect extension: the accesses `shell.ts` finds in a command, tested against the protect
// rules and the bash exemption list, and the text of the block. A text check against mistakes, not a security boundary.

import { isAbsolute, relative } from "node:path";
import { dirLevelOf, levelMatcher, type ProtectLevel, type ProtectRules } from "./match.ts";
import { parseShellAccess, type ShellAccess } from "./shell.ts";

export interface BashHit {
	access: "write" | "read";
	level: ProtectLevel;
	/** The path in the form to show: relative to the project when inside it. */
	path: string;
	/** The simple command that matched. */
	command: string;
}

export interface BashCheck {
	first: BashHit;
	/** Further protected paths in the same command. */
	more: number;
}

const COMMAND_SHOWN = 80;

function display(path: string, cwd: string): string {
	if (!isAbsolute(path)) return path;
	const rel = relative(cwd, path);
	return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel) ? rel : path;
}

/**
 * The first protected access of `command` and how many more there are, or undefined. A write is blocked at either
 * level, except that a `readOnly` path matching `exempt` may be written (not one inside `readOnlyDirs`); a read is blocked at `secret` only.
 */
export function findProtectedAccess(
	rules: ProtectRules,
	exempt: readonly unknown[],
	command: string,
	cwd: string,
): BashCheck | undefined {
	// The matchers are built once per check; one command can name many paths.
	const levelOf = levelMatcher(rules);
	const dirLevel = dirLevelOf(rules);
	const exemptLevelOf = levelMatcher({ secret: [], readOnly: exempt });
	const hits: BashHit[] = [];
	const seen = new Set<string>();
	const test = (a: ShellAccess): void => {
		const key = `${a.access}\0${a.path}\0${a.dirsOnly ? 1 : 0}`;
		if (seen.has(key)) return;
		seen.add(key);
		// Values naming the repository itself skip the read-only patterns (`.git/` must not block `git --git-dir=.git
		// commit`), but a secret pattern still applies: `GIT_INDEX_FILE=.env git add -A` overwrites `.env`.
		const pat = levelOf(a.path, cwd);
		const byPattern = a.dirsOnly ? (pat === "secret" ? "secret" : undefined) : pat;
		const byDir = dirLevel(a.path, cwd);
		// A registered directory is never passed through the exemption list.
		const level = byPattern === "secret" || byDir === "secret" ? "secret" : (byDir ?? byPattern);
		if (level === undefined) return;
		if (a.access === "read" && level !== "secret") return;
		if (
			a.access === "write" &&
			level === "readOnly" &&
			byDir === undefined &&
			exemptLevelOf(a.path, cwd) !== undefined
		)
			return;
		hits.push({ access: a.access, level, path: display(a.path, cwd), command: a.command });
	};
	for (const a of parseShellAccess(command, { cwd })) test(a);
	const first = hits[0];
	return first === undefined ? undefined : { first, more: hits.length - 1 };
}

function shown(command: string): string {
	const one = command.replace(/\s+/g, " ");
	return one.length > COMMAND_SHOWN ? `${one.slice(0, COMMAND_SHOWN)}…` : one;
}

/** The reason the model sees when a bash command is blocked. */
export function reasonForCommand(check: BashCheck): string {
	const { access, level, path, command } = check.first;
	const head = `\`${shown(command)}\` ${access === "read" ? "reads" : "writes"} \`${path}\`, which is protected`;
	const more = check.more > 0 ? ` (and ${check.more} more protected path${check.more === 1 ? "" : "s"})` : "";
	if (level === "secret") {
		const verb = access === "read" ? "read" : "read or write";
		return `${head} (secret): bash cannot ${verb} it. If it is needed, ask the user.${more}`;
	}
	return `${head} (read-only): bash cannot write it. If a change is needed, ask the user.${more}`;
}
