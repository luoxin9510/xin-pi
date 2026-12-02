/** How the two xsession custom messages look in the conversation: one line, expandable to the full text. */

import { Box, Text } from "xpi-tui";
import type { MessageRenderer } from "../../core/extensions/types.ts";
import { firstLineOf } from "./preview.ts";

const BODY = /^[^\n]*\n<xsession-message [^>]*>\n([\s\S]*)\n<\/xsession-message>\n/;

const textOf = (content: string | { type: string; text?: string }[]): string =>
	typeof content === "string" ? content : content.map((c) => (c.type === "text" ? (c.text ?? "") : "")).join("\n");

export const renderMessage: MessageRenderer<{ from?: { name?: string } }> = (
	message,
	{ expanded, outputPad },
	theme,
) => {
	const full = textOf(message.content);
	const body = BODY.exec(full)?.[1] ?? full;
	const name = message.details?.from?.name ?? "another session";
	let text = theme.fg("accent", `✉ message from ${name}: `) + theme.fg("dim", firstLineOf(body, 80));
	if (expanded) text += `\n${theme.fg("dim", body)}`;
	const box = new Box(outputPad, 1, (t) => theme.bg("customMessageBg", t));
	box.addChild(new Text(text, 0, 0));
	return box;
};

export const renderNotice: MessageRenderer<{ kind?: string; peer?: { name?: string } }> = (
	message,
	{ expanded, outputPad },
	theme,
) => {
	const name = message.details?.peer?.name ?? "another session";
	let text = theme.fg("dim", `✉ ${name}: ${message.details?.kind ?? "notice"}`);
	if (expanded) text += `\n${theme.fg("dim", textOf(message.content))}`;
	const box = new Box(outputPad, 1, (t) => theme.bg("customMessageBg", t));
	box.addChild(new Text(text, 0, 0));
	return box;
};
