// xsession: what the daemon keeps of messages between sessions, in `<state dir>/xsession.json` (written by the daemon
// only, atomically, 0600): messages (their text only while queued, held or in a mailbox), idle subscriptions, notes
// waiting to be acked, tombstones of foreground sessions that left, the SHA-256 of each foreground registration secret,
// and each background job's last effective inbound policy. Writes that must survive a crash (a message accepted, a note
// created, a subscription added) are durable and finish before the daemon answers; acks and prunes are not.
import { existsSync, readFileSync, renameSync } from "node:fs";
import { writeJsonAtomic } from "./atomic.ts";
import type { Clock, Timer } from "./clock.ts";
import {
	INBOUND_MODES,
	type InboundMode,
	MSG_STATES,
	type MsgState,
	NOTE_KINDS,
	type NoteKind,
} from "./protocol-schema.ts";

export interface Peer {
	address: string;
	name: string;
}

export interface MsgRec {
	id: string;
	at: number;
	from: Peer;
	to: Peer;
	/** The daemon verified the sender's identity (a background session, or a foreground one with a verified registration). */
	fromVerified: boolean;
	hops: number;
	chars: number;
	/** The first line, at most 200 characters. */
	preview: string;
	/** Only while queued, held or kept in a mailbox. */
	text?: string;
	summary?: string;
	state: MsgState;
	/** For dropped, refused, expired and failed. */
	reason?: string;
	/** The `xs-deliver` seq (per receiver); set when it is queued for delivery. */
	seq?: number;
	/** Kept for an ended background session: not pushed until it joins again. */
	mailbox?: boolean;
	/** When a queued, held or kept message expires. */
	expiresAt?: number;
	/** It was held and its owner released it (it ends as `released`, not `delivered`). */
	released?: boolean;
	/** A delivered message its owner has seen (the unread count). */
	seen?: boolean;
	/** When it reached an end state (history pruning). */
	endedAt?: number;
}

export interface NoteRec {
	id: string;
	/** The address the note is for. */
	to: string;
	kind: NoteKind;
	/** A message id, or the watched session's address. */
	about: string;
	peer: Peer;
	state?: string;
	text?: string;
	at: number;
}

export interface WatchRec {
	id: string;
	/** The subscriber's address. */
	owner: string;
	target: Peer;
	createdAt: number;
	expiresAt: number;
	/** Armed: the next busy-to-idle change fires it. A subscription with a message is armed by that message's delivery. */
	armed: boolean;
	armedBy?: string;
}

export interface Tombstone {
	address: string;
	name: string;
	at: number;
	expiresAt: number;
}

export interface ForegroundRec {
	name: string;
	cwd: string;
	inbound: InboundMode;
	inbox: boolean;
}

export interface XsState {
	version: 1;
	messages: MsgRec[];
	watches: WatchRec[];
	notes: NoteRec[];
	tombstones: Tombstone[];
	/** address -> SHA-256 (hex) of the registration secret of a foreground session. */
	registrations: Record<string, string>;
	/** background job id -> the last effective inbound it joined with. */
	inbound: Record<string, InboundMode>;
	/** address -> the last `xs-deliver` seq handed out to it. */
	seqs: Record<string, number>;
	/** address -> what a foreground session said about itself (so a daemon restart still knows its name while it reconnects). */
	foreground: Record<string, ForegroundRec>;
}

export const emptyState = (): XsState => ({
	version: 1,
	messages: [],
	watches: [],
	notes: [],
	tombstones: [],
	registrations: {},
	inbound: {},
	seqs: {},
	foreground: {},
});

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isPeer = (v: unknown): v is Peer => isObj(v) && typeof v.address === "string" && typeof v.name === "string";
const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

function msgOk(v: unknown): v is MsgRec {
	return (
		isObj(v) &&
		typeof v.id === "string" &&
		num(v.at) &&
		isPeer(v.from) &&
		isPeer(v.to) &&
		typeof v.preview === "string" &&
		num(v.chars) &&
		num(v.hops) &&
		MSG_STATES.includes(v.state as MsgState)
	);
}
const noteOk = (v: unknown): v is NoteRec =>
	isObj(v) &&
	typeof v.id === "string" &&
	typeof v.to === "string" &&
	NOTE_KINDS.includes(v.kind as NoteKind) &&
	typeof v.about === "string" &&
	isPeer(v.peer) &&
	num(v.at);
const watchOk = (v: unknown): v is WatchRec =>
	isObj(v) &&
	typeof v.id === "string" &&
	typeof v.owner === "string" &&
	isPeer(v.target) &&
	num(v.createdAt) &&
	num(v.expiresAt) &&
	typeof v.armed === "boolean";
const tombOk = (v: unknown): v is Tombstone =>
	isObj(v) && typeof v.address === "string" && typeof v.name === "string" && num(v.at) && num(v.expiresAt);

