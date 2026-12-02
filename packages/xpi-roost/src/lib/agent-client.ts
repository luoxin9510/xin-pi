/**
 * The session side of the protocol (docs/protocol.md): a job's identity from its
 * environment, and reports (a full snapshot each time, coalesced, resent after a daemon
 * restart), with replies delivered on the reporting connection and acked by seq. The xpi
 * worker is built on it.
 */
import { DaemonClient, DaemonError } from "./client.ts";
import { readJobEnv } from "./identity.ts";
import {
	type ArgsOf,
	type Event,
	foregroundAddress,
	type HelloArgs,
	type HelloResult,
	type Op,
	type OpArgs,
	type OpResults,
	type ResultOf,
	type WorkerReport,
} from "./protocol.ts";
import { sameUsage } from "./usage.ts";
import { SUMMARY_INTERVAL_MS, sameContext, stateChanged } from "./worker-state.ts";

/** A delivered reply. */
export type DeliverItem = Pick<Extract<Event, { event: "deliver" }>, "seq" | "text" | "mode">;

export interface JobIdentity {
	id: string;
	token: string;
	socket: string;
}

const SAVED = Symbol.for("xpi-roost.jobIdentity");

/**
 * Set in a worker's environment by the PTY host. The token is removed from the
 * environment once read (M9), so a /reload finds the identity kept in this process.
 */
export function jobIdentity(env: NodeJS.ProcessEnv = process.env): JobIdentity | undefined {
	const id = readJobEnv(env, "id");
	const token = readJobEnv(env, "token");
	const socket = readJobEnv(env, "socket");
	const g = globalThis as { [SAVED]?: JobIdentity };
	if (id && token && socket) {
		if (env === process.env) g[SAVED] = { id, token, socket };
		return { id, token, socket };
	}
	return env === process.env && g[SAVED]?.id === id ? g[SAVED] : undefined;
}

const REQUEST_TIMEOUT_MS = 4000;
const FINAL_FLUSH_MS = 500;

/** xsession: the `xs-*` events (daemon to session). */
export type XsEvent = Extract<Event, { event: "xs-deliver" | "xs-held" | "xs-note" }>;
const isXsEvent = (e: Event): e is XsEvent =>
	e.event === "xs-deliver" || e.event === "xs-held" || e.event === "xs-note";

/** xsession: how a worker takes part in messaging: what it joins with (asked again after every reconnect) and where events go. */
export interface ReporterXs {
	join(): OpArgs["xs-join"];
	onEvent(e: XsEvent): void;
	/** The daemon does not know `xs-join` (an older one): `unknown op`. */
	onUnsupported?(message: string): void;
}

/**
 * Sends the latest report, one request at a time, reconnecting after daemon
 * restarts; never throws. State changes go out at once, row text at most
 * every SUMMARY_INTERVAL_MS.
 */
export class Reporter {
	private client: DaemonClient | undefined;
	private latest: WorkerReport | undefined;
	private sent: WorkerReport | undefined;
	private sentAt = 0;
	private urgentPending = false;
	private timer: NodeJS.Timeout | undefined;
	private dueAt = Number.POSITIVE_INFINITY;
	private inflight: Promise<void> | undefined;
	private retryMs = 500;
	/** M22: after a failed request nothing goes out before this (not even a state change). */
	private backoffUntil = 0;
	private closed = false;
	private job: JobIdentity;
	private onDeliver: (item: DeliverItem) => void;

	/** Row text and context use alone go out at most this often (tests shorten it). */
	private intervalMs: number;

	/** M31: said on every new connection before the first report. */
	private hello: HelloArgs | undefined;
	/** M31: what the daemon answered (undefined: no answer yet, or a daemon from before M31). */
	daemonHello: HelloResult | undefined;
	/** xsession: joined on the current connection (`xs-join` follows the first report of each connection). */
	private xs: ReporterXs | undefined;
	private joinPending = false;

