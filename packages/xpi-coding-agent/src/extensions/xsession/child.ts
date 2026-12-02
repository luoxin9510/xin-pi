/**
 * A subagent child's part (spec 01-xsession, "Subagent children"). The main session issued a delegation (`xs-delegate`)
 * and the subagent runner put `XPI_XSESSION_SOCKET` and `XPI_XSESSION_DELEGATE` into the child's environment. The child
 * reads both into memory and deletes them from `process.env` at start (so its shell and its own children do not inherit
 * the token), connects, presents the token with `xs-child` and sends as the main session. Without a delegation the
 * tools stay and say that the main session is not registered.
 */

import { type ArgsOf, DaemonClient, type Op, type ResultOf } from "xpi-roost";
import { type Link, Unavailable } from "./link.ts";

export const CHILD_ENV = { socket: "XPI_XSESSION_SOCKET", token: "XPI_XSESSION_DELEGATE" } as const;

export interface Grant {
	socket: string;
	token: string;
}

/** Reads the grant from the environment and removes it from there. */
export function takeGrant(env: NodeJS.ProcessEnv = process.env): Grant | undefined {
	const socket = env[CHILD_ENV.socket];
	const token = env[CHILD_ENV.token];
	delete env[CHILD_ENV.socket];
	delete env[CHILD_ENV.token];
	return socket && token ? { socket, token } : undefined;
}

export class ChildLink implements Link {
	private conn: DaemonClient | undefined;
	private starting: Promise<DaemonClient> | undefined;
	private readonly grant: Grant | undefined;
	private readonly connect: (socket: string) => Promise<DaemonClient>;

	constructor(
		grant: Grant | undefined,
		connect: (socket: string) => Promise<DaemonClient> = (path) => DaemonClient.connect(path),
	) {
		this.grant = grant;
		this.connect = connect;
	}

	/** Connects and presents the token (also eagerly at start, so the delegation ends with the child's connection). */
	ensure(): Promise<DaemonClient> {
		const grant = this.grant;
		if (!grant) return Promise.reject(new Unavailable("the main session is not registered"));
		if (this.conn && !this.conn.isClosed) return Promise.resolve(this.conn);
		this.starting ??= (async () => {
			try {
				const conn = await this.connect(grant.socket);
				await conn.request("xs-child", { token: grant.token });
				this.conn = conn;
				return conn;
			} catch (err) {
				throw new Unavailable(`the main session is not reachable (${(err as Error).message})`);
			} finally {
				this.starting = undefined;
			}
		})();
		return this.starting;
	}

	async request<O extends Op>(op: O, args: ArgsOf<O>): Promise<ResultOf<O>> {
		return (await this.ensure()).request(op, args);
	}

	close(): void {
		this.conn?.close();
		this.conn = undefined;
	}
}
