// protect extension entry: blocks file tools from reading secrets and from writing protected paths. Patterns are
// gitignore patterns from the `protect` settings, after the defaults below. A backstop against mistakes, not a sandbox.
// `bash` commands are read for the usual ways to write a file (and, for secrets, to read one) before they run
// (`shell.ts`, `bash-check.ts`); `powershell` and codemode `exec` are not parsed. `/protect off` and `/protect on`
// switch it for this session.

import { getAgentDir } from "../../config.ts";
import type { ExtensionAPI, ExtensionContext } from "../../core/extensions/types.ts";
import { SETTINGS_DEFAULTS } from "../../core/settings-defaults.ts";
import { findProtectedAccess, reasonForCommand } from "./bash-check.ts";
import {
	memoryStoreDirs,
	registeredProtectedDirs,
	registeredSessionDirs,
	registerProtectedDirs,
	sessionsDirOf,
	setProtectEnforcing,
} from "./dirs.ts";
import { dirLevelOf, type ProtectLevel, type ProtectRules, protectLevel, validEntries } from "./match.ts";

const SCHEME = /^@?[a-z][a-z0-9+.-]*:\/\//i;

const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** The effective lists: defaults, then the user's entries, then the project's (the settings layers arrive concatenated). */
function readRules(pi: ExtensionAPI): ProtectRules {
	const settings = pi.getSettings().protect;
	return {
		secret: [...SETTINGS_DEFAULTS.protect.secret, ...list(settings?.secret)],
		readOnly: [...SETTINGS_DEFAULTS.protect.readOnly, ...list(settings?.readOnly)],
		...mergedDirs(),
	};
}

/**
 * The memory store's directories (from `getAgentDir()`, read on each call: the agent directory can move with
 * `--agent-dir`) plus what built-in extensions registered. Protect adds the store itself, not `builtin:memory`, so the
 * store is guarded in subagent children and when memory is off.
 */
function mergedDirs(): { readOnlyDirs: string[]; secretDirs: string[] } {
	const store = memoryStoreDirs(getAgentDir());
	const registered = registeredProtectedDirs();
	return {
		readOnlyDirs: [...new Set([...store.readOnlyDirs, ...registered.readOnlyDirs])],
		secretDirs: [...new Set([...store.secretDirs, ...registered.secretDirs])],
	};
}

/** The rules the bash check uses when `protect.bash` is false: the registered directories only. */
function directoryRules(rules: ProtectRules): ProtectRules {
	return { secret: [], readOnly: [], readOnlyDirs: rules.readOnlyDirs, secretDirs: rules.secretDirs };
}

/** The memory store's own reason text for a path inside its directories, or undefined for any other path. */
function memoryReason(path: string, cwd: string): string | undefined {
	const sessions = [sessionsDirOf(getAgentDir()), ...registeredSessionDirs()];
	if (dirLevelOf({ secret: [], readOnly: [], readOnlyDirs: sessions })(path, cwd) === "readOnly")
		return `\`${path}\` is the session history (read-only): it records what the owner typed and cannot be changed by a tool.`;
	const dirs = memoryStoreDirs(getAgentDir());
	const level = dirLevelOf({ secret: [], readOnly: [], readOnlyDirs: dirs.readOnlyDirs, secretDirs: dirs.secretDirs })(
		path,
		cwd,
	);
	if (level === "secret")
		return `\`${path}\` holds memory waiting for the owner's review (or archived): ask the owner to use /memory review.`;
	if (level === "readOnly")
		return `\`${path}\` is the memory store (read-only): use the \`memory\` functions (\`tools.memory__save\`, \`tools.memory__remove\`) or ask the user to run \`/memory edit\`.`;
	return undefined;
}

function reasonFor(path: string, level: ProtectLevel, cwd: string): string {
	const memory = memoryReason(path, cwd);
	if (memory !== undefined) return memory;
	return level === "secret"
		? `\`${path}\` is protected (secret): it cannot be read or written. If it is needed, ask the user.`
		: `\`${path}\` is protected (read-only): it cannot be written. If a change is needed, ask the user.`;
}

/** The `/protect` lines for the memory store and for other registered directories. */
function dirLines(rules: ProtectRules): string[] {
	const memory = memoryStoreDirs(getAgentDir());
	const only = (dirs: readonly string[] | undefined, skip: readonly string[]) =>
		(dirs ?? []).filter((dir) => !skip.includes(dir));
	const lines: string[] = [];
	const store = memory.readOnlyDirs[0];
	lines.push(`session history (no write, bash included): ${sessionsDirOf(getAgentDir())}`);
	if (store !== undefined)
		lines.push(
			`memory store (no write, no bash write, git writes included): ${store}, ${memory.readOnlyDirs[1] ?? ""}`.replace(
				/, $/,
				"",
			),
		);
	if (memory.secretDirs.length > 0)
		lines.push(`memory inbox and archive (secret: no read, no write): ${memory.secretDirs.join(", ")}`);
	const custom = registeredSessionDirs();
	if (custom.length > 0)
		lines.push(`session history, custom directory (no write, bash included): ${custom.join(", ")}`);
	const readOnly = only(rules.readOnlyDirs, [...memory.readOnlyDirs, ...custom]);
	if (readOnly.length > 0) lines.push(`registered directories (no write, bash included): ${readOnly.join(", ")}`);
	const secret = only(rules.secretDirs, memory.secretDirs);
	if (secret.length > 0) lines.push(`registered directories (secret: no read, no write): ${secret.join(", ")}`);
	return lines;
}

