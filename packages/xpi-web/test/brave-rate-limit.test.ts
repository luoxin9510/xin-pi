import assert from "node:assert/strict";
import { test } from "vitest";
import {
	BraveRateLimitCoordinator,
	parseBraveRateLimitHeaders,
	parseRetryAfterMs,
} from "../src/search/brave-rate-limit.ts";

test("parses Brave's parallel rate-limit buckets", async () => {
	const headers = new Headers({
		"x-ratelimit-limit": "1, 2000",
		"x-ratelimit-policy": "1;w=1, 2000;w=2592000",
		"x-ratelimit-remaining": "0, 1945",
		"x-ratelimit-reset": "1, 45999",
	});
	assert.deepEqual(parseBraveRateLimitHeaders(headers), [
		{ limit: 1, windowSeconds: 1, remaining: 0, resetSeconds: 1 },
		{ limit: 2000, windowSeconds: 2592000, remaining: 1945, resetSeconds: 45999 },
	]);
});

test("serializes parallel work and delays the next request after an exhausted short bucket", async () => {
	let now = 0;
	const sleeps: number[] = [];
	const events: string[] = [];
	const limiter = new BraveRateLimitCoordinator({
		now: () => now,
		sleep: async (ms) => {
			sleeps.push(ms);
			now += ms;
		},
		safetyMarginMs: 100,
	});
	const headers = new Headers({
		"x-ratelimit-limit": "1, 2000",
		"x-ratelimit-policy": "1;w=1, 2000;w=2592000",
		"x-ratelimit-remaining": "0, 1999",
		"x-ratelimit-reset": "1, 2592000",
	});

	const first = limiter.run(async () => {
		events.push("first:start");
		limiter.observe(headers);
		events.push("first:end");
		return 1;
	});
	const second = limiter.run(async () => {
		events.push("second");
		return 2;
	});

	assert.deepEqual(await Promise.all([first, second]), [1, 2]);
	assert.deepEqual(events, ["first:start", "first:end", "second"]);
	assert.deepEqual(sleeps, [1100]);
});

test("does not throttle when Brave reports remaining capacity", async () => {
	const sleeps: number[] = [];
	const limiter = new BraveRateLimitCoordinator({
		sleep: async (ms) => {
			sleeps.push(ms);
		},
	});
	limiter.observe(
		new Headers({
			"x-ratelimit-limit": "20",
			"x-ratelimit-policy": "20;w=1",
			"x-ratelimit-remaining": "19",
			"x-ratelimit-reset": "1",
		}),
	);
	await limiter.run(async () => undefined);
	assert.deepEqual(sleeps, []);
});

test("a zero-limit bucket from a prepaid plan does not block or delay requests", async () => {
	const sleeps: number[] = [];
	const limiter = new BraveRateLimitCoordinator({
		now: () => 0,
		safetyMarginMs: 100,
		sleep: async (ms) => {
			sleeps.push(ms);
		},
	});
	const headers = new Headers({
		"x-ratelimit-limit": "50, 0",
		"x-ratelimit-remaining": "49, 0",
		"x-ratelimit-reset": "1, 2523327",
	});
	limiter.observe(headers);
	assert.equal(await limiter.run(async () => "ok"), "ok");
	assert.deepEqual(sleeps, []);
	assert.equal(limiter.retryDelay(headers), null);

	const shortExhausted = new Headers({
		"x-ratelimit-limit": "50, 0",
		"x-ratelimit-remaining": "0, 0",
		"x-ratelimit-reset": "1, 2523327",
	});
	assert.equal(limiter.retryDelay(shortExhausted), 1100);
	limiter.observe(shortExhausted);
	await limiter.run(async () => undefined);
	assert.deepEqual(sleeps, [1100]);
});

test("a failed operation does not poison the queue", async () => {
	const limiter = new BraveRateLimitCoordinator();
	await assert.rejects(
		limiter.run(async () => {
			throw new Error("boom");
		}),
		/boom/,
	);
	assert.equal(await limiter.run(async () => "recovered"), "recovered");
});

