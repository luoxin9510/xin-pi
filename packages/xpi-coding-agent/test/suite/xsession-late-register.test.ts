// A foreground session that started before the daemon registers when the daemon's socket file appears: checked on every
// owner input and turn boundary while unregistered (spec 01-xsession, "Registering"). Fake daemon, faux provider.
import { afterEach, describe, expect, it } from "vitest";
import type { DaemonClient } from "xpi-roost";
import { slot } from "../../src/extensions/xsession/slot.ts";
import {
	FakeDaemon,
	hooks,
	recorder,
	resetSlot,
	type Seen,
	type Setup,
	until,
	xsessionSession,
} from "./xsession-helpers.ts";

const open: Setup[] = [];
afterEach(() => {
	hooks.onTool = undefined;
	for (const s of open.splice(0)) s.harness.cleanup();
	resetSlot();
});

async function lateSession(delayMs = 0) {
	const daemon = new FakeDaemon();
	const state = { socket: false, connects: 0 };
	const s = await xsessionSession({
		daemon,
		registered: false,
		deps: {
			foreground: {
				connect: async () => {
					state.connects++;
					if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
					return daemon as unknown as DaemonClient;
				},
				socketExists: () => state.socket,
				socketPath: () => "/tmp/none.sock",
			},
		},
	});
	open.push(s);
	return { s, daemon, state };
}

describe("a session started before the daemon", () => {
	it("stays unregistered, and makes no connect attempt, while the socket file is missing", async () => {
		const { s, daemon, state } = await lateSession();
		const seen: Seen[] = [];
		s.harness.setResponses([recorder(seen), recorder(seen)]);
		await s.harness.session.prompt("one");
		await s.harness.session.prompt("two");
		expect(state.connects).toBe(0);
		expect(daemon.of("xs-register")).toHaveLength(0);
		expect(slot().fg?.registered).toBe(false);
	});

	it("registers at the next turn once the socket file exists, and only once however many boundaries follow", async () => {
		const { s, daemon, state } = await lateSession(150);
		const seen: Seen[] = [];
		s.harness.setResponses([recorder(seen), recorder(seen), recorder(seen)]);
		await s.harness.session.prompt("one");
		expect(daemon.of("xs-register")).toHaveLength(0);
		state.socket = true;
		await s.harness.session.prompt("two");
		await until(() => slot().fg?.registered === true);
		await s.harness.session.prompt("three");
		expect(daemon.of("xs-register")).toHaveLength(1);
		expect(state.connects).toBe(1);
	});

	it("a daemon that appears during a run is found at that run's turn boundary, without owner input", async () => {
		const { s, daemon, state } = await lateSession();
		const seen: Seen[] = [];
		hooks.onTool = () => {
			state.socket = true;
		};
		const { fauxAssistantMessage, fauxToolCall } = await import("xpi-ai");
		s.harness.setResponses([
			() => fauxAssistantMessage(fauxToolCall("wait_tool", {}), { stopReason: "toolUse" }),
			recorder(seen),
		]);
		// the run's owner input came before the socket existed: only a turn boundary can find it
		await s.harness.session.prompt("go");
		await until(() => daemon.of("xs-register").length === 1);
		expect(slot().fg?.registered).toBe(true);
	});

	it("does not touch the prompt: the request after registration carries no xsession entry", async () => {
		const { s, state } = await lateSession();
		const seen: Seen[] = [];
		s.harness.setResponses([recorder(seen), recorder(seen)]);
		await s.harness.session.prompt("one");
		state.socket = true;
		await s.harness.session.prompt("two");
		expect(seen[1]?.roles.filter((r) => r.startsWith("custom:xsession"))).toHaveLength(0);
	});
});
