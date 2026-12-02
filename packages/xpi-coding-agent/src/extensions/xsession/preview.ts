/** The first non-empty line of a text, whitespace folded, cut at `max` characters. */
export function firstLineOf(text: string, max: number): string {
	const line = (text.split("\n").find((l) => l.trim() !== "") ?? "").replace(/\s+/g, " ").trim();
	return line.length <= max ? line : `${line.slice(0, max - 1)}…`;
}
