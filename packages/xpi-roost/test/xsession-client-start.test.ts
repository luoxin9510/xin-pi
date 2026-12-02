// XsessionClient.start() while a reconnect timer is pending: the timer is cleared, so one attempt is made, not two.
import { describe, expect, it } from "vitest";
import { XsessionClient } from "../src/lib/agent-client.ts";
import type { DaemonClient } from "../src/lib/client.ts";

function fakeConn() {
	let onClose: (() => void) | undefined;
	const conn = {
		isClosed: false,
		onEvent: () => () => {},
		onClose: (l: () => void) => {
			onClose = l;
			return () => {};
		},
		close() {
			conn.isClosed = true;
		},
		request: async () => ({
			address: "roost:f1234567",
			name: "x",
			ref: "234567",
			verified: true,
			held: 0,
			queued: 0,
		}),
	};
	return { conn, drop: () => onClose?.() };
}

describe("XsessionClient.start", () => {
	it("clears a pending backoff timer, so the timer does not connect again behind it", async () => {
		const conns: ReturnType<typeof fakeConn>[] = [];
		let connects = 0;
		const xc = new XsessionClient({
			connect: async () => {
				connects++;
				const c = fakeConn();
				conns.push(c);
				return c.conn as unknown as DaemonClient;
			},
			registration: () => ({ pid: process.pid, start: "s", name: "x", cwd: "/", inbound: "accept", inbox: true }),
			onEvent: () => {},
			backoff: { minMs: 60, maxMs: 60 },
		});
		await xc.start();
		conns[0]!.drop();
		expect(xc.connected).toBe(false);
		// a turn-boundary ensure() runs start() while the 60 ms retry is pending
		await xc.start();
		expect(connects).toBe(2);
		await new Promise((r) => setTimeout(r, 200));
		expect(connects).toBe(2);
		xc.close();
	});
});
