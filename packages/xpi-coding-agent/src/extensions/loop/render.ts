// How a tick looks in the conversation: one dim line, the whole message when expanded (spec xpi-loop, "Visibility"); a
// streak of quiet ticks is folded into the line of its first tick.

import { Box, type Component, Text } from "xpi-tui";
import type { MessageRenderer } from "../../core/extensions/types.ts";
import { clockTime } from "../wait/parse.ts";
import type { QuietTable } from "./quiet.ts";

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

/** A component that shows nothing: no lines, so the chat leaves no spacer for it (CustomMessageComponent checks). */
export const nothing: Component = { render: () => [], invalidate: () => {} };

/** `loop L1 · 3 quiet checks, last 14:20` */
export function quietLine(loopId: string, total: number, lastAt: number | undefined): string {
	const last = lastAt === undefined ? "" : `, last ${clockTime(lastAt, lastAt)}`;
	return `loop ${loopId} · ${total} quiet check${total === 1 ? "" : "s"}${last}`;
}

/**
 * The tick renderer. `quiet()` is read each time the component renders (not once when it is made), so a streak that
 * grows after its first tick changes that tick's line without the chat being rebuilt.
 */
export function createTickRenderer(quiet: () => QuietTable): MessageRenderer<TickDetails> {
	return (message, { expanded, outputPad }, theme) => {
		const details = message.details;
		const view = (): Component => {
			const loopId = details?.loopId;
			const q = loopId !== undefined && details?.n !== undefined ? quiet().get(loopId)?.get(details.n) : undefined;
			if (q && !q.head) return nothing;
			let text =
				q?.head && loopId !== undefined
					? theme.fg("dim", quietLine(loopId, q.total, q.lastAt))
					: theme.fg("dim", tickLine(details));
			if (expanded) text += `\n${theme.fg("dim", textOf(message.content))}`;
			const inner = new Box(outputPad, 1, (t) => theme.bg("customMessageBg", t));
			inner.addChild(new Text(text, 0, 0));
			return inner;
		};
		return { render: (width) => view().render(width), invalidate: () => {} };
	};
}