	constructor(
		job: JobIdentity,
		onDeliver: (item: DeliverItem) => void = () => {},
		intervalMs = SUMMARY_INTERVAL_MS,
		hello?: HelloArgs,
		xs?: ReporterXs,
	) {
		this.job = job;
		this.onDeliver = onDeliver;
		this.intervalMs = intervalMs;
		this.hello = hello;
		this.xs = xs;
	}

	/**
	 * xsession: a request on the reporting connection (the tools' `xs-list`, `xs-send`, ...). Rejects with a DaemonError
	 * when there is no connection yet; it never starts one (a worker's connection is the reports').
	 */
	xsRequest<O extends Op>(op: O, args: ArgsOf<O>): Promise<ResultOf<O>> {
		const c = this.client;
		if (!c || c.isClosed) return Promise.reject(new DaemonError("not connected to the background service", "closed"));
		return c.request(op, args);
	}

	/** xsession: whether `xs-join` went through on the current connection. */
	get joined(): boolean {
		return this.client !== undefined && !this.joinPending;
	}

	/** `urgent`: send now even when only the row text changed (a model summary). */
	update(report: WorkerReport, urgent = false): void {
		this.latest = report;
		if (urgent) this.urgentPending = true;
		this.schedule();
	}

	/** Send what is pending (bounded wait), then disconnect. */
	async close(): Promise<void> {
		if (this.closed) return;
		clearTimeout(this.timer);
		this.timer = undefined;
		if (this.latest && this.latest !== this.sent) {
			await Promise.race([this.drain(), new Promise((r) => setTimeout(r, FINAL_FLUSH_MS))]);
		}
		this.closed = true;
		clearTimeout(this.timer);
		this.client?.close();
		this.client = undefined;
	}

	private async drain(): Promise<void> {
		while (!this.closed && this.latest && this.latest !== this.sent) {
			await (this.inflight ?? this.send());
			if (this.latest !== this.sent) await new Promise((r) => setTimeout(r, 50));
		}
	}

	private schedule(): void {
		if (this.closed || this.inflight || !this.latest || this.latest === this.sent) return;
		const urgent = this.urgentPending || stateChanged(this.sent, this.latest);
		if (
			!urgent &&
			this.latest.summary === this.sent?.summary &&
			sameContext(this.latest.context, this.sent?.context) &&
			sameUsage(this.latest.usage, this.sent?.usage)
		)
			return;
		const due = Math.max(
			urgent ? Date.now() : Math.max(Date.now(), this.sentAt + this.intervalMs),
			this.backoffUntil,
		);
		if (this.timer && due >= this.dueAt) return;
		clearTimeout(this.timer);
		this.dueAt = due;
		this.timer = setTimeout(() => void this.send(), due - Date.now());
		this.timer.unref?.();
	}

	private send(): Promise<void> {
		clearTimeout(this.timer);
		this.timer = undefined;
		this.dueAt = Number.POSITIVE_INFINITY;
		const report = this.latest;
		if (!report || this.closed) return Promise.resolve();
		this.urgentPending = false;
		this.inflight = this.request(report).finally(() => {
			this.inflight = undefined;
		});
		return this.inflight.then(() => this.schedule());
	}

	/** Tell the daemon a reply reached the session; best effort, a lost ack means a resend that is deduplicated. */
	ack(seq: number): void {
		this.client?.request("ack", { id: this.job.id, token: this.job.token, seq }).catch(() => {});
	}