export default function protect(pi: ExtensionAPI) {
	// In memory, for this session only: a new or resumed session starts on.
	let enabled = true;
	let warnedBadEntries = false;

	function say(ctx: ExtensionContext, message: string, level: "info" | "warning" = "info"): void {
		const text = `protect: ${message}`;
		if (ctx.hasUI) ctx.ui.notify(text, level);
		else if (level === "info") console.log(text);
		else console.error(text);
	}

	const exemptList = (): unknown[] => [
		...SETTINGS_DEFAULTS.protect.bashExempt,
		...list(pi.getSettings().protect?.bashExempt),
	];

	/** Once per session: entries that are not strings, or a list that is not an array, in any of the three lists. */
	function warnBadEntries(ctx: ExtensionContext, rules: ProtectRules, exempt: readonly unknown[]): void {
		if (warnedBadEntries) return;
		const lists = pi.getSettings().protect;
		const notLists = [lists?.secret, lists?.readOnly, lists?.bashExempt].filter(
			(value) => value !== undefined && !Array.isArray(value),
		).length;
		const skipped =
			validEntries(rules.secret).skipped +
			validEntries(rules.readOnly).skipped +
			validEntries(exempt).skipped +
			notLists;
		if (skipped === 0) return;
		warnedBadEntries = true;
		say(
			ctx,
			`${skipped} entr${skipped === 1 ? "y" : "ies"} in the protect settings are not strings (or a list is not an array) and are skipped`,
			"warning",
		);
	}

	// A session directory outside the default one (the `sessionDir` setting, `--session-dir`) holds the same transcript
	// and is guarded here, so it holds in subagent children where the memory extension returns early.
	let withdrawSessionDir: (() => void) | undefined;
	pi.on("session_start", (_event, ctx) => {
		withdrawSessionDir?.();
		withdrawSessionDir = undefined;
		const sessionDir = ctx?.sessionManager?.getSessionDir?.();
		if (typeof sessionDir === "string" && sessionDir !== "") {
			const insideDefault =
				dirLevelOf({ secret: [], readOnly: [], readOnlyDirs: [sessionsDirOf(getAgentDir())] })(
					sessionDir,
					ctx.cwd,
				) === "readOnly";
			if (!insideDefault) withdrawSessionDir = registerProtectedDirs({ sessionDirs: [sessionDir] });
		}
		enabled = true;
		setProtectEnforcing(true);
		warnedBadEntries = false;
	});

	pi.on("session_shutdown", () => {
		withdrawSessionDir?.();
		withdrawSessionDir = undefined;
		setProtectEnforcing(false);
	});

	pi.on("tool_call", (event, ctx) => {
		if (!enabled) return undefined;
		// Keyed by tool name: `bash` has the `exec` effect, like `powershell`, which is not checked. A codemode script's
		// nested `tools.bash(...)` arrives here too, with the command it really runs.
		if (event.toolName === "bash") {
			const command = (event.input as Record<string, unknown>).command;
			if (typeof command !== "string") return undefined;
			const patternsOff = pi.getSettings().protect?.bash === false;
			const full = readRules(pi);
			// `protect.bash: false` skips the pattern rules and the exemption list; registered directories still apply.
			const rules = patternsOff ? directoryRules(full) : full;
			const exempt = patternsOff ? [] : exemptList();
			if (!patternsOff) warnBadEntries(ctx, rules, exempt);
			if (patternsOff && (rules.readOnlyDirs?.length ?? 0) + (rules.secretDirs?.length ?? 0) === 0) return undefined;
			const hit = findProtectedAccess(rules, exempt, command, ctx.cwd);
			if (hit === undefined) return undefined;
			if (ctx.hasUI) {
				const { access, path, level } = hit.first;
				ctx.ui.notify(
					`protect: blocked bash ${access} of ${path} (${level === "secret" ? "secret" : "read-only"})`,
					"warning",
				);
			}
			return { block: true, reason: memoryReason(hit.first.path, ctx.cwd) ?? reasonForCommand(hit) };
		}
		if (event.effect !== "read" && event.effect !== "write") return undefined;
		const path = (event.input as Record<string, unknown>).path;
		if (typeof path !== "string" || path === "" || SCHEME.test(path)) return undefined;
		const rules = readRules(pi);
		warnBadEntries(ctx, rules, exemptList());
		const level = protectLevel(rules, path, ctx.cwd);
		if (level === undefined) return undefined;
		if (event.effect === "read" && level !== "secret") return undefined;
		if (ctx.hasUI)
			ctx.ui.notify(
				`protect: blocked ${event.effect} of ${path} (${level === "secret" ? "secret" : "read-only"})`,
				"warning",
			);
		return { block: true, reason: reasonFor(path, level, ctx.cwd) };
	});

	pi.registerCommand("protect", {
		description: "Show the protected paths, or turn the protection off or on for this session [off|on]",
		handler: async (args, ctx) => {
			const word = args.trim();
			if (word === "off" || word === "on") {
				enabled = word === "on";
				setProtectEnforcing(enabled);
				say(ctx, `${word} for this session`);
				return;
			}
			if (word !== "") return say(ctx, "usage: /protect [off|on]", "warning");
			const rules = readRules(pi);
			const show = (list: readonly unknown[]) => validEntries(list).entries.join(", ") || "(none)";
			say(
				ctx,
				[
					`${enabled ? "on" : "off"} for this session`,
					`secret (no read, no write): ${show(rules.secret)}`,
					`read-only (no write): ${show(rules.readOnly)}`,
					...dirLines(rules),
					pi.getSettings().protect?.bash === false
						? "bash commands: only the registered directories are checked (protect.bash is false)"
						: `bash commands: checked; read-only paths bash may write: ${show([...SETTINGS_DEFAULTS.protect.bashExempt, ...list(pi.getSettings().protect?.bashExempt)])}`,
				].join("\n"),
			);
		},
	});
}
