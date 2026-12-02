// xsession-store: the file the daemon keeps messages in: atomic writes, recovery, text removed after delivery, the history.
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TEST_DIR_PREFIX } from "../src/lib/orphans.ts";
import { XS_LIMITS } from "../src/lib/protocol.ts";
import { type MsgRec, openXsStore, stateFrom } from "../src/lib/xsession-store.ts";
import { manualClock } from "./support/clock.ts";
import { type Harness, harness, send } from "./support/xs-harness.ts";

let dir: string;
afterEach(() => dir && rmSync(dir, { recursive: true, force: true }));
const fresh = () => {
	dir = mkdtempSync(join(tmpdir(), `${TEST_DIR_PREFIX}xst-`));
	return join(dir, "xsession.json");
};

const msg = (id: string, over: Partial<MsgRec> = {}): MsgRec => ({
	id,
	at: 1000,
	from: { address: "roost:aaaaaaaa", name: "a" },
	to: { address: "roost:bbbbbbbb", name: "b" },
	fromVerified: true,
	hops: 1,
	chars: 3,
	preview: "abc",
	state: "queued",
	text: "abc",
	...over,
});

describe("the store", () => {
	it("starts empty without a file, writes atomically at 0600 and reads what it wrote", () => {
		const path = fresh();
		const m = manualClock(5000);
		const s = openXsStore({ path, clock: m.clock });
		expect(s.state.messages).toEqual([]);
		expect(s.problem).toBeUndefined();
		s.add(msg("m-1"));
		s.save(true);
		expect(statSync(path).mode & 0o777).toBe(0o600);
		expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
		const again = openXsStore({ path, clock: m.clock });
		expect(again.message("m-1")).toMatchObject({ text: "abc", state: "queued" });
		expect(JSON.parse(readFileSync(path, "utf8")).version).toBe(1);
	});

	it("a durable write is on disk when it returns; a lazy one waits for its timer or flush", () => {
		const path = fresh();
		const m = manualClock(0);
		const s = openXsStore({ path, clock: m.clock, lazyMs: 250 });
		s.add(msg("m-1"));
		s.save(false);
		expect(existsSync(path)).toBe(false);
		m.advance(251);
		expect(existsSync(path)).toBe(true);
		s.add(msg("m-2"));
		s.save(false);
		s.flush();
		expect(JSON.parse(readFileSync(path, "utf8")).messages).toHaveLength(2);
		// a durable write cancels the waiting one
		s.add(msg("m-3"));
		s.save(false);
		s.save(true);
		expect(m.pending()).toBe(0);
	});

	it("hands out seqs per address that continue across a reopen", () => {
		const path = fresh();
		const m = manualClock(0);
		const s = openXsStore({ path, clock: m.clock });
		expect([s.nextSeq("roost:a"), s.nextSeq("roost:a"), s.nextSeq("roost:b")]).toEqual([1, 2, 1]);
		s.save(true);
		expect(openXsStore({ path, clock: m.clock }).nextSeq("roost:a")).toBe(3);
	});

	it("moves a file that does not parse aside as .bad-<time>, starts empty and says so", () => {
		const path = fresh();
		writeFileSync(path, "{ not json");
		const logs: string[] = [];
		const m = manualClock(Date.UTC(2026, 11, 2, 8, 30, 0));
		const s = openXsStore({ path, clock: m.clock, log: (_l, msg) => logs.push(msg) });
		expect(s.state.messages).toEqual([]);
		expect(existsSync(path)).toBe(false);
		const bad = readdirSync(dir).filter((f) => f.startsWith("xsession.json.bad-"));
		expect(bad).toHaveLength(1);
		expect(bad[0]).toBe("xsession.json.bad-2026-12-02T08-30-00-000Z");
		expect(s.problem).toContain(bad[0]!);
		expect(logs.join("\n")).toMatch(/unreadable/);
		// what the next write makes is a good file
		s.add(msg("m-1"));
		s.save(true);
		expect(openXsStore({ path, clock: m.clock }).message("m-1")).toBeDefined();
	});

	it("a file of another version is moved aside too; entries that are not well formed are left out", () => {
		const path = fresh();
		writeFileSync(path, JSON.stringify({ version: 2, messages: [] }));
		const m = manualClock(0);
		expect(openXsStore({ path, clock: m.clock }).problem).toBeDefined();
		expect(
			stateFrom({
				version: 1,
				messages: [msg("ok"), { id: "bad" }, null, 3],
				notes: "x",
				watches: [{}],
				registrations: { a: "h", b: 5 },
			}),
		).toMatchObject({
			messages: [{ id: "ok" }],
			notes: [],
			watches: [],
			registrations: { a: "h" },
		});
		expect(stateFrom([])).toBeUndefined();
		expect(stateFrom({ version: 1, inbound: { a: "hold", b: "bogus" } })?.inbound).toEqual({ a: "hold" });
	});
});