test("aborting while queued prevents the queued operation from running", async () => {
	const limiter = new BraveRateLimitCoordinator();
	let release: () => void = () => {};
	const first = limiter.run(
		() =>
			new Promise<void>((resolve) => {
				release = resolve;
			}),
	);
	const controller = new AbortController();
	let ran = false;
	const second = limiter.run(async () => {
		ran = true;
	}, controller.signal);
	controller.abort();
	await assert.rejects(second, /Aborted/);
	release();
	await first;
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(ran, false);
});

test("a queued operation respects its caller deadline", async () => {
	const limiter = new BraveRateLimitCoordinator();
	let release: () => void = () => {};
	const first = limiter.run(
		() =>
			new Promise<void>((resolve) => {
				release = resolve;
			}),
	);
	let ran = false;
	const second = limiter.run(async () => {
		ran = true;
	}, AbortSignal.timeout(10));
	await assert.rejects(second, /Aborted/);
	release();
	await first;
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(ran, false);
});

test("refuses a long quota wait instead of sleeping inside a search call", async () => {
	const limiter = new BraveRateLimitCoordinator({ maxWaitMs: 30_000 });
	limiter.observe(
		new Headers({
			"x-ratelimit-limit": "2000",
			"x-ratelimit-policy": "2000;w=2592000",
			"x-ratelimit-remaining": "0",
			"x-ratelimit-reset": "45999",
		}),
	);
	await assert.rejects(
		limiter.run(async () => undefined),
		/quota exhausted.*Refusing to wait longer than 30s/i,
	);
});

test("retry delay honors the longest advertised exhausted bucket", async () => {
	const limiter = new BraveRateLimitCoordinator({ now: () => 0, safetyMarginMs: 100 });
	const headers = new Headers({
		"retry-after": "1",
		"x-ratelimit-limit": "1, 2000",
		"x-ratelimit-policy": "1;w=1, 2000;w=2592000",
		"x-ratelimit-remaining": "0, 0",
		"x-ratelimit-reset": "1, 45999",
	});
	assert.equal(limiter.retryDelay(headers), 45_999_100);
});

test("429 retry falls back to the exhausted rate-limit reset", async () => {
	const limiter = new BraveRateLimitCoordinator({ now: () => 0, safetyMarginMs: 100 });
	const headers = new Headers({
		"x-ratelimit-limit": "1, 2000",
		"x-ratelimit-policy": "1;w=1, 2000;w=2592000",
		"x-ratelimit-remaining": "0, 1945",
		"x-ratelimit-reset": "1, 45999",
	});
	assert.equal(limiter.retryDelay(headers), 1_100);
});

test("Retry-After accepts an HTTP date", async () => {
	assert.equal(parseRetryAfterMs(new Headers({ "retry-after": "Thu, 01 Jan 1970 00:00:02 GMT" }), 1_000), 1_000);
});

test("a rejected long Retry-After remains recorded for the next queued call", async () => {
	let now = 0;
	let slept = false;
	const limiter = new BraveRateLimitCoordinator({
		now: () => now,
		sleep: async () => {
			slept = true;
		},
		maxWaitMs: 30_000,
	});
	await assert.rejects(limiter.waitForRetry(60_000), /quota exhausted/i);
	await assert.rejects(
		limiter.run(async () => undefined),
		/quota exhausted/i,
	);
	assert.equal(slept, false);
	now = 60_000;
	assert.equal(await limiter.run(async () => "ready"), "ready");
});

test("aborting a rate-limit wait rejects without running the operation", async () => {
	const limiter = new BraveRateLimitCoordinator();
	limiter.observe(
		new Headers({
			"x-ratelimit-limit": "1",
			"x-ratelimit-policy": "1;w=1",
			"x-ratelimit-remaining": "0",
			"x-ratelimit-reset": "1",
		}),
	);
	const controller = new AbortController();
	let ran = false;
	const pending = limiter.run(async () => {
		ran = true;
	}, controller.signal);
	controller.abort();
	await assert.rejects(pending, /Aborted/);
	assert.equal(ran, false);
});
