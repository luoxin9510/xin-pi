// xsession: names, addresses, `to` parsing, the limiter, resolution, and the engine's limits and queues (no sockets, no processes).
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import {
	foregroundAddress,
	INBOUND_ORDER,
	isAddress,
	jobAddress,
	parseTo,
	refOf,
	sanitizeName,
	stricter,
	XS_LIMITS,
} from "../src/lib/protocol.ts";
import { liveStatusOf, RateLimiter, rowEnded } from "../src/lib/xsession.ts";
import { manualClock } from "./support/clock.ts";
import { fakeWire as fakeWireOf, type Harness, harness, jobRow, send } from "./support/xs-harness.ts";

describe("names, addresses, to", () => {
	it("sanitises a name: allowed characters stay, any run of others is one space, at most 80, empty is unnamed", () => {
		expect(sanitizeName("api worker_2 (a+b) #1 a.b:c@d/e")).toBe("api worker_2 (a+b) #1 a.b:c@d/e");
		expect(sanitizeName('my "quoted" <name>\n[ref]')).toBe("my quoted name ref");
		expect(sanitizeName("日本語 名前")).toBe("日本語 名前");
		expect(sanitizeName("  ***  ")).toBe("unnamed");
		expect(sanitizeName("a".repeat(120))).toHaveLength(80);
		// brackets are never in a name, so `name [ref]` parses without ambiguity
		expect(sanitizeName("x [abc123]")).not.toMatch(/[[\]]/);
	});

	it("validates addresses and makes refs", () => {
		expect(isAddress("roost:3fa91c2e")).toBe(true);
		expect(isAddress("roost:fb7c2e41")).toBe(true);
		for (const bad of ["roost:3FA91C2E", "roost:3fa91c2", "roost:3fa91c2e0", "uds:3fa91c2e", "roost:3fa91c2g", ""])
			expect(isAddress(bad), bad).toBe(false);
		expect(refOf("roost:3fa91c2e")).toBe("a91c2e");
		expect(jobAddress("3fa91c2e")).toBe("roost:3fa91c2e");
		const a = foregroundAddress("/x/y.jsonl");
		expect(a).toMatch(/^roost:f[0-9a-f]{7}$/);
		expect(foregroundAddress("/x/y.jsonl")).toBe(a);
		expect(foregroundAddress("/x/z.jsonl")).not.toBe(a);
	});

	it("parses the forms of to", () => {
		expect(parseTo("roost:3fa91c2e")).toEqual({ kind: "address", address: "roost:3fa91c2e" });
		expect(parseTo("  api worker ")).toEqual({ kind: "name", name: "api worker" });
		expect(parseTo("docs [b7c2e4]")).toEqual({ kind: "name", name: "docs", ref: "b7c2e4" });
		// no partial matching, case is kept, a ref that is not 6 hex is part of the name
		expect(parseTo("Docs [xyz]")).toEqual({ kind: "name", name: "Docs [xyz]" });
		expect(parseTo("roost:3FA91C2E")).toEqual({ kind: "name", name: "roost:3FA91C2E" });
	});

	it("orders inbound values accept < hold < refuse", () => {
		expect(INBOUND_ORDER).toEqual({ accept: 0, hold: 1, refuse: 2 });
		expect(stricter("accept", "hold")).toBe("hold");
		expect(stricter("refuse", "hold")).toBe("refuse");
		expect(stricter("accept", "accept")).toBe("accept");
	});

	it("reads a row as busy, idle, blocked or ended", () => {
		expect(liveStatusOf("working", "busy")).toBe("busy");
		expect(liveStatusOf("working", null)).toBe("busy");
		expect(liveStatusOf("done", "idle")).toBe("idle");
		expect(liveStatusOf("working", "waiting")).toBe("idle");
		expect(liveStatusOf("blocked", "idle")).toBe("blocked");
		const ended = jobRow("a", { state: "failed", status: null, pid: null });
		expect(rowEnded(ended)).toBe(true);
		expect(rowEnded({ ...ended, reaped: true })).toBe(false);
		expect(rowEnded({ ...ended, restarting: true })).toBe(false);
		// a crash with a restart coming stays "working": not ended
		expect(rowEnded({ ...ended, state: "working" })).toBe(false);
		expect(rowEnded(jobRow("b"))).toBe(false);
	});
});

describe("the rate limiter", () => {
	it("allows 30 a minute per key in a sliding window", () => {
		const m = manualClock(0);
		const l = new RateLimiter(m.clock);
		for (let i = 0; i < 30; i++) expect(l.take("a"), String(i)).toBe(true);
		expect(l.take("a")).toBe(false);
		// another key has its own
		expect(l.take("b")).toBe(true);
		m.advance(59_000);
		expect(l.take("a")).toBe(false);
		m.advance(1_001);
		expect(l.take("a")).toBe(true);
	});
});

let h: Harness;
afterEach(() => h?.cleanup());

