// What the loaded instruction files already say (spec 03 section 4, decision 8, mechanical half): character 4-grams of
// the normalised text, so Chinese, English and mixed text need no tokeniser.

import { basename } from "node:path";
import { normalise } from "./evidence.ts";

export interface ContextFile {
	path: string;
	content: string;
}

/** A sentence with fewer normalised characters than this is not counted. */
export const MIN_SENTENCE = 20;
/** A sentence must be found within this many adjacent lines of a file (not spread over the whole file). */
export const WINDOW = 3;
/** A blank-line paragraph of up to this many lines counts as one window (a hard-wrapped copy), longer ones do not. */
export const MAX_PARAGRAPH = 6;
const GRAM = 4;

const grams = (text: string): Set<string> => {
	const out = new Set<string>();
	for (let i = 0; i + GRAM <= text.length; i++) out.add(text.slice(i, i + GRAM));
	return out;
};

const SPLIT = /[\n.!?。！？；]+/;

/** The sentences of a memory's description and body. */
export const sentencesOf = (text: string): string[] =>
	text
		.split(SPLIT)
		.map((s) => s.trim())
		.filter((s) => s !== "");

export interface Coverage {
	file: ContextFile;
	/** The file line that best matches the best covered sentence, and its 1-based number. */
	line: string;
	lineNumber: number;
}

/**
 * The first file that covers at least half of the counted sentences of `text` (at least one), or undefined.
 * A sentence is covered when at least `threshold` of its 4-grams occur within a window of `WINDOW` adjacent lines.
 */
export function coveredBy(text: string, files: readonly ContextFile[], threshold: number): Coverage | undefined {
	const sentences = sentencesOf(text)
		.map((raw) => ({ raw, norm: normalise(raw).text }))
		.filter((s) => s.norm.length >= MIN_SENTENCE)
		.map((s) => ({ ...s, grams: grams(s.norm) }));
	if (sentences.length === 0) return undefined;
	for (const file of files) {
		const lines = file.content.split("\n").map((raw) => ({ raw, grams: grams(normalise(raw).text) }));
		const windows: Array<{ start: number; len: number; grams: Set<string> }> = [];
		const add = (start: number, len: number) => {
			const union = new Set<string>();
			for (const l of lines.slice(start, start + len)) for (const g of l.grams) union.add(g);
			windows.push({ start, len, grams: union });
		};
		for (let start = 0; start < lines.length; start++) add(start, WINDOW);
		// A hard-wrapped paragraph is one window, so an exact copy over more than WINDOW lines is still found.
		for (let start = 0; start < lines.length; ) {
			if ((lines[start]?.raw ?? "").trim() === "") {
				start++;
				continue;
			}
			let end = start;
			while (end < lines.length && (lines[end]?.raw ?? "").trim() !== "") end++;
			if (end - start > WINDOW && end - start <= MAX_PARAGRAPH) add(start, end - start);
			start = end;
		}
		let covered = 0;
		let best: { score: number; index: number } | undefined;
		for (const sentence of sentences) {
			if (sentence.grams.size === 0) continue;
			let top: { score: number; start: number; len: number } | undefined;
			for (const w of windows) {
				let hit = 0;
				for (const g of sentence.grams) if (w.grams.has(g)) hit++;
				const score = hit / sentence.grams.size;
				if (top === undefined || score > top.score) top = { score, start: w.start, len: w.len };
			}
			if (top === undefined || top.score < threshold) continue;
			covered++;
			const start = top.start;
			lines.slice(start, start + top.len).forEach((l, offset) => {
				let h = 0;
				for (const g of sentence.grams) if (l.grams.has(g)) h++;
				const score = h / sentence.grams.size;
				if (best === undefined || score > best.score) best = { score, index: start + offset };
			});
		}
		if (covered > 0 && covered >= sentences.length / 2) {
			const index = best?.index ?? 0;
			return { file, line: (lines[index]?.raw ?? "").trim(), lineNumber: index + 1 };
		}
	}
	return undefined;
}

export const refusalText = (hit: Coverage): string =>
	`${basename(hit.file.path)} (line ~${hit.lineNumber}) already says this: "${hit.line.length > 200 ? `${hit.line.slice(0, 199)}…` : hit.line}". Do not save it. If it needs changing, tell the owner.`;
