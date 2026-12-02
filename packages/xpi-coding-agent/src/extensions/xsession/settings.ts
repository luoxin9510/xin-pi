/** The `"xsession"` settings (spec 01-xsession, "Settings"): what a session reads of them. */

import { INBOUND_ORDER, type InboundMode, stricter } from "xpi-roost";

const MODES = Object.keys(INBOUND_ORDER) as InboundMode[];

export interface XsSettings {
	enabled: boolean;
	inbound: InboundMode;
	printInbox: boolean;
	warnings: string[];
}

interface Block {
	enabled?: unknown;
	inbound?: unknown;
	printInbox?: unknown;
}

const block = (v: unknown): Block => (v && typeof v === "object" ? (v as Block) : {});

/**
 * `user` is the user's `xsession` block, `merged` the one in the merged settings (a project's keys over the user's).
 * `enabled`: off when either is false (a project's `true` over a user's `false` does not turn it on). `inbound`: the
 * stricter of the two, so a project can only tighten; a value that is not one of the three is `hold`, with a warning.
 * `printInbox`: the user's alone.
 */
export function readXsSettings(user: unknown, merged: unknown): XsSettings {
	const u = block(user);
	const m = block(merged);
	const warnings: string[] = [];
	const mode = (v: unknown, where: string): InboundMode => {
		if (v === undefined) return "accept";
		if (MODES.includes(v as InboundMode)) return v as InboundMode;
		warnings.push(`xsession.inbound in ${where} settings is ${JSON.stringify(v)}: using "hold"`);
		return "hold";
	};
	const userMode = mode(u.inbound, "your");
	// the merged value is the project's when it set one: report a bad one only once
	const mergedBad = m.inbound !== undefined && m.inbound !== u.inbound;
	const mergedMode = mergedBad ? mode(m.inbound, "the project's") : userMode;
	return {
		enabled: u.enabled !== false && m.enabled !== false,
		inbound: stricter(userMode, mergedMode),
		printInbox: u.printInbox === true,
		warnings,
	};
}