describe("sending to a foreground session", () => {
	it("queues for a busy and an idle receiver, pushes xs-deliver in seq order, and the ack delivers it", () => {
		h = harness();
		const a = h.fg("alpha");
		const b = h.fg("beta");
		h.xs.update(b.who, { status: "busy" });
		const r1 = h.xs.send(a.who, send("beta", "first line\nsecond"));
		expect(r1).toMatchObject({ status: "queued", target: "busy", to: { address: b.address, name: "beta" } });
		h.xs.update(b.who, { status: "idle" });
		const r2 = h.xs.send(a.who, send("beta", "again"));
		expect(r2).toMatchObject({ status: "queued", target: "idle" });
		const d = b.of("xs-deliver");
		expect(d.map((e) => e.seq)).toEqual([1, 2]);
		expect(d[0]).toMatchObject({
			to: b.address,
			from: { address: a.address, name: "alpha" },
			hops: 1,
			text: "first line\nsecond",
		});
		// the sender is told nothing while it waits; the ack makes a delivered note
		expect(a.of("xs-note")).toEqual([]);
		h.xs.ack(b.who, { id: r1.id!, outcome: "delivered" });
		const notes = a.of("xs-note");
		expect(notes).toHaveLength(1);
		expect(notes[0]).toMatchObject({ kind: "delivered", about: r1.id, peer: { name: "beta" } });
		// the text is gone once delivered; the preview stays
		expect(h.store.message(r1.id!)).toMatchObject({ state: "delivered", preview: "first line" });
		expect(h.store.message(r1.id!)?.text).toBeUndefined();
		// a resend acked again is fine; acking the note drops it
		h.xs.ack(b.who, { id: r1.id!, outcome: "delivered" });
		h.xs.ack(a.who, { id: notes[0]!.id });
		expect(h.store.state.notes).toEqual([]);
	});

	it("a message's from and name come from the daemon's table, and every id and note id has its form", () => {
		h = harness();
		const a = h.fg("alpha");
		const b = h.fg("beta");
		const r = h.xs.send(a.who, send("beta", "hello"));
		expect(r.id).toMatch(/^m-[0-9a-f]{8}$/);
		expect(b.of("xs-deliver")[0]!.from).toEqual({ address: a.address, name: "alpha" });
		h.xs.ack(b.who, { id: r.id!, outcome: "delivered" });
		expect(a.of("xs-note")[0]!.id).toMatch(/^n-[0-9a-f]{8}$/);
	});

	it("only the receiver acks its message", () => {
		h = harness();
		const a = h.fg("alpha");
		const b = h.fg("beta");
		const c = h.fg("gamma");
		const r = h.xs.send(a.who, send("beta", "hi"));
		expect(() => h.xs.ack(c.who, { id: r.id!, outcome: "delivered" })).toThrow(/not for this session/);
		expect(() => h.xs.ack(a.who, { id: r.id!, outcome: "delivered" })).toThrow(/not for this session/);
		h.xs.ack(b.who, { id: r.id!, outcome: "delivered" });
	});

	it("a refused or failed ack ends the message with a failed note; a held ack holds it", () => {
		h = harness();
		const a = h.fg("alpha");
		const b = h.fg("beta");
		const r1 = h.xs.send(a.who, send("beta", "one"));
		const r2 = h.xs.send(a.who, send("beta", "two"));
		h.xs.ack(b.who, { id: r1.id!, outcome: "failed" });
		h.xs.ack(b.who, { id: r2.id!, outcome: "held" });
		const kinds = a.of("xs-note").map((n) => [n.kind, n.about]);
		expect(kinds).toEqual([
			["failed", r1.id],
			["held", r2.id],
		]);
		expect(a.of("xs-note")[0]!.state).toBe("it turned it down");
		expect(h.store.message(r2.id!)?.state).toBe("held");
		expect(b.of("xs-held")).toHaveLength(1);
	});

	it("a message to itself is dropped, an unknown name is not_found, a bare name that matches two is ambiguous", () => {
		h = harness();
		const a = h.fg("alpha");
		h.fg("twin");
		h.fg("twin");
		expect(h.xs.send(a.who, send("alpha", "me"))).toMatchObject({ status: "dropped", reason: "self" });
		expect(h.xs.send(a.who, send(a.address, "me"))).toMatchObject({ status: "dropped", reason: "self" });
		expect(h.xs.send(a.who, send("nobody", "x"))).toEqual({ status: "not_found" });
		const amb = h.xs.send(a.who, send("twin", "x"));
		expect(amb.status).toBe("ambiguous");
		expect(amb.candidates).toHaveLength(2);
		// name [ref] picks one; the address does too
		const pick = amb.candidates![0]!;
		expect(h.xs.send(a.who, send(`twin [${pick.ref}]`, "x1"))).toMatchObject({
			status: "queued",
			to: { address: pick.address },
		});
		expect(h.xs.send(a.who, send(amb.candidates![1]!.address, "x2"))).toMatchObject({ status: "queued" });
		// matching is exact and case-sensitive, no partial names
		expect(h.xs.send(a.who, send("Twin", "x"))).toEqual({ status: "not_found" });
		expect(h.xs.send(a.who, send("twi", "x"))).toEqual({ status: "not_found" });
	});

	it("needs a message or notify_when_idle; too long is dropped with the size", () => {
		h = harness();
		const a = h.fg("alpha");
		h.fg("beta");
		expect(() => h.xs.send(a.who, { to: "beta", hops: 1 })).toThrow(/give a message/);
		const long = "x".repeat(XS_LIMITS.messageMax + 1);
		expect(h.xs.send(a.who, send("beta", long))).toMatchObject({
			status: "dropped",
			reason: "too_long",
			chars: 16001,
		});
		expect(h.xs.send(a.who, send("beta", "x".repeat(16000)))).toMatchObject({ status: "queued" });
	});
});

describe("limits", () => {
	it("drops the same text to the same session within a minute, but not after it, nor to another session", () => {
		h = harness();
		const a = h.fg("alpha");
		h.fg("beta");
		h.fg("gamma");
		expect(h.xs.send(a.who, send("beta", "same")).status).toBe("queued");
		expect(h.xs.send(a.who, send("beta", "  same \n")).status).toBe("dropped");
		expect(h.xs.send(a.who, send("beta", "same"))).toMatchObject({ reason: "duplicate" });
		expect(h.xs.send(a.who, send("gamma", "same")).status).toBe("queued");
		h.advance(60_001);
		expect(h.xs.send(a.who, send("beta", "same")).status).toBe("queued");
	});

	it("allows 30 messages a minute per sender, and an idle subscription counts as one", () => {
		h = harness();
		const a = h.fg("alpha");
		const rx = h.fg("beta");
		// 19 distinct texts to beta (under its 20 waiting), 10 to gamma, then the 30th is a subscription
		const g = h.fg("gamma");
		for (let i = 0; i < 19; i++) expect(h.xs.send(a.who, send("beta", `m${i}`)).status, String(i)).toBe("queued");
		for (let i = 0; i < 10; i++) expect(h.xs.send(a.who, send("gamma", `g${i}`)).status, String(i)).toBe("queued");
		expect(h.xs.send(a.who, { to: "gamma", notify_when_idle: true, hops: 1 }).status).toBe("subscribed");
		expect(h.xs.send(a.who, send("gamma", "one more"))).toMatchObject({ status: "dropped", reason: "rate" });
		// another sender is not affected
		expect(h.xs.send(g.who, send("beta", "from gamma")).status).toBe("queued");
		h.advance(60_001);
		expect(h.xs.send(a.who, send("gamma", "later")).status).toBe("queued");
		void rx;
	});

	it("keeps 20 waiting per receiver; the 21st is dropped as full, the others are not hurt", () => {
		h = harness();
		const a = h.fg("alpha");
		const c = h.fg("carol");
		const b = h.fg("beta");
		for (let i = 0; i < 20; i++) expect(h.xs.send(a.who, send("beta", `m${i}`)).status).toBe("queued");
		expect(h.xs.send(c.who, send("beta", "late"))).toMatchObject({ status: "dropped", reason: "full" });
		expect(b.of("xs-deliver")).toHaveLength(20);
		// delivering one makes room
		h.xs.ack(b.who, { id: b.of("xs-deliver")[0]!.id, outcome: "delivered" });
		expect(h.xs.send(c.who, send("beta", "now"))).toMatchObject({ status: "queued" });
	});

	it("drops a message with more than 8 hops and delivers 1 to 8", () => {
		h = harness();
		const a = h.fg("alpha");
		const b = h.fg("beta");
		expect(h.xs.send(a.who, send("beta", "h8", { hops: 8 })).status).toBe("queued");
		expect(h.xs.send(a.who, send("beta", "h9", { hops: 9 }))).toMatchObject({ status: "dropped", reason: "hops" });
		expect(b.of("xs-deliver").map((e) => e.hops)).toEqual([8]);
		// a dropped message is in the history of both, with no text
		const dropped = h.xs.inbox(a.who, {}).dropped;
		expect(dropped).toHaveLength(1);
		expect(dropped[0]).toMatchObject({ state: "dropped", reason: "hops", direction: "out", preview: "h9" });
		expect(h.xs.inbox(b.who, {}).dropped[0]).toMatchObject({ direction: "in", reason: "hops" });
	});

	it("limits are keyed by the sender's address, not by name", () => {
		h = harness();
		const a1 = h.fg("same");
		const a2 = h.fg("same");
		const b = h.fg("beta");
		for (let i = 0; i < 15; i++) {
			h.xs.send(a1.who, send("beta", `a${i}`));
			h.xs.send(a2.who, send("beta", `b${i}`));
		}
		// 30 messages in all, but 15 each: nothing was rate-dropped, though the 21st waiting was dropped as full
		expect(b.of("xs-deliver")).toHaveLength(20);
	});
});

