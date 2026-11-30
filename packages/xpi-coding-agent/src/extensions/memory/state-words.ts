// State words for review (spec 04 section 4.1): a memory that says how things are right now goes stale in weeks, and an
// anchor that still exists says nothing about it. The lint's own list (`lint-words.ts`: now, currently, 现在, 目前, ...)
// is reused as it is; this file adds the words only review cares about.

import { hasStateWord } from "./lint.ts";

/** Review-only English words and phrases, matched as whole words, case-insensitive. `PR #N open` is the pattern after it. */
export const REVIEW_STATE_WORDS_EN = [
	"in progress",
	"PR open",
	"WIP",
	"pending",
	"blocked on",
	"waiting for",
	"until",
	"temporary",
	"temporarily",
	"this sprint",
	"ongoing",
];

/** Review-only Chinese words, matched as substrings. */
export const REVIEW_STATE_WORDS_ZH = ["进行中", "待定", "等待", "评审中", "未合并", "临时"];

const escapeRe = (word: string) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const EN_RE = new RegExp(
	`(?<![\\p{L}\\p{N}])(?:${REVIEW_STATE_WORDS_EN.map((w) => escapeRe(w).replace(/\s+/g, "\\s+")).join("|")}|PR\\s*#?\\d+\\s+open)(?![\\p{L}\\p{N}])`,
	"iu",
);

/** Whether the text of a memory (description and body, normalised) has a state word: the lint's list or this one. */
export function hasReviewStateWord(text: string): boolean {
	const flat = text.normalize("NFKC");
	return hasStateWord(flat) || EN_RE.test(flat) || REVIEW_STATE_WORDS_ZH.some((word) => flat.includes(word));
}
