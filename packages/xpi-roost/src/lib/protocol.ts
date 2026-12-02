import { createHash } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import type { ContextInfo, InboundMode, JobRow, NoteKind, OpArgs, OpResults, ReplyMode } from "./protocol-schema.ts";

// The ops' arguments and results, and the types of their parts, are schemas
// (protocol-schema.ts); the types are derived from them and re-exported here.
export type {
	AgentRow,
	AgentStatus,
	ContextInfo,
	DaemonStatus,
	DispatchArgs,
	DispatchOrigin,
	HelloArgs,
	HelloResult,
	InboundMode,
	JobRow,
	JobStateName,
	JobStatus,
	LiveStatus,
	MsgRow,
	MsgState,
	NoteKind,
	OpArgs,
	OpResults,
	ReplyMode,
	ScheduleRow,
	SendResult,
	WaitingFor,
	WakeInfo,
	WorkerReport,
} from "./protocol-schema.ts";
export { ArgSchemas, OPS, ResultSchemas } from "./protocol-schema.ts";

/** M31: the protocol version this daemon and these clients speak (docs/protocol.md). */
export const PROTOCOL_VERSION = 1;

/**
 * M31: what an agent can do, said in its hello. Unknown ones are ignored; the list only
 * grows with a protocol version.
 */
export const AGENT_CAPABILITIES = [
	"report",
	"replies",
	"steer",
	"usage",
	"context",
	"model-switch",
	"transcript",
	"xsession",
] as const;
export type AgentCapability = (typeof AGENT_CAPABILITIES)[number];

/** M31: what the daemon offers agents beyond report, ack and hello (its hello answers with it). */
export const DAEMON_CAPABILITIES = ["replies", "steer", "events", "xsession"] as const;
export type DaemonCapability = (typeof DAEMON_CAPABILITIES)[number];

export type Op = keyof OpArgs;

export type RequestOf<O extends Op> = { id: number; op: O; args?: OpArgs[O] };
export type Request = { [O in Op]: RequestOf<O> }[Op];
export type ArgsOf<O extends Op> = OpArgs[O];
export type ResultOf<O extends Op> = OpResults[O];

export type OkResponse<O extends Op = Op> = { id: number; ok: true; result: OpResults[O] };
export type ErrResponse = { id: number; ok: false; error: string; code?: string };
export type Response<O extends Op = Op> = OkResponse<O> | ErrResponse;

export type Event =
	| { event: "job"; job: JobRow }
	| { event: "removed"; id: string }
	/** Daemon → worker, on the connection the worker reports on: a user's reply. */
	| {
			event: "deliver";
			id: string;
			seq: number;
			text: string;
			/** M28: how a user reply joins a running turn. */
			mode?: ReplyMode;
	  }
	/** xsession, daemon to session: a message for the session's context (`seq` is per receiver, `xs-deliver` only). */
	| {
			event: "xs-deliver";
			to: string;
			id: string;
			seq: number;
			from: { address: string; name: string };
			hops: number;
			text: string;
	  }
	/** xsession: held messages wait for the owner (`count` of them; the newest one's preview). */
	| {
			event: "xs-held";
			to: string;
			count: number;
			from: { address: string; name: string };
			preview: string;
			/** The sender's identity was not verified by the daemon. */
			unverified?: boolean;
	  }
	/** xsession: a receipt or an idle notice; acked by its id (`xs-ack`). `text` is untrusted, at most 500 characters. */
	| {
			event: "xs-note";
			to: string;
			id: string;
			kind: NoteKind;
			about: string;
			peer: { address: string; name: string };
			state?: string;
			text?: string;
	  };

/** A ContextInfo from untrusted JSON (a report, state.json), or null. */
export function contextFrom(v: unknown): ContextInfo | null {
	if (!v || typeof v !== "object") return null;
	const o = v as Record<string, unknown>;
	const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) && x >= 0 ? x : null);
	const raw = num(o.window);
	const window = raw === null ? 0 : Math.round(raw);
	if (window <= 0) return null;
	const tokens = num(o.tokens);
	const percent = num(o.percent);
	return {
		tokens: tokens === null ? null : Math.round(tokens),
		window,
		percent: percent === null ? null : Math.min(percent, 999),
	};
}

/** M49: a line longer than this (in characters) is not a message of this protocol: the reader gives the stream up. */
export const LINE_MAX = 64 * 1024 * 1024;

export class LineTooLong extends Error {
	constructor(max: number) {
		super(`a line longer than ${max} characters`);
		this.name = "LineTooLong";
	}
}

/**
 * Splits a stream into lines. Only what just arrived is scanned for newlines (a long
 * line in progress is not read again on every chunk). A line past `max` throws
 * LineTooLong once; after that the reader takes nothing more.
 */
export class LineReader {
	private decoder = new StringDecoder("utf8");
	private partial = "";
	private dead = false;
	private readonly max: number;

	constructor(max = LINE_MAX) {
		this.max = max;
	}

