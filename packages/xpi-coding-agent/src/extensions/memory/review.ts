// Review periods and due dates (spec 04 section 4, decisions 7, 11, 31). Pure: every function takes the date it needs, so
// no test depends on the real clock. Dates are `YYYY-MM-DD` strings in the owner's local calendar.

import type { Memory } from "./format.ts";
import { hasReviewStateWord } from "./state-words.ts";

/** A period: `{ n, unit }`, or `"never"`. */
export type Period = { n: number; unit: "d" | "w" | "m" | "y" } | "never";

export interface ReviewSettings {
	project: Period;
	reference: Period;
	state: Period;
	observed: Period;
	user: Period;
	feedback: Period;
	/** A memory with no read in this many sessions since it was first seen is listed as "never read". */
	unusedSessions: number;
}

export const DEFAULT_REVIEW_TEXT = {
	project: "6m",
	reference: "6m",
	state: "1m",
	observed: "3m",
	user: "never",
	feedback: "never",
} as const;

/** The days an observed memory stays marked `(review due)` before it is archived (decision 31). */
export const ARCHIVE_GRACE_DAYS = 30;

/** `"6m"`, `"3w"`, `"10d"`, `"1y"` or `"never"`; undefined when the text is none of them. */
export function parsePeriod(text: unknown): Period | undefined {
	if (typeof text !== "string") return undefined;
	const value = text.trim().toLowerCase();
	if (value === "never") return "never";
	const match = /^(\d{1,4})([dwmy])$/.exec(value);
	if (!match || Number(match[1]) === 0) return undefined;
	return { n: Number(match[1]), unit: match[2] as "d" | "w" | "m" | "y" };
}

export function defaultReview(): ReviewSettings {
	const out = { unusedSessions: 20 } as ReviewSettings;
	for (const key of Object.keys(DEFAULT_REVIEW_TEXT) as Array<keyof typeof DEFAULT_REVIEW_TEXT>)
		out[key] = parsePeriod(DEFAULT_REVIEW_TEXT[key]) as Period;
	return out;
}

const pad = (n: number) => String(n).padStart(2, "0");
const fromParts = (y: number, m: number, d: number) => `${y}-${pad(m)}-${pad(d)}`;

function parts(date: string): [number, number, number] {
	const [y = 1970, m = 1, d = 1] = date.split("-").map(Number);
	return [y, m, d];
}

/** `date` plus a number of days (calendar arithmetic in UTC, so no daylight-saving edge). */
export function addDays(date: string, days: number): string {
	const [y, m, d] = parts(date);
	const t = new Date(Date.UTC(y, m - 1, d + days));
	return fromParts(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate());
}

/** `date` plus months, the day clamped to the end of a shorter month (31 January plus one month is 28 February). */
export function addMonths(date: string, months: number): string {
	const [y, m, d] = parts(date);
	const index = y * 12 + (m - 1) + months;
	const year = Math.floor(index / 12);
	const month = (index % 12) + 1;
	const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
	return fromParts(year, month, Math.min(d, last));
}

export function addPeriod(date: string, period: Exclude<Period, "never">): string {
	switch (period.unit) {
		case "d":
			return addDays(date, period.n);
		case "w":
			return addDays(date, period.n * 7);
		case "m":
			return addMonths(date, period.n);
		case "y":
			return addMonths(date, period.n * 12);
	}
}

/** A rough length in days, only to pick the shorter of two periods. */
const approxDays = (period: Exclude<Period, "never">): number => period.n * { d: 1, w: 7, m: 30, y: 365 }[period.unit];

/** The text a memory's state words are looked for in: description and body. */
export const stateText = (memory: Pick<Memory, "description" | "body">): string =>
	`${memory.description}\n${memory.body}`;

export const hasStateWords = (memory: Pick<Memory, "description" | "body">): boolean =>
	hasReviewStateWord(stateText(memory));

/**
 * The review period of a memory: its type's (`project` and `reference` with state words use `state`), and for an
 * `observed` memory the observed period when that is shorter. `undefined` when nothing applies (a told `user` or `feedback`).
 */
export function periodOf(
	memory: Pick<Memory, "type" | "origin" | "description" | "body">,
	review: ReviewSettings,
): Exclude<Period, "never"> | undefined {
	const candidates: Period[] = [];
	if (memory.type === "project" || memory.type === "reference")
		candidates.push(hasStateWords(memory) ? review.state : review[memory.type]);
	else candidates.push(review[memory.type]);
	if (memory.origin === "observed") candidates.push(review.observed);
	const real = candidates.filter((p): p is Exclude<Period, "never"> => p !== "never");
	if (real.length === 0) return undefined;
	return real.reduce((a, b) => (approxDays(b) < approxDays(a) ? b : a));
}

/** `review_after` for a memory written or confirmed on `today`; undefined when it has none. */
export function reviewAfterFor(
	memory: Pick<Memory, "type" | "origin" | "description" | "body">,
	today: string,
	review: ReviewSettings,
): string | undefined {
	const period = periodOf(memory, review);
	return period === undefined ? undefined : addPeriod(today, period);
}

type DueInput = Pick<
	Memory,
	"type" | "origin" | "description" | "body" | "updated" | "confirmed" | "reviewAfter" | "created"
>;

const later = (a: string | undefined, b: string | undefined): string | undefined =>
	a === undefined ? b : b === undefined ? a : a > b ? a : b;

/**
 * The effective due date (spec 04 section 4.2). The file's `review_after`, or when it has none (an older file) the later of
 * `updated` and `confirmed` plus the period. A passing anchor check (`anchorPassed`, from `usage.json`) pushes it to
 * `anchorPassed + period`, never for a memory with state words. `undefined`: the memory never comes due.
 */
export function dueDate(memory: DueInput, review: ReviewSettings, anchorPassed?: string): string | undefined {
	const period = periodOf(memory, review);
	if (period === undefined) return undefined;
	const own = memory.reviewAfter ?? addPeriod(later(memory.updated, memory.confirmed) ?? memory.updated, period);
	if (anchorPassed === undefined || hasStateWords(memory)) return own;
	return later(own, addPeriod(anchorPassed, period));
}

export const isDue = (memory: DueInput, review: ReviewSettings, today: string, anchorPassed?: string): boolean => {
	const due = dueDate(memory, review, anchorPassed);
	return due !== undefined && due <= today;
};

/**
 * The day an `observed` memory is archived from (spec 04 section 6): `max(updated, confirmed, anchorPassed)` plus the
 * observed period plus the 30 days of grace. `anchorPassed` counts only without state words. `undefined`: never archived
 * (a told memory, or `memory.review.observed` is `"never"`).
 */
export function archiveDate(
	memory: Pick<Memory, "origin" | "description" | "body" | "updated" | "confirmed">,
	review: ReviewSettings,
	anchorPassed?: string,
): string | undefined {
	if (memory.origin !== "observed" || review.observed === "never") return undefined;
	const base = lastConfirmed(memory, anchorPassed);
	return base === undefined ? undefined : addDays(addPeriod(base, review.observed), ARCHIVE_GRACE_DAYS);
}

/** The latest of `updated`, `confirmed` and (without state words) `anchorPassed`: when the memory was last vouched for. */
export function lastConfirmed(
	memory: Pick<Memory, "description" | "body" | "updated" | "confirmed">,
	anchorPassed?: string,
): string | undefined {
	return later(later(memory.updated, memory.confirmed), hasStateWords(memory) ? undefined : anchorPassed);
}
