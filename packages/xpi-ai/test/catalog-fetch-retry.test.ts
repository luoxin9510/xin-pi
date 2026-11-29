import { describe, expect, it } from "vitest";
import { isTransientFetchError, retryTransient } from "../catalog/sources/retry.ts";

function fetchFailed(code: string): TypeError {
	return new TypeError("fetch failed", { cause: Object.assign(new Error("connect timeout"), { code }) });
}

function harness() {
	const sleeps: number[] = [];
	const logs: string[] = [];
	return {
		sleeps,
		logs,
		options: {
			sleep: async (ms: number) => {
				sleeps.push(ms);
			},
			log: (message: string) => {
				logs.push(message);
			},
		},
	};
}

describe("isTransientFetchError", () => {
	it("accepts network errors and 429/5xx", () => {
		expect(isTransientFetchError(fetchFailed("UND_ERR_CONNECT_TIMEOUT"))).toBe(true);
		expect(isTransientFetchError(Object.assign(new Error("reset"), { code: "ECONNRESET" }))).toBe(true);
		expect(isTransientFetchError(new Error("models.dev API returned 503"))).toBe(true);
		expect(isTransientFetchError(new Error("OpenRouter API returned 429"))).toBe(true);
		expect(isTransientFetchError(new Error("Could not load Radius config from x: 502: bad gateway"))).toBe(true);
	});

	it("rejects 4xx and parse errors", () => {
		expect(isTransientFetchError(new Error("models.dev API returned 404"))).toBe(false);
		expect(isTransientFetchError(new SyntaxError("Unexpected token < in JSON"))).toBe(false);
		expect(isTransientFetchError(new Error("Radius API returned no models"))).toBe(false);
	});
});

describe("retryTransient", () => {
	it("retries transient failures with backoff and returns the first success", async () => {
		const h = harness();
		let calls = 0;
		const result = await retryTransient(
			"x",
			async () => {
				calls++;
				if (calls < 3) throw fetchFailed("UND_ERR_CONNECT_TIMEOUT");
				return "ok";
			},
			h.options,
		);
		expect(result).toBe("ok");
		expect(calls).toBe(3);
		expect(h.sleeps).toEqual([1000, 3000]);
		expect(h.logs).toHaveLength(2);
	});

	it("throws the last error after the final attempt", async () => {
		const h = harness();
		let calls = 0;
		await expect(
			retryTransient(
				"x",
				async () => {
					calls++;
					throw new Error("x returned 503");
				},
				h.options,
			),
		).rejects.toThrow("x returned 503");
		expect(calls).toBe(3);
	});

	it("does not retry non-transient errors", async () => {
		const h = harness();
		let calls = 0;
		await expect(
			retryTransient(
				"x",
				async () => {
					calls++;
					throw new Error("x returned 404");
				},
				h.options,
			),
		).rejects.toThrow("404");
		expect(calls).toBe(1);
		expect(h.sleeps).toEqual([]);
	});
});