	push(chunk: Buffer | string): string[] {
		if (this.dead) return [];
		const text = typeof chunk === "string" ? chunk : this.decoder.write(chunk);
		const lines: string[] = [];
		let start = 0;
		for (;;) {
			const nl = text.indexOf("\n", start);
			if (nl < 0) break;
			const line = this.partial + text.slice(start, nl);
			this.partial = "";
			start = nl + 1;
			if (line.length > this.max) return this.giveUp();
			lines.push(line);
		}
		this.partial += text.slice(start);
		if (this.partial.length > this.max) return this.giveUp();
		return lines;
	}

	private giveUp(): never {
		this.dead = true;
		this.partial = "";
		throw new LineTooLong(this.max);
	}
}

export function encodeLine(value: unknown): string {
	return `${JSON.stringify(value)}\n`;
}

// ---- xsession: the facts both sides of the wire share (spec .scratch/xpi-xsession/01-xsession.md) ----------------

export const XS_LIMITS = {
	messageMax: 16_000,
	summaryMax: 200,
	nameMax: 80,
	duplicateMs: 60_000,
	ratePerMinute: 30,
	rateWindowMs: 60_000,
	/** Queued messages waiting for one receiver. */
	waitingMax: 20,
	heldMax: 20,
	mailboxMax: 20,
	/** hops 1 to 8 are delivered, the 9th is dropped. */
	hopsMax: 8,
	watchesMax: 20,
	watchMs: 12 * 60 * 60 * 1000,
	/** A queued message a live receiver never takes. */
	queuedMs: 24 * 60 * 60 * 1000,
	tombstoneMs: 60 * 60 * 1000,
	/** Ended and reaped sessions are listed this long. */
	listedMs: 48 * 60 * 60 * 1000,
	/** A foreground session that does not return within this long after the daemon is ready counts as exited. */
	graceMs: 120_000,
	historyMax: 50,
	historyMs: 24 * 60 * 60 * 1000,
	page: 50,
	noteTextMax: 500,
	previewMax: 200,
	summaryLineMax: 120,
	/** Notes waiting for one address (a session that never starts again must not pile them up for ever). */
	notesMax: 200,
	/** Delegation tokens one registration may hold at a time. */
	delegationsMax: 64,
} as const;

// ---- names, addresses, refs ----------------------------------------------------------------------

/** A name as a label: letters, digits, space and `_.:@/#()+-`; any run of other characters (a run of spaces too) is one space; at most 80; empty is `unnamed`. */
export function sanitizeName(raw: string): string {
	const s = raw
		.replace(/[^\p{L}\p{N}_.:@/#()+-]+/gu, " ")
		.trim()
		.slice(0, XS_LIMITS.nameMax)
		.trim();
	return s || "unnamed";
}

export const ADDRESS_RE = /^roost:[0-9a-f]{8}$/;
/** A foreground session's address: `f` and 7 hex. */
export const FOREGROUND_ADDRESS_RE = /^roost:f[0-9a-f]{7}$/;
export const isAddress = (s: string): boolean => ADDRESS_RE.test(s);

/** `roost:<id>` of a background job. */
export const jobAddress = (id: string): string => `roost:${id}`;

/** A foreground session's address from its session file path: `f` and the first 7 hex of the SHA-256 of the path. */
export const foregroundAddress = (sessionFile: string): string =>
	`roost:f${createHash("sha256").update(sessionFile).digest("hex").slice(0, 7)}`;

/** The last 6 characters of the address's id. */
export const refOf = (address: string): string => address.slice(-6);

export type Target = { kind: "address"; address: string } | { kind: "name"; name: string; ref?: string };

/** The forms of `to`: `roost:<8 hex>`, `name [ref]` or `name`; trimmed, matched exactly. */
export function parseTo(to: string): Target {
	const t = to.trim();
	if (isAddress(t)) return { kind: "address", address: t };
	const m = /^(.*\S) \[([0-9a-f]{6})\]$/u.exec(t);
	return m ? { kind: "name", name: m[1]!, ref: m[2]! } : { kind: "name", name: t };
}

/** The first non-empty line of a text, whitespace folded, cut at `max`. */
export function firstLine(text: string, max: number): string {
	// C0, DEL and C1 controls (an ESC or an OSC from a peer must not reach a terminal) become spaces
	const line = (text.split("\n").find((l) => l.replace(/[\x00-\x1f\x7f-\x9f]+/g, " ").trim()) ?? "")
		.replace(/[\x00-\x1f\x7f-\x9f]+/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	return line.length <= max ? line : `${line.slice(0, max - 1)}…`;
}

/** `accept` < `hold` < `refuse`. */
export const INBOUND_ORDER: Record<InboundMode, number> = { accept: 0, hold: 1, refuse: 2 };
/** The stricter of two inbound values. */
export const stricter = (a: InboundMode, b: InboundMode): InboundMode => (INBOUND_ORDER[a] >= INBOUND_ORDER[b] ? a : b);
