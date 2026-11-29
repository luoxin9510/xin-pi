import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test, vi } from "vitest";
import type { ExtractedContent } from "../src/extract.ts";
import { PDF_CACHE_DIR, RESULT_ENTRY_TYPE, ResultStore, type StoredSearchData } from "../src/storage.ts";
import { makeTempDir } from "./helpers.ts";

afterEach(() => {
	vi.useRealTimers();
});

function page(url: string, content = `content of ${url}`): ExtractedContent {
	return { url, title: `title ${url}`, content, error: null };
}

function fetchData(
	id: string,
	urls: ExtractedContent[],
): StoredSearchData & { type: "fetch"; urls: ExtractedContent[] } {
	return { id, type: "fetch", timestamp: Date.now(), urls };
}

describe("result store", () => {
	test("fetched content is written under the given cache directory and read back from it", () => {
		const cacheDir = makeTempDir();
		const store = new ResultStore(cacheDir);
		const journal = store.storeFetchedContentResult("r1", fetchData("r1", [page("https://example.com/a")]));

		assert.equal(journal.urls, undefined);
		assert.equal(journal.urlMetadata?.[0]?.contentLength, "content of https://example.com/a".length);
		assert.equal(store.getFetchCacheDir(), join(cacheDir, "web-search-cache"));
		assert.deepEqual(readdirSync(store.getFetchCacheDir()), ["r1.json"]);

		const loaded = store.getResult("r1");
		assert.equal(loaded?.urls?.[0]?.content, "content of https://example.com/a");
	});

	test("nothing is written outside the given directory and an unwritable one keeps the content in memory", () => {
		const store = new ResultStore(join(makeTempDir(), "does-not-exist", "\0bad"));
		store.storeFetchedContentResult("r1", fetchData("r1", [page("https://example.com/a")]));
		const loaded = store.getResult("r1");
		assert.equal(loaded?.urls?.[0]?.content, "content of https://example.com/a");
		assert.ok(loaded?.fetchCacheError);
	});

	test("content expires after one hour", () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
		const store = new ResultStore(makeTempDir());
		store.storeFetchedContentResult("r1", fetchData("r1", [page("https://example.com/a")]));
		assert.equal(store.getResult("r1")?.urls?.[0]?.content, "content of https://example.com/a");

		vi.setSystemTime(new Date("2026-01-01T00:59:59Z"));
		assert.equal(store.getResult("r1")?.urls?.[0]?.content, "content of https://example.com/a");

		vi.setSystemTime(new Date("2026-01-01T01:00:01Z"));
		const expired = store.getResult("r1");
		assert.equal(expired?.urls?.[0]?.content, "");
		assert.match(expired?.urls?.[0]?.error ?? "", /missing or expired/);
	});

	test("pruning removes files older than the time to live and the oldest beyond the entry limit", () => {
		const cacheDir = makeTempDir();
		const store = new ResultStore(cacheDir);
		for (const id of ["a", "b", "c"])
			store.storeFetchedContentResult(id, fetchData(id, [page(`https://example.com/${id}`)]));
		const dir = store.getFetchCacheDir();
		const now = Date.now();
		utimesSync(join(dir, "a.json"), new Date(now - 3000), new Date(now - 3000));
		utimesSync(join(dir, "b.json"), new Date(now - 2000), new Date(now - 2000));
		utimesSync(join(dir, "c.json"), new Date(now - 1000), new Date(now - 1000));

		store.pruneExpiredFetchCache(now, { maxEntries: 2 });
		assert.deepEqual(readdirSync(dir).sort(), ["b.json", "c.json"]);

		store.pruneExpiredFetchCache(now + 61 * 60 * 1000);
		assert.deepEqual(readdirSync(dir), []);
	});

	test("pruning also removes extracted PDF texts older than the time to live", () => {
		const cacheDir = makeTempDir();
		const store = new ResultStore(cacheDir);
		const pdfDir = join(cacheDir, PDF_CACHE_DIR);
		mkdirSync(pdfDir);
		writeFileSync(join(pdfDir, "old.md"), "old");
		writeFileSync(join(pdfDir, "new.md"), "new");
		const now = Date.now();
		utimesSync(join(pdfDir, "old.md"), new Date(now - 61 * 60 * 1000), new Date(now - 61 * 60 * 1000));

		store.pruneExpiredFetchCache(now);
		assert.deepEqual(readdirSync(pdfDir), ["new.md"]);
	});

	test("the default limits are 128 entries and 128 MB", () => {
		const store = new ResultStore(makeTempDir());
		for (let i = 0; i < 130; i++) {
			store.storeFetchedContentResult(`id${i}`, fetchData(`id${i}`, [page(`https://example.com/${i}`, "x")]));
		}
		assert.equal(readdirSync(store.getFetchCacheDir()).length, 128);
		assert.throws(() => store.pruneExpiredFetchCache(Date.now(), { maxBytes: 0 }), /positive integers/);
	});

	test("deleting a result removes its file", () => {
		const store = new ResultStore(makeTempDir());
		store.storeFetchedContentResult("r1", fetchData("r1", [page("https://example.com/a")]));
		const file = join(store.getFetchCacheDir(), "r1.json");
		assert.ok(existsSync(file));
		assert.equal(store.deleteResult("r1"), true);
		assert.equal(existsSync(file), false);
		assert.equal(store.getResult("r1"), null);
	});

	test("a journal entry whose cache key points outside the directory is not restored", () => {
		const store = new ResultStore(makeTempDir());
		store.storeFetchedContentResult("r1", fetchData("r1", [page("https://example.com/a")]));
		const other = new ResultStore(store.getFetchCacheDir().replace(/web-search-cache$/, ""));
		other.restoreFromSession([
			{
				type: "custom",
				customType: RESULT_ENTRY_TYPE,
				data: {
					id: "r1",
					type: "fetch",
					timestamp: Date.now(),
					urlMetadata: [{ url: "u", title: "t", error: null, contentLength: 1 }],
					fetchCache: { version: 1, key: "../escape.json", storedAt: Date.now() },
				},
			},
		]);
		const loaded = other.getResult("r1");
		assert.equal(loaded, null);
	});
});

