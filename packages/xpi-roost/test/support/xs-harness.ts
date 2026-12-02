// The xsession engine with fake jobs, fake connections and a manual clock: no sockets, no processes.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { XsessionConfig } from "../../src/lib/config.ts";
import type { RoostEvent } from "../../src/lib/events.ts";
import { TEST_DIR_PREFIX } from "../../src/lib/orphans.ts";
import type { Event, InboundMode, JobRow, OpArgs } from "../../src/lib/protocol.ts";
import { createSink, type SinkEvent } from "../../src/lib/sink.ts";
import { createXsession, type Who, type Wire, type Xsession } from "../../src/lib/xsession.ts";
import { openXsStore, type XsStore } from "../../src/lib/xsession-store.ts";
import { manualClock } from "./clock.ts";

export function jobRow(id: string, over: Partial<JobRow> = {}): JobRow {
	return {
		id,
		cwd: `/work/${id}`,
		kind: "pi",
		startedAt: 1,
		state: "done",
		pid: 100,
		status: "idle",
		waitingFor: null,
		sessionFile: `/work/${id}/s.jsonl`,
		name: `job ${id}`,
		endedAt: null,
		summary: null,
		question: null,
		choices: [],
		model: null,
		thinking: null,
		context: null,
		error: null,
		stateSince: 1,
		reaped: false,
		pinned: false,
		order: null,
		orderKey: null,
		...over,
	};
}

export interface FakeWire {
	wire: Wire;
	events: Event[];
	/** Events of one kind. */
	of<K extends Event["event"]>(kind: K): Extract<Event, { event: K }>[];
	dead: boolean;
	kill(): void;
}

export function fakeWire(): FakeWire {
	const f: FakeWire = {
		events: [],
		dead: false,
		of: (kind) => f.events.filter((e) => e.event === kind) as never,
		kill() {
			f.dead = true;
		},
		wire: {
			send: (e) => {
				if (!f.dead) f.events.push(e);
			},
			alive: () => !f.dead,
			close: () => {
				f.dead = true;
			},
		},
	};
	return f;
}

export interface Harness {
	dir: string;
	path: string;
	clock: ReturnType<typeof manualClock>["clock"];
	advance: (ms: number) => void;
	xs: Xsession;
	store: XsStore;
	settings: XsessionConfig;
	jobs: Map<string, JobRow>;
	live: Set<string>;
	known: Set<string>;
	pids: Map<number, string>;
	locks: Map<string, number>;
	/** Addresses the engine said a row may have changed for (the hub's unread count). */
	touched: string[];
	records: Omit<RoostEvent, "seq" | "at">[];
	sinkEvents: SinkEvent[];
	sink: ReturnType<typeof createSink>;
	logs: string[];
	/** A background job; `live` runs it. */
	addJob(id: string, name: string, o?: { live?: boolean; row?: Partial<JobRow> }): void;
	/** Joins a live background job; returns its wire. */
	joinJob(id: string, inbound?: InboundMode): FakeWire & { who: Who };
	/** Registers a foreground session with a write lock held by a (fake) live process. */
	fg(
		name: string,
		o?: {
			inbound?: InboundMode;
			inbox?: boolean;
			session?: string | null;
			secret?: string;
			address?: string;
			pid?: number;
			verified?: boolean;
		},
	): FgSession;
	/** Registers with the identity already checked (verification has its own tests: it is asynchronous); a session file counts as verified. */
	reg(wire: Wire, a: OpArgs["xs-register"]): ReturnType<Xsession["register"]>;
	/** The daemon restarts: the engine is stopped and built again on the same file; connections are gone. */
	restart(opts?: { keepClock?: boolean }): void;
	/** Moves the clock and runs the sweep. */
	tick(ms: number): void;
	cleanup(): void;
}

export interface FgSession extends FakeWire {
	who: Who;
	address: string;
	name: string;
	secret: string | undefined;
	register: OpArgs["xs-register"];
}

let pidCounter = 5000;

