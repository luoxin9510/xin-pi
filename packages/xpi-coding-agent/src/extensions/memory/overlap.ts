// The fallback of the duplicate check (spec 03 section 5.4): word overlap between the new memory and each saved one.
// It only warns; the save goes through (decision 33).

const CJK_RUN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
const WORD = /[\p{L}\p{N}]{3,}/gu;

/** Lower-cased NFKC letter and digit runs of three or more characters, plus the bigrams of every CJK run. */
export function tokens(text: string): Set<string> {
	const folded = text.normalize("NFKC").toLowerCase();
	const out = new Set<string>();
	for (const run of folded.match(CJK_RUN) ?? []) {
		const chars = [...run];
		for (let i = 0; i + 1 < chars.length; i++) out.add(`${chars[i]}${chars[i + 1]}`);
	}
	for (const word of folded.replace(CJK_RUN, " ").match(WORD) ?? []) out.add(word);
	return out;
}

export function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
	if (a.size === 0 || b.size === 0) return 0;
	let both = 0;
	for (const token of a) if (b.has(token)) both++;
	return both / (a.size + b.size - both);
}

export interface Known {
	ref: string;
	name: string;
	description: string;
}

/** The saved memories whose `name + description` scores at least `threshold` against the new one, best first. */
export function similar(
	next: { name: string; description: string },
	known: readonly Known[],
	threshold: number,
): Array<{ ref: string; score: number }> {
	const mine = tokens(`${next.name.replace(/-/g, " ")} ${next.description}`);
	return known
		.map((k) => ({ ref: k.ref, score: jaccard(mine, tokens(`${k.name.replace(/-/g, " ")} ${k.description}`)) }))
		.filter((hit) => hit.score >= threshold)
		.sort((a, b) => b.score - a.score);
}