describe("held messages and the inbound policy", () => {
	it("holds by the receiver's inbound, tells it (xs-held), and the sender hears held at once", () => {
		h = harness();
		const a = h.fg("alpha");
		const b = h.fg("beta", { inbound: "hold" });
		const r = h.xs.send(a.who, send("beta", "held text\nmore"));
		expect(r).toMatchObject({ status: "held", to: { name: "beta" } });
		expect(r.expiresAt).toBe(h.clock.now() + 24 * 3600_000);
		expect(b.of("xs-deliver")).toEqual([]);
		expect(b.of("xs-held")).toEqual([
			{
				event: "xs-held",
				to: b.address,
				count: 1,
				from: { address: a.address, name: "alpha" },
				preview: "held text",
			},
		]);
		expect(h.sinkEvents.filter((e) => e.kind === "held")).toHaveLength(1);
		expect(h.records.at(-1)).toMatchObject({ kind: "message", why: "held", who: "alpha" });
		const box = h.xs.inbox(b.who, {});
		expect(box.held).toHaveLength(1);
		expect(box.unread).toBe(1);
		expect(h.xs.inbox(b.who, { show: r.id }).text).toBe("held text\nmore");
		// the sender can read its own too, nobody else
		expect(h.xs.inbox(a.who, { show: r.id }).text).toBe("held text\nmore");
		const c = h.fg("carol");
		expect(() => h.xs.inbox(c.who, { show: r.id })).toThrow(/no such message/);
	});

	it("refuses by the receiver's inbound: nothing stored, the sender is told", () => {
		h = harness();
		const a = h.fg("alpha");
		const b = h.fg("beta", { inbound: "refuse" });
		expect(h.xs.send(a.who, send("beta", "no"))).toMatchObject({ status: "refused", reason: "policy" });
		expect(b.events).toEqual([]);
		expect(h.xs.inbox(b.who, {}).held).toEqual([]);
	});

	it("holds what an unverified sender sends whatever the value, unless it is refuse", () => {
		h = harness();
		const anon = h.fg("anon", { session: null });
		const a = h.fg("alpha");
		const b = h.fg("beta");
		const c = h.fg("carol", { inbound: "refuse" });
		expect(anon.address).toMatch(/^roost:f/);
		expect(h.xs.send(anon.who, send("beta", "from nobody verified")).status).toBe("held");
		expect(h.xs.send(anon.who, send("carol", "x")).status).toBe("refused");
		expect(b.of("xs-held")[0]).toMatchObject({ unverified: true });
		expect(h.xs.inbox(b.who, {}).held[0]).toMatchObject({ unverified: true });
		// a verified sender is accepted by the same receiver
		expect(h.xs.send(a.who, send("beta", "verified")).status).toBe("queued");
		void c;
	});

	it("at 20 held, a new message is refused (held_full) and the held ones stay", () => {
		h = harness();
		const a = h.fg("alpha");
		const b = h.fg("beta", { inbound: "hold" });
		const c = h.fg("carol");
		for (let i = 0; i < 20; i++) {
			// 30 a minute: keep clear of the rate with a second sender
			const from = i % 2 ? a : c;
			expect(h.xs.send(from.who, send("beta", `m${i}`)).status).toBe("held");
		}
		expect(h.xs.send(a.who, send("beta", "m21"))).toMatchObject({ status: "dropped", reason: "held_full" });
		const box = h.xs.inbox(b.who, {});
		expect(box.held).toHaveLength(20);
		expect(box.held.map((m) => m.preview)).not.toContain("m21");
	});

	it("releases a held message (it is delivered with a released note) and refuses another (denied)", () => {
		h = harness();
		const a = h.fg("alpha");
		const b = h.fg("beta", { inbound: "hold" });
		const r1 = h.xs.send(a.who, send("beta", "one"));
		const r2 = h.xs.send(a.who, send("beta", "two"));
		expect(h.xs.release(b.who, { id: r1.id!, action: "release" })).toEqual({ released: 1, refused: 0 });
		expect(b.of("xs-deliver").map((e) => e.id)).toEqual([r1.id]);
		expect(h.xs.release(b.who, { id: r2.id!, action: "refuse" })).toEqual({ released: 0, refused: 1 });
		h.xs.ack(b.who, { id: r1.id!, outcome: "delivered" });
		expect(a.of("xs-note").map((n) => n.kind)).toEqual(["denied", "released"]);
		expect(h.store.message(r1.id!)?.state).toBe("released");
		expect(h.store.message(r2.id!)).toMatchObject({ state: "denied" });
		expect(() => h.xs.release(b.who, { id: "m-00000000", action: "release" })).toThrow(/no held message/);
		expect(h.xs.release(b.who, { id: "all", action: "release" })).toEqual({ released: 0, refused: 0 });
	});

	it("release all, and only the owner's messages", () => {
		h = harness();
		const a = h.fg("alpha");
		const b = h.fg("beta", { inbound: "hold" });
		const c = h.fg("carol", { inbound: "hold" });
		h.xs.send(a.who, send("beta", "b1"));
		h.xs.send(a.who, send("beta", "b2"));
		const rc = h.xs.send(a.who, send("carol", "c1"));
		expect(h.xs.release(b.who, { id: "all", action: "release" }).released).toBe(2);
		expect(() => h.xs.release(b.who, { id: rc.id!, action: "release" })).toThrow(/no held message/);
		expect(h.xs.release(c.who, { id: "all", action: "refuse" }).refused).toBe(1);
	});

	it("a held message expires after holdHours with an expired note to the sender", () => {
		h = harness();
		h.settings.holdHours = 2;
		const a = h.fg("alpha");
		const b = h.fg("beta", { inbound: "hold" });
		const r = h.xs.send(a.who, send("beta", "wait"));
		expect(r.expiresAt).toBe(h.clock.now() + 2 * 3600_000);
		h.tick(2 * 3600_000 - 1000);
		expect(a.of("xs-note")).toEqual([]);
		h.tick(2000);
		expect(a.of("xs-note").map((n) => n.kind)).toEqual(["expired"]);
		expect(h.store.message(r.id!)).toMatchObject({ state: "expired" });
		expect(h.store.message(r.id!)?.text).toBeUndefined();
		expect(h.xs.inbox(b.who, {}).held).toEqual([]);
		expect(h.xs.inbox(b.who, {}).dropped[0]).toMatchObject({ state: "expired" });
	});

	it("a queued message a live receiver never takes expires after 24 hours", () => {
		h = harness();
		const a = h.fg("alpha");
		h.fg("beta");
		const r = h.xs.send(a.who, send("beta", "never taken"));
		h.tick(23 * 3600_000);
		expect(h.store.message(r.id!)?.state).toBe("queued");
		h.tick(2 * 3600_000);
		expect(h.store.message(r.id!)?.state).toBe("expired");
		expect(a.of("xs-note").map((n) => n.kind)).toEqual(["expired"]);
	});

	it("counts unread: held plus delivered and not seen; seen clears the delivered ones", () => {
		h = harness();
		const a = h.fg("alpha");
		const b = h.fg("beta");
		const r = h.xs.send(a.who, send("beta", "one"));
		h.xs.ack(b.who, { id: r.id!, outcome: "delivered" });
		expect(h.xs.inbox(b.who, {}).unread).toBe(1);
		expect(h.xs.inbox(b.who, { seen: true }).unread).toBe(0);
	});
});

