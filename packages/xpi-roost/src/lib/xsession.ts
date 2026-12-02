// xsession: messages between this user's xpi sessions, the daemon's part (spec .scratch/xpi-xsession/01-xsession.md).
// The daemon owns every message: it resolves names, enforces the limits, applies the inbound policy it knows, keeps the
// queues, held messages, mailboxes, receipts and idle notices, and sends STRUCTURED events (`xs-deliver`, `xs-held`,
// `xs-note`). It never writes text a model reads: the wrapper and the trust text are the session side's.
//
// This file is the engine behind the `xs-*` ops, free of sockets and processes: the daemon hands it a `Wire` per
// connection and the facts it has about jobs (`XsDeps`), so tests drive it with a manual clock.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Clock } from "./clock.ts";
import type { XsessionConfig } from "./config.ts";
import type { RoostEvent } from "./events.ts";
import { OpError } from "./op.ts";
import {
	type AgentRow,
	type AgentStatus,
	type Event,
	FOREGROUND_ADDRESS_RE,
	firstLine,
	foregroundAddress,
	type InboundMode,
	type JobRow,
	jobAddress,
	type LiveStatus,
	type MsgRow,
	type MsgState,
	type NoteKind,
	type OpArgs,
	type OpResults,
	parseTo,
	refOf,
	type SendResult,
	sanitizeName,
	XS_LIMITS,
} from "./protocol.ts";
import type { SeenState, Sink } from "./sink.ts";
import type { MsgRec, NoteRec, Peer, XsStore } from "./xsession-store.ts";
import { createWatches, type RowInfo, type Watches } from "./xsession-watch.ts";