export function harness(over: { graceMs?: number } = {}): Harness {
	const dir = mkdtempSync(join(tmpdir(), `${TEST_DIR_PREFIX}xs-`));
	const path = join(dir, "xsession.json");
	const mc = manualClock(1_700_000_000_000);
	const sink = createSink();
	const jobs = new Map<string, JobRow>();
	const live = new Set<string>();
	const known = new Set<string>();
	const pids = new Map<number, string>();
	const locks = new Map<string, number>();
	const records: Omit<RoostEvent, "seq" | "at">[] = [];
	const sinkEvents: SinkEvent[] = [];
	const logs: string[] = [];
	const settings: XsessionConfig = { inbound: "accept", holdHours: 24, mailboxDays: 7 };
	sink.on((e) => sinkEvents.push(e));

	const build = (): { xs: Xsession; store: XsStore } => {
		const store = openXsStore({ path, clock: mc.clock, log: (_l, m) => logs.push(m) });
		const xs = createXsession({
			clock: mc.clock,
			store,
			sink,
			settings: () => settings,
			jobs: () => [...jobs.values()],
			job: (id) => jobs.get(id),
			known: (id) => known.has(id),
			live: (id) => live.has(id),
			proc: {
				alive: (pid) => pids.has(pid),
				start: (pid) => pids.get(pid),
				writerLock: (file) => {
					const pid = locks.get(file);
					return pid !== undefined && pids.has(pid) ? { pid } : undefined;
				},
			},
			touch: (a) => h.touched.push(a),
			record: (e) => records.push(e),
			log: (_l, m) => logs.push(m),
			graceMs: over.graceMs,
		});
		xs.start();
		return { xs, store };
	};
	let { xs, store } = build();

	const h: Harness = {
		dir,
		path,
		clock: mc.clock,
		advance: mc.advance,
		get xs() {
			return xs;
		},
		get store() {
			return store;
		},
		settings,
		jobs,
		live,
		known,
		pids,
		locks,
		records,
		touched: [],
		sinkEvents,
		sink,
		logs,
		addJob(id, name, o = {}) {
			jobs.set(
				id,
				jobRow(id, {
					name,
					...(o.live === false ? { status: null, pid: null, state: "done", endedAt: mc.clock.now() } : {}),
					...o.row,
				}),
			);
			known.add(id);
			if (o.live !== false) live.add(id);
		},
		joinJob(id, inbound = "accept") {
			const w = fakeWire();
			const who: Who = { kind: "background", id, wire: w.wire };
			xs.join(id, w.wire, { inbound, inbox: true });
			return Object.assign(w, { who });
		},
		fg(name, o = {}) {
			const w = fakeWire();
			const pid = o.pid ?? ++pidCounter;
			pids.set(pid, `start-${pid}`);
			const session = o.session === null ? undefined : (o.session ?? `/sessions/${name}-${pid}.jsonl`);
			if (session && o.verified !== false) locks.set(session, pid);
			const register: OpArgs["xs-register"] = {
				...(session ? { session } : {}),
				pid,
				...(!session ? { start: `start-${pid}` } : {}),
				name,
				cwd: `/work/${name}`,
				inbound: o.inbound ?? "accept",
				inbox: o.inbox ?? true,
				...(o.address ? { address: o.address } : {}),
				...(o.secret ? { secret: o.secret } : {}),
			};
			const r = xs.register(w.wire, register, session !== undefined && o.verified !== false);
			return Object.assign(w, {
				who: { kind: "foreground", address: r.address, wire: w.wire } as Who,
				address: r.address,
				name: r.name,
				secret: r.secret,
				register,
			});
		},
		reg: (wire, a) => xs.register(wire, a, a.session !== undefined),
		restart(o = {}) {
			xs.stop();
			void o;
			({ xs, store } = build());
		},
		tick(ms) {
			mc.advance(ms);
			xs.sweep();
		},
		cleanup() {
			xs.stop();
			rmSync(dir, { recursive: true, force: true });
		},
	};
	return h;
}

/** The common arguments of a send. */
export const send = (to: string, message: string, extra: Partial<OpArgs["xs-send"]> = {}): OpArgs["xs-send"] => ({
	to,
	message,
	hops: 1,
	...extra,
});
