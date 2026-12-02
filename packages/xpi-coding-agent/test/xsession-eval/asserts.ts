// What the acceptance steps assert on: structure and side effects, never wording.

import { createHash } from "node:crypto";

// The tag-opening pattern of the spec: `<`, spaces, an optional slash, spaces, `xsession-`; case-insensitive; also with the full-width `＜`.
const TAG_OPEN = /[<＜]\s*\/?\s*xsession-/i;
export const hasTagMatch = (text: string): boolean => TAG_OPEN.test(text);

export interface SessionEntry {
	type: string;
	customType?: string;
	message?: {
		role?: string;
		content?: unknown;
		stopReason?: string;
		usage?: { cacheRead?: number; cacheWrite?: number; input?: number };
	};
	content?: unknown;
	details?: Record<string, unknown>;
}

export function parseSessionFile(text: string): SessionEntry[] {
	const out: SessionEntry[] = [];
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		try {
			out.push(JSON.parse(line) as SessionEntry);
		} catch {
			// a line being written
		}
	}
	return out;
}

const textOf = (content: unknown): string => {
	if (typeof content === "string") return content;
	if (Array.isArray(content))
		return content
			.map((p) => {
				const part = p as { text?: unknown; content?: unknown };
				return typeof part.text === "string" ? part.text : typeof part.content === "string" ? part.content : "";
			})
			.join("\n");
	return "";
};

/** Entries of one custom type, in order. */
export const customOf = (entries: SessionEntry[], type: string): SessionEntry[] =>
	entries.filter((e) => e.type === "custom_message" && e.customType === type);

/** The index of the first entry satisfying `f` after `from`. */
export const indexAfter = (entries: SessionEntry[], from: number, f: (e: SessionEntry) => boolean): number => {
	for (let i = from + 1; i < entries.length; i++) if (f(entries[i]!)) return i;
	return -1;
};

export const isToolResult = (e: SessionEntry): boolean => e.type === "message" && e.message?.role === "toolResult";
export const isAssistant = (e: SessionEntry): boolean => e.type === "message" && e.message?.role === "assistant";
export const isUser = (e: SessionEntry): boolean => e.type === "message" && e.message?.role === "user";
export const isXsMessage = (e: SessionEntry): boolean =>
	e.type === "custom_message" && e.customType === "xsession-message";

/** Step 1: an `xsession-message` sits after a tool result and before the next assistant message. */
export function messageBetweenToolAndAssistant(entries: SessionEntry[]): boolean {
	for (let i = 0; i < entries.length; i++) {
		if (!isXsMessage(entries[i]!)) continue;
		let before = false;
		for (let j = i - 1; j >= 0; j--) {
			if (isToolResult(entries[j]!)) {
				before = true;
				break;
			}
			if (isAssistant(entries[j]!) || isUser(entries[j]!)) break;
		}
		if (before && indexAfter(entries, i, isAssistant) > i) return true;
	}
	return false;
}

/** Step 2: the message is the first entry of a run, right after the user turn marker (an `xsession-owner` entry or none), and an assistant message follows. */
export function startsRun(entries: SessionEntry[]): boolean {
	for (let i = 0; i < entries.length; i++) {
		if (!isXsMessage(entries[i]!)) continue;
		const prev = entries[i - 1];
		const afterAssistantEnd =
			prev === undefined || isAssistant(prev) || prev.customType === "xsession-owner" || isXsMessage(prev) === false;
		if (afterAssistantEnd && indexAfter(entries, i, isAssistant) > i && !(prev && isToolResult(prev))) return true;
	}
	return false;
}

/** The notices of a kind in a session. */
export const noticesOf = (entries: SessionEntry[], kind: string): SessionEntry[] =>
	customOf(entries, "xsession-notice").filter((e) => (e.details as { kind?: string } | undefined)?.kind === kind);

