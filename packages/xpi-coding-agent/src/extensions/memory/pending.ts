// The `pending/` inbox (spec 02 section 16.4 and 16.5): `observed` memories from a session that read outside content wait
// for the owner. The files are read and written here with plain `fs`; protect hides the directory from the model.

import { extraText, parseMemory, renderMemory, type Stored } from "./format.ts";
import { type GateEnv, GateError, type SaveOutcome, saveMemory, validateOwnerText } from "./gate.ts";
import { subjectOf } from "./git.ts";
import { type Layer, pendingRel } from "./paths.ts";

export interface PendingItem {
	layer: Layer;
	memory: Stored;
	rel: string;
	since: string;
	reason: string;
	replaces?: string;
	old: boolean;
}

const OLD_DAYS = 90;

export function listPending(env: GateEnv): PendingItem[] {
	const now = (env.now ?? new Date()).getTime();
	const items: PendingItem[] = [];
	for (const layer of ["global", "project"] as const) {
		for (const memory of env.store.readPending(layer).memories) {
			const since = extraText(memory, "pending_since") ?? memory.created;
			const replaces = extraText(memory, "replaces");
			const age = (now - Date.parse(`${since}T00:00:00`)) / 86_400_000;
			items.push({
				layer,
				memory,
				rel: pendingRel(layer, env.store.key, memory.name),
				since,
				reason: extraText(memory, "pending_reason") ?? "",
				...(replaces !== undefined ? { replaces } : {}),
				old: age > OLD_DAYS,
			});
		}
	}
	return items.sort((a, b) => (a.since < b.since ? -1 : a.since > b.since ? 1 : 0));
}

export async function acceptPending(env: GateEnv, item: PendingItem): Promise<SaveOutcome> {
	const m = item.memory;
	return saveMemory(
		env,
		{
			name: m.name,
			description: m.description,
			body: m.body,
			type: m.type,
			origin: "observed",
			...(m.check !== undefined ? { check: m.check } : {}),
			layer: item.layer,
			// The owner accepted it, so it is the owner's own memory.
			audience: "owner",
			...(item.replaces !== undefined ? { replaces: item.replaces } : {}),
		},
		{
			skipTaint: true,
			origin: "owner",
			confirmedBy: "owner",
			op: "accept",
			deletePending: item.rel,
			confirmed: true,
		},
	);
}

export async function rejectPending(env: GateEnv, item: PendingItem, reason: string): Promise<string> {
	const done = await env.store.transact([item.rel], async () => ({
		changes: [{ path: item.rel, content: null }],
		subject: subjectOf("reject", `${item.layer}/${item.memory.name}`, reason || "rejected"),
		trailers: { Origin: "owner", Session: env.sessionId },
		result: undefined,
	}));
	return done.commit;
}

/** Saves the owner's edit of a pending item back to `pending/`. Returns the problem, or the commit. */
export async function editPending(
	env: GateEnv,
	item: PendingItem,
	text: string,
): Promise<{ problem: string } | { commit: string }> {
	const problem = validateOwnerText(env.settings, text, item.memory.name);
	if (problem) return { problem };
	const parsed = parseMemory(text);
	if ("error" in parsed) return { problem: parsed.error };
	const done = await env.store.transact([item.rel], async () => ({
		changes: [{ path: item.rel, content: renderMemory(parsed.memory) }],
		subject: subjectOf("edit", `pending/${item.layer}/${item.memory.name}`, parsed.memory.description),
		trailers: { Origin: "owner", Session: env.sessionId },
		result: undefined,
	}));
	return { commit: done.commit };
}

export { GateError };
