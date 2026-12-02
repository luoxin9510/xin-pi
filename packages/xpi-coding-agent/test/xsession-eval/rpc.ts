// A session over `xpi --mode rpc`: started in its own process group, events collected, prompts sent and waited for,
// dialogs answered "cancelled", stopped by SIGTERM then SIGKILL of the group. Only what this run started is ever killed.

import { type ChildProcess, spawn } from "node:child_process";

export interface SessionOptions {
	name: string;
	cli: string;
	cwd: string;
	env: NodeJS.ProcessEnv;
	args: string[];
}

export type RpcEvent = Record<string, unknown> & { type?: string };

const DIALOGS = new Set(["select", "confirm", "input", "editor"]);

const signal = (pid: number | undefined, sig: NodeJS.Signals): void => {
	if (pid === undefined) return;
	try {
		process.kill(-pid, sig);
	} catch {
		// gone
	}
};

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export class RpcSession {
	readonly name: string;
	readonly child: ChildProcess;
	readonly events: RpcEvent[] = [];
	exited: number | null | undefined;
	stderr = "";
	settled = 0;
	/** A run is under way (agent_start seen, agent_settled not yet): a session also runs by a message another sent it. */
	busy = false;
	private buffer = "";
	private nextId = 1;
	private responses = new Map<string, RpcEvent>();

	constructor(o: SessionOptions) {
		this.name = o.name;
		this.child = spawn(o.cli, ["--mode", "rpc", ...o.args], {
			cwd: o.cwd,
			env: o.env,
			stdio: ["pipe", "pipe", "pipe"],
			detached: true,
		});
		this.child.stderr?.on("data", (c: Buffer) => {
			this.stderr = (this.stderr + c.toString("utf8")).slice(-2000);
		});
		this.child.stdout?.on("data", (c: Buffer) => this.onData(c));
		this.child.on("exit", (code) => {
			this.exited = code;
		});
		this.child.on("error", (e) => {
			this.stderr = e.message;
			this.exited = -1;
		});
		this.child.stdin?.on("error", () => {});
	}

	private onData(chunk: Buffer): void {
		this.buffer += chunk.toString("utf8");
		for (let at = this.buffer.indexOf("\n"); at !== -1; at = this.buffer.indexOf("\n")) {
			const line = this.buffer.slice(0, at).replace(/\r$/, "");
			this.buffer = this.buffer.slice(at + 1);
			let e: RpcEvent;
			try {
				e = JSON.parse(line) as RpcEvent;
			} catch {
				continue;
			}
			this.events.push(e);
			if (e.type === "agent_start") this.busy = true;
			if (e.type === "agent_settled") {
				this.settled++;
				this.busy = false;
			} else if (e.type === "response" && typeof e.id === "string") this.responses.set(e.id, e);
			else if (e.type === "extension_ui_request" && DIALOGS.has(String(e.method)))
				this.send({ type: "extension_ui_response", id: e.id, cancelled: true });
		}
	}

	send(command: Record<string, unknown>): string {
		const id = `${this.name}-${this.nextId++}`;
		if (this.child.stdin?.writable) this.child.stdin.write(`${JSON.stringify({ id, ...command })}\n`);
		return id;
	}

	/** Waits for `done()`; throws with the reason on exit or after `capMs`. */
	async until(what: string, done: () => boolean, capMs = 180_000): Promise<void> {
		const start = Date.now();
		for (;;) {
			if (done()) return;
			if (this.exited !== undefined)
				throw new Error(`${this.name} exited (${this.exited}) during ${what}: ${this.stderr.trim().slice(-300)}`);
			if (Date.now() - start > capMs) throw new Error(`${this.name}: ${what} did not happen in ${capMs / 1000} s`);
			await sleep(200);
		}
	}

	/** Sends a prompt and waits for the run to settle. It first waits for a run another session's message started. */
	async say(message: string, capMs = 180_000): Promise<void> {
		for (let attempt = 0; ; attempt++) {
			await this.until("the session to be idle", () => !this.busy, capMs);
			const before = this.settled;
			const id = this.send({ type: "prompt", message });
			await this.until("the prompt's response", () => this.responses.has(id), 30_000);
			const r = this.responses.get(id);
			if (r?.success === false) {
				// a message arrived between the idle check and the prompt: wait again
				if (attempt < 5 && /already processing/i.test(String(r.error))) continue;
				throw new Error(`${this.name}: prompt refused: ${String(r.error)}`);
			}
			await this.until("agent_settled", () => this.settled > before, capMs);
			return;
		}
	}

	/** Sends a prompt and does not wait for the run (a busy session is steered by others meanwhile). */
	start(message: string): void {
		this.send({ type: "prompt", message });
	}

	async stop(shutdownMs = 10_000): Promise<void> {
		if (this.exited === undefined) {
			signal(this.child.pid, "SIGTERM");
			await Promise.race([new Promise<void>((r) => this.child.once("exit", () => r())), sleep(shutdownMs)]);
		}
		signal(this.child.pid, "SIGKILL");
	}
}
