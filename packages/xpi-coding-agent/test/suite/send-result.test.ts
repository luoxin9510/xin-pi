// `pi.sendMessage` / `pi.sendUserMessage` return a never-rejecting Promise<SendResult> that resolves once, with the
// outcome per path (spec xpi-loop, "Tick delivery"). Faux model.

import { afterEach, describe, expect, it } from "vitest";
import { fauxAssistantMessage } from "xpi-ai";
import type { ExtensionAPI, SendResult } from "../../src/core/extensions/types.ts";
import { createTestExtensionsResult, createTestResourceLoader } from "../utilities.ts";
import { createHarness, type Harness } from "./harness.ts";

const harnesses: Harness[] = [];
afterEach(() => {
	while (harnesses.length > 0) harnesses.pop()?.cleanup();
});

function gate() {
	let open!: () => void;
	const opened = new Promise<void>((resolve) => {
		open = resolve;
	});
	return { opened, open };
}

async function setup(options: { extra?: (pi: ExtensionAPI) => void; auth?: boolean } = {}) {
	let api!: ExtensionAPI;
	const extensionsResult = await createTestExtensionsResult([
		(pi: ExtensionAPI) => {
			api = pi;
			pi.registerCommand("hello", { description: "Hello", handler: async () => {} });
			options.extra?.(pi);
		},
	]);
	const harness = await createHarness({
		resourceLoader: createTestResourceLoader({ extensionsResult }),
		withConfiguredAuth: options.auth ?? true,
	});
	harnesses.push(harness);
	await harness.session.bindExtensions({ mode: "rpc" });
	return { harness, api };
}

/** Whether `promise` has settled by now. */
async function settledNow(promise: Promise<unknown>): Promise<boolean> {
	let done = false;
	void promise.then(
		() => {
			done = true;
		},
		() => {
			done = true;
		},
	);
	for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
	return done;
}

const idle = async (h: Harness) => {
	await new Promise((resolve) => setImmediate(resolve));
	await h.session.waitForIdle();
};

describe("SendResult: user path", () => {
	it("started: resolves when the run starts, not when it ends", async () => {
		const g = gate();
		const t = await setup();
		t.harness.setResponses([
			async () => {
				await g.opened;
				return fauxAssistantMessage("done");
			},
		]);
		const result = t.api.sendUserMessage("hi");
		await expect(result).resolves.toEqual({ started: true, outcome: "started" });
		expect(t.harness.session.isStreaming).toBe(true);
		g.open();
		await idle(t.harness);
	});

	it("queued: a message sent while a run goes (steer and followUp)", async () => {
		const g = gate();
		const t = await setup();
		t.harness.setResponses([
			async () => {
				await g.opened;
				return fauxAssistantMessage("done");
			},
			fauxAssistantMessage("more"),
			fauxAssistantMessage("more"),
		]);
		await t.api.sendUserMessage("first");
		await expect(t.api.sendUserMessage("a", { deliverAs: "steer" })).resolves.toEqual({
			started: false,
			outcome: "queued",
		});
		await expect(t.api.sendUserMessage("b", { deliverAs: "followUp" })).resolves.toEqual({
			started: false,
			outcome: "queued",
		});
		g.open();
		await idle(t.harness);
	});

	it("handled: an input handler or an extension command consumed it", async () => {
		const t = await setup({
			extra: (pi) =>
				void pi.on("input", (e) => (e.text === "eat me" ? { action: "handled" } : { action: "continue" })),
		});
		await expect(t.api.sendUserMessage("eat me")).resolves.toEqual({ started: false, outcome: "handled" });
		await expect(t.api.sendUserMessage("/hello", { expandPromptTemplates: true })).resolves.toEqual({
			started: false,
			outcome: "handled",
		});
		expect(t.harness.faux.state.callCount).toBe(0);
	});

	it("failed: with no auth, with the error; it does not reject", async () => {
		const t = await setup({ auth: false });
		const result = await t.api.sendUserMessage("hi");
		expect(result.started).toBe(false);
		expect(result.outcome).toBe("failed");
		expect(result.error).toBeTruthy();
	});

	it("failed: streaming with no way to queue it", async () => {
		const g = gate();
		const t = await setup();
		t.harness.setResponses([
			async () => {
				await g.opened;
				return fauxAssistantMessage("done");
			},
		]);
		await t.api.sendUserMessage("first");
		const result = await t.api.sendUserMessage("second");
		expect(result).toMatchObject({ started: false, outcome: "failed" });
		g.open();
		await idle(t.harness);
	});

	it("a failure is also reported to the extension error listeners, as before", async () => {
		const t = await setup({ auth: false });
		const errors: string[] = [];
		t.harness.session.extensionRunner.onError((e) => errors.push(`${e.event}: ${e.error}`));
		await t.api.sendUserMessage("hi");
		expect(errors[0]).toMatch(/^send_user_message: /);
	});
});

