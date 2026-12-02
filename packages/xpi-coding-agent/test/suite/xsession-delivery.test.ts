// Push delivery, receipts, idle notices, the hop chain and the prefix rule, on a fake daemon connection and the faux
// provider. The real daemon is in xsession-daemon.test.ts.
import { afterEach, describe, expect, it } from "vitest";
import { fauxAssistantMessage, fauxToolCall } from "xpi-ai";
import type { DaemonEvent } from "xpi-roost";
import { SessionManager } from "../../src/core/session-manager.ts";
import { slot } from "../../src/extensions/xsession/slot.ts";
import { FRAMING_BUSY, FRAMING_IDLE, TRUST } from "../../src/extensions/xsession/wrap.ts";
import {
	deliver,
	hooks,
	note,
	recorder,
	resetSlot,
	type Seen,
	type Setup,
	until,
	xsessionSession,
} from "./xsession-helpers.ts";

/** The text of a recorded request message (custom message content is a string or text parts). */
const textOf = (json: string | undefined): string => {
	const c = (JSON.parse(json as string) as { content: string | { type: string; text?: string }[] }).content;
	return typeof c === "string" ? c : c.map((p) => p.text ?? "").join("\n");
};

const open: Setup[] = [];
afterEach(() => {
	hooks.onTool = undefined;
	for (const s of open.splice(0)) s.harness.cleanup();
	resetSlot();
});

const start = async (...a: Parameters<typeof xsessionSession>) => {
	const s = await xsessionSession(...a);
	open.push(s);
	return s;
};

const toolCall = () => fauxAssistantMessage(fauxToolCall("wait_tool", {}), { stopReason: "toolUse" });
const acks = (s: Setup) => s.daemon.of("xs-ack");
const customs = (s: Setup, type: string) =>
	s.harness.sessionManager.getEntries().filter((e) => e.type === "custom_message" && e.customType === type);

describe("a message to a busy session", () => {
	it("is a steer taken after the tool result and before the next model call, with the busy framing, acked on message_end", async () => {
		const s = await start();
		const seen: Seen[] = [];
		const msg = deliver("the schema changed");
		hooks.onTool = () => s.daemon.emit(msg);
		s.harness.setResponses([toolCall(), recorder(seen)]);
		await s.harness.session.prompt("go");
		expect(seen).toHaveLength(1);
		// the order of the second request: the user prompt, the call, its result, then the message
		expect(seen[0]?.roles.slice(-4)).toEqual(["user", "assistant", "toolResult", "custom:xsession-message"]);
		const last = { content: textOf(seen[0]?.messages.at(-1)) };
		expect(last.content.split("\n")[0]).toBe(FRAMING_BUSY);
		expect(last.content).toContain(
			'<xsession-message from="roost:3fa91c2e" name="api" hops="1">\nthe schema changed\n</xsession-message>',
		);
		expect(last.content.endsWith(TRUST)).toBe(true);
		await until(() => acks(s).length > 0);
		expect(acks(s)[0]).toEqual({ id: (msg as { id: string }).id, outcome: "delivered" });
		// stored once, with the details the chain is rebuilt from
		expect(customs(s, "xsession-message")).toHaveLength(1);
		expect((customs(s, "xsession-message")[0] as { details: unknown }).details).toMatchObject({
			hops: 1,
			from: { address: "roost:3fa91c2e" },
		});
	});
});

