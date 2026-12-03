// B1 (spec xpi-loop, "Who may arm a loop"): a loop is started by a person. `xpi roost reply`, `xpi --bg` and a schedule's
// task refuse a `/loop` start when the process is inside an xpi session (XPI_SESSION_ID, ROOST_JOB_ID or ROOST_INSIDE).
// No daemon and no model: every refusal comes before anything is sent.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runRoostCli } from "xpi-roost";
import type { ExtensionAPI, ExtensionContext } from "../src/core/extensions/types.ts";
import { backgroundAndExit, refuseLoopStart } from "../src/extensions/roost/background.ts";

const NAMES = ["XPI_SESSION_ID", "ROOST_JOB_ID", "ROOST_INSIDE"];
const saved: Record<string, string | undefined> = {};
let dir: string;

beforeEach(() => {
	for (const name of NAMES) {
		saved[name] = process.env[name];
		delete process.env[name];
	}
	dir = mkdtempSync(join(tmpdir(), "loop-gate-"));
});
afterEach(() => {
	for (const [name, value] of Object.entries(saved)) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	rmSync(dir, { recursive: true, force: true });
});

const REFUSAL = "loop start is refused inside a session (XPI_SESSION_ID, ROOST_JOB_ID or ROOST_INSIDE is set)";

describe("refuseLoopStart", () => {
	it("refuses a start for each of the three variables, with the unset hint", () => {
		for (const env of [{ XPI_SESSION_ID: "abc" }, { ROOST_JOB_ID: "abcd1234" }, { ROOST_INSIDE: "abcd1234" }]) {
			const text = refuseLoopStart("/loop 1m check", env);
			expect(text, JSON.stringify(env)).toContain(REFUSAL);
			expect(text).toContain("`unset XPI_SESSION_ID`");
		}
	});

	it("lets stop, list, other text and a person's terminal through", () => {
		expect(refuseLoopStart("/loop stop", { XPI_SESSION_ID: "abc" })).toBeUndefined();
		expect(refuseLoopStart("/loop stop L1", { ROOST_JOB_ID: "abcd1234" })).toBeUndefined();
		expect(refuseLoopStart("/loop list", { ROOST_INSIDE: "x" })).toBeUndefined();
		expect(refuseLoopStart("check the deploy", { XPI_SESSION_ID: "abc" })).toBeUndefined();
		expect(refuseLoopStart("/loop 1m check", {})).toBeUndefined();
	});
});

describe("xpi roost reply and schedule add|edit, wired as xpi wires them", () => {
	async function roost(...argv: string[]) {
		let err = "";
		const code = await runRoostCli(argv, {
			start: { agentDir: dir, daemonEntry: join(dir, "no-daemon.ts"), hostEntry: join(dir, "no-host.ts") },
			isDetachKey: () => false,
			detachKeyName: "ctrl+z",
			ptyHint: "",
			refuseText: refuseLoopStart,
			scheduleLaunch: () => {
				throw new Error("a refused task must not reach the launch builder");
			},
			stdout: { write: () => true },
			stderr: {
				write: (s: string) => {
					err += s;
					return true;
				},
			},
		});
		return { code, err };
	}

	it("refuse a loop start from a foreground session's shell (XPI_SESSION_ID only)", async () => {
		process.env.XPI_SESSION_ID = "11111111-2222";
		for (const argv of [
			["reply", "some-id", "/loop 1m check"],
			["schedule", "add", "nightly", "manual", "/loop 1m check"],
			["schedule", "edit", "nightly", "--task", "/loop 1m check"],
		]) {
			const r = await roost(...argv);
			expect(r.code, argv.join(" ")).toBe(1);
			expect(r.err, argv.join(" ")).toContain(REFUSAL);
		}
	});

	it("refuse it inside a background session too (ROOST_JOB_ID, ROOST_INSIDE)", async () => {
		for (const name of ["ROOST_JOB_ID", "ROOST_INSIDE"]) {
			process.env[name] = "abcd1234";
			const r = await roost("reply", "some-id", "/loop 1m check");
			expect(r.err, name).toContain(REFUSAL);
			delete process.env[name];
		}
	});
});

describe("xpi --bg", () => {
	function ctxOf() {
		const calls: string[] = [];
		const ctx = { hasUI: true, shutdown: () => calls.push("shutdown") } as unknown as ExtensionContext;
		return { ctx, calls };
	}

	it("refuses a loop start from inside a session and exits non-zero, before it contacts the daemon", async () => {
		const { ctx, calls } = ctxOf();
		let after: (() => void) | undefined;
		const code = process.exitCode;
		const written: string[] = [];
		const write = process.stderr.write.bind(process.stderr);
		process.stderr.write = ((chunk: string) => {
			written.push(String(chunk));
			return true;
		}) as typeof process.stderr.write;
		try {
			await backgroundAndExit({} as ExtensionAPI, ctx, "/loop 1m check", {
				env: { XPI_SESSION_ID: "abc" },
				atExit: (fn) => {
					after = fn;
				},
			});
			after?.();
		} finally {
			process.stderr.write = write;
			process.exitCode = code;
		}
		expect(calls).toEqual(["shutdown"]);
		expect(written.join("")).toContain(`xpi --bg: ${REFUSAL}`);
	});
});
