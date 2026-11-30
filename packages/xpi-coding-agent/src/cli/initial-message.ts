import type { ImageContent } from "xpi-ai";
import type { Args } from "./args.ts";

export interface InitialMessageInput {
	parsed: Args;
	fileText?: string;
	fileImages?: ImageContent[];
	stdinContent?: string;
}

export interface InitialMessageResult {
	initialMessage?: string;
	initialImages?: ImageContent[];
	/**
	 * `[start, end)` ranges of `initialMessage` that came from stdin or from `@file` arguments, not from the command
	 * line's own words. Absent when there are none. They travel with the first prompt as `InputEvent.pasted`.
	 */
	initialPastedSpans?: Array<[number, number]>;
}

/**
 * Combine stdin content, @file text, and the first CLI message into a single
 * initial prompt for non-interactive mode.
 */
export function buildInitialMessage({
	parsed,
	fileText,
	fileImages,
	stdinContent,
}: InitialMessageInput): InitialMessageResult {
	const parts: string[] = [];
	const spans: Array<[number, number]> = [];
	let length = 0;
	const addForeign = (text: string): void => {
		parts.push(text);
		if (text.length > 0) spans.push([length, length + text.length]);
		length += text.length;
	};
	if (stdinContent !== undefined) {
		addForeign(stdinContent);
	}
	if (fileText) {
		addForeign(fileText);
	}

	if (parsed.messages.length > 0) {
		parts.push(parsed.messages[0]);
		parsed.messages.shift();
	}

	return {
		initialMessage: parts.length > 0 ? parts.join("") : undefined,
		initialImages: fileImages && fileImages.length > 0 ? fileImages : undefined,
		initialPastedSpans: parts.length > 0 && spans.length > 0 ? mergeAdjacent(spans) : undefined,
	};
}

/** Touching spans (stdin followed by a file) become one. */
function mergeAdjacent(spans: Array<[number, number]>): Array<[number, number]> {
	const out: Array<[number, number]> = [];
	for (const [start, end] of spans) {
		const last = out[out.length - 1];
		if (last && last[1] === start) last[1] = end;
		else out.push([start, end]);
	}
	return out;
}