describe("background sessions: join, mailbox, off, inbound of an ended job", () => {
	it("refuses a live background session that did not join (off), and queues for one that did", () => {
		h = harness();
		const a = h.fg("alpha");
		h.addJob("11111111", "worker", { row: { capabilities: ["report"] } });
		expect(h.xs.send(a.who, send("worker", "x"))).toMatchObject({ status: "refused", reason: "off" });
		expect(h.xs.list(a.who, {}).sessions[0]).toMatchObject({ name: "worker", status: "off", type: "background" });
		const w = h.joinJob("11111111");
		expect(h.xs.list(a.who, {}).sessions[0]).toMatchObject({ status: "idle", ref: "111111" });
		expect(h.xs.send(a.who, send("worker", "y"))).toMatchObject({ status: "queued", target: "idle" });
		expect(w.of("xs-deliver")).toHaveLength(1);
		// a bare subscription to an off session is refused too
		h.addJob("22222222", "off two", { row: { capabilities: ["report"] } });
		expect(h.xs.send(a.who, { to: "off two", notify_when_idle: true, hops: 1 })).toMatchObject({
			status: "refused",
			reason: "off",
		});
	});

	it("keeps a message for an ended session in its mailbox, delivered when it joins again; a reaped one is shown separately", () => {
		h = harness();
		const a = h.fg("alpha");
		h.addJob("33333333", "done one", { live: false });
		h.addJob("44444444", "reaped one", { live: false, row: { reaped: true } });
		const rows = h.xs.list(a.who, {}).sessions;
		expect(rows.map((r) => [r.name, r.status])).toEqual([
			["done one", "ended"],
			["reaped one", "reaped"],
		]);
		const r1 = h.xs.send(a.who, send("done one", "later"));
		expect(r1).toMatchObject({ status: "mailbox", target: "ended" });
		expect(r1.expiresAt).toBe(h.clock.now() + 7 * 24 * 3600_000);
		expect(h.xs.send(a.who, send("reaped one", "wake?"))).toMatchObject({ status: "mailbox", target: "reaped" });
		// the session starts again and joins: its mailbox is delivered, no sooner
		h.live.add("33333333");
		h.jobs.set("33333333", jobRow("33333333", { name: "done one" }));
		const w = h.joinJob("33333333");
		expect(w.of("xs-deliver")).toHaveLength(1);
		expect(w.of("xs-deliver")[0]).toMatchObject({ id: r1.id, text: "later", seq: 1 });
		h.xs.ack(w.who, { id: r1.id!, outcome: "delivered" });
		expect(a.of("xs-note").map((n) => n.kind)).toEqual(["delivered"]);
	});

	it("20 per mailbox, then mailbox_full; a mailbox message expires after mailboxDays", () => {
		h = harness();
		h.settings.mailboxDays = 1;
		const senders = [h.fg("s1"), h.fg("s2")];
		h.addJob("55555555", "gone", { live: false });
		for (let i = 0; i < 20; i++) expect(h.xs.send(senders[i % 2]!.who, send("gone", `m${i}`)).status).toBe("mailbox");
		expect(h.xs.send(senders[0]!.who, send("gone", "m21"))).toMatchObject({
			status: "dropped",
			reason: "mailbox_full",
		});
		h.tick(25 * 3600_000);
		expect(senders[0]!.of("xs-note").every((n) => n.kind === "expired")).toBe(true);
		expect(senders[0]!.of("xs-note").length + senders[1]!.of("xs-note").length).toBe(20);
		expect(h.xs.send(senders[0]!.who, send("gone", "fresh")).status).toBe("mailbox");
	});

	it("a queued message for a live session goes to its mailbox when the session ends, and a removed record fails it", () => {
		h = harness();
		const a = h.fg("alpha");
		h.addJob("66666666", "worker");
		h.joinJob("66666666");
		const r = h.xs.send(a.who, send("worker", "before it ended"));
		expect(r.status).toBe("queued");
		// the process goes: the row says done, not live
		h.live.delete("66666666");
		h.jobs.set("66666666", jobRow("66666666", { name: "worker", status: null, pid: null, endedAt: h.clock.now() }));
		h.sink.emit({ kind: "state", row: h.jobs.get("66666666")!, prev: undefined });
		expect(h.store.message(r.id!)).toMatchObject({ state: "queued", mailbox: true });
		expect(h.xs.send(a.who, send("worker", "after"))).toMatchObject({ status: "mailbox" });
		// rm: its mailbox fails with notes
		h.known.delete("66666666");
		h.xs.removed("66666666", "worker");
		expect(a.of("xs-note").map((n) => [n.kind, n.state])).toEqual([
			["failed", "its record was removed"],
			["failed", "its record was removed"],
		]);
	});

	it("applies the last inbound an ended job joined with, then the user's when it never joined", () => {
		h = harness();
		const a = h.fg("alpha");
		h.addJob("77777777", "strict");
		h.joinJob("77777777", "refuse");
		h.addJob("88888888", "loose", { live: false });
		// ended: strict's last join said refuse
		h.live.delete("77777777");
		h.jobs.set("77777777", jobRow("77777777", { name: "strict", status: null, pid: null, endedAt: h.clock.now() }));
		h.sink.emit({ kind: "state", row: h.jobs.get("77777777")!, prev: undefined });
		expect(h.xs.send(a.who, send("strict", "x"))).toMatchObject({ status: "refused", reason: "policy" });
		// never joined: the user's own value
		expect(h.xs.send(a.who, send("loose", "x")).status).toBe("mailbox");
		h.settings.inbound = "hold";
		expect(h.xs.send(a.who, send("loose", "y")).status).toBe("held");
		h.settings.inbound = "refuse";
		expect(h.xs.send(a.who, send("loose", "z"))).toMatchObject({ status: "refused", reason: "policy" });
		// a new join replaces the kept value (the file keeps it across a restart)
		expect(h.store.state.inbound["77777777"]).toBe("refuse");
		h.restart();
		expect(h.store.state.inbound["77777777"]).toBe("refuse");
	});

	it("lists ended sessions for 48 hours, and live ones always; shell jobs are not listed", () => {
		h = harness();
		const a = h.fg("alpha");
		h.addJob("99999999", "old", { live: false });
		h.addJob("aaaaaaaa", "shell", { row: { kind: "shell" } });
		h.addJob("bbbbbbbb", "live");
		h.joinJob("bbbbbbbb");
		expect(h.xs.list(a.who, {}).sessions.map((r) => r.name)).toEqual(["live", "old"]);
		h.advance(49 * 3600_000);
		expect(h.xs.list(a.who, {}).sessions.map((r) => r.name)).toEqual(["live"]);
	});

	it("a background session's own list has itself as self and not in the rows", () => {
		h = harness();
		h.addJob("cccccccc", "me");
		const me = h.joinJob("cccccccc");
		h.fg("other");
		const l = h.xs.list(me.who, {});
		expect(l.self).toMatchObject({ address: "roost:cccccccc", name: "me" });
		expect(l.sessions.map((r) => r.name)).toEqual(["other"]);
	});
});

