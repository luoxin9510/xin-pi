// State shared by the extension's hooks, tools and commands for one session start.

import { basename } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "../../core/extensions/types.ts";
import { saidEntries } from "./evidence.ts";
import type { GateEnv } from "./gate.ts";
import { WRITE_ENTRY } from "./inject.ts";
import type { ContextFile } from "./instruction-files.ts";
import type { MemorySettings } from "./settings.ts";
import type { Accepted } from "./startcheck.ts";
import type { MemoryStore } from "./store.ts";
import { taintedBy } from "./taint.ts";

export interface WriteInfo {
	op: string;
	layer: string;
	name: string;
	commit: string;
	origin: string;
	by: "model" | "owner";
	/** For the interface line: the quote (told), the check (observed), the reason (remove). */
	quote?: string;
	check?: string;
	reason?: string;
}

export interface Runtime {
	pi: ExtensionAPI;
	/** The extension runs in this session. */
	active: boolean;
	/** Writes are possible: a persisted session (not `--no-session`). */
	writable: boolean;
	settings: MemorySettings;
	store: MemoryStore | undefined;
	accepted: Accepted | undefined;
	contextFiles: ContextFile[] | undefined;
	warnedOverride: boolean;
	/** The read-only notice (protect off or absent) was shown in this session. */
	warnedProtect: boolean;
	/** The corrupt `usage.json` notice was shown in this session. */
	warnedUsage: boolean;
	/** A `memory__save` succeeded (saved or held for review) since the run began; the claim notice looks at it. */
	savedThisRun: boolean;
	/** An assistant reply that finished normally said it will remember something since the run began. */
	claimedThisRun: boolean;
}

export function newRuntime(pi: ExtensionAPI, settings: MemorySettings): Runtime {
	return {
		pi,
		active: false,
		writable: false,
		settings,
		store: undefined,
		accepted: undefined,
		contextFiles: undefined,
		warnedOverride: false,
		warnedProtect: false,
		warnedUsage: false,
		savedThisRun: false,
		claimedThisRun: false,
	};
}

export function say(ctx: ExtensionContext, message: string, level: "info" | "warning" | "error" = "info"): void {
	const text = message.startsWith("memory:") ? message : `memory: ${message}`;
	if (ctx.hasUI) ctx.ui.notify(text, level);
	else if (level === "error") console.error(text);
	else console.log(text);
}

export function isPersisted(ctx: ExtensionContext): boolean {
	const manager = ctx.sessionManager as unknown as { isPersisted?: () => boolean };
	return typeof manager.isPersisted === "function"
		? manager.isPersisted()
		: ctx.sessionManager.getSessionFile() !== undefined;
}

export function gateEnv(rt: Runtime, ctx: ExtensionContext): GateEnv {
	const store = rt.store;
	if (!store) throw new Error("memory is not available in this session");
	const branch = ctx.sessionManager.getBranch();
	return {
		store,
		settings: rt.settings,
		sessionId: ctx.sessionManager.getSessionId(),
		trusted: ctx.isProjectTrusted(),
		said: saidEntries(branch),
		taint: taintedBy(branch),
		complete: (options) => ctx.complete(options),
		...(rt.contextFiles !== undefined ? { contextFiles: rt.contextFiles } : {}),
		projectRoot: ctx.cwd,
		...(store.key !== undefined ? { projectName: projectNameOf(store.key) } : {}),
	};
}

/** The readable part of a project key (`xin-pi-3fa91c2e` is `xin-pi`). */
export const projectNameOf = (key: string): string => key.replace(/-[0-9a-f]{8}$/, "");

const cut = (text: string, max: number): string => {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

/** The one line printed per write (decisions 14 and 28). */
export function writeLine(info: WriteInfo): string {
	const ref = `${info.layer}/${info.name}`;
	const sha = info.commit ? ` ${info.commit}` : "";
	switch (info.op) {
		case "remember":
		case "update": {
			const verb = info.op === "remember" ? "remembered" : "updated";
			const why =
				info.origin === "told" && info.quote !== undefined
					? ` from your words '${cut(info.quote, 80)}'`
					: info.check !== undefined
						? `, checked by: ${cut(info.check, 80)}`
						: "";
			return `memory: ${verb} ${ref} (${info.origin})${why}${sha}, /memory undo`;
		}
		case "remove":
			return `memory: removed ${ref}${info.reason ? ` (${cut(info.reason, 80)})` : ""}${sha}, /memory undo`;
		case "flag":
			return `memory: flagged ${ref}${info.reason ? ` (${cut(info.reason, 120)})` : ""}${sha}, /memory undo`;
		case "confirm":
			return `memory: confirmed ${ref}${info.reason ? ` (${cut(info.reason, 80)})` : ""}${sha}, /memory undo`;
		case "restore":
			return `memory: restored ${ref} from the archive${sha}`;
		case "hold":
			return `memory: held ${ref} for your review (${info.reason ?? "pending"})${sha}, /memory review`;
		default:
			return `memory: ${info.op} ${ref}${sha}`;
	}
}

/** Prints the line and records a `memory-write` entry (not in the model's context). */
export function afterWrite(rt: Runtime, ctx: ExtensionContext, info: WriteInfo): void {
	try {
		rt.pi.appendEntry(WRITE_ENTRY, {
			op: info.op,
			layer: info.layer,
			name: info.name,
			commit: info.commit,
			origin: info.origin,
			by: info.by,
		});
	} catch {}
	say(ctx, writeLine(info));
}

export const storeLabel = (store: MemoryStore): string => (basename(store.root) === "memory" ? store.root : store.root);
