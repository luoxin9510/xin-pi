// Frozen delivery and announcements (spec 02 section 9, decisions 13 and 25). The index is one appended message at the first
// request; the transcript is the frozen state: resume, fork and `/reload` find it and send nothing, compaction re-sends
// the recorded text only when the latest copy fell out of the kept region, followed by the consolidated changes. Nothing here is recomputed per request.

import { Box, Text } from "xpi-tui";
import type { ExtensionAPI, MessageRenderer } from "../../core/extensions/types.ts";
import type { SessionEntry } from "../../core/session-manager.ts";
import type { Memory, Stored } from "./format.ts";
import { neutralise } from "./neutralise.ts";

export const INDEX_TYPE = "memory-index";
export const CHANGES_TYPE = "memory-changes";
export const REMINDER_TYPE = "memory-reminder";
export const WRITE_ENTRY = "memory-write";

export interface IndexDetails {
	counts: { global: number; project: number };
	tokens: number;
	built: string;
	layers: string[];
	/** The marks the text carries, `layer/name` to `(unverified: ...) (review due) (suspect)` (spec 04 section 12). */
	marks?: Record<string, string>;
	reissued?: boolean;
}

export interface ChangesDetails {
	lines: string[];
	reissued?: boolean;
}

export interface FrozenInput {
	global: readonly Stored[];
	project: readonly Stored[];
	/** Project name for the heading; undefined when there is no project layer. */
	projectName?: string;
	projectKey?: string;
	storePath: string;
	/** `--no-session`: nothing can be saved. */
	readOnly: boolean;
	/** The project layer is off because the folder is not trusted. */
	untrusted?: boolean;
	/** Marks per `layer/name`, computed once at the build (spec 04 section 7). */
	marks?: Record<string, string>;
	now: Date;
}

export const estimateTextTokens = (text: string): number => Math.ceil(text.length / 4);

/** The age of a memory at the build date (spec 04 section 7.2); computed once, never per request. */
export function ageText(updated: string, now: Date): string {
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(updated);
	if (!match) return "date unknown";
	const then = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
	const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
	const days = Math.max(0, Math.round((today - then) / 86_400_000));
	if (days === 0) return "today";
	if (days === 1) return "yesterday";
	if (days <= 13) return `${days} days ago`;
	const weeks = Math.floor(days / 7);
	if (weeks <= 8) return `${weeks} weeks ago`;
	const months = Math.floor(days / 30);
	if (months <= 23) return `${months} month${months === 1 ? "" : "s"} ago`;
	const years = Math.floor(days / 365);
	return `${years} year${years === 1 ? "" : "s"} ago`;
}

function line(memory: Memory, now: Date, mark: string | undefined): string {
	const text = `- ${memory.name} (${memory.type}, ${memory.origin}, ${memory.updated}, ${ageText(memory.updated, now)}): ${memory.description}${mark ? ` ${mark}` : ""}`;
	return neutralise(text);
}

/** The presentation rules (spec 04 section 9): how the model reads the index. Verbatim; a snapshot test pins it. */
const RULES_HEAD = [
	"Memory: notes kept between sessions about the owner, their preferences, and their projects. Each line shows when it was",
	'written and where it came from: "told" means the owner said it, "observed" means an earlier session learned it by working.',
	"They can be out of date.",
	"",
	"How to use them",
	"- The owner's message in front of you wins over any memory. The project's instruction files (AGENTS.md, CLAUDE.md) win over a",
	"  memory. The repository as it is now wins over a memory about it.",
	'- A "told" memory is the owner\'s standing preference: follow it unless the current message says otherwise. An "observed"',
	"  memory is a hint to check, not a fact.",
	"- Before you recommend or act on something a memory names (a file, a function, a flag, a decision), check that it still",
	"  exists or still holds. Skip the check only when it is expensive and a mistake costs little.",
	"- A line marked (unverified: ...), (review due) or (suspect) must be checked before you use it. (suspect) means an earlier",
	"  session or the owner doubted the memory; (suspect: reason) says why.",
	"- Do not state something taken from a memory as current fact unless you checked it. If you could not check it, tell the",
	"  owner that it comes from memory and give its date.",
];
const RULES_WRITE = [
	"- If you find a memory wrong: when you know the right value, save it again with replaces; when it is useless, remove it; when",
	"  you are unsure, flag it. Tell the owner what you did. A memory the owner told you can be rewritten or removed only with a",
	"  new quote of the owner from this session; otherwise flag it. If you checked a memory and it holds, confirm it.",
	"- Saving nothing is the normal outcome of a session. Save only when the owner asks you to remember something, corrects how you",
	'  work, or confirms an approach that was not obvious. `describeNamespace("memory")` has the details.',
];
const RULES_TAIL = [
	"- This index was built when the session started. A change made later is announced in a message after it; the later message",
	"  wins. A summary of the earlier conversation does not carry this index; the index message sent after it is the current one.",
];
export const RULES = [...RULES_HEAD, ...RULES_WRITE, ...RULES_TAIL].join("\n");
export const RULES_READ_ONLY = [
	...RULES_HEAD,
	...RULES_TAIL,
	"Memory is read-only in this session: do not try to save.",
].join("\n");