describe("listing", () => {
	it("pages of 50 with a cursor, sorted by name", () => {
		h = harness();
		const a = h.fg("a-first");
		for (let i = 0; i < 60; i++) h.fg(`p${String(i).padStart(2, "0")}`);
		const p1 = h.xs.list(a.who, {});
		expect(p1.sessions).toHaveLength(50);
		expect(p1.next).toBeDefined();
		const p2 = h.xs.list(a.who, { cursor: p1.next });
		expect(p2.sessions).toHaveLength(10);
		expect(p2.next).toBeUndefined();
		expect(p1.sessions[0]!.name).toBe("p00");
	});

	it("does not list a foreground session without an inbox (print mode), but it can send and be replied to by address as offline", () => {
		h = harness();
		const a = h.fg("alpha");
		const p = h.fg("printer", { inbox: false });
		expect(h.xs.list(a.who, {}).sessions).toEqual([]);
		expect(h.xs.send(p.who, send("alpha", "hello")).status).toBe("queued");
		// replying to a sender that has no inbox: offline (the message cannot reach it)
		expect(h.xs.send(a.who, send(p.address, "reply"))).toMatchObject({ status: "offline" });
		expect(h.xs.send(a.who, send("printer", "reply"))).toEqual({ status: "not_found" });
	});
});

describe("foreground sessions that leave", () => {
	it("an exited session is offline for an hour (its name and address), then unknown; queued messages to it fail", () => {
		h = harness();
		const a = h.fg("alpha");
		const b = h.fg("beta");
		const r = h.xs.send(a.who, send("beta", "queued"));
		b.kill();
		h.xs.closed(b.wire);
		expect(a.of("xs-note").map((n) => [n.kind, n.state, n.about])).toEqual([["failed", "it exited", r.id]]);
		expect(h.xs.send(a.who, send("beta", "again"))).toMatchObject({
			status: "offline",
			to: { name: "beta", address: b.address },
		});
		expect(h.xs.send(a.who, send(b.address, "again!"))).toMatchObject({ status: "offline" });
		expect(h.xs.list(a.who, {}).sessions).toEqual([]);
		h.tick(59 * 60_000);
		expect(h.xs.send(a.who, send("beta", "still"))).toMatchObject({ status: "offline" });
		h.tick(2 * 60_000);
		expect(h.xs.send(a.who, send("beta", "gone"))).toEqual({ status: "not_found" });
		// a held message to it fails too
	});

	it("a name a new live session has wins over a tombstone", () => {
		h = harness();
		const a = h.fg("alpha");
		const b = h.fg("beta");
		h.xs.closed(b.wire);
		const b2 = h.fg("beta");
		expect(h.xs.send(a.who, send("beta", "hi"))).toMatchObject({ status: "queued", to: { address: b2.address } });
	});

	it("a resumed session (same address) replaces its own tombstone: the name reaches it, and it is listed once", () => {
		h = harness();
		const a = h.fg("alpha");
		const b = h.fg("beta", { session: "/sessions/beta-resume.jsonl" });
		h.xs.closed(b.wire);
		expect(h.xs.send(a.who, send("beta", "while gone"))).toMatchObject({
			status: "offline",
			to: { address: b.address },
		});
		// the process that exited is gone: a new one resumes the same file and registers the same address without a secret
		const b2 = h.fg("beta", { session: "/sessions/beta-resume.jsonl" });
		expect(b2.address).toBe(b.address);
		expect(h.xs.send(a.who, send("beta", "hi"))).toMatchObject({ status: "queued", to: { address: b.address } });
		expect(b2.of("xs-deliver")).toHaveLength(1);
		const rows = h.xs.list(a.who, {}).sessions.filter((r) => r.name === "beta");
		expect(rows).toHaveLength(1);
	});

	it("a send from a session that left is unauthorized", () => {
		h = harness();
		const a = h.fg("alpha");
		h.fg("beta");
		h.xs.closed(a.wire);
		expect(() => h.xs.send(a.who, send("beta", "ghost"))).toThrow(/not registered/);
	});

	it("notes to a foreground session that is gone are dropped; to a background one they are kept until acked", () => {
		h = harness();
		const a = h.fg("alpha");
		const b = h.fg("beta");
		h.addJob("dddddddd", "bg");
		const w = h.joinJob("dddddddd");
		const rb = h.xs.send(w.who, send("beta", "from bg"));
		const ra = h.xs.send(a.who, send("bg", "to bg"));
		h.xs.ack(b.who, { id: rb.id!, outcome: "delivered" });
		h.xs.ack(w.who, { id: ra.id!, outcome: "delivered" });
		expect(w.of("xs-note")).toHaveLength(1);
		expect(h.store.state.notes.map((n) => n.to).sort()).toEqual([a.address, "roost:dddddddd"].sort());
		// the foreground sender leaves: its note goes; the background one's stays
		h.xs.closed(a.wire);
		expect(h.store.state.notes.map((n) => n.to)).toEqual(["roost:dddddddd"]);
		// and a restarted worker gets it again until it acks
		w.kill();
		h.xs.closed(w.wire);
		const w2 = h.joinJob("dddddddd");
		expect(w2.of("xs-note")).toHaveLength(1);
		h.xs.ack(w2.who, { id: w2.of("xs-note")[0]!.id });
		expect(h.store.state.notes).toEqual([]);
	});
});

describe("the event feed", () => {
	it("records held and delivered messages, with the sender and the preview", () => {
		h = harness();
		const a = h.fg("alpha");
		const b = h.fg("beta");
		const r = h.xs.send(a.who, send("beta", "feed me"));
		h.xs.ack(b.who, { id: r.id!, outcome: "delivered" });
		expect(h.records.find((e) => e.why === "delivered")).toMatchObject({
			kind: "message",
			id: b.address,
			name: "beta",
			who: "alpha",
			text: "feed me",
		});
	});
});