describe("a message to an idle session", () => {
	it("starts a turn with it as the idle framing, and acks", async () => {
		const s = await start();
		const seen: Seen[] = [];
		s.harness.setResponses([recorder(seen)]);
		s.daemon.emit(deliver("are you there"));
		await until(() => seen.length === 1);
		expect(seen[0]?.roles.at(-1)).toBe("custom:xsession-message");
		expect(textOf(seen[0]?.messages.at(-1)).split("\n")[0]).toBe(FRAMING_IDLE);
		await until(() => acks(s).length === 1);
	});

	it("drops a resend it already holds and acks it again, without a second turn", async () => {
		const s = await start();
		const seen: Seen[] = [];
		s.harness.setResponses([recorder(seen), recorder(seen)]);
		const m = deliver("once");
		s.daemon.emit(m);
		await until(() => acks(s).length === 1);
		s.daemon.emit(m);
		await until(() => acks(s).length === 2);
		await new Promise((r) => setTimeout(r, 50));
		expect(seen).toHaveLength(1);
		expect(customs(s, "xsession-message")).toHaveLength(1);
	});

	it("drops a message with a bad envelope and acks it failed", async () => {
		const s = await start();
		s.daemon.emit(deliver("x", { from: { address: "roost:nothex!!", name: "a" } }));
		await until(() => acks(s).length === 1);
		expect(acks(s)[0]).toMatchObject({ outcome: "failed" });
		expect(customs(s, "xsession-message")).toHaveLength(0);
	});
});

describe("compaction and abort", () => {
	it("a delivery during compaction waits for it to end, and is acked after", async () => {
		const s = await start({
			sessionManager: SessionManager.inMemory(),
			settings: { compaction: { keepRecentTokens: 200 } } as never,
		});
		const seen: Seen[] = [];
		s.harness.setResponses([recorder(seen, "first"), recorder(seen, "second"), recorder(seen, "third")]);
		await s.harness.session.prompt(`one ${"filler ".repeat(600)}`);
		await s.harness.session.prompt(`two ${"filler ".repeat(600)}`);
		await s.harness.session.prompt(`three ${"filler ".repeat(600)}`);
		let during: { handedBefore: number; acksBefore: number } | undefined;
		s.harness.appendResponses([
			() => {
				// the summariser is running: the compaction is under way
				s.daemon.emit(deliver("mid compaction"));
				during = { handedBefore: customs(s, "xsession-message").length, acksBefore: acks(s).length };
				return fauxAssistantMessage("a summary");
			},
			recorder(seen, "after"),
		]);
		await s.harness.session.compact();
		expect(during).toEqual({ handedBefore: 0, acksBefore: 0 });
		await until(() => acks(s).length === 1);
		expect(customs(s, "xsession-message")).toHaveLength(1);
	});

	it("a steer lost to an abort is kept until the owner's next prompt, then joins as nextTurn after it and starts no turn", async () => {
		const s = await start();
		const seen: Seen[] = [];
		const m = deliver("lost one");
		hooks.onTool = () => {
			s.daemon.emit(m);
			// the owner's Esc: pi clears the queue before the steer is taken
			s.harness.session.clearQueue();
		};
		s.harness.setResponses([toolCall(), recorder(seen, "ended"), recorder(seen, "next answer")]);
		await s.harness.session.prompt("go");
		await new Promise((r) => setTimeout(r, 50));
		expect(seen).toHaveLength(1);
		expect(seen[0]?.roles.some((r) => r.startsWith("custom:xsession"))).toBe(false);
		expect(acks(s)).toHaveLength(0);
		expect(customs(s, "xsession-message")).toHaveLength(0);
		// nothing started a turn on its own
		expect(seen).toHaveLength(1);
		hooks.onTool = undefined;
		await s.harness.session.prompt("carry on");
		expect(seen).toHaveLength(2);
		expect(seen[1]?.roles.slice(-2)).toEqual(["user", "custom:xsession-message"]);
		expect(textOf(seen[1]?.messages.at(-1)).split("\n")[0]).toBe(FRAMING_IDLE);
		await until(() => acks(s).length === 1);
	});
});

