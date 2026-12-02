// The run's world: one temp directory holding one agent directory (so every session talks to the same roost daemon), a
// short temp runtime directory for the sockets, one project directory per session, and the copied login. Nothing of the
// user's own agent directory is read or written; the login is copied only by `copyUserAuth` (it refuses a token that
// is near its expiry, so the copy cannot rotate the original).

import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DaemonClient, processStartToken } from "xpi-roost";
import { copyUserAuth } from "../subagent/user-auth.ts";
import { parseSessionFile, type SessionEntry } from "./asserts.ts";
import { RpcSession } from "./rpc.ts";
import { sweep } from "./sweep.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
/** The request log extension of the memory eval: appends each provider request's shape to MEMORY_EVAL_REQLOG. */
export const REQUEST_LOG = join(HERE, "..", "memory", "request-log.ts");
const SCRIPTED_SENDER = join(HERE, "scripted-sender.ts");

export interface StartOptions {
	/** `xsession` settings of this session's project (a project can only tighten). */
	xsession?: Record<string, unknown>;
	/** Files written into the project before it starts. */
	files?: Record<string, string>;
	/** Resume the session's earlier file (`--continue`). */
	resume?: boolean;
	/**
	 * A scripted sender (scripted-sender.ts): a faux model, no login, that sends `script[i]` when its owner says
	 * `SEND <i>`. A genuine xsession session, so what it sends is not held as unverified.
	 */
	script?: { to: string; message: string }[];
}

export class World {
	readonly dir: string;
	readonly agentDir: string;
	readonly home: string;
	readonly runtime: string;
	readonly cli: string;
	readonly model: string;
	/** Step 7: a cacheRead of 0 is a warning (--allow-no-cache) instead of a failure. */
	allowNoCache = false;
	readonly sessions = new Map<string, RpcSession>();
	private readonly cwds = new Map<string, string>();

	constructor(cli: string, model: string) {
		this.cli = cli;
		this.model = model;
		this.dir = mkdtempSync(join(tmpdir(), "xsession-eval-"));
		this.agentDir = join(this.dir, "agent");
		this.home = join(this.dir, "home");
		// a unix socket path is short: the runtime directory is its own short temp directory
		this.runtime = mkdtempSync("/tmp/xse-");
		for (const d of [this.agentDir, this.home]) mkdirSync(d, { recursive: true });
	}

	/** The marker that finds this run's processes. */
	get marker(): string {
		return this.dir;
	}

	setup(authFrom: string): void {
		copyUserAuth(authFrom, join(this.agentDir, "auth.json"));
		const [provider, ...id] = this.model.split("/");
		writeFileSync(
			join(this.agentDir, "settings.json"),
			JSON.stringify({ defaultProvider: provider, defaultModel: id.join("/"), packages: [] }),
		);
	}

	env(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
		const env: NodeJS.ProcessEnv = {};
		for (const [k, v] of Object.entries(process.env)) {
			// only the copied login may be used
			if (
				/_API_KEY$|_AUTH_TOKEN$|_OAUTH_TOKEN$|_TOKEN_FILE$|^ANTHROPIC_BASE_URL$|^CLAUDE_CODE_|^XPI_SUBAGENT_/.test(
					k,
				)
			)
				continue;
			env[k] = v;
		}
		return {
			...env,
			HOME: this.home,
			XPI_CODING_AGENT_DIR: this.agentDir,
			XPI_SKIP_VERSION_CHECK: "1",
			XPI_TELEMETRY: "0",
			ROOST_AGENT_DIR: this.agentDir,
			ROOST_HOME: join(this.dir, "roost"),
			ROOST_RUNTIME_DIR: this.runtime,
			...extra,
		};
	}

	cwdOf(name: string): string {
		let cwd = this.cwds.get(name);
		if (!cwd) {
			cwd = join(this.dir, "projects", name);
			mkdirSync(cwd, { recursive: true });
			this.cwds.set(name, cwd);
		}
		return cwd;
	}

	sessionDir(name: string): string {
		return join(this.dir, "sessions", name);
	}

	reqLog(name: string): string {
		return join(this.dir, `${name}.reqlog.jsonl`);
	}

