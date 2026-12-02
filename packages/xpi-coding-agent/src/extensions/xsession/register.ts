/**
 * A foreground session's registration (spec 01-xsession, "Registering"): at `session_start` when the daemon's socket
 * file exists (a `stat`, no connect attempt), otherwise on the first list or send (which starts the daemon), and, while
 * unregistered, on every owner input and turn boundary once the socket file exists. Re-registered on every
 * `session_start` (the address follows the session file) and after every reconnect; the connection stays open and its closing is the session's exit. The client lives in the
 * process-wide slot so a `/reload` keeps its connection and its registration secret.
 */

import { existsSync } from "node:fs";
import { basename } from "node:path";
import {
	type ArgsOf,
	DaemonClient,
	daemonSocketPath,
	type InboundMode,
	type Op,
	processStartToken,
	type ResultOf,
	ROOST_BUILD,
	sanitizeName,
	type XsEvent,
	XsessionClient,
} from "xpi-roost";
import { getAgentDir } from "../../config.ts";
import { findGitPaths } from "../../core/footer-data-provider.ts";
import type { Link } from "./link.ts";
import { Unavailable } from "./link.ts";

/** What a registration needs of the session right now. */
export interface Who {
	/** The session file, or undefined (`--no-session`). */
	file: string | undefined;
	name: string | undefined;
	cwd: string;
	inbound: InboundMode;
	inbox: boolean;
}

export interface Handlers {
	who(): Who;
	onEvent(e: XsEvent): void;
	onRegistered?(address: string): void;
	onDisconnected?(): void;
}

export interface ForegroundDeps {
	/** Connect to the daemon, starting it when none answers. */
	connect?: () => Promise<DaemonClient>;
	/** Whether the daemon's socket file exists. */
	socketExists?: () => boolean;
	socketPath?: () => string;
}

/** The name of a session: its own, else the project directory's. */
export function sessionName(name: string | undefined, cwd: string): string {
	if (name) return sanitizeName(name);
	const repo = findGitPaths(cwd)?.repoDir;
	return sanitizeName(basename(repo ?? cwd));
}

/** The daemon this xpi talks to: the agent directory's. Throws when this installation cannot run one. */
async function defaultConnect(): Promise<DaemonClient> {
	const { roostStart } = await import("../roost/hub-options.ts");
	let start: ReturnType<typeof roostStart>;
	try {
		start = roostStart(getAgentDir());
	} catch (err) {
		throw new Unavailable((err as Error).message);
	}
	return DaemonClient.connectOrStart(start);
}

export class ForegroundLink implements Link {
	private handlers: Handlers;
	private client: XsessionClient | undefined;
	private deps: ForegroundDeps;
	private starting: Promise<void> | undefined;
	address: string | undefined;

	constructor(handlers: Handlers, deps: ForegroundDeps = {}) {
		this.handlers = handlers;
		this.deps = deps;
	}

	rebind(handlers: Handlers, deps: ForegroundDeps): void {
		this.handlers = handlers;
		this.deps = deps;
	}

	socketPath(): string {
		return this.deps.socketPath?.() ?? daemonSocketPath(getAgentDir());
	}

	/** The daemon's socket file exists now: a registration at start costs nothing when it does not. */
	socketExists(): boolean {
		try {
			return this.deps.socketExists?.() ?? existsSync(this.socketPath());
		} catch {
			return false;
		}
	}

	get registered(): boolean {
		return this.client?.connected === true;
	}

	private registration() {
		const w = this.handlers.who();
		return {
			...(w.file ? { session: w.file } : { start: processStartToken(process.pid) }),
			pid: process.pid,
			name: sessionName(w.name, w.cwd),
			cwd: w.cwd,
			inbound: w.inbound,
			inbox: w.inbox,
			...(ROOST_BUILD ? { build: ROOST_BUILD } : {}),
		};
	}

	/** Connects (starting the daemon) and registers; once. Rejects with Unavailable. */
	async ensure(): Promise<void> {
		if (this.registered) return;
		this.starting ??= this.begin().finally(() => {
			this.starting = undefined;
		});
		return this.starting;
	}

	private async begin(): Promise<void> {
		this.client ??= new XsessionClient({
			connect: this.deps.connect ?? defaultConnect,
			registration: () => this.registration(),
			onEvent: (e) => this.handlers.onEvent(e),
			onRegistered: (r) => {
				this.address = r.address;
				this.handlers.onRegistered?.(r.address);
			},
			onDisconnected: () => this.handlers.onDisconnected?.(),
		});
		try {
			const r = await this.client.start();
			this.address = r.address;
		} catch (err) {
			if (err instanceof Unavailable) throw err;
			const e = err as Error & { fromDaemon?: boolean };
			throw new Unavailable(
				e.fromDaemon && /unknown op/.test(e.message)
					? "the daemon is older than this xpi: run xpi roost restart"
					: e.message,
			);
		}
	}

	/** Registers again on the open connection (a new session file, a new name, a changed setting). */
	async reregister(): Promise<void> {
		if (!this.client || !this.registered) return;
		await this.client.register();
	}

	async request<O extends Op>(op: O, args: ArgsOf<O>): Promise<ResultOf<O>> {
		await this.ensure();
		return this.client!.request(op, args);
	}

	/** The session left: the connection closes (the daemon sees the exit). */
	close(): void {
		this.client?.close();
		this.client = undefined;
		this.address = undefined;
	}
}
