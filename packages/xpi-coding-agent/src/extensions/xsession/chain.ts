/**
 * The hop chain (spec 01-xsession, "Loops and limits"). A message carries `hops`, which the sending extension sets to
 * `chain + 1`. A delivered message raises the chain to its hop count; an owner input resets it. The chain survives a
 * restart: it is rebuilt from the branch's entries, reading `customType` and `details.hops` only, never message text.
 */

import type { SessionEntry } from "../../core/session-manager.ts";
import { MESSAGE_TYPE, OWNER_TYPE } from "./wrap.ts";

export class Chain {
	value = 0;

	reset(): void {
		this.value = 0;
	}

	delivered(hops: number): void {
		this.value = Math.max(this.value, hops);
	}

	/** The next message's hop count. */
	next(): number {
		return this.value + 1;
	}

	/**
	 * The highest `details.hops` among the `xsession-message` entries after the last `xsession-owner` entry (with no
	 * marker in the branch, after the last user message entry); 0 when there are none.
	 */
	rebuild(branch: readonly SessionEntry[]): void {
		let start = -1;
		for (let i = branch.length - 1; i >= 0; i--) {
			const e = branch[i]!;
			if (e.type === "custom" && e.customType === OWNER_TYPE) {
				start = i;
				break;
			}
		}
		if (start < 0) {
			for (let i = branch.length - 1; i >= 0; i--) {
				const e = branch[i]!;
				if (e.type === "message" && e.message.role === "user") {
					start = i;
					break;
				}
			}
		}
		let value = 0;
		for (let i = start + 1; i < branch.length; i++) {
			const e = branch[i]!;
			if (e.type !== "custom_message" || e.customType !== MESSAGE_TYPE) continue;
			const hops = (e.details as { hops?: unknown } | undefined)?.hops;
			if (typeof hops === "number" && Number.isInteger(hops) && hops > value) value = hops;
		}
		this.value = value;
	}
}