describe("registering and claiming an address", () => {
	it("verifies a session file by its write lock (pid and start time), an unfiled session by a live pid and its start time", async () => {
		h = harness();
		const ok = h.fg("alpha");
		expect(h.xs.list(ok.who, {}).self).toMatchObject({ name: "alpha", type: "foreground", status: "idle" });
		const base = { cwd: "/w", inbound: "accept", inbox: true, name: "x" } as const;
		// no lock at all
		await expect(h.xs.verify({ ...base, session: "/nolock.jsonl", pid: 1 })).rejects.toThrow(/write lock/);
		// a lock held by another process (a reused pid, a stale lock)
		h.pids.set(11, "t11");
		h.pids.set(12, "t12");
		h.locks.set("/other.jsonl", 12);
		await expect(h.xs.verify({ ...base, session: "/other.jsonl", pid: 11 })).rejects.toThrow(/write lock/);
		// the lock names a process that is gone (its start time no longer matches: the check returns nothing)
		h.locks.set("/dead.jsonl", 13);
		await expect(h.xs.verify({ ...base, session: "/dead.jsonl", pid: 13 })).rejects.toThrow(/write lock/);
		// no file: pid alive, start time as given
		await expect(h.xs.verify({ ...base, pid: 99 })).rejects.toThrow(/no such process/);
		await expect(h.xs.verify({ ...base, pid: 11, start: "other" })).rejects.toThrow(/start time/);
		expect(await h.xs.verify({ ...base, pid: 11, start: "t11" })).toBe(false);
		expect(await h.xs.verify({ ...base, pid: 12 })).toBe(false);
		expect(await h.xs.verify({ ...base, session: "/other.jsonl", pid: 12 })).toBe(true);
	});

	it("takes the address of a session file, and refuses an address that is not its own", () => {
		h = harness();
		const a = h.fg("alpha", { session: "/s/one.jsonl" });
		expect(a.address).toBe(foregroundAddress("/s/one.jsonl"));
		h.locks.set("/s/two.jsonl", 7001);
		h.pids.set(7001, "t");
		expect(() =>
			h.reg(fakeWireOf().wire, { ...a.register, session: "/s/two.jsonl", pid: 7001, address: a.address }),
		).toThrow(/not the one of that session file/);
		expect(() =>
			h.reg(fakeWireOf().wire, {
				...a.register,
				session: undefined,
				start: "t",
				pid: 7001,
				address: "roost:3fa91c2e",
			}),
		).toThrow(/roost:f/);
	});

	it("returns a secret for a fresh address, keeps only its hash, and refuses a second claim without it", async () => {
		h = harness();
		const a = h.fg("alpha", { session: "/s/one.jsonl" });
		expect(a.secret).toMatch(/^[0-9a-f]{64}$/);
		const file = JSON.stringify(h.store.state);
		expect(file).not.toContain(a.secret!);
		expect(h.store.state.registrations[a.address]).toBe(createHash("sha256").update(a.secret!).digest("hex"));
		// another process claims the address of a live session: refused
		h.pids.set(7002, "t");
		const other = fakeWireOf();
		// the same address claimed by a process that passes its own checks (an unfiled one), without the secret or with a wrong one
		const claim = { ...a.register, session: undefined, pid: 7002, start: "t", address: a.address };
		expect(() => h.reg(other.wire, claim)).toThrow(/address in use/);
		expect(() => h.reg(other.wire, { ...claim, secret: "0".repeat(64) })).toThrow(/address in use/);
		// and one that holds the session file's lock must be the process it names (checked by verify)
		await expect(h.xs.verify({ ...a.register, pid: 7002 })).rejects.toThrow(/write lock/);
		// the one with the secret (a reload: the same process on a new connection) takes it, the old connection is closed
		const again = fakeWireOf();
		const r = h.reg(again.wire, { ...a.register, secret: a.secret });
		expect(r.address).toBe(a.address);
		expect(r.secret).toBeUndefined();
		expect(a.dead).toBe(true);
		// the old connection's close does not give the address up
		h.xs.closed(a.wire);
		expect(h.xs.list({ kind: "foreground", address: a.address, wire: again.wire }, {}).self.address).toBe(a.address);
	});

	it("a claim on an address whose owner exited is a fresh registration with a new secret", () => {
		h = harness();
		const a = h.fg("alpha", { session: "/s/one.jsonl" });
		h.xs.closed(a.wire);
		const b = h.fg("alpha", { session: "/s/one.jsonl", pid: 7003 });
		expect(b.address).toBe(a.address);
		expect(b.secret).toBeDefined();
		expect(b.secret).not.toBe(a.secret);
	});

	it("the same connection registering its own address again keeps its secret", () => {
		h = harness();
		const a = h.fg("alpha", { session: "/s/one.jsonl" });
		const r = h.reg(a.wire, { ...a.register, name: "renamed" });
		expect(r).toMatchObject({ address: a.address, name: "renamed" });
		expect(r.secret).toBeUndefined();
		expect(h.store.state.registrations[a.address]).toBe(createHash("sha256").update(a.secret!).digest("hex"));
	});

	it("after a daemon restart the address waits for its session: no secret, refused; with it, accepted; and after the grace a fresh claim works", () => {
		h = harness({ graceMs: 120_000 });
		const a = h.fg("alpha", { session: "/s/one.jsonl" });
		const b = h.fg("beta");
		const q = h.xs.send(b.who, send("alpha", "queued before the restart"));
		h.restart();
		// the engine remembers a name, so a send during the grace is queued, not lost
		const probe = fakeWireOf();
		expect(() => h.reg(probe.wire, { ...a.register })).toThrow(/address in use/);
		expect(() => h.reg(probe.wire, { ...a.register, secret: "1".repeat(64) })).toThrow(/address in use/);
		const back = fakeWireOf();
		const r = h.reg(back.wire, { ...a.register, secret: a.secret });
		expect(r).toMatchObject({ address: a.address, queued: 1 });
		expect(r.secret).toBeUndefined();
		expect(back.of("xs-deliver")).toHaveLength(1);
		expect(back.of("xs-deliver")[0]).toMatchObject({ id: q.id, text: "queued before the restart" });
	});

	it("counts the 120 seconds from the moment the daemon is ready; a session that does not return counts as exited", () => {
		h = harness({ graceMs: 120_000 });
		const a = h.fg("alpha", { session: "/s/one.jsonl" });
		const b = h.fg("beta");
		const q = h.xs.send(b.who, send("alpha", "q"));
		h.advance(10 * 60_000); // a slow stop: time passed before the new daemon was ready
		h.restart();
		h.tick(119_000);
		expect(h.store.message(q.id!)?.state).toBe("queued");
		h.tick(2_000);
		expect(h.store.message(q.id!)).toMatchObject({ state: "failed", reason: "it exited" });
		expect(h.store.state.registrations[a.address]).toBeUndefined();
		// now a claim without the secret is a fresh registration
		const fresh = h.fg("alpha", { session: "/s/one.jsonl", pid: 7004 });
		expect(fresh.secret).toBeDefined();
	});

	it("a session that changes address (/resume) leaves the old one offline", () => {
		h = harness();
		const a = h.fg("alpha", { session: "/s/one.jsonl" });
		const b = h.fg("beta");
		h.pids.set(7005, "t");
		h.locks.set("/s/two.jsonl", 7005);
		const r = h.reg(a.wire, { ...a.register, session: "/s/two.jsonl", pid: 7005 });
		expect(r.address).toBe(foregroundAddress("/s/two.jsonl"));
		expect(r.address).not.toBe(a.address);
		expect(h.xs.send(b.who, send(a.address, "to the old one"))).toMatchObject({ status: "offline" });
		expect(h.xs.send(b.who, send("alpha", "by name")).status).toBe("queued");
		expect(h.xs.foregroundOn(a.wire)).toBe(r.address);
	});

	it("takes a status from xs-update: blocked, busy, idle", () => {
		h = harness();
		const a = h.fg("alpha");
		const b = h.fg("beta");
		h.xs.update(a.who, { status: "blocked" });
		expect(h.xs.list(b.who, {}).sessions[0]!.status).toBe("blocked");
		h.xs.update(a.who, { status: "busy", name: "renamed" });
		expect(h.xs.list(b.who, {}).sessions[0]).toMatchObject({ status: "busy", name: "renamed" });
		// the old name no longer reaches it
		expect(h.xs.send(b.who, send("alpha", "x"))).toEqual({ status: "not_found" });
		expect(h.sinkEvents.filter((e) => e.kind === "status").map((e) => (e as { status: string }).status)).toEqual([
			"blocked",
			"busy",
		]);
	});
});

