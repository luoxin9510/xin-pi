// The read hook (spec 04 section 8): a `tool_call` observer that counts a `read` of a memory file in `usage.json`. It never
// blocks, never changes the call, appends nothing to the session and costs one `realpath`. `grep`, `ls` and `bash cat` are not
// counted. It sees nested calls of a script too (`parentToolCallId` set).

import { basename, dirname, join } from "node:path";
import type { ExtensionAPI } from "../../core/extensions/types.ts";
import { resolveToCwd } from "../../core/tools/path-utils.ts";
import { realPathOf } from "../protect/match.ts";
import { type Layer, layerRel, NAME_RE } from "./paths.ts";
import type { Runtime } from "./runtime.ts";
import { noteRead } from "./usage.ts";

/** `layer/name` when `rawPath` is a memory file of a loaded layer of this store, else undefined. */
export function memoryRefOf(rt: Runtime, rawPath: string, cwd: string, trusted: boolean): string | undefined {
	const store = rt.store;
	if (!store) return undefined;
	const real = realPathOf(resolveToCwd(rawPath, cwd));
	const file = basename(real);
	if (!file.endsWith(".md")) return undefined;
	const name = file.slice(0, -3);
	if (!NAME_RE.test(name)) return undefined;
	const layers: Layer[] = store.key !== undefined && trusted ? ["global", "project"] : ["global"];
	for (const layer of layers) {
		if (dirname(real) === realPathOf(join(store.root, layerRel(layer, store.key)))) return `${layer}/${name}`;
	}
	return undefined;
}

export function registerUsageHook(pi: ExtensionAPI, rt: Runtime, now: () => Date = () => new Date()): void {
	pi.on("tool_call", (event, ctx) => {
		try {
			if (!rt.active || !rt.writable || !rt.store || event.toolName !== "read") return undefined;
			const path = (event.input as { path?: unknown }).path;
			if (typeof path !== "string") return undefined;
			const ref = memoryRefOf(rt, path, ctx.cwd, ctx.isProjectTrusted());
			if (ref === undefined) return undefined;
			const first = !rt.readThisSession.has(ref);
			rt.readThisSession.add(ref);
			noteRead(rt.store.root, ref, first, now());
		} catch {}
		return undefined;
	});
}