const oneLine = (s: string | null | undefined, max: number): string | null => {
	if (typeof s !== "string") return null;
	const line = s
		.replace(/[\x00-\x1f\x7f-\x9f]+/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	if (!line) return null;
	return line.length <= max ? line : `${line.slice(0, max - 1)}…`;
};

const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");
const rand = (bytes: number): string => randomBytes(bytes).toString("hex");

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

// ---- the rate limiter ----------------------------------------------------------------------------

/** N hits in a sliding window per key (the sender's address). */
export class RateLimiter {
	private hits = new Map<string, number[]>();
	private clock: Clock;
	private max: number;
	private windowMs: number;

	constructor(clock: Clock, max = XS_LIMITS.ratePerMinute, windowMs = XS_LIMITS.rateWindowMs) {
		this.clock = clock;
		this.max = max;
		this.windowMs = windowMs;
	}

	/** Records a hit and returns true, or returns false when the key already made `max` in the window (nothing recorded). */
	take(key: string): boolean {
		const now = this.clock.now();
		const list = (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs);
		if (list.length >= this.max) {
			this.hits.set(key, list);
			return false;
		}
		list.push(now);
		this.hits.set(key, list);
		return true;
	}

	/** Forget keys with nothing in the window (the daemon's sweep). */
	prune(): void {
		const now = this.clock.now();
		for (const [k, list] of this.hits) if (!list.some((t) => now - t < this.windowMs)) this.hits.delete(k);
	}
}

// ---- how a job's row reads as a session ------------------------------------------------------------

/** busy, idle or blocked, from a row's state and status. */
export function liveStatusOf(state: SeenState["state"], status: SeenState["status"]): LiveStatus {
	if (state === "blocked") return "blocked";
	if (status === "idle" || status === "waiting") return "idle";
	return state === "done" ? "idle" : "busy";
}

/** The session has ended for good: its process is gone and nothing will start it by itself (not reaped, no restart coming). */
export function rowEnded(row: JobRow): boolean {
	return (
		row.status === null &&
		!row.reaped &&
		!row.restarting &&
		(row.state === "done" || row.state === "failed" || row.state === "stopped")
	);
}

// ---- the engine ---------------------------------------------------------------------------------------

/** One side of a connection: what the engine sends events on. */
export interface Wire {
	send(event: Event): void;
	alive(): boolean;
	close(): void;
}

/** Who calls an `xs-*` op, as the daemon knows the connection. */
export type Who =
	| { kind: "background"; id: string; wire: Wire }
	| { kind: "foreground"; address: string; wire: Wire }
	| { kind: "child"; token: string; wire: Wire };

export interface XsDeps {
	clock: Clock;
	store: XsStore;
	sink: Sink;
	/** The user's settings (inbound, holdHours, mailboxDays), as the daemon reads them. */
	settings(): XsessionConfig;
	/** The rows of the xpi jobs the daemon lists (not shell jobs, not those another job took over). */
	jobs(): JobRow[];
	job(id: string): JobRow | undefined;
	/** The job's record exists (it was not removed). */
	known(id: string): boolean;
	/** The job's process is running. */
	live(id: string): boolean;
	proc: {
		alive(pid: number): boolean;
		start(pid: number): string | undefined | Promise<string | undefined>;
		/** The holder of a session file's write lock, when it is a live process with the recorded start time. */
		writerLock(file: string): { pid: number } | undefined | Promise<{ pid: number } | undefined>;
	};
	/** A background job's row may have changed (its unread count): the daemon pushes it to the hub. */
	touch?(address: string): void;
	/** The event feed. */
	record(e: Omit<RoostEvent, "seq" | "at">): void;
	log(level: "info" | "warn" | "error", msg: string, extra?: Record<string, unknown>): void;
	/** Override the limits' defaults (tests, `ROOST_XS_GRACE_MS`). */
	graceMs?: number;
	tickMs?: number;
}

/** A registered foreground session. */
interface Reg {
	address: string;
	wire: Wire;
	name: string;
	cwd: string;
	pid: number;
	session: string | undefined;
	verified: boolean;
	inbound: InboundMode;
	inbox: boolean;
	status: LiveStatus;
	secretHash: string;
}

/** A background session that joined. */
interface Joined {
	wire: Wire | undefined;
	inbound: InboundMode;
	inbox: boolean;
}

/** A foreground registration loaded from the file, waiting for its session to reconnect (the grace). */
interface Graced {
	address: string;
	name: string;
	cwd: string;
	inbound: InboundMode;
	until: number;
}

interface Delegation {
	token: string;
	address: string;
	hops: number;
	/** The registration it is bound to (a `Reg` or a `Joined`): valid only while that object stands. */
	owner: object;
	ownerWire: Wire;
	childWire?: Wire;
}

/** What a sender or a receiver is, resolved from the daemon's tables. */
interface Party {
	address: string;
	name: string;
	verified: boolean;
	kind: "background" | "foreground";
}

type Resolved = { found: Found } | { result: SendResult };

interface Found {
	address: string;
	name: string;
	kind: "background" | "foreground" | "tombstone";
	/** Background: the job. */
	id?: string;
	/** A foreground registration that is connected, or waiting in the grace. */
	reg?: Reg;
	graced?: Graced;
	/** A foreground registration without an inbox (print mode). */
	noInbox?: boolean;
}

export interface Xsession {
	/** Reconcile what the file says with the jobs, arm the clock. */
	start(): void;
	stop(): void;
	/** Who registers is checked first (`verify`, without blocking); the claim then runs on the state as it is. */
	verify(a: OpArgs["xs-register"]): Promise<boolean>;
	register(wire: Wire, a: OpArgs["xs-register"], verified: boolean): OpResults["xs-register"];
	join(id: string, wire: Wire, a: OpArgs["xs-join"]): OpResults["xs-join"];
	update(who: Who, a: OpArgs["xs-update"]): void;
	list(who: Who, a: OpArgs["xs-list"]): OpResults["xs-list"];
	send(who: Who, a: OpArgs["xs-send"]): SendResult;
	ack(who: Who, a: OpArgs["xs-ack"]): void;
	inbox(who: Who, a: OpArgs["xs-inbox"]): OpResults["xs-inbox"];
	release(who: Who, a: OpArgs["xs-release"]): OpResults["xs-release"];
	delegate(who: Who, a: OpArgs["xs-delegate"]): OpResults["xs-delegate"];
	/** A subagent child presents a delegation: the address it speaks for, and the token to use as `Who`. */
	child(wire: Wire, a: OpArgs["xs-child"]): OpResults["xs-child"];
	/** A connection closed: a foreground session left, a background one's wire went, a delegation is revoked. */
	closed(wire: Wire): void;
	/** The foreground registration on a connection, if any (the daemon's `Conn` follows it). */
	foregroundOn(wire: Wire): string | undefined;
	/** Held messages plus delivered ones not seen, for a background job's row. */
	unreadOf(id: string): number;
	/** A job's record was removed: its mailbox fails. */
	removed(id: string, name: string): void;
	/** The expiries, grace and prunes due now (the clock calls it; tests call it after moving theirs). */
	sweep(): void;
	/** Whether a background session joined (live and taking messages). */
	joined(id: string): boolean;
	watches: Watches;
}

export function createXsession(d: XsDeps): Xsession {
	const st = d.store.state;
	const limiter = new RateLimiter(d.clock);
	const regs = new Map<string, Reg>();
	const regByWire = new Map<Wire, Reg>();
	const joinedJobs = new Map<string, Joined>();
	const graced = new Map<string, Graced>();
	const delegations = new Map<string, Delegation>();
	/** sender>receiver -> hash of the text -> when: the duplicate window. */
	const recent = new Map<string, Map<string, number>>();
	const graceMs = d.graceMs ?? XS_LIMITS.graceMs;
	let tick: { clear(): void } | undefined;
	let stopped = false;

	const now = () => d.clock.now();
	const save = (durable: boolean) => d.store.save(durable);

	// -- parties and rows ------------------------------------------------------------------------

	const bgName = (row: JobRow | undefined, id: string) => sanitizeName(row?.name ?? id);

	/**
	 * A running job takes no messages when it joined with inbox false, or when it said in its hello that it has no xsession
	 * (`--no-xsession`, an older xpi). One that has not joined yet (just started, or the daemon just restarted) is not off:
	 * it joins in a moment, and what is sent meanwhile is queued for it.
	 */
	function isOff(row: JobRow | undefined, id: string): boolean {
		const j = joinedJobs.get(id);
		if (j) return !j.inbox;
		// what its hello says now wins over what it joined with once
		if (row?.capabilities !== undefined) return !row.capabilities.includes("xsession");
		return false;
	}

	function bgStatus(row: JobRow): AgentStatus {
		if (d.live(row.id)) {
			if (isOff(row, row.id)) return "off";
			return liveStatusOf(row.state, row.status);
		}
		return row.reaped ? "reaped" : "ended";
	}

	function inboundOfJob(id: string): InboundMode {
		return joinedJobs.get(id)?.inbound ?? st.inbound[id] ?? d.settings().inbound;
	}

	function bgRow(row: JobRow): AgentRow {
		const address = jobAddress(row.id);
		return {
			address,
			name: bgName(row, row.id),
			ref: refOf(address),
			type: "background",
			status: bgStatus(row),
			cwd: row.cwd,
			summary: oneLine(
				row.state === "blocked" && row.question ? row.question : row.summary,
				XS_LIMITS.summaryLineMax,
			),
			inbound: inboundOfJob(row.id),
		};
	}

	const fgRow = (r: Reg): AgentRow => ({
		address: r.address,
		name: r.name,
		ref: refOf(r.address),
		type: "foreground",
		status: r.status,
		cwd: r.cwd,
		summary: null,
		inbound: r.inbound,
	});

	const gracedRow = (g: Graced): AgentRow => ({
		address: g.address,
		name: g.name,
		ref: refOf(g.address),
		type: "foreground",
		status: "idle",
		cwd: g.cwd,
		summary: null,
		inbound: g.inbound,
	});

	/** Every session another one may address: the listed rows (self included; the callers leave it out). */
	function allRows(): AgentRow[] {
		const t = now();
		const rows: AgentRow[] = [];
		for (const row of d.jobs()) {
			if (row.kind !== "pi") continue;
			if (!d.live(row.id) && t - (row.endedAt ?? row.stateSince) > XS_LIMITS.listedMs) continue;
			rows.push(bgRow(row));
		}
		for (const r of regs.values()) if (r.inbox) rows.push(fgRow(r));
		for (const g of graced.values()) if (!regs.has(g.address)) rows.push(gracedRow(g));
		return rows;
	}

	function party(who: Who): Party {
		if (who.kind === "child") {
			const del = delegations.get(who.token);
			if (!del || !ownerStands(del) || del.childWire !== who.wire)
				throw new OpError("unauthorized", "the delegation was revoked");
			return partyOfAddress(del.address);
		}
		if (who.kind === "background") {
			if (!d.known(who.id)) throw new OpError("not_found", `no such job: ${who.id}`);
			return {
				address: jobAddress(who.id),
				name: bgName(d.job(who.id), who.id),
				verified: true,
				kind: "background",
			};
		}
		const r = regs.get(who.address);
		if (!r || r.wire !== who.wire) throw new OpError("unauthorized", "not registered: register again");
		return { address: r.address, name: r.name, verified: r.verified, kind: "foreground" };
	}

	function partyOfAddress(address: string): Party {
		const r = regs.get(address);
		if (r) return { address, name: r.name, verified: r.verified, kind: "foreground" };
		const id = address.slice("roost:".length);
		if (d.known(id)) return { address, name: bgName(d.job(id), id), verified: true, kind: "background" };
		throw new OpError("unauthorized", "the session this speaks for is gone");
	}

	const ownerStands = (del: Delegation): boolean => {
		const cur = del.address.startsWith("roost:f")
			? regs.get(del.address)
			: joinedJobs.get(del.address.slice("roost:".length));
		return cur === del.owner && del.ownerWire.alive();
	};

	function selfRow(p: Party): AgentRow {
		if (p.kind === "foreground") {
			const r = regs.get(p.address);
			if (r) return fgRow(r);
		} else {
			const row = d.job(p.address.slice("roost:".length));
			if (row) return bgRow(row);
		}
		throw new OpError("not_found", "this session is not known");
	}

	// -- wires, counts ---------------------------------------------------------------------------

	/** The live connection messages for `address` are pushed on, when there is one. */
	function wireFor(address: string): Wire | undefined {
		const r = regs.get(address);
		if (r) return r.inbox && r.wire.alive() ? r.wire : undefined;
		const j = joinedJobs.get(address.slice("roost:".length));
		if (j?.inbox && j.wire?.alive()) return j.wire;
		return undefined;
	}

	const messagesTo = (address: string, state: MsgState) =>
		st.messages.filter((m) => m.to.address === address && m.state === state);
	const heldCount = (address: string) => messagesTo(address, "held").length;
	const queuedCount = (address: string) => messagesTo(address, "queued").filter((m) => !m.mailbox).length;
	const mailboxCount = (address: string) => messagesTo(address, "queued").filter((m) => m.mailbox).length;

	function unread(address: string): number {
		let n = 0;
		for (const m of st.messages)
			if (
				m.to.address === address &&
				(m.state === "held" || ((m.state === "delivered" || m.state === "released") && !m.seen))
			)
				n++;
		return n;
	}

	const feed = (m: MsgRec, why: string) =>
		d.record({
			kind: "message",
			id: m.to.address,
			name: m.to.name,
			who: m.from.name,
			whoId: m.from.address,
			why,
			text: m.preview,
		});

	// -- notes -------------------------------------------------------------------------------------

	/** Whether a note for `address` can ever be taken: a live or reconnecting foreground session, or a background job that exists. */
	function noteable(address: string): boolean {
		if (address.startsWith("roost:f")) {
			const r = regs.get(address);
			return r ? r.inbox : graced.has(address);
		}
		return d.known(address.slice("roost:".length));
	}

	function sendNote(n: NoteRec): void {
		wireFor(n.to)?.send({
			event: "xs-note",
			to: n.to,
			id: n.id,
			kind: n.kind,
			about: n.about,
			peer: n.peer,
			...(n.state ? { state: n.state } : {}),
			...(n.text ? { text: n.text } : {}),
		});
	}

	function note(
		to: string,
		kind: NoteKind,
		about: string,
		peer: Peer,
		extra: { state?: string; text?: string } = {},
	): void {
		if (!noteable(to)) return;
		const n: NoteRec = {
			id: `n-${rand(4)}`,
			to,
			kind,
			about,
			peer: { address: peer.address, name: peer.name },
			at: now(),
			...(extra.state ? { state: extra.state } : {}),
			...(extra.text ? { text: oneLine(extra.text, XS_LIMITS.noteTextMax) ?? undefined } : {}),
		};
		st.notes.push(n);
		const mine = st.notes.filter((x) => x.to === to);
		if (mine.length > XS_LIMITS.notesMax) {
			const drop = new Set(mine.slice(0, mine.length - XS_LIMITS.notesMax).map((x) => x.id));
			st.notes = st.notes.filter((x) => !drop.has(x.id));
		}
		save(true);
		sendNote(n);
	}

	const watches: Watches = createWatches({
		store: d.store,
		clock: d.clock,
		sink: d.sink,
		rowInfo: (row, prev) => rowInfo(row, prev),
		note: (owner, n) => note(owner, n.kind, n.about, n.peer, n.text ? { text: n.text } : {}),
	});

	function rowInfo(row: JobRow, prev: SeenState | undefined): RowInfo | undefined {
		if (row.kind !== "pi") return undefined;
		const address = jobAddress(row.id);
		const live = d.live(row.id);
		return {
			address,
			name: bgName(row, row.id),
			status: live ? liveStatusOf(row.state, row.status) : row.reaped ? "reaped" : "ended",
			prev: prev && live ? liveStatusOf(prev.state, prev.status) : undefined,
			ended: !live && rowEnded(row),
			text: oneLine(row.state === "blocked" && row.question ? row.question : row.summary, XS_LIMITS.noteTextMax),
		};
	}

	// -- message states --------------------------------------------------------------------------

	/** A message reached an end state: its text goes, the sender is told (a note), a subscription that came with it lapses. */
	function end(m: MsgRec, state: MsgState, reason?: string): void {
		m.state = state;
		if (reason) m.reason = reason;
		m.endedAt = now();
		delete m.text;
		delete m.mailbox;
		delete m.expiresAt;
	}

	function endWithNote(m: MsgRec, state: "expired" | "failed" | "denied", reason: string): void {
		end(m, state, reason);
		watches.lapse(m.id);
		note(m.from.address, state, m.id, m.to, state === "failed" ? { state: reason } : {});
		feed(m, state);
		save(true);
	}

	function pushDeliver(m: MsgRec): void {
		if (m.text === undefined || m.seq === undefined) return;
		wireFor(m.to.address)?.send({
			event: "xs-deliver",
			to: m.to.address,
			id: m.id,
			seq: m.seq,
			from: m.from,
			hops: m.hops,
			text: m.text,
		});
	}

	function pushHeld(address: string, m: MsgRec | undefined): void {
		const wire = wireFor(address);
		const count = heldCount(address);
		if (!wire || count === 0) return;
		const last = m ?? messagesTo(address, "held").at(-1);
		if (!last) return;
		wire.send({
			event: "xs-held",
			to: address,
			count,
			from: last.from,
			preview: last.preview,
			...(last.fromVerified ? {} : { unverified: true }),
		});
	}

	/** Everything waiting for `address` goes out again: queued messages in seq order, held count, notes. */
	function flush(address: string): void {
		const wire = wireFor(address);
		if (!wire) return;
		const queued = messagesTo(address, "queued")
			.filter((m) => !m.mailbox)
			.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
		for (const m of queued) pushDeliver(m);
		pushHeld(address, undefined);
		for (const n of st.notes.filter((x) => x.to === address)) sendNote(n);
	}

	/** A background session joined again: its mailbox becomes its queue. */
	function openMailbox(address: string): void {
		let any = false;
		for (const m of messagesTo(address, "queued"))
			if (m.mailbox) {
				delete m.mailbox;
				m.seq = d.store.nextSeq(address);
				m.expiresAt = now() + XS_LIMITS.queuedMs;
				any = true;
			}
		if (any) save(true);
	}

	/** A background session ended: what waited for it in its queue goes to its mailbox. */
	function closeToMailbox(address: string): void {
		const days = d.settings().mailboxDays;
		let any = false;
		for (const m of messagesTo(address, "queued"))
			if (!m.mailbox) {
				m.mailbox = true;
				delete m.seq;
				m.expiresAt = now() + days * DAY_MS;
				any = true;
			}
		if (any) save(true);
	}

	/** Everything for an address that cannot be taken any more fails, and its senders are told. */
	function failAll(address: string, reason: string): void {
		let any = false;
		for (const m of st.messages)
			if (m.to.address === address && (m.state === "queued" || m.state === "held")) {
				endWithNote(m, "failed", reason);
				any = true;
			}
		if (any) save(true);
	}

	// -- registering ------------------------------------------------------------------------------

	/** Checks who registers (processes are asked without blocking the daemon); true when the identity is verified. */
	async function verify(a: OpArgs["xs-register"]): Promise<boolean> {
		if (a.session) {
			const lock = await d.proc.writerLock(a.session);
			if (!lock || lock.pid !== a.pid)
				throw new OpError(
					"unauthorized",
					"the session file's write lock does not name this process (pid and start time)",
				);
			return true;
		}
		if (!d.proc.alive(a.pid)) throw new OpError("unauthorized", "no such process");
		if (a.start !== undefined && (await d.proc.start(a.pid)) !== a.start)
			throw new OpError("unauthorized", "the process's start time is not the one given");
		return false;
	}

	const secretMatches = (hash: string | undefined, secret: string | undefined): boolean => {
		if (!hash || !secret) return false;
		const a = Buffer.from(hash, "hex");
		const b = Buffer.from(sha256(secret), "hex");
		return a.length === b.length && timingSafeEqual(a, b);
	};

	function register(wire: Wire, a: OpArgs["xs-register"], verified: boolean): OpResults["xs-register"] {
		let address: string;
		if (a.session) {
			address = foregroundAddress(a.session);
			if (a.address !== undefined && a.address !== address)
				throw new OpError("bad_request", "address is not the one of that session file");
		} else if (a.address !== undefined) {
			if (!FOREGROUND_ADDRESS_RE.test(a.address))
				throw new OpError("bad_request", "address must be roost:f followed by 7 hex");
			address = a.address;
		} else address = `roost:f${rand(4).slice(0, 7)}`;

		const existing = regs.get(address);
		const wait = graced.get(address);
		const own = regByWire.get(wire);
		const held = existing?.wire.alive() && existing.wire !== wire;
		const inGrace = !existing && wait !== undefined && now() < wait.until;
		const secretOk = secretMatches(st.registrations[address], a.secret);
		// a claim on an address in use (a live connection, or a registration waiting out the grace) needs its secret
		if ((held || inGrace) && !secretOk) throw new OpError("unauthorized", "address in use");
		// the same connection registering the address it already has, is its own business
		if (own && own.address !== address) giveUp(own);
		if (existing && existing.wire !== wire) {
			dropDelegations(existing);
			regByWire.delete(existing.wire);
			existing.wire.close();
		}
		graced.delete(address);
		st.tombstones = st.tombstones.filter((t) => t.address !== address);
		let secret: string | undefined;
		// the same connection registering its own address again keeps its secret (nothing was claimed)
		let hash = secretOk ? st.registrations[address] : existing?.wire === wire ? existing.secretHash : undefined;
		if (!hash) {
			secret = rand(32);
			hash = sha256(secret);
		}
		const reg: Reg = {
			address,
			wire,
			name: sanitizeName(a.name),
			cwd: a.cwd.slice(0, 4096),
			pid: a.pid,
			session: a.session,
			verified,
			inbound: a.inbound,
			inbox: a.inbox,
			status: existing?.status ?? "idle",
			secretHash: hash,
		};
		if (own?.address === address) dropDelegations(own);
		regs.set(address, reg);
		regByWire.set(wire, reg);
		st.registrations[address] = hash;
		st.foreground[address] = { name: reg.name, cwd: reg.cwd, inbound: reg.inbound, inbox: reg.inbox };
		save(true);
		flush(address);
		return {
			address,
			name: reg.name,
			ref: refOf(address),
			verified,
			...(secret ? { secret } : {}),
			held: heldCount(address),
			queued: queuedCount(address),
		};
	}

	/** An address is given up (its connection closed, the grace ran out, the session moved to another address): a tombstone, failed messages, ended notices. */
	function goneAddress(address: string, name: string, tombstone: boolean): void {
		regs.delete(address);
		graced.delete(address);
		// those who asked to hear when it ends are told first (their subscription may have come with a message that now fails)
		d.sink.emit({ kind: "gone", address });
		delete st.registrations[address];
		delete st.foreground[address];
		delete st.seqs[address];
		if (tombstone) {
			st.tombstones = st.tombstones.filter((t) => t.address !== address);
			st.tombstones.push({ address, name, at: now(), expiresAt: now() + XS_LIMITS.tombstoneMs });
		}
		failAll(address, "it exited");
		st.notes = st.notes.filter((n) => n.to !== address);
		watches.dropOwner(address);
		save(true);
	}

	function giveUp(r: Reg): void {
		dropDelegations(r);
		regByWire.delete(r.wire);
		goneAddress(r.address, r.name, true);
	}

	function dropDelegations(owner: object): void {
		for (const [t, del] of delegations) if (del.owner === owner) delegations.delete(t);
	}

	function join(id: string, wire: Wire, a: OpArgs["xs-join"]): OpResults["xs-join"] {
		const row = d.job(id);
		if (!row) throw new OpError("not_found", `no such job: ${id}`);
		const address = jobAddress(id);
		const before = joinedJobs.get(id);
		if (before) dropDelegations(before);
		joinedJobs.set(id, { wire, inbound: a.inbound, inbox: a.inbox });
		if (st.inbound[id] !== a.inbound) {
			st.inbound[id] = a.inbound;
			save(true);
		}
		// it takes no messages: what was queued for it before it said so fails now, not after a day
		if (!a.inbox) failAll(address, "it turned it down");
		openMailbox(address);
		flush(address);
		return {
			address,
			name: bgName(row, id),
			ref: refOf(address),
			verified: true,
			held: heldCount(address),
			queued: queuedCount(address),
		};
	}

	// -- ops that need an existing registration --------------------------------------------------

	function update(who: Who, a: OpArgs["xs-update"]): void {
		const p = party(who);
		if (who.kind === "child")
			throw new OpError("unauthorized", "a child cannot change its main session's registration");
		if (p.kind === "background") {
			const j = joinedJobs.get(p.address.slice("roost:".length));
			if (j && a.inbound) {
				j.inbound = a.inbound;
				st.inbound[p.address.slice("roost:".length)] = a.inbound;
				save(true);
			}
			return;
		}
		const r = regs.get(p.address)!;
		if (a.name !== undefined) r.name = sanitizeName(a.name);
		if (a.cwd !== undefined) r.cwd = a.cwd.slice(0, 4096);
		if (a.inbound !== undefined) r.inbound = a.inbound;
		st.foreground[r.address] = { name: r.name, cwd: r.cwd, inbound: r.inbound, inbox: r.inbox };
		save(false);
		if (a.status !== undefined && a.status !== r.status) {
			const prev = r.status;
			r.status = a.status;
			d.sink.emit({ kind: "status", address: r.address, status: a.status, prev });
		}
	}

	function list(who: Who, a: OpArgs["xs-list"]): OpResults["xs-list"] {
		const p = party(who);
		const self = selfRow(p);
		const rows = allRows()
			.filter((r) => r.address !== p.address)
			.sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : x.address < y.address ? -1 : 1));
		const start = a.cursor !== undefined && /^\d{1,6}$/.test(a.cursor) ? Number(a.cursor) : 0;
		const page = rows.slice(start, start + XS_LIMITS.page);
		const next = start + XS_LIMITS.page < rows.length ? String(start + XS_LIMITS.page) : undefined;
		return { self, sessions: page, ...(next ? { next } : {}) };
	}

	// -- sending ----------------------------------------------------------------------------------

	function resolve(to: string): Resolved {
		const t = parseTo(to);
		const foundOf = (row: AgentRow): Found => {
			if (row.type === "background")
				return { address: row.address, name: row.name, kind: "background", id: row.address.slice("roost:".length) };
			const reg = regs.get(row.address);
			return {
				address: row.address,
				name: row.name,
				kind: "foreground",
				...(reg ? { reg } : { graced: graced.get(row.address) }),
			};
		};
		const tomb = (pred: (x: { address: string; name: string }) => boolean): Found | undefined => {
			const x = st.tombstones.find((c) => c.expiresAt > now() && pred(c));
			return x ? { address: x.address, name: x.name, kind: "tombstone" } : undefined;
		};
		if (t.kind === "address") {
			const id = t.address.slice("roost:".length);
			const row = d.job(id);
			if (row && row.kind === "pi") return { found: foundOf(bgRow(row)) };
			const r = regs.get(t.address);
			if (r)
				return r.inbox
					? { found: foundOf(fgRow(r)) }
					: { found: { address: r.address, name: r.name, kind: "foreground", reg: r, noInbox: true } };
			const g = graced.get(t.address);
			if (g) return { found: foundOf(gracedRow(g)) };
			const x = tomb((c) => c.address === t.address);
			if (x) return { found: x };
			return { result: { status: "not_found" } };
		}
		const rows = allRows().filter((r) => r.name === t.name && (t.ref === undefined || r.ref === t.ref));
		if (rows.length === 1) return { found: foundOf(rows[0]!) };
		if (rows.length > 1) return { result: { status: "ambiguous", candidates: rows.slice(0, XS_LIMITS.page) } };
		const x = tomb((c) => c.name === t.name && (t.ref === undefined || refOf(c.address) === t.ref));
		if (x) return { found: x };
		return { result: { status: "not_found" } };
	}

	const toOf = (f: Found) => ({ address: f.address, name: f.name, ref: refOf(f.address) });

	/** The history entry of a message the daemon turned away at send time (no text kept). */
	function turnedAway(
		s: Party,
		f: Found,
		text: string,
		hops: number,
		state: "dropped" | "refused",
		reason: string,
	): void {
		const m: MsgRec = {
			id: `m-${rand(4)}`,
			at: now(),
			from: { address: s.address, name: s.name },
			to: { address: f.address, name: f.name },
			fromVerified: s.verified,
			hops,
			chars: text.length,
			preview: firstLine(text, XS_LIMITS.previewMax),
			state,
			reason,
			endedAt: now(),
		};
		d.store.add(m);
		feed(m, state);
		save(false);
	}

	function effectiveInbound(f: Found): InboundMode {
		if (f.kind === "background") return inboundOfJob(f.id!);
		return f.reg?.inbound ?? f.graced?.inbound ?? "hold";
	}

	function send(who: Who, a: OpArgs["xs-send"]): SendResult {
		const s = party(who);
		const text = a.message?.trim();
		if (text === undefined && !a.notify_when_idle)
			throw new OpError("bad_request", "give a message, or notify_when_idle");
		if (text !== undefined && text.length > XS_LIMITS.messageMax)
			return { status: "dropped", reason: "too_long", chars: text.length };
		const r = resolve(a.to);
		if ("result" in r) return r.result;
		const f = r.found;
		const to = toOf(f);
		if (f.address === s.address) return { status: "dropped", reason: "self", to };
		if (f.kind === "tombstone" || f.noInbox) return { status: "offline", to };
		const hops = who.kind === "child" ? Math.max(a.hops, (delegations.get(who.token)?.hops ?? 0) + 1) : a.hops;
		if (text !== undefined && hops > XS_LIMITS.hopsMax) {
			turnedAway(s, f, text, hops, "dropped", "hops");
			return { status: "dropped", reason: "hops", to };
		}
		// a subagent child cannot ask for idle notices (replies go to the main session): a bare request is refused, a message
		// that came with one is still sent, without it
		const childWatch = who.kind === "child" && a.notify_when_idle === true;
		if (childWatch && text === undefined)
			throw new OpError(
				"unauthorized",
				"a subagent child cannot ask for idle notices: replies go to the main session",
			);
		// 20 idle notices pending: a bare subscription is refused; a message that came with one is still sent, without it
		const watchesFull = a.notify_when_idle === true && watches.count(s.address) >= XS_LIMITS.watchesMax;
		if (watchesFull && text === undefined) return { status: "refused", reason: "watches_full", to };
		if (!limiter.take(s.address)) {
			if (text !== undefined) turnedAway(s, f, text, hops, "dropped", "rate");
			return { status: "dropped", reason: "rate", to };
		}

		const offJob = f.kind === "background" && d.live(f.id!) && isOff(d.job(f.id!), f.id!);
		let result: SendResult | undefined;
		let mid: string | undefined;
		if (text !== undefined) {
			if (offJob) {
				turnedAway(s, f, text, hops, "refused", "off");
				return { status: "refused", reason: "off", to };
			}
			const out = sendText(s, f, text, hops, a.summary);
			if (out.result.status !== "queued" && out.result.status !== "held" && out.result.status !== "mailbox")
				return out.result;
			result = out.result;
			mid = out.id;
		} else if (offJob) return { status: "refused", reason: "off", to };

		if (childWatch) return { ...result!, subscribed: false, reason: "unauthorized" };
		if (watchesFull) return { ...result!, subscribed: false, reason: "watches_full" };
		if (a.notify_when_idle) {
			const target = targetOf(f);
			// a bare subscription to a session that has ended (or was reaped) is answered at once: it has nothing to wait for
			if (!result && f.kind === "background" && (target === "ended" || target === "reaped")) {
				const row = d.job(f.id!);
				note(s.address, "ended", f.address, f, {
					text: row
						? (oneLine(
								row.state === "blocked" && row.question ? row.question : row.summary,
								XS_LIMITS.noteTextMax,
							) ?? undefined)
						: undefined,
				});
				return { status: "subscribed", to, target };
			}
			watches.subscribe(s.address, { address: f.address, name: f.name }, mid);
			result = result ? { ...result, subscribed: true } : { status: "subscribed", to, target };
		}
		return result!;
	}

	function targetOf(f: Found): "busy" | "idle" | "ended" | "reaped" | "restarting" {
		if (f.kind === "background") {
			const row = d.job(f.id!);
			if (!d.live(f.id!)) {
				if (row?.reaped) return "reaped";
				if (!row || rowEnded(row)) return "ended";
				// not ended: a restart onto a new build or after a crash (the message waits for it), or a wait that wakes it
				return row.waitingFor === "wake" ? "idle" : "restarting";
			}
			return row && liveStatusOf(row.state, row.status) === "idle" ? "idle" : "busy";
		}
		const status = f.reg?.status ?? "idle";
		return status === "idle" ? "idle" : "busy";
	}

	/** The message part of a send that passed the checks: policy, duplicate, caps, then stored. */
	function sendText(
		s: Party,
		f: Found,
		text: string,
		hops: number,
		summary: string | undefined,
	): { result: SendResult; id?: string } {
		const to = toOf(f);
		const eff = effectiveInbound(f);
		// an unverified sender's message is held whatever the value says, unless the value is refuse
		const policy: InboundMode = !s.verified && eff !== "refuse" ? "hold" : eff;
		if (policy === "refuse") {
			turnedAway(s, f, text, hops, "refused", "policy");
			return { result: { status: "refused", reason: "policy", to } };
		}
		const key = `${s.address}>${f.address}`;
		const hash = sha256(text);
		const seen = recent.get(key) ?? new Map<string, number>();
		for (const [h, t] of seen) if (now() - t >= XS_LIMITS.duplicateMs) seen.delete(h);
		if (seen.has(hash)) {
			turnedAway(s, f, text, hops, "dropped", "duplicate");
			return { result: { status: "dropped", reason: "duplicate", to } };
		}
		const base = {
			id: `m-${rand(4)}`,
			at: now(),
			from: { address: s.address, name: s.name },
			to: { address: f.address, name: f.name },
			fromVerified: s.verified,
			hops,
			chars: text.length,
			preview: firstLine(text, XS_LIMITS.previewMax),
			text,
			...(summary ? { summary: firstLine(summary, XS_LIMITS.summaryMax) } : {}),
		};
		if (policy === "hold") {
			if (heldCount(f.address) >= XS_LIMITS.heldMax) {
				turnedAway(s, f, text, hops, "dropped", "held_full");
				return { result: { status: "dropped", reason: "held_full", to } };
			}
			const m: MsgRec = { ...base, state: "held", expiresAt: now() + d.settings().holdHours * HOUR_MS };
			seen.set(hash, now());
			recent.set(key, seen);
			d.store.add(m);
			save(true);
			feed(m, "held");
			d.sink.emit({ kind: "held", id: f.address, name: f.name, cwd: cwdOf(f), text: m.preview });
			pushHeld(f.address, m);
			return { result: { status: "held", id: m.id, to, expiresAt: m.expiresAt }, id: m.id };
		}
		if (f.kind === "background" && !d.live(f.id!)) {
			if (mailboxCount(f.address) >= XS_LIMITS.mailboxMax) {
				turnedAway(s, f, text, hops, "dropped", "mailbox_full");
				return { result: { status: "dropped", reason: "mailbox_full", to } };
			}
			const m: MsgRec = {
				...base,
				state: "queued",
				mailbox: true,
				expiresAt: now() + d.settings().mailboxDays * DAY_MS,
			};
			seen.set(hash, now());
			recent.set(key, seen);
			d.store.add(m);
			save(true);
			return { result: { status: "mailbox", id: m.id, to, target: targetOf(f), expiresAt: m.expiresAt }, id: m.id };
		}
		if (queuedCount(f.address) >= XS_LIMITS.waitingMax) {
			turnedAway(s, f, text, hops, "dropped", "full");
			return { result: { status: "dropped", reason: "full", to } };
		}
		const m: MsgRec = {
			...base,
			state: "queued",
			seq: d.store.nextSeq(f.address),
			expiresAt: now() + XS_LIMITS.queuedMs,
		};
		seen.set(hash, now());
		recent.set(key, seen);
		d.store.add(m);
		save(true);
		pushDeliver(m);
		return { result: { status: "queued", id: m.id, to, target: targetOf(f), expiresAt: m.expiresAt }, id: m.id };
	}

	function cwdOf(f: Found): string {
		if (f.kind === "background") return d.job(f.id!)?.cwd ?? "";
		return f.reg?.cwd ?? f.graced?.cwd ?? "";
	}

	// -- acks, inbox, release -----------------------------------------------------------------------

	function ack(who: Who, a: OpArgs["xs-ack"]): void {
		if (who.kind === "child") throw new OpError("unauthorized", "a child does not take messages");
		const p = party(who);
		if (a.id.startsWith("n-")) {
			const n = st.notes.length;
			st.notes = st.notes.filter((x) => !(x.id === a.id && x.to === p.address));
			if (st.notes.length !== n) save(false);
			return;
		}
		const m = d.store.message(a.id);
		if (!m) return; // pruned or never ours: acks are idempotent
		if (m.to.address !== p.address) throw new OpError("unauthorized", "that message is not for this session");
		const outcome = a.outcome ?? "delivered";
		if (m.state !== "queued") return; // a resend acked again
		if (outcome === "delivered") {
			const wasReleased = m.released === true;
			end(m, wasReleased ? "released" : "delivered");
			m.seen = false;
			watches.arm(m.id);
			note(m.from.address, wasReleased ? "released" : "delivered", m.id, m.to);
			feed(m, wasReleased ? "released" : "delivered");
			save(false);
		} else if (outcome === "held") {
			if (heldCount(p.address) >= XS_LIMITS.heldMax) {
				endWithNote(m, "failed", "it turned it down");
				return;
			}
			m.state = "held";
			delete m.seq;
			m.expiresAt = now() + d.settings().holdHours * HOUR_MS;
			note(m.from.address, "held", m.id, m.to);
			feed(m, "held");
			d.sink.emit({ kind: "held", id: p.address, name: p.name, cwd: cwdOfParty(p), text: m.preview });
			save(true);
			pushHeld(p.address, m);
		} else endWithNote(m, "failed", "it turned it down");
	}

	function cwdOfParty(p: Party): string {
		return p.kind === "foreground"
			? (regs.get(p.address)?.cwd ?? "")
			: (d.job(p.address.slice("roost:".length))?.cwd ?? "");
	}

	const rowOfMsg = (m: MsgRec, address: string): MsgRow => {
		const out = m.from.address === address;
		const peer = out ? m.to : m.from;
		return {
			id: m.id,
			at: m.at,
			direction: out ? "out" : "in",
			peer: { address: peer.address, name: peer.name },
			state: m.state,
			...(m.reason ? { reason: m.reason } : {}),
			preview: m.preview,
			chars: m.chars,
			hops: m.hops,
			...(!m.fromVerified && !out ? { unverified: true } : {}),
		};
	};

	function inbox(who: Who, a: OpArgs["xs-inbox"]): OpResults["xs-inbox"] {
		if (who.kind === "child") throw new OpError("unauthorized", "a child has no inbox");
		const p = party(who);
		const mine = st.messages.filter((m) => m.to.address === p.address || m.from.address === p.address);
		if (a.seen) {
			let any = false;
			for (const m of mine)
				if (m.to.address === p.address && (m.state === "delivered" || m.state === "released") && !m.seen) {
					m.seen = true;
					any = true;
				}
			if (any) save(false);
		}
		let text: string | undefined;
		if (a.show !== undefined) {
			const m = mine.find((x) => x.id === a.show);
			if (!m) throw new OpError("not_found", `no such message: ${a.show}`);
			text = m.text;
		}
		const byNewest = (x: MsgRec, y: MsgRec) => y.at - x.at;
		const row = (m: MsgRec) => rowOfMsg(m, p.address);
		const gone: MsgState[] = ["dropped", "refused", "expired", "failed", "denied"];
		return {
			held: mine
				.filter((m) => m.to.address === p.address && m.state === "held")
				.sort(byNewest)
				.map(row),
			dropped: mine
				.filter((m) => gone.includes(m.state))
				.sort(byNewest)
				.slice(0, XS_LIMITS.historyMax)
				.map(row),
			sent: mine
				.filter((m) => m.from.address === p.address)
				.sort(byNewest)
				.slice(0, 10)
				.map(row),
			unread: unread(p.address),
			...(text !== undefined ? { text } : {}),
		};
	}

	function release(who: Who, a: OpArgs["xs-release"]): OpResults["xs-release"] {
		if (who.kind === "child") throw new OpError("unauthorized", "a child cannot release messages");
		const p = party(who);
		const held = messagesTo(p.address, "held");
		const picked = a.id === "all" ? held : held.filter((m) => m.id === a.id);
		if (a.id !== "all" && picked.length === 0) throw new OpError("not_found", `no held message: ${a.id}`);
		let released = 0;
		let refused = 0;
		let remaining = 0;
		for (const m of picked) {
			if (a.action === "release") {
				// at most 20 wait for one receiver: the rest stay held (and are reported)
				if (queuedCount(p.address) >= XS_LIMITS.waitingMax) {
					remaining++;
					continue;
				}
				m.state = "queued";
				m.released = true;
				m.seq = d.store.nextSeq(p.address);
				m.expiresAt = now() + XS_LIMITS.queuedMs;
				released++;
			} else {
				endWithNote(m, "denied", "refused by its owner");
				refused++;
			}
		}
		if (picked.length > 0) save(true);
		if (a.action === "release") for (const m of picked) if (m.state === "queued") pushDeliver(m);
		return { released, refused, ...(remaining > 0 ? { remaining } : {}) };
	}

	// -- delegations (a subagent child speaks for its main session) ---------------------------------

	function delegate(who: Who, a: OpArgs["xs-delegate"]): OpResults["xs-delegate"] {
		if (who.kind === "child") throw new OpError("unauthorized", "a child cannot delegate");
		const p = party(who);
		const owner: object | undefined =
			p.kind === "foreground" ? regs.get(p.address) : joinedJobs.get(p.address.slice("roost:".length));
		if (!owner) throw new OpError("unauthorized", "this session has not joined");
		let n = 0;
		for (const del of delegations.values()) if (del.owner === owner) n++;
		if (n >= XS_LIMITS.delegationsMax)
			throw new OpError("full", `${XS_LIMITS.delegationsMax} delegations are already out`);
		const token = rand(16);
		delegations.set(token, { token, address: p.address, hops: a.hops, owner, ownerWire: who.wire });
		return { token };
	}

	function child(wire: Wire, a: OpArgs["xs-child"]): OpResults["xs-child"] {
		const del = delegations.get(a.token);
		if (!del || !ownerStands(del)) throw new OpError("unauthorized", "the delegation is not valid");
		if (del.childWire && del.childWire !== wire && del.childWire.alive())
			throw new OpError("unauthorized", "the delegation is in use");
		del.childWire = wire;
		const p = partyOfAddress(del.address);
		return { address: p.address, name: p.name };
	}

	// -- lifecycle ----------------------------------------------------------------------------------

	function closed(wire: Wire): void {
		// the daemon is stopping: its sessions reconnect to the next one, with their secrets (nothing is given up)
		if (stopped) return;
		const r = regByWire.get(wire);
		if (r && r.wire === wire) giveUp(r);
		for (const j of joinedJobs.values()) if (j.wire === wire) j.wire = undefined;
		for (const [t, del] of delegations) if (del.childWire === wire || del.ownerWire === wire) delegations.delete(t);
	}

	function removed(id: string, name: string): void {
		const address = jobAddress(id);
		failAll(address, "its record was removed");
		delete st.inbound[id];
		delete st.seqs[address];
		joinedJobs.delete(id);
		st.notes = st.notes.filter((n) => n.to !== address);
		watches.dropOwner(address);
		void name;
		save(true);
	}

	/** A row went out: a job that is not running any more has no connection, and what waited for it goes to its mailbox. */
	function onState(row: JobRow): void {
		if (row.kind !== "pi" || row.restarting) return;
		if (!d.live(row.id)) {
			const j = joinedJobs.get(row.id);
			if (j) {
				dropDelegations(j);
				joinedJobs.delete(row.id);
			}
			closeToMailbox(jobAddress(row.id));
		}
	}

	function sweep(): void {
		const t = now();
		let any = false;
		for (const m of st.messages)
			if ((m.state === "queued" || m.state === "held") && m.expiresAt !== undefined && m.expiresAt <= t) {
				endWithNote(m, "expired", "expired");
				d.touch?.(m.to.address);
				any = true;
			}
		for (const g of [...graced.values()])
			if (g.until <= t) {
				// it came back meanwhile (a registration replaces its grace entry): nothing to give up
				if (regs.has(g.address)) graced.delete(g.address);
				else goneAddress(g.address, g.name, true);
				any = true;
			}
		const tombs = st.tombstones.length;
		st.tombstones = st.tombstones.filter((x) => x.expiresAt > t);
		watches.expire();
		limiter.prune();
		for (const [k, seen] of recent) {
			for (const [h, at] of seen) if (t - at >= XS_LIMITS.duplicateMs) seen.delete(h);
			if (seen.size === 0) recent.delete(k);
		}
		for (const [token, del] of delegations) if (!ownerStands(del)) delegations.delete(token);
		const pruned = d.store.pruneHistory(t, XS_LIMITS.historyMax, XS_LIMITS.historyMs);
		if (any) save(true);
		else if (pruned || st.tombstones.length !== tombs) save(false);
	}

	function start(): void {
		const t = now();
		// registrations the file remembers wait for their session to reconnect (counted from now: the daemon is ready)
		for (const [address] of Object.entries(st.registrations)) {
			const f = st.foreground[address];
			if (f?.inbox === false) {
				delete st.registrations[address];
				continue;
			}
			graced.set(address, {
				address,
				name: f?.name ?? "unnamed",
				cwd: f?.cwd ?? "",
				inbound: f?.inbound ?? "hold",
				until: t + graceMs,
			});
		}
		// what waited for a background session that is not running goes to its mailbox; for a removed one, it fails
		const ids = new Set<string>();
		for (const m of st.messages)
			if ((m.state === "queued" || m.state === "held") && !m.to.address.startsWith("roost:f")) ids.add(m.to.address);
		for (const address of ids) {
			const id = address.slice("roost:".length);
			if (!d.known(id)) failAll(address, "its record was removed");
			else if (!d.live(id)) closeToMailbox(address);
		}
		// held messages of a foreground session nobody registered: it is gone
		for (const m of st.messages)
			if (
				(m.state === "queued" || m.state === "held") &&
				m.to.address.startsWith("roost:f") &&
				!graced.has(m.to.address)
			) {
				graced.set(m.to.address, {
					address: m.to.address,
					name: m.to.name,
					cwd: "",
					inbound: "hold",
					until: t + graceMs,
				});
			}
		save(false);
		const unsub = d.sink.on((e) => {
			if (e.kind === "state") onState(e.row);
		});
		const every = d.tickMs ?? 5000;
		const arm = () => {
			if (stopped) return;
			tick = d.clock.timer(() => {
				try {
					sweep();
				} catch (err) {
					d.log("error", "xsession sweep failed", { error: String(err) });
				}
				arm();
			}, every);
		};
		arm();
		stopFns.push(unsub);
	}

	const stopFns: (() => void)[] = [];
	function stop(): void {
		stopped = true;
		tick?.clear();
		for (const f of stopFns) f();
		watches.stop();
		d.store.flush();
	}

	return {
		start,
		stop,
		verify,
		register,
		join,
		update,
		list,
		send,
		ack,
		inbox,
		release,
		delegate,
		child,
		closed,
		foregroundOn: (wire) => regByWire.get(wire)?.address,
		unreadOf: (id) => unread(jobAddress(id)),
		removed,
		sweep,
		joined: (id) => joinedJobs.has(id),
		watches,
	};
}
