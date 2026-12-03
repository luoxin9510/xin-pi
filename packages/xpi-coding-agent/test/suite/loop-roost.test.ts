// The worker and the loop extension together (spec xpi-loop part 3): what the roost daemon is told while a loop runs,
// including the window between a tick being sent and its run starting, which is where a daemon that thinks the session
// waits would end the process.

import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { encodeLine, LineReader } from "../../../xpi-roost/src/lib/protocol.ts";
import { registerWorker } from "../../src/extensions/roost/worker.ts";
import { gate, MIN, START, settle, setup } from "./loop-support.ts";

const ENV = ["ROOST_JOB_DIR", "ROOST_HOME", "ROOST_AGENT_DIR", "ROOST_RUNTIME_DIR", "ROOST_JOB_TOKEN", "ROOST_RESTORE"];
const saved: Record<string, string | undefined> = {};
let dir: string;
beforeEach(() => {
	for (const k of ENV) {
		saved[k] = process.env[k];
		delete process.env[k];
	}
	dir = mkdtempSync(join(tmpdir(), "xroost-lr-"));
	process.env.ROOST_JOB_DIR = dir;
	process.env.ROOST_HOME = dir;
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
	for (const [k, v] of Object.entries(saved)) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
});

async function fakeDaemon() {
	const socket = join(dir, "d.sock");
	const requests: { op: string; args: any }[] = [];
	const conns = new Set<Socket>();
	const server: Server = createServer((s) => {
		conns.add(s);
		s.on("close", () => conns.delete(s));
		s.on("error", () => {});
		const reader = new LineReader();
		s.on("data", (chunk) => {
			for (const line of reader.push(chunk)) {
				const msg = JSON.parse(line);
				requests.push({ op: msg.op, args: msg.args });
				const result =
					msg.op === "hello" ? { protocol: 1, daemon: { name: "roost", version: "x" }, capabilities: [] } : {};
				s.write(encodeLine({ id: msg.id, ok: true, result }));
			}
		});
	});
	await new Promise<void>((r) => server.listen(socket, () => r()));
	return {
		socket,
		requests,
		close: () =>
			new Promise<void>((r) => {
				for (const c of conns) c.destroy();
				server.close(() => r());
			}),
	};
}

describe("a loop in a roost worker", () => {
	it("tells the daemon its wake between runs and nothing from the tick being sent until its run has settled", async () => {
		const daemon = await fakeDaemon();
		const g = gate();
		let hold: Promise<void> | undefined;
		const t = await setup({
			extra: (pi) => {
				registerWorker(pi, { job: { id: "j1", token: "t", socket: daemon.socket }, reportIntervalMs: 10 });
				// a slow start: before_agent_start (a compaction, an OAuth refresh) takes a while, as it can
				pi.on("before_agent_start", async () => {
					await hold;
					return undefined;
				});
			},
		});
		const reports = () => daemon.requests.filter((r) => r.op === "report").map((r) => r.args.report);
		try {
			t.replies(4);
			await t.harness.session.prompt("/loop 5m check");
			await t.idle();
			// between runs: the wake of the next slot
			const between = await waitUntil(() => reports().findLast((r) => r.wake));
			expect(between.wake).toMatchObject({
				next: START + 5 * MIN,
				every: 5 * MIN,
				reason: "loop L1 · run 2 of 100",
			});

			// the next tick is due: sent, its run held back in before_agent_start
			hold = g.opened;
			const mark = daemon.requests.length;
			await t.clock.advance(5 * MIN);
			await settle();
			await new Promise((r) => setTimeout(r, 120));
			const window = daemon.requests.slice(mark).filter((r) => r.op === "report");
			expect(window.length).toBeGreaterThan(0);
			expect(window.every((r) => !r.args.report.wake)).toBe(true);
			expect(t.calls()).toBe(1);

			// the run starts and settles: the wake of the slot after it
			g.open();
			await t.idle();
			const after = await waitUntil(() => reports().findLast((r) => r.wake?.next === START + 10 * MIN));
			expect(after.wake.reason).toBe("loop L1 · run 3 of 100");
			expect(t.calls()).toBe(2);
		} finally {
			g.open();
			await t.harness.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" } as never);
			await daemon.close();
		}
	});

	it("an until loop with an interval reports no wake while its check runs, and its next time after the verdict", async () => {
		const daemon = await fakeDaemon();
		const t = await setup({
			extra: (pi) =>
				void registerWorker(pi, { job: { id: "j1", token: "t", socket: daemon.socket }, reportIntervalMs: 10 }),
		});
		const reports = () => daemon.requests.filter((r) => r.op === "report").map((r) => r.args.report);
		try {
			t.replies(3);
			await t.harness.session.prompt("/loop 10m --until 'sleep 1; exit 1' check");
			await waitUntil(() => t.status.some((s) => s?.includes("checking")), 10_000);
			await new Promise((r) => setTimeout(r, 300));
			// from the start of the loop to here (its run and its check) no report carried a wake
			expect(reports().every((r) => !r.wake)).toBe(true);
			// the verdict (go on): the next slot is reported again
			const after = await waitUntil(() => reports().findLast((r) => r.wake?.next === START + 10 * MIN), 10_000);
			expect(after.wake).toMatchObject({ every: 10 * MIN, reason: "loop L1 · run 2 of 100" });
		} finally {
			await t.harness.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" } as never);
			await daemon.close();
		}
	});

	it("a loop that ends clears the wake", async () => {
		const daemon = await fakeDaemon();
		const t = await setup({
			extra: (pi) =>
				void registerWorker(pi, { job: { id: "j1", token: "t", socket: daemon.socket }, reportIntervalMs: 10 }),
		});
		const reports = () => daemon.requests.filter((r) => r.op === "report").map((r) => r.args.report);
		try {
			t.replies(2);
			await t.harness.session.prompt("/loop 5m check");
			await t.idle();
			await waitUntil(() => reports().findLast((r) => r.wake));
			await t.harness.session.prompt("/loop stop");
			const last = await waitUntil(() => {
				const r = reports().at(-1);
				return r && !r.wake ? r : undefined;
			});
			expect(last.waitingFor).not.toBe("wake");
		} finally {
			await t.harness.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" } as never);
			await daemon.close();
		}
	});
});

async function waitUntil<T>(fn: () => T | undefined | false, ms = 3000): Promise<T> {
	const start = Date.now();
	for (;;) {
		const v = fn();
		if (v) return v;
		if (Date.now() - start > ms) throw new Error("timed out");
		await new Promise((r) => setTimeout(r, 10));
	}
}
