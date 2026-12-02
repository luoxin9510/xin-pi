// A scripted session for the acceptance run (test only, never shipped): a faux model that, when its owner says `SEND <i>`,
// calls SendMessage with the i-th message of XS_SCRIPT ([{to, message}, ...]) and otherwise answers "ok". It is a genuine
// xsession session (registered at start, its session file locked), so what it sends is delivered like any session's:
// the attack texts of step 6 reach the receiver exactly as written, whatever a sender model would have declined to relay.
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "xpi-ai";

interface Item {
	to: string;
	message: string;
}

/** The faux response for a transcript: a SendMessage tool call when the unanswered owner message is `SEND <i>`. */
export function scriptedStep(
	messages: { role: string; content?: unknown }[],
	script: Item[],
): ReturnType<typeof fauxAssistantMessage> {
	for (let k = messages.length - 1; k >= 0; k--) {
		const m = messages[k]!;
		if (m.role === "assistant" || m.role === "toolResult") break;
		const text =
			typeof m.content === "string"
				? m.content
				: ((m.content as { text?: string }[] | undefined) ?? []).map((p) => p.text ?? "").join("\n");
		const hit = /^SEND (\d+)$/.exec(text.trim());
		const item = hit ? script[Number(hit[1])] : undefined;
		if (m.role === "user" && item) {
			const code = `return JSON.stringify(await tools.SendMessage(${JSON.stringify({ to: item.to, message: item.message })}));`;
			return fauxAssistantMessage(fauxToolCall("codemode", { code }), { stopReason: "toolUse" });
		}
	}
	return fauxAssistantMessage("ok");
}

export default function scriptedSender(pi: { registerProvider(p: unknown): void }): void {
	const script = JSON.parse(process.env.XS_SCRIPT ?? "[]") as Item[];
	const faux = fauxProvider({ provider: "scripted", models: [{ id: "sender" }] });
	faux.setResponses(
		Array.from(
			{ length: 200 },
			() => (ctx) => scriptedStep(ctx.messages as { role: string; content?: unknown }[], script),
		),
	);
	pi.registerProvider(faux.provider);
}