	private async request(report: WorkerReport): Promise<void> {
		try {
			if (!this.client) {
				const fresh = await DaemonClient.connect(this.job.socket);
				// Replies come back on the connection this worker reports on.
				fresh.onEvent((e) => {
					if (e.event === "deliver" && e.id === this.job.id) this.onDeliver(e);
					else if (isXsEvent(e)) this.xs?.onEvent(e);
				});
				// A daemon restart drops the connection: report again at once so replies
				// can reach an idle worker that has nothing new to say.
				fresh.onClose(() => {
					if (this.client !== fresh) return;
					this.client = undefined;
					this.sent = undefined;
					this.schedule();
				});
				this.client = fresh;
				this.joinPending = this.xs !== undefined;
				// M31: a daemon from before the protocol does not know hello: it reports all the same
				if (this.hello) {
					this.daemonHello = await Promise.race([
						fresh.request("hello", this.hello),
						new Promise<undefined>((r) => setTimeout(() => r(undefined), REQUEST_TIMEOUT_MS).unref?.()),
					]).catch(() => undefined);
				}
			}
			const client = this.client;
			await Promise.race([
				client.request("report", { id: this.job.id, token: this.job.token, report }),
				new Promise((_, reject) =>
					setTimeout(() => reject(new Error("report timed out")), REQUEST_TIMEOUT_MS).unref?.(),
				),
			]);
			this.sent = report;
			this.sentAt = Date.now();
			this.retryMs = 500;
			this.backoffUntil = 0;
			// xsession: the connection proved its job with the report; now it joins (never fails the report)
			if (this.xs && this.joinPending) {
				this.joinPending = false;
				await client.request("xs-join", this.xs.join()).catch((err: unknown) => {
					const e = err as DaemonError;
					if (e.fromDaemon && /unknown op/.test(e.message)) this.xs?.onUnsupported?.(e.message);
					else this.joinPending = true;
				});
			}
		} catch {
			const dead = this.client;
			this.client = undefined;
			dead?.close();
			if (this.closed) return;
			// The daemon may be restarting: try again with the newest report later.
			clearTimeout(this.timer);
			this.dueAt = Date.now() + this.retryMs;
			this.backoffUntil = this.dueAt;
			this.timer = setTimeout(() => void this.send(), this.retryMs);
			this.timer.unref?.();
			this.retryMs = Math.min(this.retryMs * 2, 5000);
		}
	}
}

// ---- xsession: a foreground session's connection ---------------------------------------------------------

/** Where a process keeps the registration secrets it was given, by address: it survives `/reload` (same process). */
const SECRETS = Symbol.for("xpi.xsession.secret");

function secretsSlot(): Map<string, string> {
	const g = globalThis as { [SECRETS]?: Map<string, string> };
	const slot = g[SECRETS] ?? new Map<string, string>();
	g[SECRETS] = slot;
	return slot;
}

export interface XsessionClientOptions {
	/** A connection to the daemon, starting it when none answers (the caller knows how: `connectRoost()`). */
	connect(): Promise<DaemonClient>;
	/** What to register with now: asked again at every (re)registration, so a rename or a new setting is carried. */
	registration(): Omit<OpArgs["xs-register"], "address" | "secret">;
	onEvent(e: XsEvent): void;
	/** After every successful registration, the first and each after a reconnect. */
	onRegistered?(r: OpResults["xs-register"]): void;
	/** The connection dropped (a reconnect follows). */
	onDisconnected?(): void;
	/** The daemon does not know `xs-register` (an older one); the client stops. */
	onUnsupported?(message: string): void;
	/** The reconnect backoff in ms (default 500 doubling to 8000), and the jitter's source (default Math.random). */
	backoff?: { minMs?: number; maxMs?: number };
	random?: () => number;
}

/**
 * A foreground xpi's part of the protocol: connects (starting the daemon when asked to), registers with `xs-register`,
 * keeps the registration secret of its address in the process, and after the connection drops (a daemon restart)
 * connects again with an exponential backoff, 0.5 s doubling to 8 s with jitter, and claims the same address with the
 * secret. Events reach `onEvent`; requests go on the same connection. It never throws from the background.
 */
export class XsessionClient {
	private o: XsessionClientOptions;
	private conn: DaemonClient | undefined;
	private closed = false;
	private retryTimer: NodeJS.Timeout | undefined;
	private retryMs: number;
	private lastAddress: string | undefined;
	/** The result of the last registration. */
	registered: OpResults["xs-register"] | undefined;

	constructor(o: XsessionClientOptions) {
		this.o = o;
		this.retryMs = o.backoff?.minMs ?? 500;
	}

	/** The address of this session now (after the first registration). */
	get address(): string | undefined {
		return this.registered?.address ?? this.lastAddress;
	}

	get connected(): boolean {
		return this.conn !== undefined && !this.conn.isClosed && this.registered !== undefined;
	}