describe("messages through the engine: text, history, durability", () => {
	let h: Harness;
	afterEach(() => h?.cleanup());

	it("keeps the text only while queued, held or in a mailbox, and the file has it before the call returns", () => {
		h = harness();
		const a = h.fg("alpha");
		const b = h.fg("beta");
		const r = h.xs.send(a.who, send("beta", "secret words\nsecond line"));
		// durable: a second reader of the file sees it now
		const onDisk = JSON.parse(readFileSync(h.path, "utf8")) as { messages: MsgRec[] };
		expect(onDisk.messages.find((m) => m.id === r.id)).toMatchObject({
			state: "queued",
			text: "secret words\nsecond line",
			preview: "secret words",
		});
		h.xs.ack(b.who, { id: r.id!, outcome: "delivered" });
		h.store.flush();
		h.advance(1000);
		const after = JSON.parse(readFileSync(h.path, "utf8")) as { messages: MsgRec[] };
		expect(after.messages.find((m) => m.id === r.id)?.text).toBeUndefined();
		expect(readFileSync(h.path, "utf8")).not.toContain("second line");
		// preview, size and states stay
		expect(after.messages.find((m) => m.id === r.id)).toMatchObject({
			preview: "secret words",
			chars: 24,
			state: "delivered",
		});
	});

	it("keeps accepted messages, notes and watches across a restart", () => {
		h = harness();
		const a = h.fg("alpha", { session: "/s/a.jsonl" });
		const b = h.fg("beta", { session: "/s/b.jsonl", inbound: "hold" });
		const c = h.fg("carol", { session: "/s/c.jsonl" });
		const held = h.xs.send(a.who, send("beta", "held one"));
		const queued = h.xs.send(a.who, send("carol", "queued one"));
		h.xs.send(a.who, { to: "carol", notify_when_idle: true, hops: 1 });
		const done = h.xs.send(c.who, send("alpha", "to alpha"));
		h.xs.ack(a.who, { id: done.id!, outcome: "delivered" });
		h.restart();
		expect(h.store.message(held.id!)).toMatchObject({ state: "held", text: "held one" });
		expect(h.store.message(queued.id!)).toMatchObject({ state: "queued", text: "queued one", seq: 1 });
		expect(h.store.state.watches).toHaveLength(1);
		expect(h.store.state.notes.map((n) => n.kind)).toEqual(["delivered"]);
		void b;
	});

	it("keeps the history to 50 entries per session and 24 hours, oldest removed", () => {
		h = harness();
		const a = h.fg("alpha");
		const b = h.fg("beta");
		const ids: string[] = [];
		// 60 delivered messages, spread so the rate limit (30 a minute) never bites
		for (let i = 0; i < 60; i++) {
			const r = h.xs.send(a.who, send("beta", `m${i}`));
			h.xs.ack(b.who, { id: r.id!, outcome: "delivered" });
			ids.push(r.id!);
			h.advance(5000);
		}
		h.tick(1);
		const kept = h.store.state.messages.map((m) => m.id);
		expect(kept).toHaveLength(XS_LIMITS.historyMax);
		expect(kept).toEqual(ids.slice(10));
		// 24 hours later all of it has gone
		h.tick(25 * 3600_000);
		expect(h.store.state.messages).toEqual([]);
	});

	it("never prunes a message that is still waiting", () => {
		h = harness();
		const a = h.fg("alpha");
		h.fg("beta", { inbound: "hold" });
		const r = h.xs.send(a.who, send("beta", "waiting"));
		h.settings.holdHours = 168;
		h.tick(23 * 3600_000);
		expect(h.store.message(r.id!)?.state).toBe("held");
	});
});
