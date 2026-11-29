/**
 * Runs `git` and `gh` for the GitHub support of `web_fetch`. Commands are spawned with an argument array, never through a
 * shell. A command runs in its own process group so its helpers (git-remote-https, credential helpers) die with it; it is
 * killed on abort and on timeout, and `runCommand` settles only after the process has closed, so nothing outlives the call.
 */
import { type ChildProcess, spawn as nodeSpawn } from "node:child_process";

/** Test seams: a replacement for `spawn`, and for the call that kills a child's process group. */
export interface CommandRuntime {
	spawn?: typeof nodeSpawn;
	kill?: (child: ChildProcess, signal: NodeJS.Signals) => void;
	/**
	 * Called with the pid of each spawned child (a process group leader), and `untrackChild` when it has closed. The host
	 * registers the pid so its own shutdown can kill what is still running.
	 */
	trackChild?: (pid: number) => void;
	untrackChild?: (pid: number) => void;
}

export interface RunOptions {
	signal?: AbortSignal;
	timeoutMs: number;
	/** Collect stdout (up to `maxBytes`) instead of discarding it. */
	capture?: boolean;
	maxBytes?: number;
	runtime?: CommandRuntime;
}

export interface RunResult {
	ok: boolean;
	code: number | null;
	stdout: string;
	stderr: string;
	/** The command is not installed (`spawn` failed with ENOENT). */
	missing: boolean;
	aborted: boolean;
	timedOut: boolean;
	pid?: number;
}

const KILL_GRACE_MS = 3000;
const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;

function defaultKill(child: ChildProcess, signal: NodeJS.Signals, spawn: typeof nodeSpawn): void {
	const pid = child.pid;
	if (!pid) return;
	if (process.platform === "win32") {
		const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
		killer.once("error", () => child.kill());
		killer.unref();
		return;
	}
	try {
		process.kill(-pid, signal);
	} catch {
		child.kill(signal);
	}
}

/** Runs one command to its end. Never throws: a failure to start is `missing` or `ok: false`. */
export function runCommand(command: string, args: readonly string[], options: RunOptions): Promise<RunResult> {
	const spawn = options.runtime?.spawn ?? nodeSpawn;
	const kill = options.runtime?.kill ?? ((child, signal) => defaultKill(child, signal, spawn));
	const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
	return new Promise((resolve) => {
		let settled = false;
		let aborted = false;
		let timedOut = false;
		let overflow = false;
		let missing = false;
		let forceKill: ReturnType<typeof setTimeout> | undefined;
		const out: Buffer[] = [];
		const err: Buffer[] = [];
		let outBytes = 0;
		let errBytes = 0;

		let child: ChildProcess;
		try {
			child = spawn(command, [...args], {
				detached: process.platform !== "win32",
				// GIT_TERMINAL_PROMPT and GH_PROMPT_DISABLED keep git and gh from asking on a terminal that is not theirs; the
				// rest of the environment is inherited so gh finds its login and git its credential helper.
				env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "Never", GH_PROMPT_DISABLED: "1" },
				stdio: ["ignore", options.capture ? "pipe" : "ignore", options.capture ? "pipe" : "ignore"],
				windowsHide: true,
			});
		} catch {
			resolve({ ok: false, code: null, stdout: "", stderr: "", missing: true, aborted: false, timedOut: false });
			return;
		}

		if (child.pid !== undefined) options.runtime?.trackChild?.(child.pid);

		// SIGKILL goes to the whole group, once: after the grace period, or at once when the leader has closed first.
		let killedGroup = false;
		const killGroup = () => {
			if (killedGroup) return;
			killedGroup = true;
			kill(child, "SIGKILL");
		};
		const terminate = () => {
			kill(child, "SIGTERM");
			// A helper may ignore SIGTERM: escalate against the whole group so nothing can hold the call up.
			forceKill ??= setTimeout(killGroup, KILL_GRACE_MS);
		};
		const onAbort = () => {
			aborted = true;
			terminate();
		};
		const timer = setTimeout(() => {
			timedOut = true;
			terminate();
		}, options.timeoutMs);

		const finish = (code: number | null) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (forceKill) clearTimeout(forceKill);
			// The leader has closed, but a helper that ignored SIGTERM may still hold the group: end it before returning.
			if (aborted || timedOut || overflow) killGroup();
			if (child.pid !== undefined) options.runtime?.untrackChild?.(child.pid);
			options.signal?.removeEventListener("abort", onAbort);
			resolve({
				ok: code === 0 && !aborted && !timedOut && !overflow,
				code,
				stdout: Buffer.concat(out).toString("utf-8"),
				stderr: Buffer.concat(err).toString("utf-8"),
				missing,
				aborted,
				timedOut,
				...(child.pid !== undefined ? { pid: child.pid } : {}),
			});
		};

		child.stdout?.on("data", (chunk: Buffer) => {
			outBytes += chunk.length;
			if (outBytes > maxBytes) {
				overflow = true;
				terminate();
				return;
			}
			out.push(chunk);
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			if (errBytes >= MAX_STDERR_BYTES) return;
			errBytes += chunk.length;
			err.push(chunk);
		});
		child.once("error", (error: NodeJS.ErrnoException) => {
			missing = error.code === "ENOENT";
			finish(null);
		});
		child.once("close", (code) => finish(code));

		if (options.signal?.aborted) onAbort();
		else options.signal?.addEventListener("abort", onAbort, { once: true });
	});
}
