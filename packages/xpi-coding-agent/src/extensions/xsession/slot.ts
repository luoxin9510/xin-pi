/**
 * The process-wide slot (`Symbol.for("xpi.xsession")`) through which the extensions that must not import each other
 * meet (spec 01-xsession, "Tool ownership"): the subagent extension publishes its agents and resolver, xsession
 * publishes its send, list and the owner-input signals, and the roost worker publishes the connection of a background
 * session. Both sides fill it in their factory, before any `session_start`, so load order does not matter.
 */

import type { JsonValue } from "xpi-ai";
import type { OpArgs } from "xpi-roost";
import type { Link } from "./link.ts";
import type { ForegroundLink } from "./register.ts";

export const SLOT_KEY = Symbol.for("xpi.xsession");

/** A subagent or teammate of this session, as `ListAgents` shows it. */
export interface AgentLite {
	name: string;
	kind: "subagent" | "teammate";
	/** running, idle, stopped, ... as the subagent registry says. */
	status: string;
}

/** What the subagent extension publishes. */
export interface SubagentSide {
	/** The subagents and teammates of a session (the main session's), newest first. */
	agents(sessionId: string): AgentLite[];
	/** Whether `to` names one of them (by name or agent id): the first step of the resolution order. */
	resolves(sessionId: string, to: string): boolean;
}

/** A tool result as the extensions build it. */
export interface ToolOut {
	content: { type: "text"; text: string }[];
	details: JsonValue | undefined;
	structuredContent?: JsonValue;
	isError: boolean;
}

export interface SessionSendArgs {
	to: string;
	message?: string;
	summary?: string;
	notify_when_idle?: boolean;
}

/** What xsession publishes. */
export interface XsessionSide {
	/** Whether xsession is on in this session (settings, flag, mode), as of the latest `session_start`. */
	isOn(): boolean;
	/** The session branch of `SendMessage`. */
	send(args: SessionSendArgs): Promise<ToolOut>;
	/** The names of other sessions (the first page), for the unknown-name error. */
	sessionNames(): Promise<string[]>;
	/** The worker's reply queue: the owner replied with `text` (a prompt-like text is marked so `input` leaves it alone). */
	ownerInput(text: string): void;
	/** The owner changed a setting by a reply (`/name`, `/compact`, ...): seen, but not input to the model. */
	ownerSeen(): void;
	/** The roost foreground role: a `/bg` hand-off is moving (deliveries wait). */
	setBlocked(on: boolean): void;
	/** Environment additions for a subagent child (a delegation), or none. */
	childEnv(): Promise<Record<string, string>>;
}

/** What the roost worker publishes: its reporting connection. */
export interface WorkerSide extends Link {
	/** Joined on the current connection. */
	joined(): boolean;
	/** The daemon's socket this worker reports to (a child's delegation connects there). */
	socket: string;
}

export interface Slot {
	subagent?: SubagentSide;
	xsession?: XsessionSide;
	worker?: WorkerSide;
	/** A foreground session's registration, kept for the process so `/reload` keeps its connection and secret. */
	fg?: ForegroundLink;
	/** The worker's event hook: set by xsession, called by the worker's Reporter. */
	workerEvents?: { join(): OpArgs["xs-join"]; onEvent(e: unknown): void; onUnsupported(message: string): void };
}

export function slot(): Slot {
	const g = globalThis as { [SLOT_KEY]?: Slot };
	g[SLOT_KEY] ??= {};
	return g[SLOT_KEY];
}
