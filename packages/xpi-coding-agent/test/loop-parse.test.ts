// `/loop` grammar (spec xpi-loop, "Command grammar"): pure, no session.

import { describe, expect, it } from "vitest";
import { isLoopStart, type LoopLimits, loopStartRefusal, nextSlot, parseLoop } from "../src/core/loops.ts";
import { readLoopSettings } from "../src/extensions/loop/settings.ts";

const limits: LoopLimits = { minIntervalMs: 60_000, expiryMs: 24 * 3_600_000, maxIterations: 100 };
const parse = (text: string) => parseLoop(text, limits);

describe("parseLoop", () => {
	it("reads intervals: 5m, 1h30m, 1d", () => {
		expect(parse("5m check the deploy")).toEqual({
			kind: "start",
			pace: "fixed",
			everyMs: 300_000,
			prompt: "check the deploy",
		});
		expect(parse("1h30m x")).toMatchObject({ everyMs: 5_400_000 });
		expect(parse("1d -- x")).toMatchObject({ everyMs: 86_400_000 });
	});

	it("rejects an interval under the minimum and one longer than the expiry", () => {
		expect(() => parse("30s check")).toThrow("/loop: 30s is shorter than the minimum of 1m.");
		expect(() => parse("2d check")).toThrow("2d is longer than this loop's expiry of 1d (raise it with --for 4d)");
		expect(parse("2d --for 3d check")).toMatchObject({ everyMs: 172_800_000, forMs: 259_200_000 });
	});

	it("a first token that starts with a digit and is no interval is a hard error", () => {
		expect(() => parse("5x check")).toThrow('"5x" is not an interval');
		expect(() => parse("5 minutes check")).toThrow('"5" is not an interval');
		expect(parse("5m -- 3 retries left, check again")).toMatchObject({ prompt: "3 retries left, check again" });
	});

	it("-- ends the flags; flags are not read once the prompt starts", () => {
		expect(parse("5m --max 3 -- --max is text")).toMatchObject({ max: 3, prompt: "--max is text" });
		expect(parse("5m check --max 3 times")).toMatchObject({ prompt: "check --max 3 times" });
		expect(parse("5m --for 2h --max 7 go")).toMatchObject({ forMs: 7_200_000, max: 7 });
		expect(() => parse("5m --bogus x")).toThrow("unknown option --bogus");
	});

	it("limits --max (1 to 1000) and --for (up to 30 days)", () => {
		expect(() => parse("5m --max 0 x")).toThrow("--max takes a whole number from 1 to 1000");
		expect(() => parse("5m --max 1001 x")).toThrow("--max takes a whole number from 1 to 1000");
		expect(parse("5m --max 1000 x")).toMatchObject({ max: 1000 });
		expect(() => parse("5m --for 31d x")).toThrow("longer than the ceiling of 30d");
		expect(parse("5m --for 30d x")).toMatchObject({ forMs: 2_592_000_000 });
		expect(parse("5m --expires 2h x")).toMatchObject({ forMs: 7_200_000 });
	});

	it("a prompt is required; the usage is printed", () => {
		for (const text of ["", "   ", "5m", "5m --max 3", "--max 3"]) {
			expect(() => parse(text)).toThrow("/loop: a prompt is required");
		}
		expect(() => parse("")).toThrow("Usage: /loop <interval> <prompt>");
	});

	it("no interval is a self-paced start", () => {
		expect(parse("check the deploy")).toEqual({ kind: "start", pace: "self", prompt: "check the deploy" });
		expect(parse("list the files")).toMatchObject({ kind: "start", pace: "self" });
	});

	it("list and stop are reserved only as whole forms", () => {
		expect(parse("list")).toEqual({ kind: "list" });
		expect(parse("stop")).toEqual({ kind: "stop" });
		expect(parse("stop L1")).toEqual({ kind: "stop", target: "L1" });
		expect(parse("stop all")).toEqual({ kind: "stop", target: "all" });
		expect(() => parse("stop the deploy watcher")).toThrow("stop takes an id");
		expect(parse("-- stop the deploy watcher")).toMatchObject({ kind: "start", prompt: "stop the deploy watcher" });
		expect(parse("5m stop the deploy")).toMatchObject({ kind: "start", prompt: "stop the deploy" });
	});

	it("--until and --while are not available yet", () => {
		expect(() => parse("--until 'true' fix it")).toThrow("--until is not available yet");
		expect(() => parse("5m --while 'true' fix it")).toThrow("--while is not available yet");
	});

	it("refuses a prompt over 8 KB", () => {
		expect(() => parse(`5m ${"x".repeat(9000)}`)).toThrow("the prompt is 9000 bytes; the limit is 8192");
	});
});