/** The state in a parsed file, or undefined when it is not one of version 1 (entries that are not well formed are left out). */
export function stateFrom(v: unknown): XsState | undefined {
	if (!isObj(v) || v.version !== 1) return undefined;
	const list = <T>(x: unknown, ok: (e: unknown) => e is T): T[] => (Array.isArray(x) ? x.filter(ok) : []);
	const out = emptyState();
	out.messages = list(v.messages, msgOk);
	out.watches = list(v.watches, watchOk);
	out.notes = list(v.notes, noteOk);
	out.tombstones = list(v.tombstones, tombOk);
	if (isObj(v.registrations))
		for (const [k, h] of Object.entries(v.registrations)) if (typeof h === "string") out.registrations[k] = h;
	if (isObj(v.inbound))
		for (const [k, m] of Object.entries(v.inbound))
			if (INBOUND_MODES.includes(m as InboundMode)) out.inbound[k] = m as InboundMode;
	if (isObj(v.seqs)) for (const [k, n] of Object.entries(v.seqs)) if (num(n)) out.seqs[k] = n;
	if (isObj(v.foreground))
		for (const [k, f] of Object.entries(v.foreground))
			if (isObj(f) && typeof f.name === "string" && typeof f.cwd === "string")
				out.foreground[k] = {
					name: f.name,
					cwd: f.cwd,
					inbound: INBOUND_MODES.includes(f.inbound as InboundMode) ? (f.inbound as InboundMode) : "hold",
					inbox: f.inbox !== false,
				};
	return out;
}

export interface XsStoreOptions {
	path: string;
	clock: Clock;
	log?: (level: "info" | "warn" | "error", msg: string, extra?: Record<string, unknown>) => void;
	/** How long an unimportant write (an ack, a seen mark, a prune) waits to be written (ms). */
	lazyMs?: number;
}

export interface XsStore {
	state: XsState;
	/** What went wrong reading the file at start: where it was moved; the store started empty. */
	problem: string | undefined;
	/** Write now. `durable`: fsynced before the daemon's answer (the daemon awaits `durable()`); otherwise written a moment later. */
	save(durable: boolean): void;
	/** Write what is waiting (the daemon's shutdown). */
	flush(): void;
	message(id: string): MsgRec | undefined;
	add(m: MsgRec): void;
	/** The next `xs-deliver` seq of an address. */
	nextSeq(address: string): number;
	/** Drop terminal messages past their 24 hours, and past the newest `max` of either of their two sessions (the `/inbox` history). */
	pruneHistory(now: number, max: number, ageMs: number): boolean;
}

/** The store at `path`. A file that does not parse is moved aside as `<path>.bad-<time>`, with a line in the log. */
export function openXsStore(o: XsStoreOptions): XsStore {
	const log = o.log ?? (() => {});
	let state = emptyState();
	let problem: string | undefined;
	if (existsSync(o.path)) {
		let parsed: XsState | undefined;
		try {
			parsed = stateFrom(JSON.parse(readFileSync(o.path, "utf8")));
		} catch {}
		if (parsed) state = parsed;
		else {
			const to = `${o.path}.bad-${new Date(o.clock.now()).toISOString().replace(/[:.]/g, "-")}`;
			try {
				renameSync(o.path, to);
				problem = to;
			} catch (err) {
				problem = `${o.path} (could not be moved aside: ${String(err)})`;
			}
			log("error", "xsession.json unreadable: moved aside, started empty", { moved: problem });
		}
	}
	const byId = new Map<string, MsgRec>(state.messages.map((m) => [m.id, m]));
	let timer: Timer | undefined;
	let dirty = false;

	const write = (durable: boolean) => {
		timer?.clear();
		timer = undefined;
		dirty = false;
		try {
			writeJsonAtomic(o.path, state, durable);
		} catch (err) {
			log("error", "xsession.json write failed", { error: String(err) });
		}
	};
	const store: XsStore = {
		state,
		problem,
		save(durable) {
			if (durable) return write(true);
			dirty = true;
			timer ??= o.clock.timer(() => write(false), o.lazyMs ?? 250);
		},
		flush() {
			if (dirty) write(false);
		},
		message: (id) => byId.get(id),
		add(m) {
			state.messages.push(m);
			byId.set(m.id, m);
		},
		nextSeq(address) {
			const n = (state.seqs[address] ?? 0) + 1;
			state.seqs[address] = n;
			return n;
		},
		pruneHistory(now, max, ageMs) {
			const live = (m: MsgRec) => m.state === "queued" || m.state === "held";
			const ended = state.messages.filter((m) => !live(m));
			const keep = new Set<string>();
			const perAddress = new Map<string, number>();
			// newest first: a message stays while it is among the newest `max` of either of its two sessions
			for (const m of [...ended].sort((a, b) => (b.endedAt ?? b.at) - (a.endedAt ?? a.at))) {
				if (now - (m.endedAt ?? m.at) > ageMs) continue;
				let kept = false;
				for (const a of new Set([m.from.address, m.to.address])) {
					const n = perAddress.get(a) ?? 0;
					if (n < max) {
						perAddress.set(a, n + 1);
						kept = true;
					}
				}
				if (kept) keep.add(m.id);
			}
			const before = state.messages.length;
			state.messages = state.messages.filter((m) => live(m) || keep.has(m.id));
			if (state.messages.length === before) return false;
			byId.clear();
			for (const m of state.messages) byId.set(m.id, m);
			return true;
		},
	};
	return store;
}
