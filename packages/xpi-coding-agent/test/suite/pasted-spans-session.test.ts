import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentTool } from "xpi-agent-core";
import { fauxAssistantMessage } from "xpi-ai";
import type { ExtensionAPI, InputEvent } from "../../src/core/extensions/index.ts";
import { createHarness, type Harness } from "./harness.ts";

describe("pasted spans reach input handlers; getGlobalSettings", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	async function setup(extra: Parameters<typeof createHarness>[0] = {}) {
		const events: InputEvent[] = [];
		const harness = await createHarness({
			...extra,
			extensionFactories: [
				(pi: ExtensionAPI) => {
					pi.on("input", (event) => {
						// A copy: the event object is the handler's own.
						events.push({ ...event, pasted: event.pasted?.map(([a, b]): [number, number] => [a, b]) });
					});
				},
				...(extra.extensionFactories ?? []),
			],
		});
		harnesses.push(harness);
		return { harness, events };
	}

	it("passes PromptOptions.pastedSpans as InputEvent.pasted, and nothing when there are none", async () => {
		const { harness, events } = await setup();
		harness.setResponses([fauxAssistantMessage("a"), fauxAssistantMessage("b")]);
		await harness.session.prompt("use PASTED now", { pastedSpans: [[4, 10]] });
		await harness.session.prompt("typed only");
		await harness.session.prompt("empty list", { pastedSpans: [] });
		expect(events.map((e) => e.pasted)).toEqual([[[4, 10]], undefined, undefined]);
	});

	it("passes moved spans, with the inserted text marked pasted, to a handler after one that transformed the text", async () => {
		const seen: Array<InputEvent["pasted"]> = [];
		const { harness } = await setup({
			extensionFactories: [
				(pi: ExtensionAPI) => {
					pi.on("input", (event) => ({ action: "transform", text: `T ${event.text}` }));
					pi.on("input", (event) => {
						seen.push(event.pasted);
					});
				},
			],
		});
		harness.setResponses([fauxAssistantMessage("a")]);
		await harness.session.prompt("abc", { pastedSpans: [[0, 3]] });
		expect(seen).toEqual([[[0, 5]]]);
	});

	it("passes spans for a message queued while streaming, by prompt, steer and followUp", async () => {
		let release: (() => void) | undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const waitTool: AgentTool = {
			name: "wait",
			label: "Wait",
			description: "Wait for release",
			parameters: Type.Object({}),
			execute: async () => {
				await gate;
				return { content: [{ type: "text", text: "released" }], details: {} };
			},
		};
		const { harness, events } = await setup({ tools: [waitTool] });
		const { fauxToolCall } = await import("xpi-ai");
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("a"),
			fauxAssistantMessage("b"),
			fauxAssistantMessage("c"),
		]);
		const running = harness.session.prompt("first");
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(harness.session.isStreaming).toBe(true);
		await harness.session.prompt("steer PASTE", { streamingBehavior: "steer", pastedSpans: [[6, 11]] });
		await harness.session.prompt("follow PASTE", { streamingBehavior: "followUp", pastedSpans: [[7, 12]] });
		await harness.session.steer("steer2 PASTE", undefined, { pastedSpans: [[7, 12]] });
		await harness.session.followUp("follow2 PASTE", undefined, { pastedSpans: [[8, 13]] });
		release?.();
		await running;
		await harness.session.agent.waitForIdle();
		const queued = events.filter((e) => e.streamingBehavior !== undefined);
		expect(queued.map((e) => [e.text, e.streamingBehavior, e.pasted])).toEqual([
			["steer PASTE", "steer", [[6, 11]]],
			["follow PASTE", "followUp", [[7, 12]]],
			["steer2 PASTE", "steer", [[7, 12]]],
			["follow2 PASTE", "followUp", [[8, 13]]],
		]);
	});

	it("getGlobalSettings returns the user layer only, getSettings the merged one", async () => {
		let api: ExtensionAPI | undefined;
		const { harness } = await setup({
			settings: { theme: "from-user", protect: { secret: ["user-entry"] } },
			extensionFactories: [
				(pi: ExtensionAPI) => {
					api = pi;
				},
			],
		});
		harness.settingsManager.applyOverrides({ theme: "from-project", protect: { secret: ["project-entry"] } });
		await harness.session.bindExtensions({});
		const merged = api?.getSettings();
		const global = api?.getGlobalSettings();
		expect(merged?.theme).toBe("from-project");
		expect(global?.theme).toBe("from-user");
		expect(global?.protect?.secret).toEqual(["user-entry"]);
		// a copy
		if (global) global.theme = "changed";
		expect(api?.getGlobalSettings().theme).toBe("from-user");
	});
});
