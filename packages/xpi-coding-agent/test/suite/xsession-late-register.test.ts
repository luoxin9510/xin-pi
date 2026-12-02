// A foreground session that started before the daemon registers when the daemon's socket file appears: checked on every
// owner input and turn boundary while unregistered (spec 01-xsession, "Registering"). Fake daemon, faux provider.

import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { DaemonClient } from "xpi-roost";
import { SessionManager } from "../../src/core/session-manager.ts";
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

	it("a failed attempt (a stale socket file) is not repeated at every turn boundary: a cooldown; an owner input still tries", async () => {
		const state = { connects: 0 };
		const s = await xsessionSession({
			registered: false,
			deps: {
				foreground: {
					connect: async () => {
						state.connects++;
						throw new Error("no daemon behind the socket file");
					},
					socketExists: () => true,
					socketPath: () => "/tmp/none.sock",
				},
			},
		});
		open.push(s);
		await until(() => state.connects >= 1);
		await new Promise((r) => setTimeout(r, 50));
		const after = state.connects;
		const seen: Seen[] = [];
		s.harness.setResponses([recorder(seen), recorder(seen)]);
		await s.harness.session.prompt("one");
		await s.harness.session.prompt("two");
		await new Promise((r) => setTimeout(r, 50));
		// one attempt per owner input; the run's agent_start, turn_end and agent_end add none
		expect(state.connects).toBeGreaterThanOrEqual(after + 1);
		expect(state.connects).toBeLessThanOrEqual(after + 2);
	});
});

describe("no registration attempt at turn boundaries when it must not happen", () => {
	const boundaries = async (s: Setup) => {
		const seen: Seen[] = [];
		s.harness.setResponses([recorder(seen), recorder(seen)]);
		await s.harness.session.prompt("one");
		await s.harness.session.prompt("two");
		await new Promise((r) => setTimeout(r, 50));
	};
	const withSocket = (daemon: FakeDaemon, state: { connects: number }) => ({
		foreground: {
			connect: async () => {
				state.connects++;
				return daemon as unknown as DaemonClient;
			},
			socketExists: () => true,
			socketPath: () => "/tmp/none.sock",
		},
	});

	it("print mode without printInbox", async () => {
		const daemon = new FakeDaemon();
		const state = { connects: 0 };
		const s = await xsessionSession({ daemon, mode: "print", registered: false, deps: withSocket(daemon, state) });
		open.push(s);
		await boundaries(s);
		expect(state.connects).toBe(0);
		expect(daemon.of("xs-register")).toHaveLength(0);
	});

	it("xsession turned off", async () => {
		const daemon = new FakeDaemon();
		const state = { connects: 0 };
		const s = await xsessionSession({
			daemon,
			registered: false,
			settings: { xsession: { enabled: false } } as never,
			deps: withSocket(daemon, state),
		});
		open.push(s);
		await boundaries(s);
		expect(state.connects).toBe(0);
	});
});

describe("a re-registration the daemon refuses (/new, /resume, /fork)", () => {
	it("leaves the session unregistered, and the next turn boundary registers it again at the new address", async () => {
		const work = mkdtempSync(join(tmpdir(), "xs-rereg-"));
		try {
			mkdirSync(join(work, "s"), { recursive: true });
			const sm = SessionManager.create(work, join(work, "s"));
			const daemons: FakeDaemon[] = [];
			let registrations = 0;
			const connect = async () => {
				const d = new FakeDaemon(`roost:f000000${daemons.length + 1}`);
				d.handlers["xs-register"] = (args) => {
					registrations++;
					// the second registration is the /new one: refused, as when the file's lock is not there yet
					if (registrations === 2) throw new Error("the session file's write lock does not name this process");
					return {
						address: `roost:f${String(registrations).padStart(7, "0")}`,
						name: String(args.name),
						ref: "000000",
						verified: true,
						held: 0,
						queued: 0,
						secret: "s",
					};
				};
				daemons.push(d);
				return d as unknown as DaemonClient;
			};
			const s = await xsessionSession({
				sessionManager: sm,
				registered: false,
				deps: { foreground: { connect, socketExists: () => true, socketPath: () => "/tmp/none.sock" } },
			});
			open.push(s);
			await until(() => slot().fg?.registered === true);
			expect(slot().fg?.address).toBe("roost:f0000001");
			sm.newSession();
			await (
				s.harness.session as unknown as { _extensionRunner: { emit(e: unknown): Promise<void> } }
			)._extensionRunner.emit({
				type: "session_start",
				reason: "new",
			});
			await until(() => registrations === 2);
			await until(() => slot().fg?.registered === false);
			const seen: Seen[] = [];
			s.harness.setResponses([recorder(seen)]);
			await s.harness.session.prompt("go");
			await until(() => slot().fg?.registered === true);
			expect(registrations).toBe(3);
			expect(slot().fg?.address).toBe("roost:f0000003");
		} finally {
			rmSync(work, { recursive: true, force: true });
		}
	});
});

describe("xpi --bg (this process only hands the task to the daemon)", () => {
	it("xsession takes no write lock and registers nothing at the startup session_start", async () => {
		const work = mkdtempSync(join(tmpdir(), "xs-bg-"));
		try {
			mkdirSync(join(work, "s"), { recursive: true });
			const sm = SessionManager.create(work, join(work, "s"));
			const lock = `${sm.getSessionFile()}.lock`;
			const daemon = new FakeDaemon();
			const state = { connects: 0 };
			const s = await xsessionSession({
				sessionManager: sm,
				daemon,
				registered: false,
				deps: {
					foreground: {
						connect: async () => {
							state.connects++;
							return daemon as unknown as DaemonClient;
						},
						socketExists: () => true,
						socketPath: () => "/tmp/none.sock",
					},
				},
			});
			open.push(s);
			// control: an ordinary start locked the file
			expect(existsSync(lock)).toBe(true);
			await until(() => daemon.of("xs-register").length === 1);
			const { releaseWriterLock } = await import("xpi-roost/session");
			releaseWriterLock(sm.getSessionFile() as string);
			expect(existsSync(lock)).toBe(false);
			const runner = (
				s.harness.session as unknown as {
					_extensionRunner: { emit(e: unknown): Promise<void> };
				}
			)._extensionRunner;
			slot().fg?.close();
			const before = state.connects;
			const argv = process.argv;
			// the flag is roost's, which xsession cannot read through getFlag: the command line says it
			process.argv = [...argv, "--bg", "count the files"];
			try {
				await runner.emit({ type: "session_start", reason: "startup" });
			} finally {
				process.argv = argv;
			}
			await new Promise((r) => setTimeout(r, 50));
			expect(existsSync(lock)).toBe(false);
			expect(state.connects).toBe(before);
			// after `--` the word is a message, not the flag: an ordinary start
			process.argv = [...argv, "--", "--bg", "x"];
			try {
				await runner.emit({ type: "session_start", reason: "startup" });
			} finally {
				process.argv = argv;
			}
			expect(existsSync(lock)).toBe(true);
		} finally {
			rmSync(work, { recursive: true, force: true });
		}
	});
});