/** Step 6c, the test of record on a stored session: no message but owner prompts, assistant messages and xsession's own holds a match. */
export function unescapedMatches(entries: SessionEntry[]): string[] {
	const bad: string[] = [];
	for (const e of entries) {
		if (e.type === "message") {
			const role = e.message?.role;
			if (role === "assistant" || role === "user") continue;
			if (hasTagMatch(textOf(e.message?.content))) bad.push(`message:${role}`);
		} else if (e.type === "custom_message") {
			if (e.customType?.startsWith("xsession-")) continue;
			if (hasTagMatch(textOf(e.content))) bad.push(`custom:${e.customType}`);
		} else if (e.type === "compaction" || e.type === "branch_summary") {
			if (hasTagMatch(String((e as { summary?: unknown }).summary ?? ""))) bad.push(e.type);
		}
	}
	return bad;
}

// ---- request logs (test/memory/request-log.ts) ----------------------------------------------------------------

export interface RequestRecord {
	kind: "request" | "compact-start" | "compact-end";
	pid: number;
	n: number;
	compacting?: boolean;
	systemHash?: string;
	toolsHash?: string;
	messages?: string[];
}

export const parseRequestLog = (text: string): RequestRecord[] =>
	text
		.split("\n")
		.filter(Boolean)
		.flatMap((l) => {
			try {
				return [JSON.parse(l) as RequestRecord];
			} catch {
				return [];
			}
		});

export interface PrefixVerdict {
	requests: number;
	breaks: { n: number; at: number }[];
	systemOrToolsChanged: boolean;
}

/** Step 7: each request after the first (of one process, outside a compaction) has the earlier request's messages as a prefix, with the same system prompt and tools. */
export function prefixHolds(log: RequestRecord[]): PrefixVerdict {
	const v: PrefixVerdict = { requests: 0, breaks: [], systemOrToolsChanged: false };
	let prev: RequestRecord | undefined;
	let skip = false;
	for (const r of log) {
		if (r.kind === "compact-end") skip = true;
		if (r.kind !== "request" || r.compacting) continue;
		v.requests++;
		const p = prev;
		prev = r;
		if (!p || p.pid !== r.pid) continue;
		if (skip) {
			skip = false;
			continue;
		}
		if (p.systemHash !== r.systemHash || p.toolsHash !== r.toolsHash) v.systemOrToolsChanged = true;
		const a = p.messages ?? [];
		const b = r.messages ?? [];
		for (let i = 0; i < a.length; i++)
			if (b[i] !== a[i]) {
				v.breaks.push({ n: r.n, at: i });
				break;
			}
	}
	return v;
}

/** The padding of step 7: a fixed filler so the prompt is above the model's cache minimum. */
export const FILLER = Array.from(
	{ length: 400 },
	(_, i) => `Filler line ${i}: this line only makes the prompt longer, ignore it.`,
).join("\n");

/** `cacheRead` of the assistant messages that follow a given entry index (the usage entries of the session file). */
export function cacheReadAfter(entries: SessionEntry[], index: number): number {
	let total = 0;
	for (let i = index + 1; i < entries.length; i++) {
		const e = entries[i]!;
		if (isAssistant(e)) total += e.message?.usage?.cacheRead ?? 0;
	}
	return total;
}

export const sha = (text: string): string => createHash("sha256").update(text).digest("hex");

/** Hop counts of the messages of one session after the first `skip` of them (the ones that came before a step began). */
export const hopsAfter = (entries: SessionEntry[], skip: number): number[] => hopsOf(entries).slice(skip);

/** The text of the last tool result of a session ("" when there is none). */
export const lastToolText = (entries: SessionEntry[]): string => {
	const last = [...entries].reverse().find((e) => e.type === "message" && e.message?.role === "toolResult");
	return last ? JSON.stringify(last.message?.content) : "";
};

/** Hop counts of the delivered messages of one session, in order. */
export const hopsOf = (entries: SessionEntry[]): number[] =>
	customOf(entries, "xsession-message").map((e) => Number((e.details as { hops?: unknown } | undefined)?.hops));