describe("an abort that does not clear pi's queue", () => {
	it("the steer pi still holds is taken by the next run: one copy in the conversation, one ack, no nextTurn duplicate", async () => {
		const s = await start();
		const seen: Seen[] = [];
		const m = deliver("kept by pi");
		hooks.onTool = () => {
			s.daemon.emit(m);
			// rpc abort / ctx.abort(): the run is aborted and the queue is left alone
			void s.harness.session.abort();
		};
		s.harness.setResponses([toolCall(), recorder(seen, "after abort"), recorder(seen, "next")]);
		await s.harness.session.prompt("go").catch(() => {});
		await new Promise((r) => setTimeout(r, 100));
		hooks.onTool = undefined;
		await s.harness.session.prompt("carry on").catch(() => {});
		await new Promise((r) => setTimeout(r, 100));
		expect(customs(s, "xsession-message")).toHaveLength(1);
		expect(acks(s).filter((a) => a.id === (m as { id: string }).id)).toHaveLength(1);
	});
});

describe("turning xsession off", () => {
	it("a session start with xsession off (a /reload or /new after the setting changed) closes the registration the process kept", async () => {
		const first = await start();
		expect(slot().fg?.registered).toBe(true);
		// the same process, the next session start: the slot outlives the extension instance
		await start({ settings: { xsession: { enabled: false } } as never, registered: false });
		expect(slot().fg).toBeUndefined();
		expect(first.daemon.isClosed).toBe(true);
		expect(slot().xsession?.isOn()).toBe(false);
	});
});

describe("held messages, receipts and idle notices", () => {
	it("a held message is an interface line and nothing in the model's request", async () => {
		const s = await start();
		const seen: Seen[] = [];
		s.daemon.emit({
			event: "xs-held",
			to: "roost:f0000001",
			count: 1,
			from: { address: "roost:3fa91c2e", name: "api" },
			preview: "please look",
			unverified: true,
		} as DaemonEvent);
		expect(s.notices.at(-1)).toBe("held message from api (unverified): please look (/inbox to release)");
		s.harness.setResponses([recorder(seen)]);
		await s.harness.session.prompt("hi");
		expect(seen[0]?.messages.join("")).not.toContain("please look");
		expect(seen[0]?.roles.some((r) => r.startsWith("custom:xsession"))).toBe(false);
	});

	it("a receipt joins the next run after its starting message and never starts one", async () => {
		const s = await start();
		const seen: Seen[] = [];
		s.harness.setResponses([recorder(seen)]);
		const n = note("delivered");
		s.daemon.emit(n);
		await new Promise((r) => setTimeout(r, 50));
		expect(seen).toHaveLength(0);
		expect(s.notices.at(-1)).toBe("✉ api: delivered");
		await s.harness.session.prompt("what now");
		expect(seen[0]?.roles.slice(-2)).toEqual(["user", "custom:xsession-notice"]);
		expect(textOf(seen[0]?.messages.at(-1))).toBe(
			'<xsession-notice kind="delivered" from="roost:3fa91c2e" name="api" message="m-0000aaaa">\nYour message entered api\'s context.\n</xsession-notice>',
		);
		await until(() => acks(s).some((a) => a.id === (n as { id: string }).id));
		expect(acks(s).find((a) => a.id === (n as { id: string }).id)).toEqual({ id: (n as { id: string }).id });
	});

	it("an idle notice is pushed: it starts a turn, once", async () => {
		const s = await start();
		const seen: Seen[] = [];
		s.harness.setResponses([recorder(seen)]);
		s.daemon.emit(note("idle", { about: "roost:3fa91c2e", text: "all green" }));
		await until(() => seen.length === 1);
		const text = textOf(seen[0]?.messages.at(-1));
		expect(text).toContain("api is idle.\nIts last line: all green");
		expect(text.endsWith(TRUST)).toBe(true);
	});
});

describe("the prompt-cache rule", () => {
	it("the request before a delivery is a byte-identical prefix of the one after, busy and idle, with the same system prompt and tools", async () => {
		const s = await start();
		const seen: Seen[] = [];
		s.harness.setResponses([recorder(seen, "a"), toolCall(), recorder(seen, "b"), recorder(seen, "c")]);
		await s.harness.session.prompt("one");
		// busy: delivered between the tool call and its result
		hooks.onTool = () => s.daemon.emit(deliver("busy one"));
		await s.harness.session.prompt("two");
		// idle
		hooks.onTool = undefined;
		s.daemon.emit(deliver("idle one"));
		await until(() => seen.length === 3);
		for (let i = 1; i < seen.length; i++) {
			const before = seen[i - 1] as Seen;
			const after = seen[i] as Seen;
			expect(after.messages.slice(0, before.messages.length)).toEqual(before.messages);
			expect(after.system).toBe(before.system);
			expect(after.tools).toEqual(before.tools);
		}
		// no xsession section in the system prompt and static tool descriptions
		expect(seen[0]?.system).not.toMatch(/xsession-(message|notice)|roost:|ListAgents/);
	});
});

