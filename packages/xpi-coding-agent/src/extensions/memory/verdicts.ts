// The two verdicts spec 04 adds to `save({ replaces })` and `remove` (section 5, decision 10): `flag` when the model doubts a
// memory and does not know the right value, `confirm` when it checked and the memory holds. Both are files-and-commits like
// every write; the owner's "still true" in `/memory review` shares the confirm code.

import { MAX_ANCHORS } from "./anchors.ts";
import { renderMemory, type Stored, setExtra } from "./format.ts";
import { type GateEnv, GateError, locateMemory, missingAnchors, refreshAnchors, todayLocal } from "./gate.ts";
import { subjectOf } from "./git.ts";
import { textProblem } from "./neutralise.ts";
import { memoryRel, pendingRel } from "./paths.ts";
import { defaultReview, reviewAfterFor } from "./review.ts";
import { secretProblem } from "./secrets.ts";

/** The longest `reason` of a flag (spec 04 section 1). */
export const FLAG_REASON_MAX = 120;
export const CONFIRM_HOW_MIN = 10;
export const CONFIRM_HOW_MAX = 200;

export const CONFIRM_TAINTED_TEXT =
	"held: this session read outside content; ask the owner to confirm in /memory review";

function oneLine(field: string, value: unknown, min: number, max: number): string {
	if (typeof value !== "string" || value.trim() === "" || /[\r\n]/.test(value))
		throw new GateError(`${field} must be one non-empty line`);
	const text = value.trim();
	if ([...text].length < min) throw new GateError(`${field} must be at least ${min} characters: say what you checked`);
	if ([...text].length > max) throw new GateError(`${field} must be at most ${max} characters`);
	const problem = textProblem(field, text) ?? secretProblem(field, text);
	if (problem) throw new GateError(problem);
	return text;
}

export interface VerdictOutcome {
	layer: Stored["layer"];
	name: string;
	commit: string;
	memory: Stored;
	/** The flag went to `pending/` and takes effect when the owner accepts it (a told memory, in a tainted session). */
	held?: boolean;
}

/** The `pending/` file kind of a held flag (the memory as it is, with the doubt in `suspect`). */
export const PENDING_FLAG = "flag";

/**
 * `suspect: <reason>` and a commit. No evidence (it removes nothing). In a session that read outside content the flag of a
 * `told` memory is held in `pending/` until the owner accepts it (decision 50): hostile content must not mark the owner's own
 * words as doubtful. Flagging an `observed` memory stays direct.
 */
export async function flagMemory(env: GateEnv, input: { name: string; reason: string }): Promise<VerdictOutcome> {
	const reason = oneLine("reason", input.reason, 1, FLAG_REASON_MAX);
	const target = await locateMemory(env, input.name);
	if (env.taint !== undefined && target.origin === "told") return holdFlag(env, target, reason);
	const file = memoryRel(target.layer, env.store.key, target.name);
	const done = await env.store.transact([file], async () => {
		const fresh = (await env.store.readLayer(target.layer)).memories.find((m) => m.name === target.name);
		if (!fresh) throw new GateError(`${target.layer}/${target.name} no longer exists`);
		const next: Stored = { ...fresh, suspect: reason, suspectFrom: env.taint === undefined ? "session" : "tainted" };
		return {
			changes: [{ path: file, content: renderMemory(next) }],
			subject: subjectOf("flag", `${target.layer}/${target.name}`, reason),
			trailers: { Origin: "model", Session: env.sessionId },
			result: next,
		};
	});
	return { layer: target.layer, name: target.name, commit: done.commit, memory: done.result };
}

async function holdFlag(env: GateEnv, target: Stored, reason: string): Promise<VerdictOutcome> {
	const rel = pendingRel(target.layer, env.store.key, target.name);
	const done = await env.store.transact([rel], async () => {
		// Never overwrite an item that waits for the owner.
		if (env.store.readFile(rel) !== null)
			throw new GateError(
				`pending/${target.layer}/${target.name} already waits for the owner's review: tell the owner instead`,
			);
		const held: Stored = { ...target, suspect: reason, suspectFrom: "tainted", extra: [...target.extra] };
		setExtra(held, "pending_kind", JSON.stringify(PENDING_FLAG));
		setExtra(held, "pending_since", todayLocal(env.now));
		setExtra(held, "pending_reason", JSON.stringify(`tainted: ${env.taint}`));
		setExtra(held, "pending_session", JSON.stringify(env.sessionId));
		return {
			changes: [{ path: rel, content: renderMemory(held) }],
			subject: subjectOf("hold", `${target.layer}/${target.name}`, `flag: ${reason}`),
			trailers: { Origin: "model", Session: env.sessionId },
			result: held,
		};
	});
	return { layer: target.layer, name: target.name, commit: done.commit, memory: done.result, held: true };
}

/** Sets `confirmed`, renews `review_after` and clears `suspect` in one commit. `how` is the model's check, absent for the owner. */
export async function applyConfirm(
	env: GateEnv,
	target: Stored,
	by: { origin: "model" | "owner"; how?: string },
): Promise<VerdictOutcome> {
	const file = memoryRel(target.layer, env.store.key, target.name);
	const done = await env.store.transact([file], async () => {
		const fresh = (await env.store.readLayer(target.layer)).memories.find((m) => m.name === target.name);
		if (!fresh) throw new GateError(`${target.layer}/${target.name} no longer exists`);
		const today = todayLocal(env.now);
		const next: Stored = { ...fresh, confirmed: today };
		delete next.suspect;
		delete next.suspectFrom;
		const reviewAfter = reviewAfterFor(next, today, env.settings.review ?? defaultReview());
		if (reviewAfter === undefined) delete next.reviewAfter;
		else next.reviewAfter = reviewAfter;
		// Confirming says the memory holds as written: what it names is looked at again, so a gone path stops being marked.
		// Only the owner's confirm or edit recomputes the anchors wholesale: the model's check must not clear a gone path.
		const before = fresh.anchors ?? [];
		const missing = by.origin === "model" && before.length > 0 ? await missingAnchors(env, next.layer, before) : [];
		await refreshAnchors(env, next);
		if (missing === undefined) {
			// Could not check them (no project root): leave the anchors exactly as they were.
			if (fresh.anchors !== undefined) next.anchors = fresh.anchors;
			else delete next.anchors;
		} else if (by.origin === "model" && before.length > 0) {
			const kept = before.filter((a) => missing.includes(a));
			const merged = [...kept, ...(next.anchors ?? []).filter((a) => !kept.includes(a))].slice(0, MAX_ANCHORS);
			if (merged.length > 0) next.anchors = merged;
		}
		return {
			changes: [{ path: file, content: renderMemory(next) }],
			subject: subjectOf("confirm", `${target.layer}/${target.name}`, by.how ?? "still true"),
			trailers: { Origin: by.origin, Session: env.sessionId, ...(by.how ? { How: by.how } : {}) },
			result: next,
		};
	});
	return { layer: target.layer, name: target.name, commit: done.commit, memory: done.result };
}

/** The model confirms a memory after checking it. Refused in a tainted session: hostile content must not extend what it planted. */
export async function confirmMemory(env: GateEnv, input: { name: string; how: string }): Promise<VerdictOutcome> {
	if (env.taint !== undefined) throw new GateError(CONFIRM_TAINTED_TEXT);
	const how = oneLine("how", input.how, CONFIRM_HOW_MIN, CONFIRM_HOW_MAX);
	const target = await locateMemory(env, input.name);
	return applyConfirm(env, target, { origin: "model", how });
}
