// xsession-watch: idle notices (decision 10): the arming rule, one notice, ended, expiry, the cap, persistence.
import { afterEach, describe, expect, it } from "vitest";
import type { JobRow } from "../src/lib/protocol.ts";
import type { SeenState } from "../src/lib/sink.ts";
import { type Harness, harness, jobRow, send } from "./support/xs-harness.ts";

let h: Harness;
afterEach(() => h?.cleanup());

const seen = (row: JobRow): SeenState => ({
	state: row.state,
	waitingFor: row.waitingFor,
	question: row.question,
	status: row.status,
});

/** A background job's row changes: the daemon's noteState emits the previous and the new one. */
function rowChange(id: string, over: Partial<JobRow>): void {
	const before = h.jobs.get(id)!;
	const next = { ...before, ...over };
	h.jobs.set(id, next);
	h.sink.emit({ kind: "state", row: next, prev: seen(before) });
}
const BUSY = { state: "working", status: "busy" } as const;
const IDLE = { state: "done", status: "idle" } as const;

describe("idle notices", () => {
	it("a bare subscription is armed at once and fires on the next busy-to-idle change, once", () => {
		h = harness();
		const a = h.fg("alpha");
		const b = h.fg("beta");
		h.xs.update(b.who, { status: "busy" });
		const r = h.xs.send(a.who, { to: "beta", notify_when_idle: true, hops: 1 });
		expect(r).toMatchObject({ status: "subscribed", to: { name: "beta" }, target: "busy" });
		expect(a.of("xs-note")).toEqual([]);
		h.xs.update(b.who, { status: "idle" });
		const n = a.of("xs-note");
		expect(n).toHaveLength(1);
		expect(n[0]).toMatchObject({ kind: "idle", about: b.address, peer: { address: b.address, name: "beta" } });
		// one notice only: the next turn says nothing, a fresh request is needed
		h.xs.update(b.who, { status: "busy" });
		h.xs.update(b.who, { status: "idle" });
		expect(a.of("xs-note")).toHaveLength(1);
		h.xs.send(a.who, { to: "beta", notify_when_idle: true, hops: 1 });
		h.xs.update(b.who, { status: "busy" });
		h.xs.update(b.who, { status: "idle" });
		expect(a.of("xs-note")).toHaveLength(2);
	});

	it("with an idle target a bare subscription fires at the end of its next turn, not at once", () => {
		h = harness();
		const a = h.fg("alpha");
		const b = h.fg("beta");
		h.xs.send(a.who, { to: "beta", notify_when_idle: true, hops: 1 });
		h.xs.update(b.who, { status: "idle" });
		expect(a.of("xs-note")).toEqual([]);
		h.xs.update(b.who, { status: "busy" });
		expect(a.of("xs-note")).toEqual([]);
		h.xs.update(b.who, { status: "idle" });
		expect(a.of("xs-note").map((n) => n.kind)).toEqual(["idle"]);
	});

	it("a subscription that comes with a message is armed by that message's delivery, so a stale idle report cannot fire it", () => {
		h = harness();
		const a = h.fg("alpha");
		h.addJob("11111111", "worker", { row: BUSY });
		const w = h.joinJob("11111111");
		const r = h.xs.send(a.who, send("worker", "do it", { notify_when_idle: true }));
		expect(r).toMatchObject({ status: "queued", subscribed: true });
		// the worker finishes the turn it was in (busy to idle) BEFORE it took the message: not armed, nothing fires
		rowChange("11111111", IDLE);
		expect(a.of("xs-note")).toEqual([]);
		// it takes the message (the ack arms the subscription: a delivered note) and works on it
		h.xs.ack(w.who, { id: r.id!, outcome: "delivered" });
		expect(a.of("xs-note").map((n) => n.kind)).toEqual(["delivered"]);
		rowChange("11111111", BUSY);
		expect(a.of("xs-note")).toHaveLength(1);
		rowChange("11111111", { ...IDLE, summary: "all done here\nand more" });
		const n = a.of("xs-note");
		expect(n.map((x) => x.kind)).toEqual(["delivered", "idle"]);
		expect(n[1]).toMatchObject({ about: "roost:11111111", text: "all done here and more" });
	});

	it("an idle note's text is the session's own words, one line, at most 500 characters", () => {
		h = harness();
		const a = h.fg("alpha");
		h.addJob("22222222", "worker", { row: BUSY });
		h.joinJob("22222222");
		h.xs.send(a.who, { to: "worker", notify_when_idle: true, hops: 1 });
		rowChange("22222222", { ...IDLE, summary: `${"word ".repeat(200)}` });
		expect(a.of("xs-note")[0]!.text).toHaveLength(500);
	});

	it("fires `ended` when a background session ends, is removed, or a foreground session's connection closes", () => {
		h = harness();
		const a = h.fg("alpha");
		const f = h.fg("fg target");
		h.addJob("33333333", "ends", { row: BUSY });
		h.joinJob("33333333");
		h.addJob("44444444", "removed", { row: BUSY });
		h.joinJob("44444444");
		for (const to of ["fg target", "ends", "removed"]) h.xs.send(a.who, { to, notify_when_idle: true, hops: 1 });
		// not live any more and failed: ended
		h.live.delete("33333333");
		rowChange("33333333", { state: "failed", status: null, pid: null, error: "boom", endedAt: h.clock.now() });
		h.xs.removed("44444444", "removed");
		h.sink.emit({ kind: "removed", id: "44444444", name: "removed" });
		h.xs.closed(f.wire);
		const got = a.of("xs-note").map((n) => [n.kind, n.peer.name]);
		expect(got).toEqual(
			expect.arrayContaining([
				["ended", "ends"],
				["ended", "removed"],
				["ended", "fg target"],
			]),
		);
		expect(got).toHaveLength(3);
		expect(h.store.state.watches).toEqual([]);
	});

	it("is not ended while the daemon restarts a crashed session, nor when a session is reaped", () => {
		h = harness();
		const a = h.fg("alpha");
		h.addJob("55555555", "crashy", { row: BUSY });
		h.joinJob("55555555");
		h.addJob("66666666", "sleepy", { row: IDLE });
		h.joinJob("66666666");
		h.xs.send(a.who, { to: "crashy", notify_when_idle: true, hops: 1 });
		h.xs.send(a.who, { to: "sleepy", notify_when_idle: true, hops: 1 });
		h.live.delete("55555555");
		// a crash with a restart scheduled keeps state working
		rowChange("55555555", { state: "working", status: null, pid: null });
		h.live.delete("66666666");
		rowChange("66666666", { state: "done", status: null, pid: null, reaped: true });
		expect(a.of("xs-note")).toEqual([]);
		expect(h.store.state.watches).toHaveLength(2);
	});

	it("an unarmed subscription still hears `ended`, and one whose message was refused by its owner lapses", () => {
		h = harness();
		const a = h.fg("alpha");
		const b = h.fg("beta", { inbound: "hold" });
		const r = h.xs.send(a.who, send("beta", "held", { notify_when_idle: true }));
		expect(r).toMatchObject({ status: "held", subscribed: true });
		expect(h.store.state.watches[0]!.armed).toBe(false);
		h.xs.release(b.who, { id: r.id!, action: "refuse" });
		expect(h.store.state.watches).toEqual([]);
		const r2 = h.xs.send(a.who, send("beta", "again", { notify_when_idle: true }));
		h.xs.closed(b.wire);
		expect(a.of("xs-note").map((n) => n.kind)).toContain("ended");
		void r2;
	});

	it("expires after 12 hours with an idle-expired note", () => {
		h = harness();
		const a = h.fg("alpha");
		h.fg("beta");
		h.xs.send(a.who, { to: "beta", notify_when_idle: true, hops: 1 });
		h.tick(12 * 3600_000 - 1000);
		expect(a.of("xs-note")).toEqual([]);
		h.tick(2000);
		const n = a.of("xs-note");
		expect(n.map((x) => x.kind)).toEqual(["idle-expired"]);
		expect(n[0]).toMatchObject({ peer: { name: "beta" } });
		expect(h.store.state.watches).toEqual([]);
	});

	it("allows 20 subscriptions per session, then a bare request is refused and a message is sent without it", () => {
		h = harness();
		const a = h.fg("alpha");
		const others = Array.from({ length: 21 }, (_, i) => h.fg(`t${i}`));
		const c = h.fg("other sender");
		for (let i = 0; i < 20; i++)
			expect(h.xs.send(a.who, { to: others[i]!.name, notify_when_idle: true, hops: 1 }).status).toBe("subscribed");
		// the 21st: the message goes, the subscription does not
		h.advance(61_000);
		expect(h.xs.send(a.who, send("t20", "hello", { notify_when_idle: true }))).toMatchObject({
			status: "queued",
			subscribed: false,
			reason: "watches_full",
		});
		expect(others[20]!.of("xs-deliver")).toHaveLength(1);
		expect(h.xs.send(a.who, { to: "t20", notify_when_idle: true, hops: 1 })).toMatchObject({
			status: "refused",
			reason: "watches_full",
		});
		h.advance(61_000);
		// a plain message still goes, and another session has its own 20
		expect(h.xs.send(a.who, send("t20", "plain")).status).toBe("queued");
		expect(h.xs.send(c.who, { to: "t20", notify_when_idle: true, hops: 1 }).status).toBe("subscribed");
	});

	it("keeps subscriptions across a restart and fires them after it", () => {
		h = harness();
		const a = h.fg("alpha", { session: "/s/a.jsonl" });
		h.addJob("77777777", "worker", { row: BUSY });
		h.joinJob("77777777");
		h.xs.send(a.who, { to: "worker", notify_when_idle: true, hops: 1 });
		h.restart();
		expect(h.store.state.watches).toHaveLength(1);
		const back = h.fg("alpha", { session: "/s/a.jsonl", secret: a.secret, pid: a.register.pid });
		h.joinJob("77777777");
		rowChange("77777777", IDLE);
		expect(back.of("xs-note").map((n) => n.kind)).toEqual(["idle"]);
	});

	it("a subscriber that is gone loses its subscriptions", () => {
		h = harness();
		const a = h.fg("alpha");
		const b = h.fg("beta");
		h.xs.send(a.who, { to: "beta", notify_when_idle: true, hops: 1 });
		h.xs.closed(a.wire);
		expect(h.store.state.watches).toEqual([]);
		h.xs.update(b.who, { status: "busy" });
		h.xs.update(b.who, { status: "idle" });
	});

	it("an idle notice carries no hop and answers one request (a fresh request is needed each time)", () => {
		h = harness();
		const a = h.fg("alpha");
		const b = h.fg("beta");
		h.xs.send(a.who, { to: "beta", notify_when_idle: true, hops: 1 });
		h.xs.update(b.who, { status: "busy" });
		h.xs.update(b.who, { status: "idle" });
		const n = a.of("xs-note")[0]!;
		expect(Object.keys(n).sort()).toEqual(["about", "event", "id", "kind", "peer", "to"]);
		void jobRow;
	});
});