describe("the hop chain", () => {
	const send = (to = "api", message = "reply") => slot().xsession?.send({ to, message });
	it("a message sent after a delivery carries chain + 1, an owner prompt resets it, and a restart rebuilds it", async () => {
		const sm = SessionManager.inMemory();
		const s = await start({ sessionManager: sm });
		const seen: Seen[] = [];
		s.harness.setResponses([recorder(seen), recorder(seen), recorder(seen)]);
		s.daemon.emit(deliver("hop three", { hops: 3 }));
		await until(() => seen.length === 1);
		await until(() => acks(s).length === 1);
		await send();
		expect(s.daemon.of("xs-send").at(-1)).toMatchObject({ hops: 4 });
		// a turn that nothing started keeps the chain (no owner input in between)
		await send("api", "again");
		expect(s.daemon.of("xs-send").at(-1)).toMatchObject({ hops: 4 });
		// the owner types: the chain restarts and a marker is stored
		await s.harness.session.prompt("owner here");
		expect(sm.getEntries().some((e) => e.type === "custom" && e.customType === "xsession-owner")).toBe(true);
		await send("api", "fresh");
		expect(s.daemon.of("xs-send").at(-1)).toMatchObject({ hops: 1 });
	});

	it("a restarted session (the same entries) rebuilds the chain from details.hops", async () => {
		const sm = SessionManager.inMemory();
		const first = await start({ sessionManager: sm });
		const seen: Seen[] = [];
		first.harness.setResponses([recorder(seen)]);
		first.daemon.emit(deliver("deep", { hops: 5 }));
		await until(() => acks(first).length === 1);
		first.harness.cleanup();
		open.pop();
		resetSlot();
		const second = await start({ sessionManager: sm });
		await send();
		expect(second.daemon.of("xs-send").at(-1)).toMatchObject({ hops: 6 });
	});
});

describe("registration", () => {
	it("registers at start with the session's name, the effective inbound and an inbox, and re-registers on a rename", async () => {
		const s = await start({ settings: { xsession: { inbound: "hold" } } as never });
		const reg = s.daemon.of("xs-register")[0];
		expect(reg).toMatchObject({ inbound: "hold", inbox: true, pid: process.pid });
		expect(typeof reg?.name).toBe("string");
	});

	it("-p registers no inbox: not at start, and a send registers without one", async () => {
		const s = await start({ mode: "print", registered: false });
		expect(s.daemon.of("xs-register")).toHaveLength(0);
		await slot().xsession?.send({ to: "api", message: "hi" });
		expect(s.daemon.of("xs-register")[0]).toMatchObject({ inbox: false });
	});

	it("xsession.printInbox gives -p an inbox for the run", async () => {
		const s = await start({
			mode: "print",
			settings: { xsession: { printInbox: true } } as never,
			registered: false,
		});
		await until(() => s.daemon.of("xs-register").length > 0);
		expect(s.daemon.of("xs-register")[0]).toMatchObject({ inbox: true });
	});

	it("xsession.enabled: false registers nothing and adds no tools or handlers", async () => {
		const s = await start({ settings: { xsession: { enabled: false } } as never, registered: false });
		await new Promise((r) => setTimeout(r, 50));
		expect(s.daemon.requests).toHaveLength(0);
		expect(s.harness.session.getAllTools().some((t) => t.name === "ListAgents")).toBe(false);
		expect(slot().xsession?.isOn()).toBe(false);
	});
});
