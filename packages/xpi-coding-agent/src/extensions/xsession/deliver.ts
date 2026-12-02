/**
 * Push delivery (spec 01-xsession, "Delivery"). The daemon pushes `xs-deliver` in `seq` order; this turns each into one
 * custom message at the end of the conversation: a steer taken between tool calls when the session is busy, a new turn
 * when it is idle. It never hands a message to pi while a dialog is open, a `/bg` hand-off is moving or a compaction is
 * running; it acks when the message is in the conversation (`message_end`); a steer lost to an abort waits for the
 * owner's next prompt and then joins as `nextTurn`. Receipts are `nextTurn` and start nothing; idle notices are pushed.
 */

import type { XsEvent } from "xpi-roost";
import type { ExtensionAPI, ExtensionContext } from "../../core/extensions/types.ts";
import type { SessionEntry } from "../../core/session-manager.ts";
import type { Chain } from "./chain.ts";
import type { Link } from "./link.ts";
import { checkEnvelope, MESSAGE_TYPE, NOTICE_TYPE, noticeLine, wrapMessage, wrapNotice } from "./wrap.ts";

type Deliver = Extract<XsEvent, { event: "xs-deliver" }>;
type Note = Extract<XsEvent, { event: "xs-note" }>;
type Held = Extract<XsEvent, { event: "xs-held" }>;

/** Idle notices wake the sender; the others are receipts that only join the next run. */
const PUSHED: readonly Note["kind"][] = ["idle", "ended"];

type Item = { kind: "msg"; e: Deliver } | { kind: "note"; e: Note };
const idOf = (i: Item): string => i.e.id;

const START_WAIT_MS = 10_000;
const RETRY_MS = 500;

export type Status = "busy" | "idle" | "blocked";

export interface DeliveryDeps {
	pi: ExtensionAPI;
	/** The connection acks go on (undefined while there is none). */
	link(): Link | undefined;
	chain: Chain;
	ctx(): ExtensionContext | undefined;
	/** An interface line (not part of the conversation). */
	say(text: string): void;
	/** A foreground session tells the daemon its state when it changes. */
	onStatus?(status: Status): void;
	now?(): number;
}

export class Delivery {
	private readonly d: DeliveryDeps;
	private queue: Item[] = [];
	/** Handed to pi, not yet in the conversation. */
	private handed = new Map<string, Item>();
	/** Handed as a steer and not taken (an abort): kept until the owner's next prompt. */
	private lost: Item[] = [];
	/** Handed as `nextTurn` (pi keeps them for the next run): never counted as lost. */
	private nextIds = new Set<string>();
	/** Ids already in the conversation (this process, and from the session's entries). */
	private known = new Set<string>();
	private running = false;
	private dialogs = 0;
	private blocked = 0;
	private compacting = false;
	private awaitingStart = 0;
	private timer: NodeJS.Timeout | undefined;
	private status: Status | undefined;
	/** Something arrived since the owner last looked (for `xs-inbox {seen}`). */
	unseen = false;

	constructor(d: DeliveryDeps) {
		this.d = d;
	}

	private now(): number {
		return this.d.now?.() ?? Date.now();
	}

	/** A new session starts (also resume, fork, reload): forget what was in flight, learn what the branch already holds. */
	reset(entries: readonly SessionEntry[]): void {
		clearTimeout(this.timer);
		this.queue = [];
		this.handed.clear();
		this.lost = [];
		this.nextIds.clear();
		this.known.clear();
		this.running = false;
		this.dialogs = 0;
		this.compacting = false;
		this.awaitingStart = 0;
		this.status = undefined;
		for (const e of entries) {
			if (e.type !== "custom_message" || (e.customType !== MESSAGE_TYPE && e.customType !== NOTICE_TYPE)) continue;
			const id = (e.details as { id?: unknown } | undefined)?.id;
			if (typeof id === "string") this.known.add(id);
		}
	}

