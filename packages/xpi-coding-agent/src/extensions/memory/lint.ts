// Lint (spec 03 section 2): the shape rules that need no model. Pure; the gate stage reports every problem at once.

import type { MemoryType } from "./format.ts";
import {
	ABSOLUTE_DATE,
	NOT_RELATIVE_ZH,
	PROGRESS_LINE,
	RELATIVE_WORDS_EN,
	RELATIVE_WORDS_ZH,
	STATE_WORDS_EN,
	STATE_WORDS_ZH,
} from "./lint-words.ts";

export interface LintInput {
	type: MemoryType;
	description: string;
	body: string;
}

const WHY = /^\s*(?:\*\*)?Why:(?:\*\*)?/i;
const HOW = /^\s*(?:\*\*)?How to apply:(?:\*\*)?/i;

const escapeRe = (word: string) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const EN_RE = new RegExp(`(?<![\\p{L}\\p{N}])(?:${RELATIVE_WORDS_EN.map(escapeRe).join("|")})(?![\\p{L}\\p{N}])`, "iu");

const STATE_EN_RE = new RegExp(
	`(?<![\\p{L}\\p{N}])(?:${STATE_WORDS_EN.map(escapeRe).join("|")})(?![\\p{L}\\p{N}])`,
	"iu",
);

/** The first relative-time word in `text`, or undefined. */
export function relativeWord(text: string): string | undefined {
	const en = EN_RE.exec(text);
	if (en) return en[0];
	const zh = text.replace(NOT_RELATIVE_ZH, "");
	return RELATIVE_WORDS_ZH.find((word) => zh.includes(word));
}

/** True when `text` states something about the present (now, currently, 现在, 目前, ...). */
export const hasStateWord = (text: string): boolean =>
	STATE_EN_RE.test(text) || STATE_WORDS_ZH.some((word) => text.includes(word));

/** Problems found in a memory, in rule order (L1 to L4). Empty when it passes. */
export function lint(memory: LintInput): string[] {
	const problems: string[] = [];
	const lines = memory.body.split("\n");
	const text = `${memory.description}\n${memory.body}`;
	if (memory.type === "feedback" && !(lines.some((l) => WHY.test(l)) && lines.some((l) => HOW.test(l))))
		problems.push(
			'a feedback memory needs "**Why:**" and "**How to apply:**" lines: why the owner wants this, and when it applies',
		);
	if (memory.type === "project" && hasStateWord(text) && !ABSOLUTE_DATE.test(text))
		problems.push(
			'a project memory that says how things are now needs an absolute date (2026-11-30), not "yesterday" or "last week"',
		);
	if (memory.type === "project" || memory.type === "reference") {
		const word = relativeWord(text);
		if (word !== undefined) problems.push(`"${word}" will mean nothing later: write the date`);
	}
	if (
		memory.type === "project" &&
		[memory.description, ...lines].filter((l) => PROGRESS_LINE.test(l.trim())).length >= 2
	)
		problems.push("this looks like progress of a task; progress is not memory (use the graph or /continue)");
	return problems;
}
