// A claim to remember with nothing saved (decision 54). When an assistant reply says it will remember something and no
// `memory__save` succeeded (saved or held for review) in the run, the owner sees one interface line and the next prompt
// carries one short appended `memory-reminder` message. No model call; the frozen index is never touched (decision 25).

import type { AgentMessage } from "xpi-agent-core";
import type { ExtensionAPI } from "../../core/extensions/types.ts";
import { isProtectEnforcing } from "../protect/dirs.ts";
import { REMINDER_TYPE } from "./inject.ts";
import type { Runtime } from "./runtime.ts";
import { say } from "./runtime.ts";

/** The phrases that count as a claim to remember, matched on the reply with quotes and code removed. */
export const CLAIM_PATTERNS: readonly RegExp[] = [
	// English (apostrophes are normalised to ' first)
	/\bi(?:'ll| will| shall)\s+(?:\w+\s+)?remember\b/i,
	/\bi(?:'ll| will| shall)\s+(?:\w+\s+)?(?:keep|bear) (?:that|this|it) in mind\b/i,
	/\bi(?:'ll| will| shall)\s+(?:make a note|note (?:that|this|it) down)\b/i,
	/\bi(?:'ve| have)\s+noted\b/i,
	/\bnoted for (?:the )?next time\b/i,
	// Chinese
	/(?:^|[。！？!?\n，,；;、\s]|我|好的?)记住了(?![吗嘛么?？])/,
	/会记住/,
	/我会记得/,
	/记下了/,
	/(?:已经|已)记下/,
	/以后(?:都|会)按(?:你|这个|照)/,
	/下次会(?:先|直接|记得|按|用|改|注意)/,
];

/** Words that contain a negator character but negate nothing ("没问题，我会记住" without the comma, "不客气"). */
const NOT_NEGATION = /没问题|不管|不客气/g;

/** Where a clause ends: punctuation, or a word that turns the sentence ("I can't promise, but I'll remember"). */
const CLAUSE_END = /[.!?。！？\n,，;；:：]|\bbut\b|但|不过/i;

/** A negator earlier in the same clause cancels the claim ("I can't promise I'll remember", "不会记住"). */
const NEGATOR = /(?:\b(?:not|never|can't|cannot|won't|wouldn't|don't|unable|no promise)\b|n't\b|不|没|未|无法|别)/i;

/** Quoted spans, code and block quotes are not the assistant's own promise: the owner's words may contain the phrase. */
function withoutQuotes(text: string): string {
	return text
		.replace(/```[\s\S]*?```/g, " ")
		.replace(/`[^`\n]*`/g, " ")
		.replace(/^\s*>.*$/gm, " ")
		.replace(/"[^"\n]{0,1000}"/g, " ")
		.replace(/(?<!\w)'.*?'(?!\w)/g, " ")
		.replace(/[“][^”\n]*[”]/g, " ")
		.replace(/[「][^」\n]*[」]/g, " ")
		.replace(/[『][^』\n]*[』]/g, " ");
}

/** True when `text` holds an unnegated claim to remember. */
export function claimsToRemember(text: string): boolean {
	const clean = withoutQuotes(text.replace(/[‘’]/g, "'"));
	for (const pattern of CLAIM_PATTERNS) {
		const global = new RegExp(pattern.source, `${pattern.flags.replace("g", "")}g`);
		for (const match of clean.matchAll(global)) {
			const before = clean.slice(0, match.index);
			const clause = (before.split(CLAUSE_END).at(-1) ?? "").replace(NOT_NEGATION, " ");
			if (!NEGATOR.test(clause + match[0])) return true;
		}
	}
	return false;
}

const assistantText = (message: AgentMessage): string | undefined => {
	if (message.role !== "assistant") return undefined;
	return message.content
		.flatMap((part) => (part.type === "text" ? [part.text] : []))
		.join("\n")
		.trim();
};

export const REMINDER_TEXT =
	"memory: your last reply said you would remember something, but nothing was saved. If it was a promise to remember and the owner meant it to last, save it now with memory__save; otherwise correct what you said. Ignore this if your reply was not a promise to remember.";

export function registerClaimNotice(pi: ExtensionAPI, rt: Runtime): void {
	// Once per owner prompt: a retry or stream recovery emits agent_start again, and a save before it still counts.
	pi.on("before_agent_start", () => {
		rt.savedThisRun = false;
		rt.claimedThisRun = false;
		return undefined;
	});
	// A retry continues with an empty message list, so a claim made before it is collected here, not at agent_end.
	// A reply that stopped for any other reason (error, abort, truncation) may be discarded or retried and is not counted.
	pi.on("message_end", (event) => {
		const message = event.message;
		if (message.role !== "assistant") return;
		if (message.stopReason !== "stop" && message.stopReason !== "toolUse") return;
		const text = assistantText(message);
		if (text !== undefined && claimsToRemember(text)) rt.claimedThisRun = true;
		return undefined;
	});
	pi.on("agent_end", (event, ctx) => {
		// An end that will be retried is not the end of the prompt.
		if (event.willRetry) return;
		if (!rt.active || rt.savedThisRun || !rt.claimedThisRun) return;
		// willRetry does not cover compaction retry; a truncated final reply may be compacted and retried, so stay quiet.
		const last = event.messages.at(-1);
		if (
			last?.role === "assistant" &&
			(last.stopReason === "aborted" || last.stopReason === "error" || last.stopReason === "length")
		)
			return;
		rt.claimedThisRun = false;
		if (!rt.writable || !isProtectEnforcing()) {
			say(
				ctx,
				"the reply said it will remember something, but memory is read-only here, so nothing was saved",
				"warning",
			);
			return;
		}
		say(
			ctx,
			"the reply said it will remember something, but nothing was saved (/memory shows what is stored)",
			"warning",
		);
		try {
			void Promise.resolve(
				pi.sendMessage(
					{
						customType: REMINDER_TYPE,
						content: REMINDER_TEXT,
						display: true,
						details: { at: new Date().toISOString() },
					},
					{ deliverAs: "nextTurn" },
				),
			).catch(() => {});
		} catch {}
	});
}
