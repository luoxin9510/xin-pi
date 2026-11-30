/**
 * A tool call's arguments are sent to the provider exactly as the model produced them, live and after a resume.
 * Argument coercion (`prepareArguments`, schema coercion) works on a copy; it must not rewrite the assistant message,
 * or the live request (coerced) differs from the one after a restart (as persisted) and the prompt cache breaks.
 */

import { join } from "node:path";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentTool } from "xpi-agent-core";
import { fauxAssistantMessage, fauxToolCall, type Message } from "xpi-ai";
import { SessionManager } from "../../src/core/session-manager.ts";
import { createHarness, type Harness } from "./harness.ts";

const EDITS = JSON.stringify([{ oldText: "alpha", newText: "ALPHA" }]);

/** A custom tool whose `prepareArguments` mutates its input in place and parses a stringified array. */
const mutating: AgentTool = {
	name: "mutating",
	label: "Mutating",
	description: "Parses a stringified list in place",
	parameters: Type.Object({ items: Type.Array(Type.String()) }),
	prepareArguments: (args) => {
		const a = args as { items: unknown };
		if (typeof a.items === "string") a.items = JSON.parse(a.items);
		return a as never;
	},
	execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
};

describe("tool-call arguments after a resume", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	async function open(sessionManager?: SessionManager, custom = false) {
		// `tools` replaces the built-ins, so the edit case runs without it.
		const harness = await createHarness({
			...(custom ? { tools: [mutating] } : {}),
			...(sessionManager ? { sessionManager } : {}),
		});
		harnesses.push(harness);
		return harness;
	}

	function assistantToolCalls(messages: Message[]): string {
		return JSON.stringify(messages.find((m) => m.role === "assistant"));
	}

	for (const [name, args] of [
		["edit", { path: "a.txt", edits: EDITS }],
		["mutating", { items: '["a","b"]' }],
	] as const) {
		it(`sends the ${name} call as emitted, live and after the session is reloaded`, async () => {
			const first = await open();
			const sm = SessionManager.create(first.tempDir, join(first.tempDir, "sessions"));
			const writer = await open(sm, name === "mutating");
			const live: Message[][] = [];
			writer.setResponses([
				fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" }),
				(context) => {
					live.push(structuredClone(context.messages));
					return fauxAssistantMessage("done");
				},
			]);
			await writer.session.prompt("go");
			const file = writer.sessionManager.getSessionFile();
			expect(file).toBeDefined();

			const resumed = await open(SessionManager.open(file!), name === "mutating");
			const after: Message[][] = [];
			resumed.setResponses([
				(context) => {
					after.push(structuredClone(context.messages));
					return fauxAssistantMessage("again");
				},
			]);
			await resumed.session.prompt("next");

			expect(live).toHaveLength(1);
			expect(after).toHaveLength(1);
			// The model's own arguments, string included.
			const sent = live[0].flatMap((m) => (m.role === "assistant" ? m.content : []));
			const call = sent.find((block) => block.type === "toolCall");
			expect(call && "arguments" in call ? call.arguments : undefined).toEqual(args);
			expect(assistantToolCalls(after[0])).toBe(assistantToolCalls(live[0]));
		});
	}
});