describe("delegation: a subagent child speaks for its main session", () => {
	it("sends under the main session's address, counts against its limits, and carries hops", () => {
		h = harness();
		const main = h.fg("main");
		const rx = h.fg("receiver");
		const token = h.xs.delegate(main.who, { hops: 3 }).token;
		const kid = fakeWireOf();
		expect(h.xs.child(kid.wire, { token })).toEqual({ address: main.address, name: "main" });
		const who = { kind: "child", token, wire: kid.wire } as const;
		const r = h.xs.send(who, send("receiver", "from the child", { hops: 1 }));
		expect(r.status).toBe("queued");
		// from is the main session; hops are the delegation's 3 plus one
		expect(rx.of("xs-deliver")[0]).toMatchObject({ from: { address: main.address, name: "main" }, hops: 4 });
		// the child's sends and the main session's count together: 30 a minute
		for (let i = 0; i < 14; i++) h.xs.send(who, send("receiver", `c${i}`));
		for (let i = 0; i < 14; i++) h.xs.send(main.who, send("receiver", `m${i}`));
		expect(h.xs.list(who, {}).self.address).toBe(main.address);
		// the receiver is at its 20 waiting by now; rate is counted per main address
		expect(h.xs.send(main.who, send("receiver", "x")).status).toBe("dropped");
	});

	it("revokes the token when the child exits, when the main session exits, and when its registration is replaced", () => {
		h = harness();
		const main = h.fg("main", { session: "/s/main.jsonl" });
		h.fg("receiver");
		const t1 = h.xs.delegate(main.who, { hops: 0 }).token;
		const kid1 = fakeWireOf();
		h.xs.child(kid1.wire, { token: t1 });
		h.xs.closed(kid1.wire);
		expect(() => h.xs.child(fakeWireOf().wire, { token: t1 })).toThrow(/not valid/);
		// replaced registration (a reload with the secret): old tokens die, new ones are issued to children started after
		const t2 = h.xs.delegate(main.who, { hops: 0 }).token;
		const again = fakeWireOf();
		h.reg(again.wire, { ...main.register, secret: main.secret });
		expect(() => h.xs.child(fakeWireOf().wire, { token: t2 })).toThrow(/not valid/);
		const mainAgain = { kind: "foreground", address: main.address, wire: again.wire } as const;
		const t3 = h.xs.delegate(mainAgain, { hops: 0 }).token;
		const kid3 = fakeWireOf();
		h.xs.child(kid3.wire, { token: t3 });
		const who3 = { kind: "child", token: t3, wire: kid3.wire } as const;
		expect(h.xs.send(who3, send("receiver", "ok")).status).toBe("queued");
		// the main session exits
		h.xs.closed(again.wire);
		expect(() => h.xs.send(who3, send("receiver", "orphan"))).toThrow(/revoked/);
	});

	it("a child cannot register, ack, release, read an inbox, delegate or update", () => {
		h = harness();
		const main = h.fg("main");
		const token = h.xs.delegate(main.who, { hops: 0 }).token;
		const kid = fakeWireOf();
		h.xs.child(kid.wire, { token });
		const who = { kind: "child", token, wire: kid.wire } as const;
		expect(() => h.xs.ack(who, { id: "m-1" })).toThrow();
		expect(() => h.xs.inbox(who, {})).toThrow();
		expect(() => h.xs.release(who, { id: "all", action: "release" })).toThrow();
		expect(() => h.xs.delegate(who, { hops: 0 })).toThrow();
		expect(() => h.xs.update(who, { status: "busy" })).toThrow();
	});

	it("a background session delegates too, bound to its joined connection", () => {
		h = harness();
		h.addJob("eeeeeeee", "bg main");
		const w = h.joinJob("eeeeeeee");
		h.fg("receiver");
		const token = h.xs.delegate(w.who, { hops: 0 }).token;
		const kid = fakeWireOf();
		expect(h.xs.child(kid.wire, { token }).address).toBe("roost:eeeeeeee");
		// its connection goes: the delegation is revoked
		w.kill();
		h.xs.closed(w.wire);
		expect(() => h.xs.send({ kind: "child", token, wire: kid.wire }, send("receiver", "x"))).toThrow();
	});
});

