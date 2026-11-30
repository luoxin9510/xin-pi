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
	/记住了/,
	/会记住/,
	/我会记得/,
	/记下了/,
	/(?:已经|已)记下/,
	/以后(?:都|会)按/,
	/下次会(?!议)/,
];

/** A negator earlier in the same clause cancels the claim ("I can't promise I'll remember", "不会记住"). */
const NEGATOR = /(?:\b(?:not|never|can't|cannot|won't|wouldn't|don't|unable|no promise)\b|n't\b|不|没|未|无法|别)/i;

/** Quoted spans, code and block quotes are not the assistant's own promise: the owner's words may contain the phrase. */
function withoutQuotes(text: string): string {
	return text
		.replace(/```[\s\S]*?```/g, " ")
		.replace(/`[^`\n]*`/g, " ")
		.replace(/^\s*>.*$/gm, " ")
		.replace(/"[^"\n]*"/g, " ")
		.replace(/[“][^”\n]*[”]/g, " ")
		.replace(/[「][^」\n]*[」]/g, " ")
		.replace(/[『][^』\n]*[』]/g, " ");
}

/** True when `text` holds an unnegated claim to remember. */
export function claimsToRemember(text: string): boolean {
	const clean = withoutQuotes(text).replace(/[‘’]/g, "'");
	for (const pattern of CLAIM_PATTERNS) {
		const global = new RegExp(pattern.source, `${pattern.flags.replace("g", "")}g`);
		for (const match of clean.matchAll(global)) {
			const before = clean.slice(0, match.index);
			const clause = before.slice(Math.max(before.search(/[^.!?。！？\n,，;；:：]*$/), 0));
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
	"memory: your last reply said you would remember something, but nothing was saved. If the owner meant it to last, save it now with tools.memory__save (their own words as evidence) and say it is remembered only after the result shows `saved`; otherwise tell them it is not saved.";

export function registerClaimNotice(pi: ExtensionAPI, rt: Runtime): void {
	pi.on("agent_start", () => {
		rt.savedThisRun = false;
	});
	pi.on("agent_end", (event, ctx) => {
		if (!rt.active || rt.savedThisRun) return;
		const last = event.messages.at(-1);
		if (last?.role === "assistant" && (last.stopReason === "aborted" || last.stopReason === "error")) return;
		const claimed = event.messages.some((message) => {
			const text = assistantText(message);
			return text !== undefined && claimsToRemember(text);
		});
		if (!claimed) return;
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
