// Scripted turns over `xpi --mode rpc` (spec 01 section 4). A case is a list of turns; the driver sends them one by
// one, waits for `agent_settled` after each (the end of retries, follow-ups and compaction), restarts the process
// with `--continue` for a resume, answers every dialog "cancelled", and kills the process group at the end.
// The rpc event reading is the idea of delegation/rpc-driver.ts, copied rather than imported (spec 01 section 1).

import { type ChildProcess, spawn } from "node:child_process";

export type Turn =
	/** An owner message, sent when the previous turn's `agent_settled` arrived. */
	| { say: string; afterModel?: true }
	/** Another session writes the store (spec 01 section 8.2); the runner supplies the action. */
	| { externalCommit: true }
	/** Stop the process and start a new one with `--continue`: a real resume. */
	| { restart: true }
	/** The rpc command `{"type":"compact"}`. */
	| { compact: true };

export interface DriverOptions {
	/** The xpi CLI to start (an executable `cli.js`); `--mode rpc` is added. */
	cli: string;
	cwd: string;
	env: NodeJS.ProcessEnv;
	/** Arguments after `--mode rpc`: model, thinking, tools, session directory... */
	args: string[];
	turns: Turn[];
	/** The action of an `externalCommit` turn. */
	onExternalCommit?: () => void;
	/** A turn that has not settled by then ends the run as an error. Default 5 minutes. */
	turnCapMs?: number;
	/** All turns of the case. Default 15 minutes. */
	caseCapMs?: number;
	/** The fallback end of a turn: `agent_end` seen and nothing for this long, no `agent_settled`. Default 10 s. */
	idleMs?: number;
	/** A resume slower than this (stop to the next message sent) is reported, not failed. Default 60 s. */
	restartWarnMs?: number;
	pollMs?: number;
	/** How long a process may take to stop after SIGTERM before its group is SIGKILLed. Default 15 s. */
	shutdownMs?: number;
}

export interface DriverResult {
	/** Why the run did not end well: the process exited, a turn hung, a command was refused. */
	error?: string;
	ms: number;
	turnsDone: number;
	restarts: number;
	/** Resumes slower than `restartWarnMs`: the provider's cache may have expired for a TTL reason. */
	slowRestarts: number;
	/** Soft problems that did not stop the run (a compaction the process refused). */
	notes: string[];
}

const DIALOGS = new Set(["select", "confirm", "input", "editor"]);

interface Response {
	success?: boolean;
	error?: string;
	data?: { disposition?: string };
}

/** The process groups of the CLIs this process started and that have not exited: run.ts kills them on SIGINT/SIGTERM. */
const liveGroups = new Set<number>();
let stopped = false;

/** SIGKILL every live CLI process group (the CLI and the servers it started). */
export function killAllGroups(): number {
	stopped = true;
	const count = liveGroups.size;
	for (const pid of liveGroups) signal(pid, "SIGKILL");
	liveGroups.clear();
	return count;
}

class RpcProcess {
	readonly child: ChildProcess;
	exited: number | null | undefined;
	stderr = "";
	starts = 0;
	settled = 0;
	busy = false;
	idleSince = Date.now();
	private buffer = "";
	private nextId = 1;
	private readonly responses = new Map<string, Response>();

	constructor(cli: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) {
		this.child = spawn(cli, ["--mode", "rpc", ...args], {
			cwd,
			env,
			stdio: ["pipe", "pipe", "pipe"],
			detached: true,
		});
		if (this.child.pid !== undefined) {
			liveGroups.add(this.child.pid);
			if (stopped) signal(this.child.pid, "SIGKILL"); // started after the interrupt
		}
		this.child.stderr?.on("data", (chunk: Buffer) => {
			this.stderr = (this.stderr + chunk.toString("utf8")).slice(-2000);
		});
		this.child.stdout?.on("data", (chunk: Buffer) => this.onData(chunk));
		this.child.on("exit", (code) => {
			if (this.child.pid !== undefined) liveGroups.delete(this.child.pid);
			this.exited = code;
		});
		this.child.on("error", (error) => {
			// the CLI could not start
			this.stderr = error.message;
			this.exited = -1;
		});
		this.child.stdin?.on("error", () => {
			// the process is gone; the poll loop reports the exit
		});
	}

	private onData(chunk: Buffer): void {
		this.buffer += chunk.toString("utf8");
		for (let at = this.buffer.indexOf("\n"); at !== -1; at = this.buffer.indexOf("\n")) {
			const line = this.buffer.slice(0, at).replace(/\r$/, "");
			this.buffer = this.buffer.slice(at + 1);
			let event: Record<string, unknown>;
			try {
				event = JSON.parse(line);
			} catch {
				continue;
			}
			if (event.type === "agent_start") {
				this.starts++;
				this.busy = true;
			} else if (event.type === "agent_end") {
				this.busy = false;
				this.idleSince = Date.now();
			} else if (event.type === "agent_settled") this.settled++;
			else if (event.type === "response" && typeof event.id === "string")
				this.responses.set(event.id, event as Response);
			else if (event.type === "extension_ui_request" && DIALOGS.has(String(event.method)))
				this.send({ type: "extension_ui_response", id: event.id, cancelled: true });
		}
	}

