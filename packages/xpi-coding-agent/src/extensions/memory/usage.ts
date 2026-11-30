// The usage record (spec 04 section 8, architecture 5.4): `<store>/usage.json`, git-ignored, local state that is not
// history. Read-modify-write with an atomic rename; two sessions can lose a count, which nothing depends on. Reading it
// never fails: a missing or broken file is an empty record. A broken file is never written over (the owner may want to
// look at it), so counts stop until it is removed; nothing archives on the strength of it (the archive `stat`s the anchors).

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWrite } from "./store.ts";

export interface MemoryUsage {
	reads: number;
	/** Sessions that read this memory (each session counted once, `/reload` included). */
	sessionsRead: number;
	lastRead?: string;
	/** The session counter at the last read: "not read in the last N sessions" is measured from here. */
	lastReadSession?: number;
	/** The last few session ids that read it, so a `/reload` of the same session is not counted twice. */
	readSessions?: string[];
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

/** How many session ids an entry remembers. */
const SESSION_IDS = 8;

function readState(storeRoot: string): { usage: UsageFile; corrupt: boolean } {
	let raw: string;
	try {
		raw = readFileSync(usagePath(storeRoot), "utf8");
	} catch {
		return { usage: empty(), corrupt: false };
	}
	try {
		const value = JSON.parse(raw) as { sessions?: unknown; memories?: Record<string, Record<string, unknown>> };
		if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("not an object");
		const out = empty();
		out.sessions = num(value.sessions);
		for (const [ref, entry] of Object.entries(value.memories ?? {})) {
			if (entry === null || typeof entry !== "object") continue;
			const usage: MemoryUsage = { reads: num(entry.reads), sessionsRead: num(entry.sessionsRead) };
			if (typeof entry.lastRead === "string") usage.lastRead = entry.lastRead;
			if (typeof entry.lastReadSession === "number") usage.lastReadSession = entry.lastReadSession;
			if (Array.isArray(entry.readSessions))
				usage.readSessions = entry.readSessions.filter((id): id is string => typeof id === "string");
			if (typeof entry.firstSession === "number") usage.firstSession = entry.firstSession;
			if (typeof entry.anchorPassed === "string") usage.anchorPassed = entry.anchorPassed;
			out.memories[ref] = usage;
		}
		return { usage: out, corrupt: false };
	} catch {
		return { usage: empty(), corrupt: true };
	}
}

export function readUsage(storeRoot: string): UsageFile {
	return readState(storeRoot).usage;
}

/** `usage.json` exists but cannot be read: the counts are not kept until the owner removes it. */
export const usageCorrupt = (storeRoot: string): boolean => readState(storeRoot).corrupt;

/** Reads, applies `change`, writes atomically. Never throws: a failed write loses a count, not a session. A corrupt file is left alone. */
export function updateUsage(storeRoot: string, change: (usage: UsageFile) => void): UsageFile {
	const { usage, corrupt } = readState(storeRoot);
	change(usage);
	if (corrupt) return usage;
	try {
		atomicWrite(usagePath(storeRoot), `${JSON.stringify(usage)}\n`);
	} catch {}
	return usage;
}

/** Forgets the entries of memories that are gone, so a new memory of the same name starts from nothing. */
export function dropUsage(storeRoot: string, refs: readonly string[]): void {
	if (refs.length === 0) return;
	const { usage } = readState(storeRoot);
	if (!refs.some((ref) => ref in usage.memories)) return;
	updateUsage(storeRoot, (u) => {
		for (const ref of refs) delete u.memories[ref];
	});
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

/** A memory file was read in session `sessionId`; the first read of it by that session counts `sessionsRead`, a `/reload` does not. */
export function noteRead(storeRoot: string, ref: string, sessionId: string, now: Date): void {
	updateUsage(storeRoot, (usage) => {
		const entry = entryOf(usage, ref);
		entry.reads += 1;
		const seen = entry.readSessions ?? [];
		if (!seen.includes(sessionId)) {
			entry.sessionsRead += 1;
			entry.readSessions = [...seen, sessionId].slice(-SESSION_IDS);
		}
		entry.lastRead = now.toISOString();
		entry.lastReadSession = usage.sessions;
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

/**
 * Memories not read in the last `window` sessions: the session counter has moved on by `window` since the last read (or, for
 * a memory never read, since it was first seen). A memory not seen by a session yet is not listed.
 */
export function neverRead(refs: readonly string[], usage: UsageFile, window: number): string[] {
	return refs.filter((ref) => {
		const entry = usage.memories[ref];
		if (entry === undefined || entry.firstSession === undefined) return false;
		const since = entry.lastReadSession ?? entry.firstSession;
		return usage.sessions - since >= window;
	});
}