	private ack(id: string, outcome?: "delivered" | "failed", reason?: string): void {
		const link = this.d.link();
		if (!link) return;
		void link
			.request("xs-ack", { id, ...(outcome ? { outcome } : {}), ...(reason ? { reason } : {}) })
			.catch(() => {});
	}

	// ---- what the daemon sends ------------------------------------------------------------------------------

	onEvent(e: XsEvent): void {
		if (e.event === "xs-deliver") this.onDeliver(e);
		else if (e.event === "xs-note") this.onNote(e);
		else this.onHeld(e);
	}

	private inFlight(id: string): boolean {
		return this.handed.has(id) || this.queue.some((i) => idOf(i) === id) || this.lost.some((i) => idOf(i) === id);
	}

	private onDeliver(e: Deliver): void {
		if (this.known.has(e.id)) {
			this.ack(e.id, "delivered"); // a resend of what the conversation already holds
			return;
		}
		if (this.inFlight(e.id)) return;
		const bad = checkEnvelope(e.from.address, e.hops);
		if (bad) {
			this.ack(e.id, "failed", bad);
			return;
		}
		this.unseen = true;
		this.queue.push({ kind: "msg", e });
		this.queue.sort((a, b) => (a.kind === "msg" && b.kind === "msg" ? a.e.seq - b.e.seq : 0));
		this.pump();
	}

	private onNote(e: Note): void {
		if (this.known.has(e.id)) {
			this.ack(e.id);
			return;
		}
		if (this.inFlight(e.id)) return;
		const text = noticeText(e);
		if (PUSHED.includes(e.kind)) {
			this.queue.push({ kind: "note", e });
			this.pump();
			return;
		}
		// a receipt: appended at the end of the next run, never starts one; also a line in the interface
		this.handed.set(e.id, { kind: "note", e });
		this.d.say(noticeLine({ kind: e.kind, from: e.peer.address, name: e.peer.name }));
		this.d.pi.sendMessage(
			{ customType: NOTICE_TYPE, content: text, display: true, details: noticeDetails(e) },
			{ deliverAs: "nextTurn", triggerTurn: false },
		);
	}

	private onHeld(e: Held): void {
		this.unseen = true;
		this.d.say(
			`held message from ${e.from.name}${e.unverified ? " (unverified)" : ""}: ${e.preview} (/inbox to release)`,
		);
	}

	// ---- handing to pi -------------------------------------------------------------------------------------

	/** Wake the queue after a dialog, a hand-off or a compaction ends, or a run starts or settles. */
	pump(): void {
		clearTimeout(this.timer);
		this.timer = undefined;
		const ctx = this.d.ctx();
		while (ctx && this.queue.length > 0) {
			if (this.dialogs > 0 || this.blocked > 0 || this.compacting) return; // resumed by the end of each
			if (this.awaitingStart && this.now() - this.awaitingStart < START_WAIT_MS && !this.running) {
				this.retry();
				return;
			}
			const item = this.queue[0]!;
			if (this.running) {
				this.awaitingStart = 0;
				this.hand(item, "busy");
			} else if (ctx.isIdle()) {
				this.hand(item, "idle");
				this.awaitingStart = this.now();
			} else {
				this.retry();
				return;
			}
			this.queue.shift();
		}
	}

	private retry(): void {
		this.timer = setTimeout(() => this.pump(), RETRY_MS);
		this.timer.unref?.();
	}

	/** `busy`/`idle`: steer or start a turn; `next`: for the next run, after its starting message. */
	private hand(item: Item, framing: "busy" | "idle" | "next"): void {
		this.handed.set(idOf(item), item);
		if (framing === "next") this.nextIds.add(idOf(item));
		const options =
			framing === "next"
				? { deliverAs: "nextTurn" as const, triggerTurn: false }
				: { deliverAs: "steer" as const, triggerTurn: true };
		if (item.kind === "note") {
			this.d.pi.sendMessage(
				{ customType: NOTICE_TYPE, content: noticeText(item.e), display: true, details: noticeDetails(item.e) },
				options,
			);
			return;
		}
		const e = item.e;
		this.d.pi.sendMessage(
			{
				customType: MESSAGE_TYPE,
				content: wrapMessage({
					from: e.from.address,
					name: e.from.name,
					hops: e.hops,
					body: e.text,
					framing: framing === "busy" ? "busy" : "idle",
				}),
				display: true,
				details: { id: e.id, seq: e.seq, from: { address: e.from.address, name: e.from.name }, hops: e.hops },
			},
			options,
		);
	}

