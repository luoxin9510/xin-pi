// Marks and the staleness report (spec 04 sections 3, 7 and 10): which memories name a path that is gone, are past their
// review date, or are suspect. One pure function over what is already read; the session build freezes its result in the
// message, `/memory review` and the status line compute it live and never write.

import { type AnchorFailure, checkAnchors } from "./anchors.ts";
import type { Stored } from "./format.ts";
import { neutralise } from "./neutralise.ts";
import { dueDate, hasStateWords, isDue, periodOf, type ReviewSettings } from "./review.ts";
import { neverRead, type UsageFile } from "./usage.ts";

export const refOf = (memory: Pick<Stored, "layer" | "name">): string => `${memory.layer}/${memory.name}`;

export interface StaleReport {
	/** Memories with at least one anchor that does not exist. */
	failed: AnchorFailure[];
	/** Memories whose anchors all exist and that may be renewed by it (no state words, a review period). */
	renew: string[];
	/** Memories left unchecked because the budget ran out. */
	notChecked: string[];
	suspect: Stored[];
	/** Past their due date, oldest due date first. */
	due: Array<{ memory: Stored; due: string }>;
	neverRead: string[];
	/** Frozen mark text per memory (`(unverified: ...) (review due) (suspect)`), only for marked memories. */
	marks: Record<string, string>;
}

export interface StaleInput {
	memories: readonly Stored[];
	/** The top directory of this session's checkout; undefined when the session is not in the project that wrote the layer. */
	root: string | undefined;
	today: string;
	review: ReviewSettings;
	usage: UsageFile;
	exists?: (path: string) => boolean;
	home?: string;
}

const SUSPECT_REASON_MAX = 80;

/** `(suspect: reason)` when the flag came from the owner or an untainted session, else bare `(suspect)` (decision 53). */
export function suspectMark(memory: Stored): string {
	if (memory.suspectFrom !== "owner" && memory.suspectFrom !== "session") return "(suspect)";
	const reason = neutralise(memory.suspect ?? "")
		.replace(/\s+/g, " ")
		.trim()
		.replace(/[()]/g, "");
	if (reason === "") return "(suspect)";
	const points = Array.from(reason);
	const capped =
		points.length > SUSPECT_REASON_MAX
			? `${points
					.slice(0, SUSPECT_REASON_MAX - 1)
					.join("")
					.trimEnd()}…`
			: reason;
	return `(suspect: ${capped})`;
}

export function staleReport(input: StaleInput): StaleReport {
	const { memories, today, review, usage } = input;
	const check = checkAnchors(
		memories.map((memory) => ({ ref: refOf(memory), layer: memory.layer, anchors: memory.anchors ?? [] })),
		input.root,
		{ ...(input.exists ? { exists: input.exists } : {}), ...(input.home ? { home: input.home } : {}) },
	);
	const byRef = new Map(memories.map((memory) => [refOf(memory), memory]));
	// An anchor pass renews a memory that has a review period and no state words (spec 04 section 4.2).
	const renew = check.passed.filter((ref) => {
		const memory = byRef.get(ref);
		return memory !== undefined && !hasStateWords(memory) && periodOf(memory, review) !== undefined;
	});
	const failedBy = new Map(check.failed.map((failure) => [failure.ref, failure]));
	const marks: Record<string, string> = {};
	const due: StaleReport["due"] = [];
	const suspect: Stored[] = [];
	for (const memory of memories) {
		const ref = refOf(memory);
		const parts: string[] = [];
		const failure = failedBy.get(ref);
		if (failure) {
			const [first = "", ...rest] = failure.missing;
			parts.push(`(unverified: ${first} not found${rest.length > 0 ? ` +${rest.length} more` : ""})`);
		}
		const passedToday = renew.includes(ref);
		const anchorPassed = passedToday ? today : usage.memories[ref]?.anchorPassed;
		if (isDue(memory, review, today, anchorPassed)) {
			parts.push("(review due)");
			due.push({ memory, due: dueDate(memory, review, anchorPassed) ?? today });
		}
		if (memory.suspect !== undefined) {
			parts.push(suspectMark(memory));
			suspect.push(memory);
		}
		if (parts.length > 0) marks[ref] = parts.join(" ");
	}
	due.sort((a, b) => (a.due < b.due ? -1 : a.due > b.due ? 1 : 0));
	return {
		failed: check.failed,
		renew,
		notChecked: check.notChecked,
		suspect,
		due,
		neverRead: neverRead([...byRef.keys()], usage, review.unusedSessions),
		marks,
	};
}
