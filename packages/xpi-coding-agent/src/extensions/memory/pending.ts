// The `pending/` inbox (spec 02 section 16.4 and 16.5): `observed` memories from a session that read outside content wait
// for the owner. The files are read and written here with plain `fs`; protect hides the directory from the model.

import { extraText, parseMemory, renderIndex, renderMemory, type Stored } from "./format.ts";
import { type GateEnv, GateError, type SaveOutcome, saveMemory, validateOwnerText } from "./gate.ts";
import { subjectOf } from "./git.ts";
import { neutralise } from "./neutralise.ts";
import { indexRel, type Layer, memoryRel, pendingRel } from "./paths.ts";

export interface PendingItem {
	layer: Layer;
	memory: Stored;
	rel: string;
	since: string;
	reason: string;
	replaces?: string;
	/** A held flag (decision 50): accepting it marks the live memory `suspect` with this reason. */
	flag?: string;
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
			const flag = extraText(memory, "pending_kind") === "flag" ? memory.suspect : undefined;
			const age = (now - Date.parse(`${since}T00:00:00`)) / 86_400_000;
			items.push({
				layer,
				memory,
				rel: pendingRel(layer, env.store.key, memory.name),
				since,
				reason: extraText(memory, "pending_reason") ?? "",
				...(replaces !== undefined ? { replaces } : {}),
				...(flag !== undefined ? { flag } : {}),
				old: age > OLD_DAYS,
			});
		}
	}
	return items.sort((a, b) => (a.since < b.since ? -1 : a.since > b.since ? 1 : 0));
}

/** The owner accepts a held flag: the live memory is marked `suspect`, the pending file goes (one commit). */
async function acceptFlag(env: GateEnv, item: PendingItem, reason: string, owned: boolean): Promise<SaveOutcome> {
	const { name } = item.memory;
	const file = memoryRel(item.layer, env.store.key, name);
	const index = indexRel(item.layer, env.store.key);
	const done = await env.store.transact([file, index, item.rel], async () => {
		const live = (await env.store.readLayer(item.layer)).memories;
		const fresh = live.find((m) => m.name === name);
		if (!fresh) throw new GateError(`${item.layer}/${name} no longer exists: reject the held flag`);
		// A held flag came from a tainted session; only a reason the owner wrote is the owner's (decision 53).
		const next: Stored = { ...fresh, suspect: reason, suspectFrom: owned ? "owner" : "tainted" };
		return {
			changes: [
				{ path: file, content: renderMemory(next) },
				{ path: index, content: renderIndex(live.map((m) => (m.name === name ? next : m))) },
				{ path: item.rel, content: null },
			],
			subject: subjectOf("accept", `${item.layer}/${name}`, `flag: ${reason}`),
			trailers: { Origin: "owner", Session: env.sessionId, "Confirmed-By": "owner" },
			result: next,
		};
	});
	return {
		pending: false,
		layer: item.layer,
		name,
		saved: `${item.layer}/${name}`,
		commit: done.commit,
		notes: [],
		memory: done.result,
		op: "update",
	};
}

const OWNER_REASON_MAX = 120;

/** The owner's own words for a suspect reason: neutralised, one line, at most 120 characters (code points). */
export function ownerReason(text: string): string {
	const line = neutralise(text).replace(/\s+/g, " ").trim();
	return Array.from(line).slice(0, OWNER_REASON_MAX).join("").trim();
}

/**
 * Accepts a pending item. For a held flag, `editedReason` is the owner's own reason (the "edit reason" choice in
 * `/memory review`): it is stored with `suspect_from: owner`, so the frozen index may show it.
 */
export async function acceptPending(env: GateEnv, item: PendingItem, editedReason?: string): Promise<SaveOutcome> {
	if (item.flag !== undefined) {
		const own = editedReason === undefined ? "" : ownerReason(editedReason);
		if (editedReason !== undefined && own === "") throw new GateError("the reason is empty");
		return acceptFlag(env, item, editedReason === undefined ? item.flag : own, editedReason !== undefined);
	}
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
