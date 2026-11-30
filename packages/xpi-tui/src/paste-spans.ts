// Character ranges of pasted text in a string (UTF-16 offsets, end exclusive). The editor keeps them while the text
// is edited and hands them over, computed on the submitted string, with the text itself.

export type PastedSpan = [start: number, end: number];

/** Sorted, non-empty, merged so no two spans overlap or touch. */
export function normalizeSpans(spans: readonly PastedSpan[]): PastedSpan[] {
	const sorted = spans.filter(([s, e]) => e > s).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
	const out: PastedSpan[] = [];
	for (const [s, e] of sorted) {
		const last = out[out.length - 1];
		if (last && s <= last[1]) last[1] = Math.max(last[1], e);
		else out.push([s, e]);
	}
	return out;
}

/**
 * The spans after the text changed at `at`: `removed` characters were replaced by `added` ones. Text inserted at the edge
 * of a span is outside it, text inserted inside a span stays inside (conservative: still counts as pasted). A span that
 * overlaps the replaced region grows to cover all of the text that replaced it; when nothing replaced it, the deleted
 * part is gone and a span deleted entirely disappears.
 */
export function applyEdit(spans: readonly PastedSpan[], at: number, removed: number, added: number): PastedSpan[] {
	const cutEnd = at + removed;
	const delta = added - removed;
	const out: PastedSpan[] = [];
	for (const [s, e] of spans) {
		if (e <= at) out.push([s, e]);
		else if (s >= cutEnd) out.push([s + delta, e + delta]);
		else {
			// The span overlaps the replaced region: it grows to cover the whole inserted text (never shrinks around it).
			const start = Math.min(s, at);
			const end = Math.max(e + delta, at + added);
			if (end > start) out.push([start, end]);
		}
	}
	return normalizeSpans(out);
}

/** The single edit that turns `before` into `after`, found by the common prefix and suffix. */
export function diffEdit(before: string, after: string): { at: number; removed: number; added: number } {
	const max = Math.min(before.length, after.length);
	let prefix = 0;
	while (prefix < max && before.charCodeAt(prefix) === after.charCodeAt(prefix)) prefix++;
	let suffix = 0;
	while (
		suffix < max - prefix &&
		before.charCodeAt(before.length - 1 - suffix) === after.charCodeAt(after.length - 1 - suffix)
	) {
		suffix++;
	}
	return { at: prefix, removed: before.length - prefix - suffix, added: after.length - prefix - suffix };
}

/** The spans after `before` became `after`, as one edit. */
export function adjustSpans(spans: readonly PastedSpan[], before: string, after: string): PastedSpan[] {
	if (before === after || spans.length === 0) return spans.map(([s, e]): PastedSpan => [s, e]);
	const { at, removed, added } = diffEdit(before, after);
	return applyEdit(spans, at, removed, added);
}

/** `text.trim()` with the spans shifted and clipped to the trimmed string; a span trimmed away entirely is dropped. */
export function trimWithSpans(
	text: string,
	spans: readonly PastedSpan[] | undefined,
): { text: string; pastedSpans: PastedSpan[] } {
	const trimmed = text.trim();
	const lead = trimmed === "" ? 0 : text.length - text.trimStart().length;
	const pastedSpans: PastedSpan[] = [];
	for (const [s, e] of spans ?? []) {
		const start = Math.max(s - lead, 0);
		const end = Math.min(e - lead, trimmed.length);
		if (end > start) pastedSpans.push([start, end]);
	}
	return { text: trimmed, pastedSpans: normalizeSpans(pastedSpans) };
}
