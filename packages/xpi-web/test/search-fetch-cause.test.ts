// searchFetch reports a refusal at connect time as the network rule, not as undici's "fetch failed".
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, test, vi } from "vitest";
import { searchFetch } from "../src/search/http.ts";
import { createWebDispatcher } from "../src/ssrf-protection.ts";
import { makeConfig, publicLookup } from "./helpers.ts";

describe("searchFetch", () => {
	test("finds the network rule in the cause chain of 'fetch failed'", async () => {
		const refusal = new Error("Blocked internal address for rebind.test: 127.0.0.1. Add the host to web.allow.");
		const fetch = (async () => {
			throw new TypeError("fetch failed", { cause: new Error("connect failed", { cause: refusal }) });
		}) as typeof globalThis.fetch;
		const ctx = { config: makeConfig(), lookup: publicLookup, fetch };
		await assert.rejects(searchFetch(ctx, "https://search.example/q", {}), (err: Error) => {
			assert.equal(err, refusal);
			assert.match(err.message, /Blocked internal address/);
			assert.match(err.message, /web\.allow/);
			return true;
		});
	});

	test("any other failure is left as it was", async () => {
		const failure = new TypeError("fetch failed", { cause: new Error("connect ECONNREFUSED 93.184.216.34:443") });
		const fetch = (async () => {
			throw failure;
		}) as typeof globalThis.fetch;
		const ctx = { config: makeConfig(), lookup: publicLookup, fetch };
		await assert.rejects(searchFetch(ctx, "https://search.example/q", {}), (err: Error) => err === failure);
	});

	test("a name that is public when checked and loopback when the socket connects is refused with the rule's message", async () => {
		for (const name of [
			"HTTP_PROXY",
			"http_proxy",
			"HTTPS_PROXY",
			"https_proxy",
			"ALL_PROXY",
			"NO_PROXY",
			"no_proxy",
		]) {
			vi.stubEnv(name, undefined);
		}
		const hits: string[] = [];
		const server = createServer((req, res) => {
			hits.push(req.url ?? "");
			res.end("secret");
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const port = (server.address() as AddressInfo).port;
		const config = makeConfig();
		const dispatcher = createWebDispatcher(config, async () => [{ address: "127.0.0.1", family: 4 }]);
		try {
			await assert.rejects(
				searchFetch({ config, dispatcher, lookup: publicLookup }, `http://rebind.test:${port}/q`, {}),
				(err: Error) => {
					assert.match(err.message, /Blocked internal address/);
					assert.doesNotMatch(err.message, /fetch failed/);
					return true;
				},
			);
			assert.deepEqual(hits, []);
		} finally {
			await dispatcher.close();
			await new Promise<void>((resolve) => server.close(() => resolve()));
			vi.unstubAllEnvs();
		}
	});
});
