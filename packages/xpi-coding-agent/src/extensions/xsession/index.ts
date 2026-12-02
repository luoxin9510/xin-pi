/**
 * `builtin:xsession`: messages between this user's xpi sessions (spec .scratch/xpi-xsession/01-xsession.md).
 *
 * - `ListAgents`, and `SendMessage` when the subagent extension is not there (it owns the tool otherwise and calls
 *   `send` through the process-wide slot); the same two tools, sessions only, in a subagent child that has a delegation.
 * - A foreground session registers with the roost daemon (`register.ts`); a background session joins on its reporting
 *   connection (the worker role asks for the bindings in the slot); `-p` sends without an inbox.
 * - Push delivery, receipts and idle notices (`deliver.ts`), the wrapper (`wrap.ts`), the escape of the tag everywhere else
 *   (`escape.ts`), the hop chain (`chain.ts`), `/inbox` (`inbox.ts`).
 *
 * Registered before the relay built-in: the relay's `context_with_system` handler replaces the message list with a quote
 * of it, so the escape must have run first. Off with `-builtin:xsession`, `--no-xsession` or `xsession.enabled: false`.
 */

import type { XsEvent } from "xpi-roost";
import { acquireWriterLock, isRoostSession, isScratchSession, releaseWriterLock } from "xpi-roost/session";
import { getAgentDir } from "../../config.ts";
import type { ExtensionAPI, ExtensionContext } from "../../core/extensions/types.ts";
import { Chain } from "./chain.ts";
import { CHILD_ENV, ChildLink, takeGrant } from "./child.ts";
import { Delivery } from "./deliver.ts";
import { OwnerMarks, registerEscapes } from "./escape.ts";
import { INBOX_USAGE, inboxText, parseInbox, releaseText } from "./inbox.ts";
import { type Link, Unavailable } from "./link.ts";
import { type ForegroundDeps, ForegroundLink, type Handlers } from "./register.ts";
import { renderMessage, renderNotice } from "./render.ts";
import { readXsSettings, type XsSettings } from "./settings.ts";
import { slot, type ToolOut } from "./slot.ts";
import {
	childParameters,
	LIST_DESCRIPTION,
	listAgents,
	listOutputSchema,
	listParameters,
	SESSIONS_SEND_DESCRIPTION,
	type SessionsOnlyInput,
	sendToSession,
	sessionOutputSchema,
	sessionsOnlyParameters,
} from "./tools.ts";
import { MESSAGE_TYPE, NOTICE_TYPE, OWNER_TYPE } from "./wrap.ts";

export interface XsessionDeps {
	foreground?: ForegroundDeps;
	/** How a subagent child connects to the daemon (tests). */
	connectChild?: ConstructorParameters<typeof ChildLink>[1];
}

const WORKER_WAIT_MS = 3000;

/** `--bg <task>` or `--bg=<task>` on the command line (not `--bg-name`). */
const handsOverToDaemon = (args: string[]): boolean => {
	// after `--` everything is a message (`xpi -- --bg` asks the model about "--bg")
	const end = args.indexOf("--");
	return (end === -1 ? args : args.slice(0, end)).some((a) => a === "--bg" || a.startsWith("--bg="));
};
/** After a failed late registration attempt, turn boundaries do not try again for this long. */
const LATE_RETRY_COOLDOWN_MS = 30_000;

export function createXsessionExtension(deps: XsessionDeps = {}): (pi: ExtensionAPI) => void {
	return (pi) => xsession(pi, deps);
}