	/** Connects and registers; rejects with the reason when it cannot (the caller reports it, and the session works as before). */
	async start(): Promise<OpResults["xs-register"]> {
		this.closed = false;
		// a backoff timer pending from a dropped connection must not reconnect again behind this attempt
		clearTimeout(this.retryTimer);
		this.retryTimer = undefined;
		return this.attempt();
	}

	private async attempt(): Promise<OpResults["xs-register"]> {
		const conn = await this.o.connect();
		try {
			conn.onEvent((e) => {
				if (isXsEvent(e)) this.o.onEvent(e);
			});
			const reg = this.o.registration();
			const address = reg.session ? foregroundAddress(reg.session) : this.lastAddress;
			const secret = address ? secretsSlot().get(address) : undefined;
			const r = await conn.request("xs-register", {
				...reg,
				...(address ? { address } : {}),
				...(secret ? { secret } : {}),
			});
			if (this.closed) {
				conn.close();
				throw new DaemonError("closed", "closed");
			}
			this.conn?.close();
			this.conn = conn;
			this.registered = r;
			this.lastAddress = r.address;
			if (r.secret) secretsSlot().set(r.address, r.secret);
			this.retryMs = this.o.backoff?.minMs ?? 500;
			conn.onClose(() => this.dropped(conn));
			this.o.onRegistered?.(r);
			return r;
		} catch (err) {
			conn.close();
			const e = err as DaemonError;
			if (e.fromDaemon && /unknown op/.test(e.message)) this.o.onUnsupported?.(e.message);
			throw err;
		}
	}

	private dropped(conn: DaemonClient): void {
		if (this.closed || this.conn !== conn) return;
		this.conn = undefined;
		this.registered = undefined;
		this.o.onDisconnected?.();
		this.scheduleRetry();
	}

	private scheduleRetry(): void {
		if (this.closed) return;
		const jitter = 0.75 + (this.o.random ?? Math.random)() * 0.5;
		const wait = Math.round(this.retryMs * jitter);
		this.retryMs = Math.min(this.retryMs * 2, this.o.backoff?.maxMs ?? 8000);
		this.retryTimer = setTimeout(() => {
			this.attempt().catch((err: unknown) => {
				const e = err as DaemonError;
				if (e.fromDaemon && /unknown op/.test(e.message)) return;
				this.scheduleRetry();
			});
		}, wait);
		this.retryTimer.unref?.();
	}

	/** Registers again on the connection (a new session file after `/resume`, `/new` or a fork, or a changed name): the address may change. */
	async register(): Promise<OpResults["xs-register"]> {
		const c = this.conn;
		if (!c || c.isClosed) return this.attempt();
		const reg = this.o.registration();
		const address = reg.session ? foregroundAddress(reg.session) : (this.registered?.address ?? this.lastAddress);
		const secret = address ? secretsSlot().get(address) : undefined;
		let r: OpResults["xs-register"];
		try {
			r = await c.request("xs-register", {
				...reg,
				...(address ? { address } : {}),
				...(secret ? { secret } : {}),
			});
		} catch (err) {
			// the daemon refused the new address: the session is no longer registered under the old one either (its file is
			// not the one this session has open), so `connected` is false and the caller registers again from scratch
			this.registered = undefined;
			throw err;
		}
		this.registered = r;
		this.lastAddress = r.address;
		if (r.secret) secretsSlot().set(r.address, r.secret);
		this.o.onRegistered?.(r);
		return r;
	}

	/** A request on the connection. */
	request<O extends Op>(op: O, args: ArgsOf<O>): Promise<ResultOf<O>> {
		const c = this.conn;
		if (!c || c.isClosed) return Promise.reject(new DaemonError("not connected to the background service", "closed"));
		return c.request(op, args);
	}

	/** Leaves: the connection closes (the daemon sees the session exit). The secret stays with the process. */
	close(): void {
		this.closed = true;
		clearTimeout(this.retryTimer);
		this.conn?.close();
		this.conn = undefined;
		this.registered = undefined;
	}
}