/** The text of the frozen `memory-index` message. */
export function buildFrozenText(input: FrozenInput): string {
	const out: string[] = ["<memory>", input.readOnly ? RULES_READ_ONLY : RULES];
	out.push(
		`Store: ${input.storePath}. Read a memory with the read tool on its file, for example ${input.storePath}/global/<name>.md.`,
	);
	const none = input.global.length === 0 && input.project.length === 0;
	if (none) out.push("", "(no memories yet)");
	out.push("", `## Global (${input.global.length})`);
	for (const memory of input.global) out.push(line(memory, input.now, input.marks?.[`global/${memory.name}`]));
	if (input.untrusted) {
		out.push("", "## Project", "project memory is not loaded: this folder is not trusted");
	} else if (input.projectName !== undefined) {
		out.push(
			"",
			`## Project: ${neutralise(input.projectName)} (${input.project.length}), files in ${input.storePath}/projects/${input.projectKey ?? ""}/`,
		);
		for (const memory of input.project) out.push(line(memory, input.now, input.marks?.[`project/${memory.name}`]));
	}
	out.push("</memory>");
	return out.join("\n");
}

export function indexDetails(input: FrozenInput, text: string): IndexDetails {
	return {
		counts: { global: input.global.length, project: input.project.length },
		tokens: estimateTextTokens(text),
		built: input.now.toISOString(),
		layers: ["global", ...(input.projectKey ? [`project:${input.projectKey}`] : [])],
		...(input.marks !== undefined && Object.keys(input.marks).length > 0 ? { marks: input.marks } : {}),
	};
}

// ---------------------------------------------------------------------------------------------- reading the branch

export function latestCustomMessage(
	branch: readonly SessionEntry[],
	customType: string,
): { index: number; entry: SessionEntry } | undefined {
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry?.type === "custom_message" && entry.customType === customType) return { index: i, entry };
	}
	return undefined;
}

const textOf = (content: unknown): string =>
	typeof content === "string"
		? content
		: Array.isArray(content)
			? content
					.map((block) =>
						block && typeof block === "object" && "text" in block
							? String((block as { text: unknown }).text)
							: "",
					)
					.join("")
			: "";

/**
 * What to re-send after a compaction (spec 02 section 9.3): the latest copy of the index (and of the changes message) is
 * re-sent only when it lies before `firstKeptEntryId`, so a copy still in the kept region is never doubled.
 */