export default function xsession(pi: ExtensionAPI, deps: XsessionDeps = {}): void {
	const teammate = !!process.env.XPI_TEAM_DIR;
	const child = !!process.env.XPI_SUBAGENT_DEPTH;
	// A teammate keeps the subagent extension's team-only SendMessage; xsession adds nothing there.
	if (child && teammate) return;
	const s = slot();
	const grant = child ? takeGrant() : undefined;
	if (!child)
		pi.registerFlag("no-xsession", {
			type: "boolean",
			description: "Turn messages between sessions off for this run",
		});

	const chain = new Chain();
	const marks = new OwnerMarks();
	let ctxNow: ExtensionContext | undefined;
	let on = false;
	let settings: XsSettings = readXsSettings(undefined, undefined);
	/** Whether xsession is on, from the flag and the settings: asked at `session_start` and by the extensions that start earlier. */
	const compute = (): { on: boolean; settings: XsSettings } => {
		const st = readXsSettings(
			(pi.getGlobalSettings() as { xsession?: unknown }).xsession,
			(pi.getSettings() as { xsession?: unknown }).xsession,
		);
		return { on: st.enabled && pi.getFlag("no-xsession") !== true && process.platform !== "win32", settings: st };
	};
	let inbox = true;
	let childLink: ChildLink | undefined;
	let worker = false;

	const say = (text: string) => {
		const ctx = ctxNow;
		if (!ctx?.hasUI) return;
		try {
			ctx.ui.notify(text, "info");
		} catch {
			// a stale context after a session switch: nobody to tell
		}
	};

	const currentLink = (): Link | undefined => {
		if (worker) return s.worker?.joined() ? s.worker : undefined;
		if (child) return undefined;
		return s.fg?.registered ? s.fg : undefined;
	};

	const delivery = new Delivery({
		pi,
		link: currentLink,
		chain,
		ctx: () => ctxNow,
		say,
		onStatus: (status) => {
			if (!worker && !child && s.fg?.registered) void s.fg.request("xs-update", { status }).catch(() => {});
		},
	});

	const link = async (): Promise<Link> => {
		if (!on) throw new Unavailable("xsession is off in this session");
		if (child) return childLink ?? new ChildLink(undefined);
		if (worker) {
			const stop = Date.now() + WORKER_WAIT_MS;
			while (!s.worker?.joined() && Date.now() < stop) await new Promise((r) => setTimeout(r, 100));
			if (!s.worker?.joined()) throw new Unavailable("this session has not joined the background service");
			return s.worker;
		}
		const fg = s.fg;
		if (!fg) throw new Unavailable("not started");
		await fg.ensure();
		return fg;
	};

	const markSeen = () => {
		if (!delivery.unseen) return;
		delivery.unseen = false;
		const l = currentLink();
		if (l) void l.request("xs-inbox", { seen: true }).catch(() => {});
	};

	/** The owner gave input: the chain restarts, held aborted steers join the next run, the unread count goes. */
	const ownerActed = () => {
		chain.reset();
		try {
			pi.appendEntry(OWNER_TYPE, {});
		} catch {
			// no session to write to yet
		}
		delivery.flushLost();
		markSeen();
	};

	/**
	 * A session that started before the daemon registers as soon as the socket file exists: checked (a `stat`, no
	 * connect while it is missing) on every owner input and every turn boundary while unregistered. `ensure` keeps
	 * one registration in flight. Nothing here touches the prompt or the context.
	 */
	let lateFailedAt = 0;
	const registerIfDaemonUp = (boundary: boolean) => {
		const fg = s.fg;
		if (!on || child || worker || !fg || fg.registered || !inbox) return;
		// the turn boundaries wait out a cooldown after a failed attempt (a stale socket file, a daemon that will not
		// start): no process per boundary. An owner input is rare and always tries.
		if ((boundary && Date.now() - lateFailedAt < LATE_RETRY_COOLDOWN_MS) || !fg.socketExists()) return;
		// the file's lock may have been held by another process at session_start: look again (the daemon refuses without it)
		try {
			if (ctxNow && !lockSessionFile(ctxNow)) {
				lateFailedAt = Date.now(); // another process holds the file: the same cooldown as a refused registration
				return;
			}
		} catch {
			return; // a stale context after a session switch
		}
		void fg.ensure().catch(() => {
			lateFailedAt = Date.now();
		});
	};

	const sendRuntime = { child, link, nextHops: () => chain.next() };
	const sessionNames = async (): Promise<string[]> => {
		try {
			const r = await (await link()).request("xs-list", {});
			return r.sessions.map((x) => x.name);
		} catch {
			return [];
		}
	};

	// ---- what the other extensions reach through the slot -------------------------------------------------
	s.xsession = {
		isOn: () => compute().on,
		send: (args) => sendToSession(sendRuntime, args),
		sessionNames,
		ownerInput: (text) => {
			// only text that will reach `input` as a prompt is marked: a command runs before `input` and would leave a stale mark
			if (!text.startsWith("/")) marks.add(text);
			ownerActed();
		},
		ownerSeen: () => markSeen(),
		setBlocked: (blocked) => delivery.setBlocked(blocked),
		childEnv: async (): Promise<Record<string, string>> => {
			if (!on || child) return {};
			const l = currentLink();
			if (!l) return {};
			try {
				const r = await l.request("xs-delegate", { hops: chain.value });
				const path = worker ? s.worker?.socket : s.fg?.socketPath();
				return path ? { [CHILD_ENV.socket]: path, [CHILD_ENV.token]: r.token } : {};
			} catch {
				return {};
			}
		},
	};

	registerEscapes(pi, marks, () => on);

	if (!child) {
		pi.registerMessageRenderer(MESSAGE_TYPE, renderMessage);
		pi.registerMessageRenderer(NOTICE_TYPE, renderNotice);
		delivery.attach(pi);

		pi.on("input", (event) => {
			if (!on) return undefined;
			if (event.source === "interactive" || event.source === "rpc") {
				ownerActed();
				// started before the daemon and used no tool: an owner input finds the socket
				registerIfDaemonUp(false);
			}
			return undefined;
		});
		// the turn boundaries of a session that is still unregistered: a daemon started since is found
		pi.on("agent_start", () => registerIfDaemonUp(true));
		pi.on("turn_end", () => registerIfDaemonUp(true));
		pi.on("agent_end", () => registerIfDaemonUp(true));

		pi.on("session_info_changed", () => {
			const fg = s.fg;
			if (!on || worker || !fg?.registered) return;
			void fg.reregister().catch(() => {});
		});

		pi.registerCommand("inbox", {
			description: "Messages from other sessions: held, dropped and sent; release or refuse held ones",
			handler: async (args, ctx) => {
				const tell = (m: string, kind: "info" | "warning" | "error" = "info") => ctx.ui.notify(m, kind);
				if (!on) return tell("messages between sessions are off in this session", "warning");
				const action = parseInbox(args);
				if (action.kind === "usage") return tell(INBOX_USAGE, "warning");
				try {
					const l = await link();
					if (action.kind === "list") {
						tell(inboxText(await l.request("xs-inbox", { seen: true })));
						delivery.unseen = false;
					} else if (action.kind === "show") {
						const r = await l.request("xs-inbox", { show: action.id });
						tell(r.text ?? `no message ${action.id} here (it may have been delivered, refused or expired)`);
					} else {
						tell(releaseText(await l.request("xs-release", { id: action.id, action: action.kind }), action.kind));
					}
				} catch (err) {
					tell(`inbox: ${(err as Error).message}`, "error");
				}
			},
		});
	}

	// ---- the session --------------------------------------------------------------------------------------
	const who = (ctx: ExtensionContext): Handlers => ({
		who: () => ({
			file: ctx.sessionManager.getSessionFile(),
			name: pi.getSessionName(),
			cwd: ctx.cwd,
			inbound: settings.inbound,
			inbox,
		}),
		onEvent: (e: XsEvent) => delivery.onEvent(e),
		onRegistered: () => {
			const status = delivery.currentStatus();
			if (status !== "idle" && s.fg?.registered) void s.fg.request("xs-update", { status }).catch(() => {});
		},
	});

	const registerTools = (ctx: ExtensionContext) => {
		const sessionId = ctx.sessionManager.getSessionId();
		pi.registerTool({
			name: "ListAgents",
			label: "ListAgents",
			effect: "read",
			exposure: "codemode",
			description: LIST_DESCRIPTION,
			parameters: listParameters,
			outputSchema: listOutputSchema,
			async execute(_id: string, params: { cursor?: string }): Promise<ToolOut> {
				return listAgents(link, () => (child ? [] : (s.subagent?.agents(sessionId) ?? [])), params.cursor);
			},
		});
		// The subagent extension owns SendMessage whenever it is on; this is the sessions-only one.
		if (!child && s.subagent) return;
		pi.registerTool({
			name: "SendMessage",
			label: "SendMessage",
			effect: "write",
			exposure: "codemode",
			description: SESSIONS_SEND_DESCRIPTION,
			parameters: child ? childParameters : sessionsOnlyParameters,
			outputSchema: sessionOutputSchema,
			async execute(_id: string, params: SessionsOnlyInput): Promise<ToolOut> {
				return sendToSession(sendRuntime, params);
			},
		});
	};

	/**
	 * The session file's write lock, taken here before any registration. The daemon verifies a registration by that lock
	 * (the file's `.lock` names this process), and the roost extension takes it in its own `session_start` handler,
	 * which runs after this one (extension order, and the memory extension between awaits real I/O): without this, the
	 * registration could reach the daemon first and be refused. `acquireWriterLock` is re-entrant for this process, so
	 * roost's later `lock()` finds it and still owns the release. A lock the roost extension never takes (`-builtin:roost`)
	 * is released here: when the file changes and at shutdown. Releasing twice is harmless (only our own lock is removed).
	 * False when another live process holds the file: nothing is registered, as the daemon would refuse it.
	 */
	let lockedFile: string | undefined;
	const unlockFile = () => {
		if (!lockedFile) return;
		try {
			releaseWriterLock(lockedFile);
		} catch {
			// the directory went away with the session
		}
		lockedFile = undefined;
	};
	const lockSessionFile = (ctx: ExtensionContext): boolean => {
		if (process.platform === "win32") return true; // roost does not run there, and the daemon is not asked
		const file = ctx.sessionManager.getSessionFile();
		if (!file) return true; // --no-session: verified by pid and start time, no file
		if (lockedFile && lockedFile !== file) unlockFile();
		// a /bg hand-off passes through a scratch session that is never locked
		if (isScratchSession(file, getAgentDir())) return true;
		try {
			if (!acquireWriterLock(file).ok) return false;
		} catch {
			return false; // an unwritable session directory
		}
		lockedFile = file;
		return true;
	};

	pi.on("session_start", async (event, ctx) => {
		// `xpi --bg <task>`: this process only hands the task to the daemon and exits (roost's `session_start` does it, and
		// takes no write lock: the daemon starts the session file itself). It must neither lock the file nor register. The
		// flag belongs to the roost extension, which `getFlag` does not let this one read: the command line is checked
		// (assumed to be the xpi CLI's; an SDK host that embeds xpi has its own argv and no --bg).
		if (!child && event.reason === "startup" && handsOverToDaemon(process.argv.slice(2))) return;
		ctxNow = ctx;
		const printLike = ctx.mode === "print" || ctx.mode === "json";
		({ on, settings } = compute());
		inbox = !printLike || settings.printInbox;
		worker = !child && isRoostSession();
		s.workerEvents = undefined;
		if (!on) {
			// turned off by a setting or a project's tightening, then /reload or /new: nothing stays registered
			s.fg?.close();
			s.fg = undefined;
			return;
		}
		if (ctx.hasUI) for (const w of settings.warnings) ctx.ui.notify(w, "warning");
		else for (const w of settings.warnings) process.stderr.write(`xsession: ${w}\n`);
		// the branch, not every entry: after a fork to a branch without the message a redelivery is delivered, not acked as held
		delivery.reset(ctx.sessionManager.getBranch());
		chain.rebuild(ctx.sessionManager.getBranch());
		registerTools(ctx);

		if (child) {
			childLink = new ChildLink(grant, deps.connectChild);
			if (grant) void childLink.ensure().catch(() => {});
			return;
		}
		if (worker) {
			s.workerEvents = {
				join: () => ({ inbound: settings.inbound, inbox: true }),
				onEvent: (e) => delivery.onEvent(e as XsEvent),
				onUnsupported: (m) => ctx.hasUI && ctx.ui.notify(`xsession: ${m}: run xpi roost restart`, "warning"),
			};
			return;
		}
		if (!s.fg) s.fg = new ForegroundLink(who(ctx), deps.foreground);
		else s.fg.rebind(who(ctx), deps.foreground ?? {});
		const fg = s.fg;
		if (!lockSessionFile(ctx)) return;
		if (fg.registered)
			// refused (the file's lock, a claim): the link is then unregistered and a turn boundary tries again
			void fg.reregister().catch(() => {});
		else if (inbox && fg.socketExists()) void fg.ensure().catch(() => {});
	});

	pi.on("session_shutdown", (event) => {
		delivery.reset([]);
		childLink?.close();
		childLink = undefined;
		ctxNow = undefined;
		unlockFile();
		// a new, resumed or forked session keeps the connection and registers again; only leaving closes it
		if (event.reason === "quit" && s.fg) {
			s.fg.close();
			s.fg = undefined;
		}
	});
}