	/** The owner's next prompt: steers the abort lost join it as `nextTurn`. */
	flushLost(): void {
		const items = this.lost;
		this.lost = [];
		for (const item of items) this.hand(item, "next");
	}

	// ---- events of the session ----------------------------------------------------------------------------

	/** Register the session's events. */
	attach(pi: ExtensionAPI): void {
		pi.on("agent_start", () => {
			this.running = true;
			this.awaitingStart = 0;
			this.report();
			this.pump();
		});
		pi.on("agent_end", () => {
			this.running = false;
			this.report();
		});
		pi.on("agent_settled", (_event, ctx) => {
			this.running = false;
			// A message handed as a steer and never taken: the owner aborted before the next model call and the queue was
			// cleared. While pi still holds a steer (an abort that did not clear it) the next run takes it: not lost, and
			// no copy is made.
			if (!ctx.hasPendingMessages()) {
				for (const [id, item] of this.handed) {
					if (!this.nextIds.has(id) && (item.kind === "msg" || PUSHED.includes(item.e.kind))) {
						this.handed.delete(id);
						this.lost.push(item);
					}
				}
			}
			this.report();
			this.pump();
		});
		pi.on("message_end", (event) => {
			const m = event.message;
			if (m.role !== "custom" || (m.customType !== MESSAGE_TYPE && m.customType !== NOTICE_TYPE)) return;
			const details = m.details as { id?: unknown; hops?: unknown } | undefined;
			const id = typeof details?.id === "string" ? details.id : undefined;
			if (!id) return;
			this.handed.delete(id);
			this.nextIds.delete(id);
			this.known.add(id);
			if (m.customType === MESSAGE_TYPE) {
				if (typeof details?.hops === "number") this.d.chain.delivered(details.hops);
				this.ack(id, "delivered");
			} else this.ack(id);
		});
		pi.on("ui_prompt_start", () => {
			this.dialogs++;
			this.report();
		});
		pi.on("ui_prompt_end", () => {
			this.dialogs = Math.max(0, this.dialogs - 1);
			this.report();
			if (this.dialogs === 0) this.pump();
		});
		pi.on("session_before_compact", () => {
			this.compacting = true;
		});
		const compactEnded = () => {
			this.compacting = false;
			this.pump();
		};
		pi.on("session_compact", compactEnded);
		pi.on("session_compact_failed", compactEnded);
	}

	/** A `/bg` hand-off is moving (deliveries wait). */
	setBlocked(on: boolean): void {
		this.blocked = Math.max(0, this.blocked + (on ? 1 : -1));
		this.report();
		if (this.blocked === 0) this.pump();
	}

	currentStatus(): Status {
		if (this.dialogs > 0 || this.blocked > 0) return "blocked";
		return this.running ? "busy" : "idle";
	}

	private report(): void {
		const s = this.currentStatus();
		if (s === this.status) return;
		this.status = s;
		this.d.onStatus?.(s);
	}

	/** In flight and waiting, for tests. */
	get pending(): { queued: number; handed: number; lost: number } {
		return { queued: this.queue.length, handed: this.handed.size, lost: this.lost.length };
	}
}

const noticeDetails = (e: Note) => ({
	id: e.id,
	kind: e.kind,
	about: e.about,
	peer: { address: e.peer.address, name: e.peer.name },
});

function noticeText(e: Note): string {
	return wrapNotice({
		kind: e.kind,
		from: e.peer.address,
		name: e.peer.name,
		...(e.about.startsWith("m-") ? { message: e.about } : {}),
		...(e.state ? { reason: e.state } : {}),
		...(e.text ? { text: e.text } : {}),
	});
}
