// Evidence: is a quote in what the owner typed (spec 02 section 7, decisions 5, 27, 34)? The only text searched is the
// `memory-said` entries of the session branch, recorded from the `input` event. Matching ignores case, spacing and
// punctuation, folds full-width forms (NFKC), and refuses a match that overlaps a pasted span.

import type { SessionEntry } from "../../core/session-manager.ts";

export const SAID_ENTRY = "memory-said";

export interface SaidEntry {
	text: string;
	source: string;
	at: string;
	spans: Array<[number, number]>;
}

export const MIN_CJK = 6;
export const MIN_OTHER = 12;
export const MAX_EVIDENCE = 500;

const KEEP = /[\p{L}\p{N}\p{M}]/u;
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

export interface Normalised {
	/** The normalised text: letters, digits and combining marks only, lower case, NFKC folded. */
	text: string;
	/** For each UTF-16 unit of `text`, the `[start, end)` range of the original text it came from. */
	from: Array<[number, number]>;
}

export function normalise(original: string): Normalised {
	let text = "";
	const from: Array<[number, number]> = [];
	let index = 0;
	for (const char of original) {
		const start = index;
		index += char.length;
		for (const folded of char.normalize("NFKC").toLowerCase()) {
			if (!KEEP.test(folded)) continue;
			text += folded;
			for (let i = 0; i < folded.length; i++) from.push([start, index]);
		}
	}
	return { text, from };
}

export function saidEntries(branch: readonly SessionEntry[]): SaidEntry[] {
	const out: SaidEntry[] = [];
	for (const entry of branch) {
		if (entry.type !== "custom" || entry.customType !== SAID_ENTRY) continue;
		const data = entry.data as Partial<SaidEntry> | undefined;
		if (!data || typeof data.text !== "string") continue;
		out.push({
			text: data.text,
			source: String(data.source ?? ""),
			at: String(data.at ?? ""),
			spans: Array.isArray(data.spans) ? data.spans.filter((s): s is [number, number] => Array.isArray(s)) : [],
		});
	}
	return out;
}

export const EVIDENCE_FAILURE =
	'evidence not found in what the owner typed in this session. Quote the owner\'s words exactly (punctuation and spacing do not matter; pasted text does not count), or save this as origin: "observed" with a check.';

/** Undefined when `evidence` was typed by the owner in one single input; otherwise the refusal text. */
export function evidenceProblem(evidence: string, said: readonly SaidEntry[]): string | undefined {
	if (said.length === 0)
		return 'the owner\'s words were not recorded in this session; start a new session or save as origin: "observed" with a check';
	const wanted = normalise(evidence).text;
	const length = [...wanted].length;
	const floor = CJK.test(wanted) ? MIN_CJK : MIN_OTHER;
	if (length < floor)
		return `evidence is too short to prove anything (${length} characters after normalising; at least ${floor} are needed). Quote more of the owner's words.`;
	if (length > MAX_EVIDENCE)
		return `evidence is too long (over ${MAX_EVIDENCE} characters). Quote the part that matters.`;
	for (const entry of said) {
		const haystack = normalise(entry.text);
		let at = haystack.text.indexOf(wanted);
		while (at !== -1) {
			const start = haystack.from[at]?.[0] ?? 0;
			const end = haystack.from[at + wanted.length - 1]?.[1] ?? 0;
			const pasted = entry.spans.some(([s, e]) => start < e && s < end);
			if (!pasted) return undefined;
			at = haystack.text.indexOf(wanted, at + 1);
		}
	}
	return EVIDENCE_FAILURE;
}
