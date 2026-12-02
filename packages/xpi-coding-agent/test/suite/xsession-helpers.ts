// Helpers for the xsession suites: a fake daemon connection (what `XsessionClient` and the tools need of a
// `DaemonClient`), a session built with `builtin:xsession`, and what the faux provider received.
import { Type } from "typebox";
import type { AssistantMessage } from "xpi-ai";
import { fauxAssistantMessage, getCurrentSystemPrompt, getCurrentTools, type TranscriptContext } from "xpi-ai";
import type { DaemonClient, DaemonEvent } from "xpi-roost";
import type { ExtensionAPI } from "../../src/core/extensions/types.ts";
import { createXsessionExtension, type XsessionDeps } from "../../src/extensions/xsession/index.ts";
import { slot } from "../../src/extensions/xsession/slot.ts";
import { createHarness, createTestUiContext, type Harness, type HarnessOptions } from "./harness.ts";

export type Handler = (args: Record<string, unknown>) => unknown;

/** What the extension sees of a `DaemonClient`: requests answered by `handlers`, events pushed with `emit`. */
export class FakeDaemon {
	requests: { op: string; args: Record<string, unknown> }[] = [];
	handlers: Record<string, Handler> = {};
	private listeners = new Set<(e: DaemonEvent) => void>();
	private closers = new Set<() => void>();
	isClosed = false;
	address: string;

	constructor(address = "roost:f0000001") {
		this.address = address;
	}

	async request(op: string, args: Record<string, unknown>): Promise<unknown> {
		this.requests.push({ op, args });
		const h = this.handlers[op];
		if (h) return h(args);
		if (op === "xs-register")
			return {
				address: this.address,
				name: String(args.name),
				ref: this.address.slice(-6),
				verified: true,
				held: 0,
				queued: 0,
				secret: "s",
			};
		if (op === "xs-list") return { self: row(this.address, "me"), sessions: [] };
		if (op === "xs-send")
			return {
				status: "queued",
				id: "m-0000aaaa",
				to: { address: "roost:3fa91c2e", name: "api", ref: "3fa91c" },
				target: "idle",
			};
		return {};
	}

	onEvent(l: (e: DaemonEvent) => void): () => void {
		this.listeners.add(l);
		return () => this.listeners.delete(l);
	}

	onClose(l: () => void): () => void {
		this.closers.add(l);
		return () => this.closers.delete(l);
	}

	close(): void {
		this.isClosed = true;
	}

	emit(e: DaemonEvent): void {
		for (const l of this.listeners) l(e);
	}

	of(op: string): Record<string, unknown>[] {
		return this.requests.filter((r) => r.op === op).map((r) => r.args);
	}
}

export const row = (address: string, name: string) => ({
	address,
	name,
	ref: address.slice(-6),
	type: "foreground" as const,
	status: "idle" as const,
	cwd: "/work",
	summary: null,
	inbound: "accept" as const,
});

let seq = 0;
export const deliver = (text: string, over: Record<string, unknown> = {}): DaemonEvent =>
	({
		event: "xs-deliver",
		to: "roost:f0000001",
		id: `m-${(++seq).toString(16).padStart(8, "0")}`,
		seq,
		from: { address: "roost:3fa91c2e", name: "api" },
		hops: 1,
		text,
		...over,
	}) as DaemonEvent;

export const note = (kind: string, over: Record<string, unknown> = {}): DaemonEvent =>
	({
		event: "xs-note",
		to: "roost:f0000001",
		id: `n-${(++seq).toString(16).padStart(8, "0")}`,
		kind,
		about: "m-0000aaaa",
		peer: { address: "roost:3fa91c2e", name: "api" },
		...over,
	}) as DaemonEvent;

export interface Seen {
	messages: string[];
	roles: string[];
	system: string;
	tools: string[];
}

/** A faux response that records the request and answers "ok". */
export function recorder(seen: Seen[], answer = "ok"): (context: TranscriptContext) => AssistantMessage {
	return (context) => {
		seen.push({
			messages: context.messages.map((m) => JSON.stringify(m)),
			// the provider gets custom messages as user messages: tell xsession's by their tag
			roles: context.messages.map((m) => {
				const text = JSON.stringify(m);
				if (m.role === "user" && text.includes("<xsession-message ")) return "custom:xsession-message";
				if (m.role === "user" && text.includes("<xsession-notice ")) return "custom:xsession-notice";
				return m.role;
			}),
			system: getCurrentSystemPrompt(context.messages),
			tools: getCurrentTools(context.messages).map((t) => `${t.name}:${t.description}`),
		});
		return fauxAssistantMessage(answer);
	};
}

export const until = async (fn: () => unknown, timeout = 3000): Promise<void> => {
	const start = Date.now();
	while (!fn()) {
		if (Date.now() - start > timeout) throw new Error("until: timed out");
		await new Promise((r) => setTimeout(r, 10));
	}
};

export interface Setup {
	harness: Harness;
	daemon: FakeDaemon;
	notices: string[];
	pi: () => ExtensionAPI;
}

/** A session with builtin:xsession on a fake daemon. */
export async function xsessionSession(
	o: {
		daemon?: FakeDaemon;
		mode?: "tui" | "print" | "rpc" | "json";
		settings?: HarnessOptions["settings"];
		factories?: HarnessOptions["extensionFactories"];
		sessionManager?: HarnessOptions["sessionManager"];
		deps?: XsessionDeps;
		tools?: string[];
		registered?: boolean;
	} = {},
): Promise<Setup> {
	const daemon = o.daemon ?? new FakeDaemon();
	const notices: string[] = [];
	let api: ExtensionAPI | undefined;
	const harness = await createHarness({
		initialActiveToolNames: o.tools ?? ["wait_tool"],
		extensionFactories: [
			(pi: ExtensionAPI) => {
				api = pi;
				pi.registerTool({
					name: "wait_tool",
					label: "wait",
					description: "A tool the test hooks.",
					parameters: Type.Object({}),
					exposure: "direct",
					effect: "read",
					execute: async () => {
						await hooks.onTool?.();
						return { content: [{ type: "text", text: "tool done" }], details: {} };
					},
				});
			},
			createXsessionExtension({
				foreground: {
					connect: async () => daemon as unknown as DaemonClient,
					socketExists: () => true,
					socketPath: () => "/tmp/none.sock",
				},
				...o.deps,
			}),
			...(o.factories ?? []),
		],
		...(o.settings ? { settings: o.settings } : {}),
		...(o.sessionManager ? { sessionManager: o.sessionManager } : {}),
	});
	await harness.session.bindExtensions({
		uiContext: createTestUiContext({ notify: (m) => notices.push(m) }),
		mode: o.mode ?? "tui",
	});
	if (o.registered !== false && o.mode !== "print") await until(() => daemon.of("xs-register").length > 0);
	return { harness, daemon, notices, pi: () => api as ExtensionAPI };
}

/** What the test's own tool does when the model calls it. */
export const hooks: { onTool?: () => unknown } = {};

export const resetSlot = (): void => {
	const s = slot();
	s.xsession = undefined;
	s.subagent = undefined;
	s.worker = undefined;
	s.workerEvents = undefined;
	s.fg?.close();
	s.fg = undefined;
};