describe("nextSlot", () => {
	it("is anchor + k x period after now, never earlier", () => {
		const loop = { startedAt: 1000, anchor: 1000, periodMs: 300 };
		expect(nextSlot(loop, 1000)).toBe(1300);
		expect(nextSlot(loop, 1299)).toBe(1300);
		expect(nextSlot(loop, 1300)).toBe(1600);
		expect(nextSlot(loop, 5000)).toBe(5200);
	});
});

describe("loop start gate (B1)", () => {
	it("tells a start from list and stop", () => {
		expect(isLoopStart("/loop 5m x")).toBe(true);
		expect(isLoopStart("/loop")).toBe(true);
		expect(isLoopStart("  /loop check it")).toBe(true);
		expect(isLoopStart("/loop stop the deploy")).toBe(true);
		expect(isLoopStart("/loop list")).toBe(false);
		expect(isLoopStart("/loop stop")).toBe(false);
		expect(isLoopStart("/loop stop all")).toBe(false);
		expect(isLoopStart("/looper 5m")).toBe(false);
		expect(isLoopStart("do /loop 5m x")).toBe(false);
	});

	it("refuses a start from a session shell, with the unset hint, and lets a person's terminal through", () => {
		const text = loopStartRefusal("/loop 1m x", { XPI_SESSION_ID: "abc" }, false);
		expect(text).toContain(
			"loop start is refused inside a session (XPI_SESSION_ID, ROOST_JOB_ID or ROOST_INSIDE is set)",
		);
		expect(text).toContain("`unset XPI_SESSION_ID`");
		expect(loopStartRefusal("/loop 1m x", {}, true)).toContain("refused");
		expect(loopStartRefusal("/loop 1m x", {}, false)).toBeUndefined();
		expect(loopStartRefusal("/loop stop", { XPI_SESSION_ID: "abc" }, true)).toBeUndefined();
		expect(loopStartRefusal("/loop list", { XPI_SESSION_ID: "abc" }, true)).toBeUndefined();
		expect(loopStartRefusal("hello", { XPI_SESSION_ID: "abc" }, true)).toBeUndefined();
	});
});

describe("readLoopSettings", () => {
	it("defaults", () => {
		expect(readLoopSettings(undefined, undefined)).toEqual({
			enabled: true,
			minIntervalSeconds: 60,
			maxActive: 1,
			expiryHours: 24,
			maxIterations: 100,
			warnings: [],
		});
	});

	it("a project can only tighten: higher minimum, lower caps, no turning it back on", () => {
		const user = { minIntervalSeconds: 120, maxActive: 3, expiryHours: 48, maxIterations: 200 };
		const loosening = { minIntervalSeconds: 30, maxActive: 5, expiryHours: 72, maxIterations: 500, enabled: true };
		expect(readLoopSettings(user, { ...user, ...loosening })).toMatchObject({
			minIntervalSeconds: 120,
			maxActive: 3,
			expiryHours: 48,
			maxIterations: 200,
		});
		const tightening = { minIntervalSeconds: 600, maxActive: 2, expiryHours: 12, maxIterations: 50 };
		expect(readLoopSettings(user, { ...user, ...tightening })).toMatchObject(tightening);
		expect(readLoopSettings({ enabled: false }, { enabled: true }).enabled).toBe(false);
		expect(readLoopSettings({}, { enabled: false }).enabled).toBe(false);
	});

	it("clamps values outside the range and says so", () => {
		const s = readLoopSettings(
			{ minIntervalSeconds: 1, maxActive: 9, expiryHours: 5000, maxIterations: "many" },
			undefined,
		);
		expect(s).toMatchObject({ minIntervalSeconds: 10, maxActive: 5, expiryHours: 720, maxIterations: 100 });
		expect(s.warnings).toHaveLength(4);
	});
});
