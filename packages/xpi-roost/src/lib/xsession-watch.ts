// xsession decision 10: idle notices. `SendMessage` with `notify_when_idle` subscribes the sender to a target: ONE notice
// when the target next goes from busy to idle, or ends, or after 12 hours (`idle-expired`). A subscription that comes with
// a message is armed when that message is delivered (so the stale idle report before the turn it starts cannot fire it);
// a bare one is armed at once. At most 20 per subscriber. The watches read what happens from the daemon's event sink.
import { randomUUID } from "node:crypto";
import type { Clock } from "./clock.ts";
import { type AgentStatus, type JobRow, XS_LIMITS } from "./protocol.ts";
import type { SeenState, Sink } from "./sink.ts";
import type { Peer, WatchRec, XsStore } from "./xsession-store.ts";

/** What a background job's row means to a watcher (the engine knows how to read a row). */
export interface RowInfo {
	address: string;
	name: string;
	status: AgentStatus;
	/** The status of the row before this one, when it was seen. */
	prev: AgentStatus | undefined;
	/** The session has ended for good (failed, stopped or finished, not reaped, no restart coming). */
	ended: boolean;
	/** The session's own words (its question or summary), untrusted. */
	text: string | null;
}

export interface WatchNote {
	kind: "idle" | "ended" | "idle-expired";
	/** The watched session's address. */
	about: string;
	peer: Peer;
	text?: string;
}

export interface WatchDeps {
	store: XsStore;
	clock: Clock;
	sink: Sink;
	rowInfo(row: JobRow, prev: SeenState | undefined): RowInfo | undefined;
	/** Give the subscriber its notice (the engine stores and pushes it). */
	note(owner: string, n: WatchNote): void;
}

export interface Watches {
	/** Subscribe `owner` to `target`; armed at once unless `armedBy` (a message id) is given. */
	subscribe(owner: string, target: Peer, armedBy?: string): WatchRec;
	count(owner: string): number;
	/** The message that came with subscriptions was delivered: they are armed. */
	arm(messageId: string): void;
	/** The message that came with subscriptions did not get delivered (denied, expired, failed): they lapse silently. */
	lapse(messageId: string): void;
	/** A subscriber is gone: its subscriptions go. */
	dropOwner(owner: string): void;
	/** Fire the 12-hour expiries that are due. */
	expire(): void;
	stop(): void;
}

export function createWatches(d: WatchDeps): Watches {
	const list = () => d.store.state.watches;

	const fire = (target: string, kind: "idle" | "ended", peer: Peer, text: string | null) => {
		const due = list().filter((w) => w.target.address === target && (kind === "ended" || w.armed));
		if (due.length === 0) return;
		d.store.state.watches = list().filter((w) => !due.includes(w));
		for (const w of due)
			d.note(w.owner, {
				kind,
				about: target,
				peer: { address: peer.address, name: peer.name },
				...(text ? { text } : {}),
			});
		d.store.save(true);
	};

	const off = d.sink.on((e) => {
		if (e.kind === "state") {
			if (e.row.restarting) return;
			const info = d.rowInfo(e.row, e.prev);
			if (!info) return;
			if (info.ended) fire(info.address, "ended", info, info.text);
			else if (info.status === "idle" && info.prev === "busy") fire(info.address, "idle", info, info.text);
		} else if (e.kind === "status") {
			const w = list().find((x) => x.target.address === e.address);
			if (w && e.status === "idle" && e.prev === "busy") fire(e.address, "idle", w.target, null);
		} else if (e.kind === "removed") {
			fire(`roost:${e.id}`, "ended", { address: `roost:${e.id}`, name: e.name }, null);
		} else if (e.kind === "gone") {
			const w = list().find((x) => x.target.address === e.address);
			if (w) fire(e.address, "ended", w.target, null);
		}
	});

	return {
		subscribe(owner, target, armedBy) {
			const now = d.clock.now();
			const w: WatchRec = {
				id: `w-${randomUUID()}`,
				owner,
				target,
				createdAt: now,
				expiresAt: now + XS_LIMITS.watchMs,
				armed: armedBy === undefined,
				...(armedBy !== undefined ? { armedBy } : {}),
			};
			list().push(w);
			d.store.save(true);
			return w;
		},
		count: (owner) => list().filter((w) => w.owner === owner).length,
		arm(messageId) {
			let any = false;
			for (const w of list())
				if (w.armedBy === messageId && !w.armed) {
					w.armed = true;
					any = true;
				}
			if (any) d.store.save(false);
		},
		lapse(messageId) {
			const n = list().length;
			d.store.state.watches = list().filter((w) => w.armedBy !== messageId || w.armed);
			if (d.store.state.watches.length !== n) d.store.save(true);
		},
		dropOwner(owner) {
			const n = list().length;
			d.store.state.watches = list().filter((w) => w.owner !== owner);
			if (d.store.state.watches.length !== n) d.store.save(true);
		},
		expire() {
			const now = d.clock.now();
			const due = list().filter((w) => w.expiresAt <= now);
			if (due.length === 0) return;
			d.store.state.watches = list().filter((w) => !due.includes(w));
			for (const w of due) d.note(w.owner, { kind: "idle-expired", about: w.target.address, peer: w.target });
			d.store.save(true);
		},
		stop: off,
	};
}