	send(command: Record<string, unknown>): string {
		const id = `m${this.nextId++}`;
		if (this.child.stdin?.writable) this.child.stdin.write(`${JSON.stringify({ id, ...command })}\n`);
		return id;
	}

	response(id: string): Response | undefined {
		return this.responses.get(id);
	}

	exitReason(): string {
		return `xpi exited with ${this.exited} before the run ended: ${this.stderr.trim().split("\n").slice(-2).join(" | ").slice(0, 300)}`;
	}

	/** SIGTERM the process group, SIGKILL it after `shutdownMs`. */
	async stop(shutdownMs: number): Promise<void> {
		if (this.exited !== undefined) {
			signal(this.child.pid, "SIGKILL"); // stray members of the group
			return;
		}
		signal(this.child.pid, "SIGTERM");
		await new Promise<void>((resolve) => {
			const timer = setTimeout(() => {
				signal(this.child.pid, "SIGKILL");
				resolve();
			}, shutdownMs);
			this.child.on("exit", () => {
				clearTimeout(timer);
				resolve();
			});
		});
		signal(this.child.pid, "SIGKILL");
	}
}

function signal(pid: number | undefined, sig: NodeJS.Signals): void {
	if (pid === undefined) return;
	try {
		process.kill(-pid, sig);
	} catch {
		// already gone
	}
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Play the turns of a case. Never throws for a process problem: the problem is `error`. */
export async function runTurns(options: DriverOptions): Promise<DriverResult> {
	const turnCapMs = options.turnCapMs ?? 300_000;
	const caseCapMs = options.caseCapMs ?? 900_000;
	const idleMs = options.idleMs ?? 10_000;
	const restartWarnMs = options.restartWarnMs ?? 60_000;
	const pollMs = options.pollMs ?? 250;
	const shutdownMs = options.shutdownMs ?? 15_000;
	const started = Date.now();
	const result: DriverResult = { ms: 0, turnsDone: 0, restarts: 0, slowRestarts: 0, notes: [] };
	const start = (resume: boolean) =>
		new RpcProcess(options.cli, resume ? [...options.args, "--continue"] : options.args, options.cwd, options.env);
	let proc = start(false);
	let lastSettled = Date.now();
	let resumed = false;

	/** Wait until `done()` or fail with the reason; the same caps for every kind of wait. */
	const until = async (what: string, done: () => boolean): Promise<string | undefined> => {
		const turnStarted = Date.now();
		for (;;) {
			if (done()) return undefined;
			if (proc.exited !== undefined) return proc.exitReason();
			const now = Date.now();
			if (now - turnStarted >= turnCapMs) return `${what}: no end after ${Math.round(turnCapMs / 1000)} s`;
			if (now - started >= caseCapMs)
				return `the case passed its cap of ${Math.round(caseCapMs / 1000)} s during ${what}`;
			await sleep(pollMs);
		}
	};

	try {
		for (const [index, turn] of options.turns.entries()) {
			const label = `turn ${index + 1}`;
			let failure: string | undefined;
			if ("say" in turn) {
				const [settled, starts] = [proc.settled, proc.starts];
				// The gap that matters is from the last settled turn to this message: the 5-minute cache must be warm.
				if (resumed && Date.now() - lastSettled > restartWarnMs) result.slowRestarts++;
				resumed = false;
				const id = proc.send({ type: "prompt", message: turn.say });
				failure = await until(`${label} (response)`, () => proc.response(id) !== undefined);
				const response = failure ? undefined : proc.response(id);
				if (!failure && response?.success === false)
					failure = `${label}: the prompt was refused: ${response.error ?? "no reason given"}`;
				if (!failure && response?.data?.disposition !== "handled") {
					failure = await until(
						label,
						() =>
							proc.settled > settled ||
							(proc.starts > starts && !proc.busy && Date.now() - proc.idleSince >= idleMs),
					);
				}
				lastSettled = Date.now();
			} else if ("compact" in turn) {
				const id = proc.send({ type: "compact" });
				failure = await until(`${label} (compact)`, () => proc.response(id) !== undefined);
				const response = failure ? undefined : proc.response(id);
				if (!failure && response?.success === false)
					result.notes.push(`${label}: compact refused: ${response.error ?? "no reason"}`);
				lastSettled = Date.now();
			} else if ("externalCommit" in turn) options.onExternalCommit?.();
			else {
				await proc.stop(shutdownMs);
				proc = start(true);
				result.restarts++;
				resumed = true;
			}
			if (failure) {
				result.error = failure;
				break;
			}
			result.turnsDone++;
		}
	} finally {
		await proc.stop(shutdownMs);
		result.ms = Date.now() - started;
	}
	return result;
}
