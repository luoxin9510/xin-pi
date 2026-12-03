// The text of a tick (spec xpi-loop, "Tick wrapper"): a constant template, so a test pins the bytes and the prompt cache
// sees the same words every time. Only the loop id, the counters, a clock time and the notes vary, and only inside the
// message a tick appends at the end of the conversation. Pure strings.

import { clockTime, shortDuration } from "../wait/parse.ts";

export interface TickInfo {
	loopId: string;
	/** This tick's number (1-based) and the loop's limit. */
	n: number;
	max: number;
	/** The interval as typed, for a fixed loop. */
	everyMs?: number;
	expiresAt: number;
	now: number;
	/** Notes for this tick, one line in all: a missed slot, a skipped run, the last run. */
	notes: string[];
	/** Where the task is: in this message ("below"), or in the user message just before it ("above", prompt templates). */
	task: "below" | "above";
}

/** The first line says whose message this is; the second carries the notes, when there are any. */
export function tickHeader(info: TickInfo): string {
	const cadence =
		info.everyMs === undefined ? "self-paced: you choose the delay" : `every ${shortDuration(info.everyMs)}`;
	const lines = [
		`[xpi loop ${info.loopId} · run ${info.n} of ${info.max}] The loop you were started with by the user fired (${cadence}; ends ${clockTime(info.expiresAt, info.now)}). Do the task ${info.task}. This message came from the user's /loop, not from the user typing now.`,
	];
	if (info.notes.length > 0) lines.push(info.notes.join(" "));
	return lines.join("\n");
}

/** A prompt that cannot close the tag it sits in. */
export function escapeTask(prompt: string): string {
	return prompt.replaceAll("</loop-task>", "<\\/loop-task>");
}

/** The message of a plain prompt: the header, then the task in a tag. */
export function plainTickText(info: TickInfo, prompt: string): string {
	return `${tickHeader({ ...info, task: "below" })}\n<loop-task>\n${escapeTask(prompt)}\n</loop-task>`;
}

/**
 * The text a skill tick sends: the skill command with the header as the first lines of its arguments, so the model
 * reads the skill's body and then the header and the task's own arguments. `rest` is what followed `/skill:<name>`.
 */
export function skillTickText(info: TickInfo, name: string, rest: string): string {
	const header = tickHeader({ ...info, task: "below" });
	return `/skill:${name} ${header}${rest === "" ? "" : `\n${rest}`}`;
}

export const NOTE_LAST = "(this is the last run of this loop)";

export function noteMissed(missed: number): string {
	return `(the session was closed; ${missed} run${missed === 1 ? " was" : "s were"} missed and ${missed === 1 ? "is" : "are"} not made up)`;
}

export function noteLate(dueAt: number, now: number): string {
	return `(this run was due ${clockTime(dueAt, now)}; the session was closed)`;
}

export function noteSkipped(skipped: number): string {
	return `(the previous run was still going; ${skipped} run${skipped === 1 ? " was" : "s were"} skipped)`;
}