	/** Starts (or restarts) a session named `name`; its name in `ListAgents` is the project directory's. */
	start(name: string, o: StartOptions = {}): RpcSession {
		const cwd = this.cwdOf(name);
		for (const [path, text] of Object.entries(o.files ?? {})) writeFileSync(join(cwd, path), text);
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify(o.xsession ? { xsession: o.xsession } : {}));
		const s = new RpcSession({
			name,
			cli: this.cli,
			cwd,
			env: this.env({
				MEMORY_EVAL_REQLOG: this.reqLog(name),
				...(o.script ? { XS_SCRIPT: JSON.stringify(o.script) } : {}),
			}),
			args: [
				"--model",
				o.script ? "scripted/sender" : this.model,
				"--thinking",
				"low",
				"--approve",
				"--tools",
				"+codemode",
				"--session-dir",
				this.sessionDir(name),
				"-e",
				REQUEST_LOG,
				...(o.script ? ["-e", SCRIPTED_SENDER] : []),
				...(o.resume ? ["--continue"] : []),
			],
		});
		this.sessions.set(name, s);
		return s;
	}

	session(name: string): RpcSession {
		const s = this.sessions.get(name);
		if (!s) throw new Error(`no session ${name}`);
		return s;
	}

	/** The session file of `name` (the newest in its session directory). */
	file(name: string): string | undefined {
		const dir = this.sessionDir(name);
		if (!existsSync(dir)) return undefined;
		const files = (readdirSync(dir, { recursive: true }) as string[]).filter((f) => f.endsWith(".jsonl")).sort();
		const last = files.at(-1);
		return last ? join(dir, last) : undefined;
	}

	entries(name: string): SessionEntry[] {
		const f = this.file(name);
		return f ? parseSessionFile(readFileSync(f, "utf8")) : [];
	}

	reqLogText(name: string): string {
		const f = this.reqLog(name);
		return existsSync(f) ? readFileSync(f, "utf8") : "";
	}

	/** `xpi <args>` against this run's roost; returns stdout. */
	xpi(args: string[], timeoutMs = 60_000): string {
		return execFileSync(this.cli, args, { env: this.env(), encoding: "utf8", timeout: timeoutMs, cwd: this.dir });
	}

	/** The run's daemon socket in the runtime directory (the file a session stats before it registers), if there is one. */
	daemonSocket(): string | undefined {
		try {
			const f = (readdirSync(this.runtime, { recursive: true }) as string[]).find((x) => {
				try {
					return statSync(join(this.runtime, x)).isSocket();
				} catch {
					return false;
				}
			});
			return f ? join(this.runtime, f) : undefined;
		} catch {
			return undefined;
		}
	}

	daemonSocketExists(): boolean {
		return this.daemonSocket() !== undefined;
	}

	private probe: DaemonClient | undefined;

	/**
	 * What `ListAgents` shows now, as names: a probe connection registers as a foreground session without an inbox (so
	 * it is not listed itself) and lists. Undefined when the daemon cannot be asked (no socket, an error, no answer in
	 * 5 s): that is not the same as an empty list. The probe is closed by `finish`.
	 */
	async listed(): Promise<string[] | undefined> {
		const within = <T>(p: Promise<T>): Promise<T> =>
			Promise.race([
				p,
				new Promise<never>((_, reject) =>
					setTimeout(() => reject(new Error("the probe got no answer in 5 s")), 5000),
				),
			]);
		try {
			if (!this.probe || this.probe.isClosed) {
				const socket = this.daemonSocket();
				if (!socket) return undefined;
				this.probe = await within(DaemonClient.connect(socket));
				await within(
					this.probe.request("xs-register", {
						start: processStartToken(process.pid),
						pid: process.pid,
						name: "probe",
						cwd: this.dir,
						inbound: "refuse",
						inbox: false,
					}),
				);
			}
			const r = await within(this.probe.request("xs-list", {}));
			return r.sessions.map((x) => x.name);
		} catch (err) {
			if (process.env.XS_EVAL_DEBUG) console.error("probe:", (err as Error).message);
			this.probe?.close();
			this.probe = undefined;
			return undefined;
		}
	}

	/** Waits until every named session is listed: it has registered with the daemon. */
	async waitListed(names: string[], capMs = 60_000): Promise<void> {
		const start = Date.now();
		for (;;) {
			const got = await this.listed();
			if (got && names.every((n) => got.includes(n))) return;
			if (Date.now() - start > capMs)
				throw new Error(
					`${names.join(", ")} not listed in ${capMs / 1000} s (listed: ${got ? got.join(", ") : "unknown, the daemon did not answer"})`,
				);
			await new Promise((r) => setTimeout(r, 300));
		}
	}

	/** Starts the run's daemon (any `xpi roost` command other than `daemon ...` does) and waits for its socket file. */
	async startDaemon(capMs = 30_000): Promise<void> {
		this.xpi(["roost", "ls", "--json"]);
		const start = Date.now();
		while (!this.daemonSocketExists()) {
			if (Date.now() - start > capMs) throw new Error(`the daemon's socket did not appear in ${capMs / 1000} s`);
			await new Promise((r) => setTimeout(r, 200));
		}
	}

	/** Removes the run's temp directories (also called at process exit, so a failure or a signal leaves none). */
	removeDirs(): void {
		for (const d of [this.dir, this.runtime])
			rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}

	/** Stops every session of the run, the daemon, and kills what is left; returns what had to be killed. */
	async finish(keep: boolean): Promise<{ killed: number; left: string[] }> {
		this.probe?.close();
		this.probe = undefined;
		await Promise.all([...this.sessions.values()].map((s) => s.stop()));
		try {
			this.xpi(["roost", "daemon", "stop"], 20_000);
		} catch {
			// no daemon
		}
		const left = sweep(this.marker);
		if (!keep) this.removeDirs();
		return { killed: left.length, left: left.map((p) => `${p.pid} ${p.command}`) };
	}
}
