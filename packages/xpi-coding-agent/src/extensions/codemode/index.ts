/**
 * The `codemode` tool as an extension. The CLI loads it as a built-in extension; SDK users
 * add `createCodemodeExtension()` to their extension factories.
 *
 * `codemode` is one of the default tools (`DEFAULT_TOOL_NAMES`), so it is active unless `--tools`, the
 * `defaultTools` setting or `setActiveTools()` leave it out. Nothing turns it on again: a session without it has
 * direct tools. `defaultActive: false` keeps it from activating on registration in a session whose tool selection
 * does not name it.
 */

import { toCodemodeIdentifier } from "xpi-codemode/declarations";
import type { ExtensionAPI, ExtensionContext, ExtensionFactory } from "../../core/extensions/types.ts";
import { CODEMODE_NAMESPACES_MESSAGE_TYPE, createAnnouncer, renderNamespacesEntry } from "./announce.ts";
import { registerTemplateCommand } from "./template-command.ts";
import { createTemplateSession } from "./template-session.ts";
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
		// A directory named `mcp__x` holds templates for a server that has tools (or is still connecting) in this session.
		const hasNamespace = (identifier: string): boolean =>
			pending.some((namespace) => toCodemodeIdentifier(namespace.name) === identifier) ||
			pi.getAllTools().some((tool) => tool.namespace && toCodemodeIdentifier(tool.namespace.name) === identifier);
		const templateSession = createTemplateSession(pi, hasNamespace);
		let lastContext: ExtensionContext | undefined;
		const warn = (ctx: ExtensionContext, diagnostics: readonly string[]): void => {
			if (diagnostics.length === 0) return;
			const text = `codemode templates:\n${diagnostics.map((line) => `- ${line}`).join("\n")}`;
			if (ctx.hasUI) ctx.ui.notify(text, "warning");
			else process.stderr.write(`${text}\n`);
		};
		const scanTemplates = (ctx: ExtensionContext): void => {
			lastContext = ctx;
			templateSession.scan(ctx);
			warn(ctx, templateSession.diagnostics());
		};
		// A directory `mcp__x/` is hidden while server x has no tools and is not connecting. It is reported once, and only
		// for a server that is not configured at all: one that was ever pending, connected or registered tools is not.
		// Not before the first request: the MCP extension loads after this one, so at `session_start` it has said nothing.
		const everSeen = new Set<string>();
		const warnedHidden = new Set<string>();
		let hiddenCheckArmed = false;
		const warnHidden = (): void => {
			for (const namespace of pending) everSeen.add(toCodemodeIdentifier(namespace.name));
			for (const name of connected) everSeen.add(name);
			for (const tool of pi.getAllTools())
				if (tool.namespace) everSeen.add(toCodemodeIdentifier(tool.namespace.name));
			if (!hiddenCheckArmed || !lastContext) return;
			const groups = templateSession
				.hiddenGroups()
				.filter((group) => !everSeen.has(group.namespace) && !warnedHidden.has(group.namespace));
			for (const group of groups) warnedHidden.add(group.namespace);
			warn(
				lastContext,
				groups.map(
					(group) =>
						`no tools for ${group.namespace} (server not configured); hidden templates: ${group.names.join(", ")}`,
				),
			);
		};
		pi.on("session_start", (_event, ctx) => {
			sessionId = ctx.sessionManager.getSessionId();
			announcer.load(ctx.sessionManager.getBranch());
			everSeen.clear();
			warnedHidden.clear();
			hiddenCheckArmed = false;
			scanTemplates(ctx);
		});
		pi.on("before_agent_start", (_event, ctx) => {
			lastContext = ctx;
			hiddenCheckArmed = true;
			warnHidden();
		});
		// A directory an extension registered later: scan again, the next request announces what is new.
		const stopDirs = pi.onCodemodeTemplateDirsChanged(() => {
			if (lastContext) templateSession.scan(lastContext);
		});
		registerTemplateCommand(pi, { session: templateSession, rescan: scanTemplates });
		pi.on("session_compact", () => announcer.repeat());
		pi.on("session_shutdown", () => {
			// Nothing may call the announcer after it is disposed: end the watch and its waiting timers first.
			checkPending?.cancel();
			checkPending = undefined;
			announcer.dispose();
			stopDirs();
		});
		pi.registerMessageRenderer(CODEMODE_NAMESPACES_MESSAGE_TYPE, renderNamespacesEntry);
		// Published before the pending list in the same turn, so the check sees it.
		pi.events.on(CODEMODE_CONNECTED_CHANNEL, (data) => {
			// The wait check works on codemode identifiers: a name such as `mcp__my.server` must match as `mcp__my_server`.
			connected = new Set((data as string[]).map(toCodemodeIdentifier));
			warnHidden();
		});
		pi.events.on(CODEMODE_PENDING_CHANNEL, (data) => {
			pending = data as PendingNamespace[];
			warnHidden();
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
				getInlineBudget: () => options.inlineBudget ?? readInlineBudget(pi),
				getSessionId: () => sessionId,
				getCoreTools: () => options.coreTools ?? readCoreTools(pi),
				getIndexBudget: () => options.indexBudget ?? readIndexBudget(pi),
				getDescribeBudget: () => options.describeBudget ?? readDescribeBudget(pi),
				getTemplates: () => templateSession.templates(),
				getAnnouncedTemplates: () => announcer.templateNames(),
				getKnownTemplates: () => announcer.knownTemplates(),
				recordTemplates: (names) => announcer.recordCounted(names),
				onTemplatesCovered: (names) => announcer.covered(names),
				onTemplatesChanged: (change) => announcer.notifyTemplates(change),
				getSkillLoader: () => templateSession.skillLoader(),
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
