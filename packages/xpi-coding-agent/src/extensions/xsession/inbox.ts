/** `/inbox`: the session's held, dropped and sent messages, and release or refuse of held ones (the owner types it; no tool can). */

import type { OpResults } from "xpi-roost";

type MsgRow = OpResults["xs-inbox"]["held"][number];

const ago = (ms: number): string => {
	const s = Math.max(0, Math.round(ms / 1000));
	if (s < 90) return `${s}s ago`;
	const m = Math.round(s / 60);
	if (m < 90) return `${m}m ago`;
	return `${Math.round(m / 60)}h ago`;
};

const rowLine = (r: MsgRow, now: number): string =>
	[
		r.id,
		`${r.direction === "in" ? "from" : "to"} ${r.peer.name}`,
		ago(now - r.at),
		`${r.state}${r.reason ? ` (${r.reason})` : ""}${r.unverified ? " unverified" : ""}`,
		r.preview,
	].join(" · ");

/** The listing. The daemon keeps 50 entries per session for 24 hours; the last 10 sent are shown. */
export function inboxText(r: OpResults["xs-inbox"], now = Date.now()): string {
	const sent = r.sent.slice(0, 10);
	const lines: string[] = [];
	lines.push(
		r.held.length === 0
			? "No held messages."
			: `Held (${r.held.length}); /inbox release <id|all> or /inbox refuse <id|all>:`,
	);
	for (const m of r.held) lines.push(`  ${rowLine(m, now)}`);
	if (r.dropped.length > 0) {
		lines.push(`Dropped (${r.dropped.length}):`);
		for (const m of r.dropped) lines.push(`  ${rowLine(m, now)}`);
	}
	if (sent.length > 0) {
		lines.push(`Sent (last ${sent.length}):`);
		for (const m of sent) lines.push(`  ${rowLine(m, now)}`);
	}
	return lines.join("\n");
}

export const INBOX_USAGE = "usage: /inbox | /inbox show <id> | /inbox release <id|all> | /inbox refuse <id|all>";

export type InboxAction =
	| { kind: "list" }
	| { kind: "show"; id: string }
	| { kind: "release" | "refuse"; id: string }
	| { kind: "usage" };

export function parseInbox(args: string): InboxAction {
	const [verb, id, ...extra] = args.trim().split(/\s+/).filter(Boolean);
	if (!verb) return { kind: "list" };
	if (extra.length > 0 || !id) return { kind: "usage" };
	if (verb === "show") return { kind: "show", id };
	if (verb === "release" || verb === "refuse") return { kind: verb, id };
	return { kind: "usage" };
}

export function releaseText(r: OpResults["xs-release"], action: "release" | "refuse"): string {
	const n = action === "release" ? r.released : r.refused;
	const rest = r.remaining ? ` ${r.remaining} stay held: 20 messages already wait for this session.` : "";
	return `${action === "release" ? "Released" : "Refused"} ${n} message${n === 1 ? "" : "s"}.${rest}`;
}
