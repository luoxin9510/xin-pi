// The bash check of the protect extension: the accesses `shell.ts` finds in a command, tested against the protect
// rules and the bash exemption list, and the text of the block. A text check against mistakes, not a security boundary.

import { isAbsolute, relative } from "node:path";
import { type ProtectLevel, type ProtectRules, protectLevel } from "./match.ts";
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
 * level, except that a `readOnly` path matching `exempt` may be written; a read is blocked at `secret` only.
 */
export function findProtectedAccess(
	rules: ProtectRules,
	exempt: readonly unknown[],
	command: string,
	cwd: string,
): BashCheck | undefined {
	const exemptRules: ProtectRules = { secret: [], readOnly: exempt };
	const hits: BashHit[] = [];
	const seen = new Set<string>();
	const test = (a: ShellAccess): void => {
		const level = protectLevel(rules, a.path, cwd);
		if (level === undefined) return;
		if (a.access === "read" && level !== "secret") return;
		if (a.access === "write" && level === "readOnly" && protectLevel(exemptRules, a.path, cwd) !== undefined) return;
		const key = `${a.access}\0${a.path}`;
		if (seen.has(key)) return;
		seen.add(key);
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
