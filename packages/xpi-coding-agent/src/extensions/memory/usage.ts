// The usage record (spec 04 section 8, architecture 5.4): `<store>/usage.json`, git-ignored, local state that is not
// history. Read-modify-write with an atomic rename; two sessions can lose a count, which nothing depends on. Reading it
// never fails: a missing or broken file is an empty record.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWrite } from "./store.ts";

export interface MemoryUsage {
	reads: number;
	sessionsRead: number;
	lastRead?: string;
	firstSession?: number;
	/** `YYYY-MM-DD` of the last session start where every anchor of the memory existed (never for a memory with state words). */
	anchorPassed?: string;
}

export interface UsageFile {
	sessions: number;
	memories: Record<string, MemoryUsage>;
}

export const usagePath = (storeRoot: string): string => join(storeRoot, "usage.json");

const empty = (): UsageFile => ({ sessions: 0, memories: {} });

const num = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0);

export function readUsage(storeRoot: string): UsageFile {
	let raw: string;
	try {
		raw = readFileSync(usagePath(storeRoot), "utf8");
	} catch {
		return empty();
	}
	try {
		const value = JSON.parse(raw) as { sessions?: unknown; memories?: Record<string, Record<string, unknown>> };
		const out = empty();
		out.sessions = num(value.sessions);
		for (const [ref, entry] of Object.entries(value.memories ?? {})) {
			if (entry === null || typeof entry !== "object") continue;
			const usage: MemoryUsage = { reads: num(entry.reads), sessionsRead: num(entry.sessionsRead) };
			if (typeof entry.lastRead === "string") usage.lastRead = entry.lastRead;
			if (typeof entry.firstSession === "number") usage.firstSession = entry.firstSession;
			if (typeof entry.anchorPassed === "string") usage.anchorPassed = entry.anchorPassed;
			out.memories[ref] = usage;
		}
		return out;
	} catch {
		return empty();
	}
}

/** Reads, applies `change`, writes atomically. Never throws: a failed write loses a count, not a session. */
export function updateUsage(storeRoot: string, change: (usage: UsageFile) => void): UsageFile {
	const usage = readUsage(storeRoot);
	change(usage);
	try {
		atomicWrite(usagePath(storeRoot), `${JSON.stringify(usage)}\n`);
	} catch {}
	return usage;
}

export const entryOf = (usage: UsageFile, ref: string): MemoryUsage => {
	let entry = usage.memories[ref];
	if (entry === undefined) {
		entry = { reads: 0, sessionsRead: 0 };
		usage.memories[ref] = entry;
	}
	return entry;
};

/** A new session builds its frozen text: one more session, and every listed memory not seen before gets `firstSession`. */
export function noteSessionStart(storeRoot: string, refs: readonly string[]): UsageFile {
	return updateUsage(storeRoot, (usage) => {
		usage.sessions += 1;
		for (const ref of refs) {
			const entry = entryOf(usage, ref);
			if (entry.firstSession === undefined) entry.firstSession = usage.sessions;
		}
	});
}

/** A memory file was read. `firstInSession`: the first read of it in this session (counts `sessionsRead`). */
export function noteRead(storeRoot: string, ref: string, firstInSession: boolean, now: Date): void {
	updateUsage(storeRoot, (usage) => {
		const entry = entryOf(usage, ref);
		entry.reads += 1;
		if (firstInSession) entry.sessionsRead += 1;
		entry.lastRead = now.toISOString();
	});
}

export function noteAnchorPassed(storeRoot: string, refs: readonly string[], today: string): void {
	if (refs.length === 0) return;
	updateUsage(storeRoot, (usage) => {
		for (const ref of refs) entryOf(usage, ref).anchorPassed = today;
	});
}

/** Least used first: fewer reads, then the older last read (never read before read), then the older update, `observed` before `told`. */
export function leastUsedOrder<T extends { origin: string; updated: string }>(
	items: readonly T[],
	refOf: (item: T) => string,
	usage: UsageFile,
): T[] {
	return [...items].sort((a, b) => {
		const ua = usage.memories[refOf(a)];
		const ub = usage.memories[refOf(b)];
		const reads = (ua?.reads ?? 0) - (ub?.reads ?? 0);
		if (reads !== 0) return reads;
		const la = ua?.lastRead ?? "";
		const lb = ub?.lastRead ?? "";
		if (la !== lb) return la < lb ? -1 : 1;
		if (a.updated !== b.updated) return a.updated < b.updated ? -1 : 1;
		const oa = a.origin === "observed" ? 0 : 1;
		const ob = b.origin === "observed" ? 0 : 1;
		if (oa !== ob) return oa - ob;
		const ra = refOf(a);
		const rb = refOf(b);
		return ra < rb ? -1 : ra > rb ? 1 : 0;
	});
}

/** Memories with no read in the last `window` sessions since they were first seen. */
export function neverRead(refs: readonly string[], usage: UsageFile, window: number): string[] {
	return refs.filter((ref) => {
		const entry = usage.memories[ref];
		if (entry === undefined || entry.firstSession === undefined) return false;
		return entry.reads === 0 && usage.sessions - entry.firstSession >= window;
	});
}