describe("SendResult: custom message path", () => {
	const message = { customType: "x.note", content: "note", display: true };

	it("started: idle and triggerTurn, resolved on onStarted before the run ends", async () => {
		const g = gate();
		const t = await setup();
		t.harness.setResponses([
			async () => {
				await g.opened;
				return fauxAssistantMessage("done");
			},
		]);
		await expect(t.api.sendMessage(message, { triggerTurn: true })).resolves.toEqual({
			started: true,
			outcome: "started",
		});
		expect(t.harness.session.isStreaming).toBe(true);
		g.open();
		await idle(t.harness);
	});

	it("queued: nextTurn, and steer / followUp while a run goes", async () => {
		const g = gate();
		const t = await setup();
		t.harness.setResponses([
			async () => {
				await g.opened;
				return fauxAssistantMessage("done");
			},
			fauxAssistantMessage("more"),
		]);
		await expect(t.api.sendMessage(message, { deliverAs: "nextTurn" })).resolves.toEqual({
			started: false,
			outcome: "queued",
		});
		await t.api.sendUserMessage("first");
		await expect(t.api.sendMessage(message, { triggerTurn: true })).resolves.toEqual({
			started: false,
			outcome: "queued",
		});
		await expect(t.api.sendMessage(message, { deliverAs: "followUp", triggerTurn: true })).resolves.toEqual({
			started: false,
			outcome: "queued",
		});
		g.open();
		await idle(t.harness);
	});

	it("appended: triggerTurn false, idle or during a run", async () => {
		const g = gate();
		const t = await setup();
		t.harness.setResponses([
			async () => {
				await g.opened;
				return fauxAssistantMessage("done");
			},
		]);
		await expect(t.api.sendMessage(message)).resolves.toEqual({ started: false, outcome: "appended" });
		await t.api.sendUserMessage("first");
		await expect(t.api.sendMessage(message, { triggerTurn: false })).resolves.toEqual({
			started: false,
			outcome: "appended",
		});
		g.open();
		await idle(t.harness);
	});

	it("failed: _prepareRun throws; the promise resolves, it does not reject", async () => {
		const t = await setup();
		(t.harness.session as unknown as { _prepareRun: () => Promise<never> })._prepareRun = async () => {
			throw new Error("prepare broke");
		};
		await expect(t.api.sendMessage(message, { triggerTurn: true })).resolves.toEqual({
			started: false,
			outcome: "failed",
			error: "prepare broke",
		});
	});

	it("keeps the first outcome: a run that fails after it started is still `started`", async () => {
		const t = await setup();
		t.harness.setResponses([
			() => {
				throw new Error("provider down");
			},
		]);
		const result = await t.api.sendMessage(message, { triggerTurn: true });
		expect(result).toEqual({ started: true, outcome: "started" });
		await idle(t.harness);
	});
});

describe("SendResult: a send made while agent_settled handlers run", () => {
	it("resolves when the deferred step runs (custom message), and does not hang", async () => {
		let pending: Promise<SendResult> | undefined;
		let early: boolean | undefined;
		const t = await setup({
			extra: (pi) =>
				void pi.on("agent_settled", () => {
					if (pending) return;
					pending = pi.sendMessage({ customType: "x.note", content: "n", display: true }, { triggerTurn: true });
					void settledNow(pending).then((done) => {
						early = done;
					});
				}),
		});
		t.harness.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);
		await t.api.sendUserMessage("go");
		await idle(t.harness);
		await new Promise((resolve) => setTimeout(resolve, 20));
		await idle(t.harness);
		expect(pending).toBeDefined();
		await expect(pending).resolves.toEqual({ started: true, outcome: "started" });
		expect(t.harness.faux.state.callCount).toBe(2);
		expect(early).toBeDefined();
	});

	it("resolves when the deferred step runs (user message)", async () => {
		let pending: Promise<SendResult> | undefined;
		const t = await setup({
			extra: (pi) =>
				void pi.on("agent_settled", () => {
					if (!pending) pending = pi.sendUserMessage("again");
				}),
		});
		t.harness.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);
		await t.api.sendUserMessage("go");
		await idle(t.harness);
		await new Promise((resolve) => setTimeout(resolve, 20));
		await idle(t.harness);
		await expect(pending).resolves.toEqual({ started: true, outcome: "started" });
		expect(t.harness.faux.state.callCount).toBe(2);
	});

	it("a deferred step that fails resolves `failed` instead of hanging or rejecting", async () => {
		let pending: Promise<SendResult> | undefined;
		const t = await setup({
			extra: (pi) =>
				void pi.on("agent_settled", () => {
					if (pending) return;
					const session = t.harness.session as unknown as { _prepareRun: () => Promise<never> };
					session._prepareRun = async () => {
						throw new Error("deferred broke");
					};
					pending = pi.sendMessage({ customType: "x.note", content: "n", display: true }, { triggerTurn: true });
				}),
		});
		t.harness.setResponses([fauxAssistantMessage("one")]);
		await t.api.sendUserMessage("go");
		await idle(t.harness);
		await new Promise((resolve) => setTimeout(resolve, 20));
		await expect(pending).resolves.toMatchObject({ started: false, outcome: "failed", error: "deferred broke" });
	});

	it("a deferred action that throws does not keep the later ones from running", async () => {
		let pending: Promise<SendResult> | undefined;
		const t = await setup({
			extra: (pi) =>
				void pi.on("agent_settled", () => {
					if (pending) return;
					const session = t.harness.session as unknown as { _prepareRun: () => Promise<never> };
					session._prepareRun = async () => {
						throw new Error("deferred broke");
					};
					// a public send has no result to settle: its error is reported, and the next action still runs
					void t.harness.session
						.sendCustomMessage({ customType: "x.note", content: "a", display: true }, { triggerTurn: true })
						.catch(() => {});
					pending = pi.sendMessage({ customType: "x.note", content: "b", display: true }, { triggerTurn: true });
				}),
		});
		const errors: string[] = [];
		t.harness.session.extensionRunner.onError((e) => errors.push(e.event));
		t.harness.setResponses([fauxAssistantMessage("one")]);
		await t.api.sendUserMessage("go");
		await idle(t.harness);
		await new Promise((resolve) => setTimeout(resolve, 20));
		await expect(pending).resolves.toMatchObject({ started: false, outcome: "failed" });
		expect(errors).toContain("agent_settled_deferred");
	});
});
