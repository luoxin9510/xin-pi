// Subagent children: the delegation the main session issues, what the child does with it, and /inbox.
import { afterEach, describe, expect, it } from "vitest";
import type { DaemonClient } from "xpi-roost";
import { CHILD_ENV, ChildLink, takeGrant } from "../../src/extensions/xsession/child.ts";
import { createXsessionExtension } from "../../src/extensions/xsession/index.ts";
import { slot } from "../../src/extensions/xsession/slot.ts";
import { createHarness, createTestUiContext, type Harness } from "./harness.ts";
import { FakeDaemon, resetSlot, type Setup, until, xsessionSession } from "./xsession-helpers.ts";

const harnesses: Harness[] = [];
const sessions: Setup[] = [];
const env = { depth: process.env.XPI_SUBAGENT_DEPTH };
afterEach(() => {
	for (const h of harnesses.splice(0)) h.cleanup();
	for (const s of sessions.splice(0)) s.harness.cleanup();
	if (env.depth === undefined) delete process.env.XPI_SUBAGENT_DEPTH;
	else process.env.XPI_SUBAGENT_DEPTH = env.depth;
	delete process.env[CHILD_ENV.socket];
	delete process.env[CHILD_ENV.token];
	resetSlot();
});

describe("takeGrant", () => {
	it("reads the socket and the token and deletes both from the environment", () => {
		const e: NodeJS.ProcessEnv = { [CHILD_ENV.socket]: "/tmp/d.sock", [CHILD_ENV.token]: "tok" };
		expect(takeGrant(e)).toEqual({ socket: "/tmp/d.sock", token: "tok" });
		expect(e[CHILD_ENV.token]).toBeUndefined();
		expect(e[CHILD_ENV.socket]).toBeUndefined();
	});
	it("is undefined without a delegation, and still cleans a half one", () => {
		const e: NodeJS.ProcessEnv = { [CHILD_ENV.token]: "tok" };
		expect(takeGrant(e)).toBeUndefined();
		expect(e[CHILD_ENV.token]).toBeUndefined();
	});
});

describe("ChildLink", () => {
	it("presents the token with xs-child and sends on that connection", async () => {
		const d = new FakeDaemon();
		const link = new ChildLink({ socket: "/s", token: "tok" }, async () => d as unknown as DaemonClient);
		await link.request("xs-list", {});
		expect(d.requests.map((r) => r.op)).toEqual(["xs-child", "xs-list"]);
		expect(d.requests[0]?.args).toEqual({ token: "tok" });
	});
	it("says the main session is not registered when no delegation was issued", async () => {
		const link = new ChildLink(undefined);
		await expect(link.request("xs-list", {})).rejects.toThrow("the main session is not registered");
	});
});

describe("a child process's xsession", () => {
	it("deletes the token from process.env at start, connects with xs-child, and sends as the main session (hops 1, replies go to main)", async () => {
		process.env.XPI_SUBAGENT_DEPTH = "1";
		process.env[CHILD_ENV.socket] = "/tmp/d.sock";
		process.env[CHILD_ENV.token] = "secret-token";
		const d = new FakeDaemon();
		const h = await createHarness({
			initialActiveToolNames: [],
			extensionFactories: [createXsessionExtension({ connectChild: async () => d as unknown as DaemonClient })],
		});
		harnesses.push(h);
		// the factory ran: the child's bash and its own children cannot inherit the token
		expect(process.env[CHILD_ENV.token]).toBeUndefined();
		expect(process.env[CHILD_ENV.socket]).toBeUndefined();
		await h.session.bindExtensions({ uiContext: createTestUiContext(), mode: "rpc" });
		await until(() => d.of("xs-child").length > 0);
		expect(d.of("xs-child")[0]).toEqual({ token: "secret-token" });
		const out = await slot().xsession!.send({ to: "api", message: "from a child" });
		expect(d.of("xs-send")[0]).toMatchObject({ to: "api", message: "from a child", hops: 1 });
		expect(out.content[0]?.text).toContain("Replies go to the main session, not to you.");
		// no idle notices
		const bare = await slot().xsession!.send({ to: "api", notify_when_idle: true });
		expect(bare.isError).toBe(true);
	});

	it("without a delegation the tools stay and report that the main session is not registered", async () => {
		process.env.XPI_SUBAGENT_DEPTH = "1";
		const h = await createHarness({
			initialActiveToolNames: [],
			extensionFactories: [createXsessionExtension({})],
		});
		harnesses.push(h);
		await h.session.bindExtensions({ uiContext: createTestUiContext(), mode: "rpc" });
		expect(h.session.getAllTools().some((t) => t.name === "SendMessage")).toBe(true);
		const out = await slot().xsession!.send({ to: "api", message: "x" });
		expect(out).toMatchObject({ isError: true });
		expect(out.content[0]?.text).toBe("cross-session messaging is unavailable: the main session is not registered.");
	});
});

