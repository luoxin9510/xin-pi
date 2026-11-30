// Outside content (spec 02 section 16, decisions 6, 26, 30): a session that called a web tool, any MCP tool, or a tool
// annotated `openWorldHint` is tainted from that call on. The mark is a custom entry on the branch, so resume, fork and
// `/tree` see it where it belongs. Nothing here blocks a call.

import type { ExtensionAPI } from "../../core/extensions/types.ts";
import type { SessionEntry } from "../../core/session-manager.ts";

export const TAINT_ENTRY = "memory-taint";
const WEB_TOOLS = new Set(["web_search", "web_fetch", "web_read", "web_check"]);

/** The taint source a call of `toolName` causes, or undefined. */
export function taintSource(toolName: string, openWorld: boolean): string | undefined {
	if (WEB_TOOLS.has(toolName)) return toolName;
	if (toolName.startsWith("mcp__")) return toolName;
	if (openWorld) return `open-world:${toolName}`;
	return undefined;
}

/** The source of the first `memory-taint` entry on the branch, or undefined for a clean session. */
export function taintedBy(branch: readonly SessionEntry[]): string | undefined {
	for (const entry of branch) {
		if (entry.type === "custom" && entry.customType === TAINT_ENTRY) {
			const source = (entry.data as { source?: unknown } | undefined)?.source;
			return typeof source === "string" ? source : "outside content";
		}
	}
	return undefined;
}

export function registerTaint(pi: ExtensionAPI, active: () => boolean): void {
	pi.on("tool_call", (event, ctx) => {
		if (!active()) return undefined;
		const openWorld =
			pi.getAllTools().find((tool) => tool.name === event.toolName)?.annotations?.openWorldHint === true;
		const source = taintSource(event.toolName, openWorld);
		if (source === undefined) return undefined;
		try {
			if (taintedBy(ctx.sessionManager.getBranch()) === undefined) {
				pi.appendEntry(TAINT_ENTRY, { source, at: new Date().toISOString() });
			}
		} catch {}
		return undefined;
	});
}
