// pendingLoopWake (spec xpi-loop, "Roost wake integration"): pure.

import { describe, expect, it } from "vitest";
import { LOOP_CUSTOM_TYPE, type LoopData, pendingLoopWake } from "../src/core/loops.ts";
import type { SessionEntry } from "../src/core/session-manager.ts";

const NOW = 1_800_000_000_000;
const loop = (over: Partial<LoopData> = {}): LoopData => ({
	id: "L1",
	state: "active",
	kind: "fixed",
	prompt: "x",
	startedAt: NOW,
	expiresAt: NOW + 86_400_000,
	maxIterations: 100,
	everyMs: 300_000,
	periodMs: 285_000,
	anchor: NOW,
	nextAt: NOW + 285_000,
	owner: "s",
	iterations: 3,
	skipped: 0,
	quietStreak: 0,
	usage: { runs: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, cost: 0 },
	...over,
});
const entries = (...data: LoopData[]) =>
	data.map((d, i) => ({
		type: "custom",
		id: String(i),
		customType: LOOP_CUSTOM_TYPE,
		data: d,
	})) as unknown as SessionEntry[];

describe("pendingLoopWake", () => {
	it("a fixed loop: at = expiresAt, next = nextAt, every = periodMs", () => {
		expect(pendingLoopWake(entries(loop()))).toEqual({
			at: NOW + 86_400_000,
			next: NOW + 285_000,
			every: 285_000,
			reason: "loop L1 · run 4 of 100",
		});
	});

	it("a self-paced loop: every = lastDelayMs (10 minutes before the first pace)", () => {
		const self = { kind: "self" as const, everyMs: undefined, periodMs: undefined, anchor: undefined };
		expect(pendingLoopWake(entries(loop({ ...self, lastDelayMs: 600_000 })))?.every).toBe(600_000);
		// a loop cut off before it ever paced: the 10-minute fallback, so the daemon's let-go rule applies to it
		expect(pendingLoopWake(entries(loop(self)))?.every).toBe(600_000);
	});

	it("none while a run goes or an unpaced loop has no next time, for ended loops, expired next runs and spent loops", () => {
		expect(pendingLoopWake(entries(loop({ nextAt: undefined })))).toBeUndefined();
		expect(pendingLoopWake(entries(loop({ state: "ended" })))).toBeUndefined();
		expect(pendingLoopWake(entries(loop({ nextAt: NOW + 90_000_000 })))).toBeUndefined();
		expect(pendingLoopWake(entries(loop({ iterations: 100 })))).toBeUndefined();
	});

	it("uses the last snapshot of a loop, and leaves out a loop another session owns", () => {
		expect(pendingLoopWake(entries(loop(), loop({ state: "ended" })))).toBeUndefined();
		expect(pendingLoopWake(entries(loop({ owner: "other" })), "s")).toBeUndefined();
		expect(pendingLoopWake(entries(loop({ owner: "s" })), "s")).toBeDefined();
	});

	it("the loop due first wins", () => {
		const a = loop({ id: "L1", nextAt: NOW + 900_000 });
		const b = loop({ id: "L2", nextAt: NOW + 300_000 });
		expect(pendingLoopWake(entries(a, b))?.reason).toContain("L2");
	});
});