describe("sessions sharing a store", () => {
	function journalEntry(data: StoredSearchData) {
		return { type: "custom", customType: RESULT_ENTRY_TYPE, data };
	}

	test("results are restored from a session journal and released when the last holder goes", () => {
		const store = new ResultStore(makeTempDir());
		const sessionData = store.storeFetchedContentResult("r1", fetchData("r1", [page("https://example.com/a")]));
		store.storeResult("s1", {
			id: "s1",
			type: "search",
			timestamp: Date.now(),
			queries: [{ query: "q", answer: "", results: [], error: null }],
		});

		const second = new ResultStore(store.getFetchCacheDir().replace(/web-search-cache$/, ""));
		const loaded = second.loadSessionResults([
			journalEntry(sessionData),
			{ type: "message" },
			{ type: "custom", customType: "other", data: sessionData },
		]);
		assert.deepEqual(
			loaded.map((d) => d.id),
			["r1"],
		);
		assert.equal(second.getResult("r1")?.urls?.[0]?.content, "content of https://example.com/a");

		second.holdResults(["r1"]);
		second.holdResults(["r1"]);
		second.deleteHeldResult("r1");
		assert.ok(second.getResult("r1"));
		second.deleteHeldResult("r1");
		assert.equal(second.getResult("r1"), null);
	});

	test("an entry older than one hour is not restored", () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
		const store = new ResultStore(makeTempDir());
		const data = store.storeFetchedContentResult("r1", fetchData("r1", [page("https://example.com/a")]));
		vi.setSystemTime(new Date("2026-01-01T02:00:00Z"));
		assert.deepEqual(store.loadSessionResults([journalEntry(data)]), []);
	});
});