describe("review fixes", () => {
	it("previews and held lines carry no control characters (an ESC or OSC from a peer cannot reach a terminal)", () => {
		h = harness();
		const a = h.fg("alpha");
		const b = h.fg("beta", { inbound: "hold" });
		const r = h.xs.send(a.who, send("beta", "\x1b]0;pwned\x07\x1b[31mred\x9b1m\x00 tail\nsecond"));
		const prev = h.store.message(r.id!)!.preview;
		expect(prev).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);
		expect(prev).toContain("red");
		expect(b.of("xs-held")[0]!.preview).toBe(prev);
		expect(h.xs.inbox(b.who, {}).held[0]!.preview).toBe(prev);
		// a first line that is only controls is skipped
		const r2 = h.xs.send(a.who, send("beta", "\x1b\x07\nreal line"));
		expect(h.store.message(r2.id!)!.preview).toBe("real line");
		expect(h.records.at(-1)!.text).toBe("real line");
	});

	it("a running job that has not joined yet is queued for, unless it said it has no xsession", () => {
		h = harness();
		const a = h.fg("alpha");
		h.addJob("11111111", "fresh");
		h.addJob("22222222", "known", { row: { capabilities: ["report", "xsession"] } });
		h.addJob("33333333", "optout", { row: { capabilities: ["report"] } });
		h.addJob("44444444", "rejoining");
		h.store.state.inbound["44444444"] = "accept";
		for (const n of ["fresh", "known", "rejoining"])
			expect(h.xs.send(a.who, send(n, "hi")), n).toMatchObject({ status: "queued" });
		expect(h.xs.send(a.who, send("optout", "hi"))).toMatchObject({ status: "refused", reason: "off" });
		// it joins and gets what waited
		const w = h.joinJob("11111111");
		expect(w.of("xs-deliver")).toHaveLength(1);
	});

	it("a restarting (crashed) job is a mailbox with target restarting", () => {
		h = harness();
		const a = h.fg("alpha");
		h.addJob("55555555", "crashy", { live: false, row: { state: "working" } });
		expect(h.xs.send(a.who, send("crashy", "x"))).toMatchObject({ status: "mailbox", target: "restarting" });
	});

	it("a message with notify_when_idle is still sent when 20 subscriptions are pending, and says subscribed false", () => {
		h = harness();
		const a = h.fg("alpha");
		const ts = Array.from({ length: 21 }, (_, i) => h.fg(`t${i}`));
		for (let i = 0; i < 20; i++) h.xs.send(a.who, { to: ts[i]!.name, notify_when_idle: true, hops: 1 });
		h.advance(61_000);
		const r = h.xs.send(a.who, send("t20", "hello", { notify_when_idle: true }));
		expect(r).toMatchObject({ status: "queued", subscribed: false, reason: "watches_full" });
		expect(ts[20]!.of("xs-deliver")).toHaveLength(1);
		expect(h.xs.send(a.who, { to: "t20", notify_when_idle: true, hops: 1 })).toMatchObject({
			status: "refused",
			reason: "watches_full",
		});
	});

	it("a bare subscription to an ended or reaped session gets `ended` at once, and holds no subscription", () => {
		h = harness();
		const a = h.fg("alpha");
		h.addJob("66666666", "done", { live: false, row: { summary: "finished it" } });
		const r = h.xs.send(a.who, { to: "done", notify_when_idle: true, hops: 1 });
		expect(r).toMatchObject({ status: "subscribed", target: "ended" });
		expect(a.of("xs-note")).toMatchObject([{ kind: "ended", text: "finished it" }]);
		expect(h.store.state.watches).toEqual([]);
	});

	it("a delegated child cannot ask for an idle notice", () => {
		h = harness();
		const main = h.fg("main");
		h.fg("rx");
		const token = h.xs.delegate(main.who, { hops: 0 }).token;
		const kid = fakeWireOf();
		h.xs.child(kid.wire, { token });
		expect(() =>
			h.xs.send({ kind: "child", token, wire: kid.wire }, { to: "rx", notify_when_idle: true, hops: 1 }),
		).toThrow(/cannot ask for idle/);
	});

	it("prunes seqs when an address is given up or a record removed; caps xs-update cwd", () => {
		h = harness();
		const a = h.fg("alpha");
		const b = h.fg("beta");
		h.xs.send(a.who, send("beta", "x"));
		expect(h.store.state.seqs[b.address]).toBe(1);
		h.xs.update(b.who, { cwd: "/".padEnd(9000, "x") });
		expect(h.xs.list(a.who, {}).sessions[0]!.cwd).toHaveLength(4096);
		h.xs.closed(b.wire);
		expect(h.store.state.seqs[b.address]).toBeUndefined();
		h.addJob("77777777", "gone", { live: false });
		h.xs.send(a.who, send("gone", "y"));
		h.store.state.seqs["roost:77777777"] = 3;
		h.known.delete("77777777");
		h.xs.removed("77777777", "gone");
		expect(h.store.state.seqs["roost:77777777"]).toBeUndefined();
	});

	it("release all keeps the rest held when 20 already wait, and reports them", () => {
		h = harness();
		const senders = [h.fg("s1"), h.fg("s2"), h.fg("s3")];
		const b = h.fg("beta", { inbound: "hold" });
		for (let i = 0; i < 20; i++) h.xs.send(senders[i % 3]!.who, send("beta", `h${i}`));
		const first = h.xs.release(b.who, { id: "all", action: "release" });
		expect(first).toEqual({ released: 20, refused: 0 });
		h.xs.update(b.who, { inbound: "hold" });
		for (let i = 0; i < 3; i++) h.xs.send(senders[i]!.who, send("beta", `late${i}`));
		// 20 wait (queued, not acked): the 3 new ones stay held
		const second = h.xs.release(b.who, { id: "all", action: "release" });
		expect(second).toEqual({ released: 0, refused: 0, remaining: 3 });
		expect(h.xs.inbox(b.who, {}).held).toHaveLength(3);
		h.xs.ack(b.who, { id: b.of("xs-deliver")[0]!.id, outcome: "delivered" });
		expect(h.xs.release(b.who, { id: "all", action: "release" })).toEqual({ released: 1, refused: 0, remaining: 2 });
	});

	it("tells the daemon a row may have changed when a held message expires", () => {
		h = harness();
		const touched: string[] = [];
		h.touched = touched;
		const a = h.fg("alpha");
		h.addJob("88888888", "bg", { live: false });
		h.store.state.inbound["88888888"] = "hold";
		h.xs.send(a.who, send("bg", "hold me"));
		h.tick(25 * 3600_000);
		expect(touched).toContain("roost:88888888");
	});

	it("a grace entry whose address registered meanwhile is not given up", () => {
		h = harness({ graceMs: 1000 });
		const a = h.fg("alpha", { session: "/s/g.jsonl" });
		h.restart();
		const back = fakeWireOf();
		h.reg(back.wire, { ...a.register, secret: a.secret });
		h.tick(5000);
		expect(h.xs.foregroundOn(back.wire)).toBe(a.address);
	});

	it("a build restart or a wake wait is not an ended session; a delegated child's message goes without a subscription", () => {
		h = harness();
		const a = h.fg("alpha");
		h.addJob("99999999", "rebuilding", { live: false, row: { state: "done", restarting: true } });
		h.addJob("aaaaaaaa", "waker", { live: false, row: { state: "working", waitingFor: "wake", status: "waiting" } });
		expect(h.xs.send(a.who, send("rebuilding", "x"))).toMatchObject({ status: "mailbox", target: "restarting" });
		expect(h.xs.send(a.who, send("waker", "x"))).toMatchObject({ status: "mailbox", target: "idle" });
		// a bare subscription to a restarting one waits (no instant ended notice)
		h.xs.send(a.who, { to: "rebuilding", notify_when_idle: true, hops: 1 });
		expect(a.of("xs-note")).toEqual([]);
		const main = h.fg("main");
		h.fg("rx");
		const token = h.xs.delegate(main.who, { hops: 0 }).token;
		const kid = fakeWireOf();
		h.xs.child(kid.wire, { token });
		expect(
			h.xs.send({ kind: "child", token, wire: kid.wire }, send("rx", "hi", { notify_when_idle: true })),
		).toMatchObject({
			status: "queued",
			subscribed: false,
			reason: "unauthorized",
		});
	});

	it("a hello without xsession wins over an earlier join's inbound; a join with inbox false fails what was queued", () => {
		h = harness();
		const a = h.fg("alpha");
		h.addJob("bbbbbbbb", "was joined", { row: { capabilities: ["report"] } });
		h.store.state.inbound.bbbbbbbb = "accept";
		expect(h.xs.send(a.who, send("was joined", "x"))).toMatchObject({ status: "refused", reason: "off" });
		h.addJob("cccccccc", "late opt-out");
		const r = h.xs.send(a.who, send("late opt-out", "queued before"));
		expect(r.status).toBe("queued");
		const w = fakeWireOf();
		h.xs.join("cccccccc", w.wire, { inbound: "accept", inbox: false });
		expect(h.store.message(r.id!)).toMatchObject({ state: "failed", reason: "it turned it down" });
		expect(a.of("xs-note").map((n) => n.kind)).toEqual(["failed"]);
	});
});