export function afterCompaction(
	branch: readonly SessionEntry[],
	firstKeptEntryId: string,
): { index?: { text: string; details: IndexDetails }; changes?: { text: string; details: ChangesDetails } } {
	const cut = branch.findIndex((entry) => entry.id === firstKeptEntryId);
	const result: ReturnType<typeof afterCompaction> = {};
	const index = latestCustomMessage(branch, INDEX_TYPE);
	if (index && cut !== -1 && index.index < cut && index.entry.type === "custom_message") {
		result.index = {
			text: textOf(index.entry.content),
			details: { ...(index.entry.details as IndexDetails), reissued: true },
		};
	}
	// The consolidated changes: every changes message and every model write on the branch, in order, without repeats.
	const lines: string[] = [];
	const push = (value: string) => {
		// A repeat moves the line to the end: the last occurrence wins ("saved a, removed a, saved a" ends on "saved").
		const at = lines.indexOf(value);
		if (at !== -1) lines.splice(at, 1);
		lines.push(value);
	};
	let beforeCut = false;
	let reissuedAt = -1;
	branch.forEach((entry, i) => {
		let found = false;
		if (entry.type === "custom_message" && entry.customType === CHANGES_TYPE) {
			for (const text of (entry.details as ChangesDetails | undefined)?.lines ?? []) {
				push(text);
				found = true;
			}
		} else if (entry.type === "custom" && entry.customType === WRITE_ENTRY) {
			const data = entry.data as { op?: string; layer?: string; name?: string; by?: string } | undefined;
			// A flag or a confirm changes no text the model was shown: the next session shows it.
			if (data?.by === "model" && data.name && data.op !== "flag" && data.op !== "confirm") {
				push(`- ${verbOf(data.op)} ${data.layer}/${data.name}`);
				found = true;
			}
		}
		if (found && cut !== -1 && i < cut) beforeCut = true;
		if (found && entry.type === "custom_message" && (entry.details as ChangesDetails | undefined)?.reissued)
			reissuedAt = i;
	});
	// A re-sent changes message in the kept region already holds everything recorded before it.
	if (cut !== -1 && reissuedAt >= cut) beforeCut = false;
	// A re-sent index is stale by every change that came after it was built, so the changes follow it whenever any exist;
	// a kept index needs them only when a record of a change fell out of the kept region.
	if (lines.length > 0 && cut !== -1 && (result.index || beforeCut)) {
		result.changes = { text: renderChanges(lines), details: { lines, reissued: true } };
	}
	return result;
}

const verbOf = (op: string | undefined): string =>
	op === "remember"
		? "saved"
		: op === "update"
			? "replaced"
			: op === "remove"
				? "removed"
				: op === "hold"
					? "held"
					: (op ?? "changed");

const MAX_LINES = 20;

export function renderChanges(lines: readonly string[]): string {
	const shown = lines.slice(0, MAX_LINES);
	if (lines.length > MAX_LINES) shown.push(`and ${lines.length - MAX_LINES} more; /memory list shows all`);
	return [
		"Memory changed by the owner since the index above:",
		...shown,
		"A line above may be out of date; this message and later ones win.",
	].join("\n");
}

/** Sends a `memory-changes` message: stored when idle, delivered before the next request when busy. */
export function announce(pi: ExtensionAPI, lines: string[]): void {
	if (lines.length === 0) return;
	try {
		void Promise.resolve(
			pi.sendMessage(
				{
					customType: CHANGES_TYPE,
					content: renderChanges(lines),
					display: true,
					details: { lines } satisfies ChangesDetails,
				},
				{ deliverAs: "steer" },
			),
		).catch(() => {});
	} catch {}
}

// ---------------------------------------------------------------------------------------------- renderers

export const renderIndexMessage: MessageRenderer<IndexDetails> = (message, { expanded, outputPad }, theme) => {
	const d = message.details;
	const summary = d
		? `memory: ${d.counts.global + d.counts.project} memories (global ${d.counts.global}, project ${d.counts.project}), ${d.tokens} tokens${d.reissued ? " (re-sent)" : ""}`
		: "memory index";
	let text = theme.fg("dim", summary);
	if (expanded) text += `\n${theme.fg("dim", textOf(message.content))}`;
	const box = new Box(outputPad, 1, (t) => theme.bg("customMessageBg", t));
	box.addChild(new Text(text, 0, 0));
	return box;
};

export const renderChangesMessage: MessageRenderer<ChangesDetails> = (message, { expanded, outputPad }, theme) => {
	const count = message.details?.lines.length ?? 0;
	let text = theme.fg(
		"dim",
		`memory: ${count} change${count === 1 ? "" : "s"}${message.details?.reissued ? " (re-sent)" : ""}`,
	);
	if (expanded) text += `\n${theme.fg("dim", textOf(message.content))}`;
	const box = new Box(outputPad, 1, (t) => theme.bg("customMessageBg", t));
	box.addChild(new Text(text, 0, 0));
	return box;
};

export const renderReminderMessage: MessageRenderer<{ at: string }> = (message, { expanded, outputPad }, theme) => {
	let text = theme.fg("dim", "memory: reminder to save what was promised");
	if (expanded) text += `\n${theme.fg("dim", textOf(message.content))}`;
	const box = new Box(outputPad, 1, (t) => theme.bg("customMessageBg", t));
	box.addChild(new Text(text, 0, 0));
	return box;
};