describe("the main session's delegation", () => {
	it("asks the daemon for a token with its chain and gives the child the socket and the token", async () => {
		const d = new FakeDaemon();
		d.handlers["xs-delegate"] = () => ({ token: "tok-1" });
		const s = await xsessionSession({ daemon: d });
		sessions.push(s);
		const env = await slot().xsession!.childEnv();
		expect(env).toEqual({ [CHILD_ENV.socket]: "/tmp/none.sock", [CHILD_ENV.token]: "tok-1" });
		expect(d.of("xs-delegate")[0]).toEqual({ hops: 0 });
	});

	it("issues none when the main session is not registered, so the child's tools report unavailable", async () => {
		const s = await xsessionSession({ registered: false, mode: "print" });
		sessions.push(s);
		expect(await slot().xsession!.childEnv()).toEqual({});
	});
});

describe("/inbox", () => {
	const msg = (id: string, state: string, over: Record<string, unknown> = {}) => ({
		id,
		at: Date.now() - 120_000,
		direction: "in",
		peer: { address: "roost:3fa91c2e", name: "api" },
		state,
		preview: "please look at this",
		chars: 20,
		hops: 1,
		...over,
	});

	it("lists held, dropped and the last ten sent, and marks the unread count seen", async () => {
		const d = new FakeDaemon();
		d.handlers["xs-inbox"] = () => ({
			held: [msg("m-1", "held", { unverified: true })],
			dropped: [msg("m-2", "dropped", { reason: "duplicate" })],
			sent: Array.from({ length: 12 }, (_, i) => msg(`m-s${i}`, "delivered", { direction: "out" })),
			unread: 1,
		});
		const s = await xsessionSession({ daemon: d });
		sessions.push(s);
		await s.harness.session.prompt("/inbox");
		const text = s.notices.at(-1) as string;
		expect(text).toContain("Held (1)");
		expect(text).toContain("m-1 · from api · 2m ago · held unverified · please look at this");
		expect(text).toContain("Dropped (1)");
		expect(text).toContain("m-2 · from api · 2m ago · dropped (duplicate)");
		expect(text).toContain("Sent (last 10)");
		expect(text).not.toContain("m-s10");
		expect(d.of("xs-inbox")[0]).toEqual({ seen: true });
	});

	it("show, release and refuse go to the daemon; a bad subcommand says the usage", async () => {
		const d = new FakeDaemon();
		d.handlers["xs-inbox"] = (a) => ({
			held: [],
			dropped: [],
			sent: [],
			unread: 0,
			text: a.show ? "the full body" : undefined,
		});
		d.handlers["xs-release"] = (a) =>
			a.action === "release" ? { released: 2, refused: 0, remaining: 1 } : { released: 0, refused: 1 };
		const s = await xsessionSession({ daemon: d });
		sessions.push(s);
		await s.harness.session.prompt("/inbox show m-1");
		expect(s.notices.at(-1)).toBe("the full body");
		await s.harness.session.prompt("/inbox release all");
		expect(d.of("xs-release")[0]).toEqual({ id: "all", action: "release" });
		expect(s.notices.at(-1)).toBe("Released 2 messages. 1 stay held: 20 messages already wait for this session.");
		await s.harness.session.prompt("/inbox refuse m-3");
		expect(s.notices.at(-1)).toBe("Refused 1 message.");
		await s.harness.session.prompt("/inbox bogus");
		expect(s.notices.at(-1)).toContain("usage: /inbox");
	});

	it("says so when xsession is off", async () => {
		const s = await xsessionSession({ settings: { xsession: { enabled: false } } as never, registered: false });
		sessions.push(s);
		await s.harness.session.prompt("/inbox");
		expect(s.notices.at(-1)).toBe("messages between sessions are off in this session");
	});
});
