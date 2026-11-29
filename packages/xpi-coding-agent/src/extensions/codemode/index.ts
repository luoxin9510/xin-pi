/**
 * The `codemode` tool as an extension. The CLI loads it as a built-in extension; SDK users
 * add `createCodemodeExtension()` to their extension factories.
 *
 * `codemode` is one of the default tools (`DEFAULT_TOOL_NAMES`), so it is active unless `--tools`, the
 * `defaultTools` setting or `setActiveTools()` leave it out; the MCP extension activates it again when MCP tools
 * are only reachable from scripts. `defaultActive: false` keeps it from activating on registration in a session
 * whose tool selection does not name it.
 */

import { toCodemodeIdentifier } from "xpi-codemode/declarations";
import type { ExtensionAPI, ExtensionFactory } from "../../core/extensions/types.ts";
import type { CodemodeMode } from "../../core/settings-manager.ts";
import { CODEMODE_NAMESPACES_MESSAGE_TYPE, createAnnouncer, renderNamespacesEntry } from "./announce.ts";
import {
	createCodemodeToolDefinition,
	DEFAULT_CODEMODE_CORE_TOOLS,
	type PendingCheck,
	type PendingNamespace,
} from "./tool.ts";

/** Event bus channel on which the MCP extension publishes servers that are configured but not connected. */
export const CODEMODE_PENDING_CHANNEL = "mcp:pending-namespaces";
export const CODEMODE_CONNECTED_CHANNEL = "mcp:connected-namespaces";

export interface CodemodeExtensionOptions {
	/** Overrides the `codemode.mode` setting. */
	mode?: CodemodeMode;
	/** Overrides the `codemode.inlineBudget` setting. */
	inlineBudget?: number;
	/** Overrides the `codemode.coreTools` setting. */
	coreTools?: readonly string[];
	/** Overrides the `codemode.indexBudget` setting. */
	indexBudget?: number;
	/** Overrides the `codemode.describeBudget` setting. */
	describeBudget?: number;
	/** Expose the model catalog and classifiers to scripts as `models`. Default: `true`. */
	models?: boolean;
}

/**
 * A subagent child started with `XPI_SUBAGENT_CHILD_CODEMODE=on` (the parent chose direct tools for it) reads that
 * value before its own settings, including an explicit `mode: "only"` in its project settings.
 */
function readMode(pi: ExtensionAPI): CodemodeMode {
	if (process.env.XPI_SUBAGENT_CHILD_CODEMODE === "on") return "on";
	return pi.getSettings().codemode?.mode === "on" ? "on" : "only";
}

function readCoreTools(pi: ExtensionAPI): readonly string[] {
	const names = pi.getSettings().codemode?.coreTools;
	return Array.isArray(names) ? names : DEFAULT_CODEMODE_CORE_TOOLS;
}

function readIndexBudget(pi: ExtensionAPI): number | undefined {
	const budget = pi.getSettings().codemode?.indexBudget;
	return typeof budget === "number" && Number.isFinite(budget) && budget >= 0 ? budget : undefined;
}

function readDescribeBudget(pi: ExtensionAPI): number | undefined {
	const budget = pi.getSettings().codemode?.describeBudget;
	return typeof budget === "number" && Number.isFinite(budget) && budget >= 0 ? budget : undefined;
}

function readInlineBudget(pi: ExtensionAPI): number | undefined {
	const budget = pi.getSettings().codemode?.inlineBudget;
	return typeof budget === "number" && Number.isFinite(budget) && budget >= 0 ? budget : undefined;
}

export function createCodemodeExtension(options: CodemodeExtensionOptions = {}): ExtensionFactory {
	return (pi) => {
		// Add-ons describe themselves per session (`describe(sessionId)`); the loadout has no session id, so it is kept here.
		let sessionId: string | undefined;
		const announcer = createAnnouncer(pi);
		let pending: readonly PendingNamespace[] = [];
		let connected: ReadonlySet<string> = new Set();
		let checkPending: PendingCheck | undefined;
		pi.on("session_start", (_event, ctx) => {
			sessionId = ctx.sessionManager.getSessionId();
			announcer.load(ctx.sessionManager.getBranch());
		});
		pi.on("session_compact", () => announcer.repeat());
		pi.on("session_shutdown", () => {
			// Nothing may call the announcer after it is disposed: end the watch and its waiting timers first.
			checkPending?.cancel();
			checkPending = undefined;
			announcer.dispose();
		});
		pi.registerMessageRenderer(CODEMODE_NAMESPACES_MESSAGE_TYPE, renderNamespacesEntry);
		// Published before the pending list in the same turn, so the check sees it.
		pi.events.on(CODEMODE_CONNECTED_CHANNEL, (data) => {
			// The wait check works on codemode identifiers: a name such as `mcp__my.server` must match as `mcp__my_server`.
			connected = new Set((data as string[]).map(toCodemodeIdentifier));
		});
		pi.events.on(CODEMODE_PENDING_CHANNEL, (data) => {
			pending = data as PendingNamespace[];
			checkPending?.(pending);
		});
		pi.registerTool({
			...createCodemodeToolDefinition({
				appendEntry: (customType, data) => pi.appendEntry(customType, data),
				models: options.models ?? true,
				getToolNamespace: (name) => pi.getAllTools().find((tool) => tool.name === name)?.namespace,
				isListed: (name) => pi.getAllTools().find((tool) => tool.name === name)?.listed !== false,
				getToolGuidelines: () =>
					new Map(pi.getAllTools().map((tool) => [tool.name, tool.promptGuidelines ?? []] as const)),
				getMode: () => options.mode ?? readMode(pi),
				getInlineBudget: () => options.inlineBudget ?? readInlineBudget(pi),
				getSessionId: () => sessionId,
				getCoreTools: () => options.coreTools ?? readCoreTools(pi),
				getIndexBudget: () => options.indexBudget ?? readIndexBudget(pi),
				getDescribeBudget: () => options.describeBudget ?? readDescribeBudget(pi),
				getPendingNamespaces: () => pending,
				isConnected: (name) => connected.has(name),
				watchPending: (check) => {
					checkPending = check;
				},
				getAnnounced: () => announcer.names(),
				onNamespacesChanged: (change) => announcer.notify(change),
			}),
			defaultActive: false,
		});
	};
}

export default createCodemodeExtension();
