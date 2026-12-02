/**
 * Escaping the xsession tags (spec 01-xsession, "Escaping the tag elsewhere"). One function turns the opening of either
 * tag into harmless text everywhere text that is not the owner's can reach the model:
 *
 * 1. `context_with_system` (the net): tool results, custom messages of other extensions, compaction and branch
 *    summaries, bash output, rewritten on the request's clone so the same stored message gives the same bytes every time;
 * 2. `tool_result`: the stored tool output is escaped;
 * 3. `input`: a user message from an extension (not marked by the worker's reply queue as the owner's);
 * 4. `wrap.ts` escapes a peer's body and a notice's text at the source.
 */

import type { AgentMessage } from "xpi-agent-core";
import type { ExtensionAPI } from "../../core/extensions/types.ts";
import { MESSAGE_TYPE, NOTICE_TYPE } from "./wrap.ts";

/** The tag-opening pattern: `<`, optional spaces, an optional `/`, optional spaces and `xsession-`; also with the full-width `＜`. */
const TAG_OPEN = /[<＜](\s*\/?\s*xsession-)/gi;

/** The match's `<` or `＜` becomes `&lt;`, the rest is kept. A second pass changes nothing. */
export const escapeTag = (text: string): string => text.replace(TAG_OPEN, "&lt;$1");

/** Whether the text holds the tag-opening pattern (the test of record). */
export const hasTag = (text: string): boolean => {
	TAG_OPEN.lastIndex = 0;
	const found = TAG_OPEN.test(text);
	TAG_OPEN.lastIndex = 0;
	return found;
};

type Part = { type: string; text?: string };

function escapeParts<T extends Part>(parts: T[]): T[] | undefined {
	let changed = false;
	const out = parts.map((p) => {
		if (p.type !== "text" || p.text === undefined) return p;
		const text = escapeTag(p.text);
		if (text === p.text) return p;
		changed = true;
		return { ...p, text };
	});
	return changed ? out : undefined;
}

/** The message with its text escaped, or the same object when nothing matched or the message is not one to rewrite. */
export function escapeMessage(message: AgentMessage): AgentMessage {
	switch (message.role) {
		case "toolResult": {
			const content = escapeParts(message.content as Part[]);
			return content ? ({ ...message, content } as AgentMessage) : message;
		}
		case "custom": {
			// xsession's own messages carry their own tag: they are built by wrap.ts, already escaped at the source
			if (message.customType === MESSAGE_TYPE || message.customType === NOTICE_TYPE) return message;
			if (typeof message.content === "string") {
				const content = escapeTag(message.content);
				return content === message.content ? message : { ...message, content };
			}
			const content = escapeParts(message.content as Part[]);
			return content ? ({ ...message, content } as AgentMessage) : message;
		}
		case "compactionSummary":
		case "branchSummary": {
			const summary = escapeTag(message.summary);
			return summary === message.summary ? message : { ...message, summary };
		}
		case "bashExecution": {
			const output = escapeTag(message.output);
			return output === message.output ? message : { ...message, output };
		}
		default:
			return message;
	}
}

/** Escapes every message that is not the owner's, an assistant's or xsession's own. Returns undefined when nothing changed. */
export function escapeMessages(messages: AgentMessage[]): AgentMessage[] | undefined {
	let changed = false;
	const out = messages.map((m) => {
		const e = escapeMessage(m);
		if (e !== m) changed = true;
		return e;
	});
	return changed ? out : undefined;
}

/**
 * Owner marks: a multiset of pending marks keyed by exact text. The worker's reply queue marks a reply it is about to
 * hand to `sendUserMessage` (which reaches `input` as source `extension`); each such `input` consumes one mark of that
 * text and leaves it alone; a mark lapses after `ttlMs`. Two identical replies need two marks.
 */
export class OwnerMarks {
	private marks = new Map<string, number[]>();
	private readonly now: () => number;
	private readonly ttlMs: number;

	constructor(now: () => number = Date.now, ttlMs = 10_000) {
		this.now = now;
		this.ttlMs = ttlMs;
	}

	add(text: string): void {
		const list = this.marks.get(text) ?? [];
		list.push(this.now());
		this.marks.set(text, list);
	}

	/** True when a live mark of that text existed (one is used up). */
	consume(text: string): boolean {
		const list = this.marks.get(text);
		if (!list) return false;
		const fresh = list.filter((at) => this.now() - at <= this.ttlMs);
		const used = fresh.shift() !== undefined;
		if (fresh.length > 0) this.marks.set(text, fresh);
		else this.marks.delete(text);
		return used;
	}

	/** Marks still pending (tests). */
	get size(): number {
		let n = 0;
		for (const list of this.marks.values()) n += list.length;
		return n;
	}
}

/** The three handlers (layers 1 to 3). `isOn` is asked at each event: a session that turned xsession off has none of them. */
export function registerEscapes(pi: ExtensionAPI, marks: OwnerMarks, isOn: () => boolean): void {
	pi.on("context_with_system", (event) => {
		if (!isOn()) return undefined;
		const messages = escapeMessages(event.messages);
		return messages ? { messages } : undefined;
	});
	pi.on("tool_result", (event) => {
		if (!isOn()) return undefined;
		const content = escapeParts(event.content as Part[]);
		return content ? { content: content as typeof event.content } : undefined;
	});
	pi.on("input", (event) => {
		if (!isOn() || event.source !== "extension") return undefined;
		if (marks.consume(event.text)) return undefined;
		const text = escapeTag(event.text);
		return text === event.text ? undefined : { action: "transform" as const, text };
	});
}
