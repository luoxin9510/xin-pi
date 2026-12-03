// How a tick looks in the conversation: one dim line, the whole message when expanded (spec xpi-loop, "Visibility").
// (Folding of quiet ticks comes with `loop_next`.)

import { Box, Text } from "xpi-tui";
import type { MessageRenderer } from "../../core/extensions/types.ts";
import { clockTime } from "../wait/parse.ts";

export interface TickDetails {
	loopId?: string;
	n?: number;
	at?: number;
}

const textOf = (content: string | { type: string; text?: string }[]): string =>
	typeof content === "string" ? content : content.map((c) => (c.type === "text" ? (c.text ?? "") : "")).join("\n");

/** `loop L1 · run 7 · 14:05` */
export function tickLine(details: TickDetails | undefined): string {
	const parts = [`loop ${details?.loopId ?? "?"}`];
	if (details?.n !== undefined) parts.push(`run ${details.n}`);
	if (details?.at !== undefined) parts.push(clockTime(details.at, details.at));
	return parts.join(" · ");
}

export const renderTick: MessageRenderer<TickDetails> = (message, { expanded, outputPad }, theme) => {
	let text = theme.fg("dim", tickLine(message.details));
	if (expanded) text += `\n${theme.fg("dim", textOf(message.content))}`;
	const box = new Box(outputPad, 1, (t) => theme.bg("customMessageBg", t));
	box.addChild(new Text(text, 0, 0));
	return box;
};
