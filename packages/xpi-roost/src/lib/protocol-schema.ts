// M75: the protocol's ops, once. A schema (schema.ts) per op's arguments and result is the
// source of the TypeScript types (protocol.ts re-exports them), of the op reference in
// docs/protocol.md (npm run docs:protocol), and of the daemon's entry check (M76, M77:
// every op; a field marked loose is not checked, a `message` is the words the daemon said
// before).
import type { RoostEvent } from "./events.ts";
import {
	arr as arrS,
	bool as boolS,
	check,
	type Infer,
	literal,
	loose,
	nullable as nullableS,
	num as numS,
	obj as objS,
	oneOf as oneOfS,
	opaque,
	optional,
	rec,
	relax,
	type Schema,
	str as strS,
} from "./schema.ts";
import type { UsageInfo } from "./usage.ts";

// -- helpers ------------------------------------------------------------------------------

type Opts = { description?: string };
const d = (description?: string) => (description ? { description } : {});
const str = (description?: string, o: { maxLength?: number; minLength?: number; pattern?: string } = {}) =>
	strS({ ...d(description), min: o.minLength, max: o.maxLength, pattern: o.pattern });
const num = (description?: string) => numS(d(description));
const int = (description?: string, o: { min?: number } = {}) => numS({ ...d(description), int: true, min: o.min });
const bool = (description?: string) => boolS(d(description));
const nullable = <T extends Schema>(t: T, description?: string) => nullableS(t, d(description));
/** A string that is one of these (the doc lists the values). */
const oneOf = <const T extends string>(values: readonly T[], description?: string) => oneOfS(values, d(description));
const lit = literal;
const arr = <T extends Schema>(t: T, description?: string) => arrS(t, d(description));
const obj = <P extends Parameters<typeof objS>[0]>(properties: P, o: Opts = {}) => objS(properties, o);
const opt = optional;
/** M76: a non-empty string; refused with these words. */
const need = (message: string, description?: string) => strS({ ...d(description), min: 1, message });
/** M76: a string with something in it once trimmed; refused with these words. */
const filled = (message: string, description?: string, o: { max?: number; maxBy?: "cut" | "op" } = {}) =>
	strS({ ...d(description), min: 1, trim: true, message, ...o });
/** M76: a string argument that is refused, when it is not one, with these words (a field the daemon does not just take). */
const word = (message: string, description?: string, o: { max?: number } = {}) =>
	strS({ ...d(description), ...o, message });
/** M76: a value from a list, refused with these words. */
const oneWord = <const T extends string>(values: readonly T[], message: string, description?: string) =>
	oneOfS(values, { ...d(description), message });
/** A type another module owns (its interface stays there); the doc names it. */
const domain = <T>(title: string, description: string) => opaque<T>(title, description);

// -- shared values ------------------------------------------------------------------------

export const JOB_STATES = ["working", "blocked", "done", "failed", "stopped"] as const;
const JobStateNameS = oneOf(JOB_STATES);
const JobStatusS = nullable(oneOf(["busy", "waiting", "idle"]));
const WaitingForS = nullable(
	oneOf(
		["dialog", "question", "first-prompt", "wake"],
		'"wake": the session waits for a time or a check (state working, status waiting). A client must treat a value it does not know as null.',
	),
);
const DispatchOriginS = oneOf(["bg", "dispatch", "adopt", "fork"]);
export type JobStateName = Infer<typeof JobStateNameS>;
export type JobStatus = Infer<typeof JobStatusS>;
export type WaitingFor = Infer<typeof WaitingForS>;
export type DispatchOrigin = Infer<typeof DispatchOriginS>;
export const REPLY_MODES = ["steer", "followUp"] as const;
/** M28: "steer" joins the work under way, after its current tool calls; "followUp" waits until it is done. */
const ReplyModeS = oneOf(
	REPLY_MODES,
	`"steer" joins the work under way, after its current tool calls; "followUp" waits until it is done`,
);
export type ReplyMode = Infer<typeof ReplyModeS>;

export const ContextInfoS = obj(
	{
		tokens: nullable(num(), "Estimated tokens in context; null right after a compaction, until the next reply."),
		window: num(),
		percent: nullable(num(), "0-100; null when tokens is unknown."),
	},
	{ description: "M8: how full the session's context window is (xpi's ctx.getContextUsage())." },
);
export type ContextInfo = Infer<typeof ContextInfoS>;

const UsageInfoS = domain<UsageInfo>("UsageInfo", "M24: what a session spent (usage.ts).");

export const JobRowSchema = obj({
	id: str(),
	cwd: str(),
	kind: oneOf(["pi", "shell"]),
	startedAt: num(),
	state: JobStateNameS,
	pid: nullable(num()),
	status: JobStatusS,
	waitingFor: WaitingForS,
	sessionFile: str(),
	name: str(),
	endedAt: nullable(num()),
	summary: nullable(str(), "Row text: a status sentence while working, the result or question after."),
	question: nullable(str()),
	choices: arr(str()),
	model: nullable(str()),
	thinking: nullable(str(), "M8: the worker's thinking level (or the one it was started with)."),
	context: nullable(
		ContextInfoS,
		"M8: context window use as last reported; null for shell jobs and before the first report.",
	),
	usage: opt(
		nullable(
			UsageInfoS,
			"M24: what the session spent, as last reported (absent before it reports, or from older workers).",
		),
	),
	error: nullable(str()),
	stateSince: num('When the job entered its current state (for "waiting 3m").'),
	reaped: bool("DM-4: stopped for idleness; attaching or replying starts it again."),
	pinned: bool("AV-K7: listed first and never reaped."),
	order: nullable(num(), "AV-K13: the user's position within its group, or null when never moved."),
	orderKey: nullable(str(), "The section the order belongs to (a state group or `dir:<cwd>`); stale elsewhere."),
	capabilities: opt(arr(str(), "M31: what its agent said it can do in its hello (absent: it never said).")),
	restarting: opt(
		bool(
			"Spec 03: true while the daemon restarts it onto the installed build (from before its process is ended until the new one is up, or the start failed). Absent otherwise.",
		),
	),
	build: opt(
		str(
			"Spec 03: the build id of the code its process runs, from its hello (absent: not running, or its agent did not say).",
		),
	),
	task: opt(nullable(str(), "M48: the task it was started on (one line, at most 200 characters).")),
	queued: opt(num("M48: user replies waiting for it.")),
	schedule: opt(nullable(str(), "Phase 2: the schedule that started it (absent or null: none).")),
	unread: opt(num("xsession: held messages plus delivered ones its owner has not seen (absent: none).")),
});
export type JobRow = Infer<typeof JobRowSchema>;

export const WakeInfoS = obj(
	{
		at: num("When the wait ends: its time, or the deadline of its check (epoch ms)."),
		next: num("When it is next looked at: the next check, or the time (epoch ms)."),
		every: opt(num("How often its check runs (ms); absent: no check.")),
		reason: str(),
	},
	{ description: "Spec 02: the wait a session's run ended with (tools.wait)." },
);
export type WakeInfo = Infer<typeof WakeInfoS>;

export const WorkerReportSchema = obj(
	{
		state: oneOf(["working", "blocked", "done", "failed"]),
		status: oneOf(["busy", "waiting", "idle"]),
		waitingFor: WaitingForS,
		summary: nullable(str()),
		question: nullable(str()),
		choices: arr(str()),
		tool: nullable(str()),
		error: nullable(str()),
		name: nullable(str()),
		model: nullable(str()),
		thinking: opt(nullable(str(), "M8; absent from workers before 0.1.5.")),
		context: opt(nullable(ContextInfoS)),
		usage: opt(nullable(UsageInfoS, "M24: absent from workers before 0.1.11.")),
		attachSignal: opt(bool("The worker reacts to the host's SIGUSR2 attach signal (AT-5).")),
		wake: opt(
			nullable(
				WakeInfoS,
				'Spec 02: the pending wait, with waitingFor "wake" (absent or null: none). The daemon may end the worker until next.',
			),
		),
	},
	{ description: "What a worker reports about itself (full snapshot every time)." },
);
export type WorkerReport = Infer<typeof WorkerReportSchema>;

export const DispatchArgsSchema = obj(
	{
		kind: opt(oneOf(["pi", "shell"], 'DI-6: "shell" runs `command` without xpi (no session file).')),
		cwd: str(),
		sessionFile: str(),
		command: arr(str()),
		env: rec(str()),
		name: str(),
		model: opt(str()),
		thinking: opt(str()),
		workspaceEnv: opt(
			oneOf(
				["shell", "direnv", "off"],
				"M20: how the worker's environment follows its workspace (absent: as carried).",
			),
		),
		envDeny: opt(arr(str(), "M20: names (or `PREFIX*`) a workspace's environment may not set.")),
		envForce: opt(arr(str(), "M20: names that pass envDeny (envAllowList).")),
		origin: DispatchOriginS,
		piVersion: opt(str()),
		requestId: opt(
			strS({
				description:
					"M36: a resend with the same id returns the job the first one made (one not of this form is refused).",
				pattern: "^[A-Za-z0-9_.:-]{1,64}$",
				message: "requestId: 1-64 of A-Z a-z 0-9 _ . : -",
			}),
		),
	},
	{ description: "A session to start." },
);
export type DispatchArgs = Infer<typeof DispatchArgsSchema>;

export const ScheduleRowSchema = obj(
	{
		name: str(),
		when: str(
			'The rule as written: `every 2h`, `daily 09:00`, `weekdays 09:00`, `weekly mon 09:00`, `cron "..."`, `manual`.',
		),
		task: nullable(str()),
		cwd: str(),
		model: nullable(str()),
		thinking: nullable(str()),
		paused: bool(),
		nextAt: nullable(num(), "The next run (ms epoch); null while paused and for `manual`."),
		lastRunAt: nullable(num()),
		lastJob: nullable(str(), "The job of its last run."),
		lastRunWhy: nullable(
			oneOf(["due", "catch-up", "now"], "Why its last run started: on its slot, a missed slot, or asked."),
		),
		lastSkip: nullable(
			obj({ at: num(), why: str() }),
			"Why its last slot or run-now did not start (the previous run still working, a missing directory, an error).",
		),
	},
	{ description: "Phase 2: a schedule, as the hub and `xpi roost schedule list` show it." },
);
export type ScheduleRow = Infer<typeof ScheduleRowSchema>;

const ScheduleName = need("name required", "A letter or digit, then up to 39 of A-Z a-z 0-9 _ . -.");
const ScheduleLaunch = loose(DispatchArgsSchema);

export const DaemonStatusSchema = obj({
	pid: num(),
	version: str(),
	socketDir: str(),
	liveJobs: num(),
	totalJobs: num(),
	build: opt(str("Spec 03: the build id of the code this daemon runs (absent: unknown, as from sources).")),
	ptyError: nullable(str()),
	startedAt: num(),
});
export type DaemonStatus = Infer<typeof DaemonStatusSchema>;

export const HelloArgsSchema = obj(
	{
		protocol: numS({
			description: "The highest protocol version the agent speaks.",
			int: true,
			min: 1,
			message: "protocol must be a version number",
		}),
		agent: opt(loose(obj({ name: str(), version: opt(str()), build: opt(str()) }))),
		capabilities: opt(
			loose(
				arr(
					str(),
					"What the agent can do (AGENT_CAPABILITIES); unknown ones are ignored (and what is not a string).",
				),
			),
		),
	},
	{ description: "M31: an agent says which protocol and capabilities it has, before it reports." },
);
export type HelloArgs = Infer<typeof HelloArgsSchema>;

export const HelloResultSchema = obj({
	protocol: int(),
	daemon: obj({ name: lit("roost"), version: str() }),
	capabilities: arr(
		str(),
		"What the daemon offers agents (the ops beyond report, ack and hello): DAEMON_CAPABILITIES.",
	),
});
export type HelloResult = Infer<typeof HelloResultSchema>;

// -- xsession (spec .scratch/xpi-xsession/01-xsession.md) ---------------------------------

export const INBOUND_MODES = ["accept", "hold", "refuse"] as const;
const InboundS = oneOf(
	INBOUND_MODES,
	"The receiver's policy for messages from other sessions (tightening order accept < hold < refuse).",
);
export type InboundMode = Infer<typeof InboundS>;
export const AGENT_STATUSES = ["busy", "idle", "blocked", "ended", "reaped", "off"] as const;
export type AgentStatus = (typeof AGENT_STATUSES)[number];
/** The states a foreground session reports with `xs-update`. */
export const LIVE_STATUSES = ["busy", "idle", "blocked"] as const;
export type LiveStatus = (typeof LIVE_STATUSES)[number];

const PeerS = obj({ address: str(), name: str() });

export const AgentRowSchema = obj(
	{
		address: str("`roost:<8 hex>`."),
		name: str("A label, sanitised, at most 80 characters."),
		ref: str("The last 6 characters of the address's id; `name [ref]` tells two sessions of one name apart."),
		type: oneOf(["background", "foreground"]),
		status: oneOf(
			AGENT_STATUSES,
			'"blocked": waiting for an answer or a dialog (a foreground session also during a `/bg` hand-off); "reaped": a background session the daemon stopped for being idle; "off": a live background session that joined with inbox false or said in its hello it has no xsession (sends to it are refused); one that has not joined yet is listed by its state and takes messages.',
		),
		cwd: str(),
		summary: nullable(str(), "One line, at most 120 characters."),
		inbound: InboundS,
	},
	{ description: "xsession: a session another session can message, as `xs-list` shows it." },
);
export type AgentRow = Infer<typeof AgentRowSchema>;

export const SEND_STATUSES = [
	"queued",
	"held",
	"mailbox",
	"subscribed",
	"refused",
	"dropped",
	"offline",
	"not_found",
	"ambiguous",
] as const;
export const DROP_REASONS = [
	"duplicate",
	"rate",
	"full",
	"hops",
	"held_full",
	"mailbox_full",
	"too_long",
	"self",
] as const;
export const REFUSE_REASONS = ["policy", "off", "watches_full"] as const;

export const SendResultSchema = obj(
	{
		status: oneOf(SEND_STATUSES),
		id: opt(str("The message id, `m-<8 hex>`.")),
		to: opt(obj({ address: str(), name: str(), ref: str() })),
		target: opt(
			oneOf(
				["busy", "idle", "ended", "reaped", "restarting"],
				'The receiver\'s state when queued or kept ("reaped" is a kind of ended session; "restarting": it crashed and the daemon restarts it by itself, the message waits for that).',
			),
		),
		reason: opt(
			str(
				"For `dropped`: duplicate, rate, full, hops, held_full, mailbox_full, too_long or self. For `refused`: policy, off or watches_full (a bare subscription while 20 idle notices are pending). With a message that was queued, held or kept and `subscribed: false`: watches_full, or unauthorized for a subagent child (the message went, the subscription did not).",
			),
		),
		candidates: opt(arr(AgentRowSchema, "For `ambiguous`: the sessions the name matches.")),
		chars: opt(int("For `too_long`: the message's length.")),
		subscribed: opt(
			bool(
				"An idle notice was asked for together with a message that was queued, held or kept: true when it is pending, false (with reason `watches_full`) when 20 already are.",
			),
		),
		expiresAt: opt(num("When a held, queued or kept message expires (epoch ms).")),
	},
	{ description: "xsession: what a send came to. Nothing sent is a result, not an error." },
);
export type SendResult = Infer<typeof SendResultSchema>;

export const MSG_STATES = [
	"queued",
	"held",
	"delivered",
	"released",
	"denied",
	"expired",
	"failed",
	"dropped",
	"refused",
] as const;
export type MsgState = (typeof MSG_STATES)[number];

export const MsgRowSchema = obj(
	{
		id: str(),
		at: num(),
		direction: oneOf(["in", "out"]),
		peer: PeerS,
		state: oneOf(MSG_STATES),
		reason: opt(str()),
		preview: str("The first line, at most 200 characters."),
		chars: num(),
		hops: num(),
		unverified: opt(bool("The sender's identity was not verified by the daemon.")),
	},
	{ description: "xsession: a message as `/inbox` lists it." },
);
export type MsgRow = Infer<typeof MsgRowSchema>;

export const NOTE_KINDS = [
	"delivered",
	"held",
	"released",
	"denied",
	"expired",
	"failed",
	"idle",
	"ended",
	"idle-expired",
] as const;
export type NoteKind = (typeof NOTE_KINDS)[number];

const XsIdent = obj({ address: str(), name: str(), ref: str(), verified: bool(), held: int(), queued: int() });

// -- the ops ------------------------------------------------------------------------------

const Empty = obj({});

/** Every op's arguments. */
export const ArgSchemas = {
	ping: Empty,
	hello: HelloArgsSchema,
	list: obj({ all: opt(loose(bool())), cwd: opt(loose(str())) }),
	// M77: a resend with the same requestId returns the first job before anything else is read, so
	// only the id's form (and that there are arguments) is checked here; the rest in dispatch()
	dispatch: relax(
		DispatchArgsSchema,
		{ requestId: DispatchArgsSchema.properties!.requestId! },
		{ message: "missing args" },
	),
	stop: obj({ id: need("id required") }),
	rm: obj({ id: need("id required") }),
	resolve: obj({ query: need("query required") }),
	status: Empty,
	shutdown: obj({ keepWorkers: opt(loose(bool())) }),
	subscribe: Empty,
	// M76: loose: id and token are checked against the job first (not_found, unauthorized), and a
	// report for a job that ended is taken whatever it says
	report: obj({ id: loose(str()), token: loose(str()), report: loose(WorkerReportSchema) }),
	reply: obj(
		{
			id: need("id required"),
			text: filled("empty reply"),
			mode: opt(loose(ReplyModeS)),
			requestId: opt(
				strS({
					description: "M36: makes a resend safe: the same id is taken once (the first answer is given again).",
					pattern: "^[A-Za-z0-9_.:-]{1,64}$",
					message: "requestId: 1-64 of A-Z a-z 0-9 _ . : -",
				}),
			),
		},
		{
			description:
				"M28: a reply to a working session steers into its current work (xpi's Enter) or waits for it to finish (Alt+Enter); absent: waits.",
		},
	),
	ack: obj(
		{ id: loose(str()), token: loose(str()), seq: loose(int()) },
		{ description: "Worker to daemon: the replies up to this seq were handed to the session." },
	),
	respawn: obj(
		{
			id: opt(loose(str("Required unless `all`."))),
			all: opt(loose(bool())),
			restart: opt(loose(bool())),
			prompt: opt(loose(str())),
			ids: opt(
				arrS(need("ids must be job ids"), {
					message: "ids must be job ids",
					description:
						"Spec 03: restart exactly these running xpi sessions, in this order (not with `id` or `all`); one not running comes back with an error.",
				}),
			),
			last: opt(
				objS(
					{
						id: need("last.id must be a job id"),
						prompt: opt(loose(str("Replaces the continue prompt of this session's new process."))),
					},
					{
						description: "Spec 03: this session, which must be in `ids`, is restarted after the others.",
						message: "last must be {id, prompt?}",
					},
				),
			),
		},
		{
			description:
				"Start an ended job again from its session file; `restart` also restarts a live one. `ids` (with `last`) restarts live sessions in order and runs to the end even when the caller's connection is gone.",
		},
	),
	pin: obj({ id: need("id required"), pinned: loose(bool()) }),
	rename: obj({ id: need("id required"), name: filled("empty name", "Spaces folded; cut at 200 characters.") }),
	reorder: obj(
		{ ids: arrS(need("ids must be job ids"), { message: "ids must be job ids" }), key: need("key required") },
		{ description: "AV-K13: these jobs, in this order (the rest of their group keeps its place)." },
	),
	events: obj(
		{
			after: opt(numS({ message: "after must be a number" })),
			limit: opt(numS({ message: "limit must be a number" })),
			id: opt(need("id must be a job id")),
		},
		{ description: "M43: the event feed (what happened), with a cursor: `after` the seq last seen." },
	),
	schedules: Empty,
	"schedule-add": obj(
		{
			name: ScheduleName,
			when: need("when required"),
			task: opt(loose(str("The first prompt, at most 64 KiB."))),
			launch: ScheduleLaunch,
		},
		{
			description:
				"Phase 2: a schedule. `launch` is an xpi dispatch whose sessionFile holds `{{run}}` (each run's own file), built by the caller, environment included.",
		},
	),
	"schedule-edit": obj(
		{
			name: ScheduleName,
			when: opt(loose(str("A new rule: the anchor is now and nextAt its first slot after now."))),
			task: opt(loose(str())),
			launch: ScheduleLaunch,
		},
		{ description: "Phase 2: the launch built again by the editing process; its directory cannot change." },
	),
	"schedule-rm": obj({ name: ScheduleName }),
	"schedule-pause": obj(
		{ name: ScheduleName, paused: opt(loose(bool("true pauses; anything else resumes, counted from now."))) },
		{ description: "Phase 2: pause or resume a schedule." },
	),
	"schedule-run": obj(
		{ name: ScheduleName },
		{
			description:
				"Phase 2: a run at once, also paused or manual, nextAt unmoved; busy while the previous run works.",
		},
	),
	// xsession: messages between sessions (spec 01-xsession). Messages come from the daemon's table, never from the arguments.
	"xs-register": obj(
		{
			session: opt(
				word(
					"session must be a file path",
					"The session file; the address follows it. Without one (`--no-session`, `-p` in memory) the daemon checks only `pid`, and `start` when given.",
					{ max: 4096 },
				),
			),
			pid: numS({ description: "The process.", int: true, min: 1, message: "pid must be a process id" }),
			start: opt(
				word(
					"start must be a process start time",
					"The process's start time as `ps -o lstart=` prints it (checked against the process when given).",
					{ max: 100 },
				),
			),
			name: strS({
				description: "The session's name, sanitised.",
				min: 1,
				max: 80,
				maxBy: "cut",
				message: "name required",
			}),
			cwd: strS({
				description: "The session's directory.",
				min: 1,
				max: 4096,
				maxBy: "cut",
				message: "cwd required",
			}),
			inbound: oneWord(
				INBOUND_MODES,
				"inbound must be accept, hold or refuse",
				"The effective inbound policy of this session.",
			),
			inbox: boolS({
				description: "false: sends only (print mode); not listed and takes no deliveries.",
				message: "inbox must be a boolean",
			}),
			build: opt(word("build must be a build id", "The build id of the code it runs.", { max: 100 })),
			address: opt(
				word(
					"address must be roost:f followed by 7 hex",
					"The address to take again (a session without a file): `roost:f<7 hex>`.",
					{ max: 40 },
				),
			),
			secret: opt(
				word(
					"secret must be a registration secret",
					"The registration secret of an earlier registration of this address.",
					{ max: 128 },
				),
			),
		},
		{
			description:
				"xsession: a foreground session registers (its connection becomes a foreground caller). The address is `roost:f<7 hex of the SHA-256 of the session file path>`, or random. The first registration of an address returns a secret; a claim on an address in use needs it.",
		},
	),
	"xs-join": obj(
		{
			inbound: oneWord(INBOUND_MODES, "inbound must be accept, hold or refuse", "The effective inbound policy."),
			inbox: boolS({ description: "false: the session takes no messages.", message: "inbox must be a boolean" }),
		},
		{
			description:
				"xsession: a background session joins on its reporting connection (after `report`); carries no token.",
		},
	),
	"xs-update": obj(
		{
			name: opt(
				strS({
					description: "A foreground session's new name.",
					min: 1,
					max: 80,
					maxBy: "cut",
					message: "name required",
				}),
			),
			cwd: opt(strS({ min: 1, max: 4096, maxBy: "cut", message: "cwd must not be empty" })),
			inbound: opt(oneWord(INBOUND_MODES, "inbound must be accept, hold or refuse")),
			status: opt(
				oneWord(
					LIVE_STATUSES,
					"status must be busy, idle or blocked",
					"A foreground session's state; a background session's comes from its reports.",
				),
			),
		},
		{ description: "xsession: what changed in the caller's own registration." },
	),
	"xs-list": obj({
		cursor: opt(
			word("cursor must be the next of a previous result", "The `next` of a previous result.", { max: 20 }),
		),
	}),
	"xs-send": obj(
		{
			to: filled("to required", "A name, `name [ref]` or `roost:<8 hex>`; exact, case-sensitive.", {
				max: 300,
				maxBy: "cut",
			}),
			message: opt(
				strS({
					description:
						"Trimmed; longer than 16,000 characters is `dropped: too_long`. Required unless `notify_when_idle`.",
					min: 1,
					max: 16000,
					trim: true,
					maxBy: "op",
					message: "message is empty",
				}),
			),
			summary: opt(
				strS({
					description: "One line for the receiver's list.",
					max: 200,
					maxBy: "cut",
					message: "summary must be text",
				}),
			),
			notify_when_idle: opt(
				boolS({
					description: "One notice when the target next goes idle or ends.",
					message: "notify_when_idle must be a boolean",
				}),
			),
			hops: numS({
				description: "The chain length this message carries, set by the sending extension (chain + 1).",
				int: true,
				min: 1,
				max: 64,
				message: "hops must be a number from 1 to 64",
			}),
		},
		{ description: "xsession: a message to another session, or an idle subscription." },
	),
	"xs-ack": obj(
		{
			id: need("id required", "A message id (`m-...`) or a note id (`n-...`)."),
			outcome: opt(
				oneWord(
					["delivered", "held", "refused", "failed"],
					"outcome must be delivered, held, refused or failed",
					"For a message; absent for a note.",
				),
			),
			reason: opt(word("reason must be text", undefined, { max: 500 })),
		},
		{
			description:
				"xsession: the receiver took a message into its context (`delivered`), holds it, turned it down; or got a note.",
		},
	),
	"xs-inbox": obj(
		{
			show: opt(
				word(
					"show must be a message id",
					"A message id: its body comes back in `text` when it is still held or kept.",
					{ max: 40 },
				),
			),
			seen: opt(
				boolS({
					description: "The owner saw the delivered messages: the unread count restarts.",
					message: "seen must be a boolean",
				}),
			),
		},
		{ description: "xsession: the caller's held, dropped and sent messages." },
	),
	"xs-release": obj(
		{
			id: need("id required", 'A held message id, or "all".'),
			action: oneWord(["release", "refuse"], "action must be release or refuse"),
		},
		{ description: "xsession: the owner releases or refuses held messages." },
	),
	"xs-delegate": obj(
		{
			hops: numS({
				description: "The main session's chain now.",
				int: true,
				min: 0,
				max: 64,
				message: "hops must be a number from 0 to 64",
			}),
		},
		{ description: "xsession: a token for a subagent child, bound to the caller's registration." },
	),
	"xs-child": obj(
		{ token: need("token required") },
		{
			description: "xsession: a subagent child's connection speaks for its main session (xs-list and xs-send only).",
		},
	),
};

const NameId = obj({ id: str(), name: str() });

/** Every op's result. */
export const ResultSchemas = {
	ping: obj({ pid: num(), version: str() }),
	hello: HelloResultSchema,
	list: obj({ jobs: arr(JobRowSchema) }),
	dispatch: NameId,
	stop: obj({ id: str() }),
	rm: obj({ id: str() }),
	resolve: obj({ id: str() }),
	status: DaemonStatusSchema,
	shutdown: Empty,
	subscribe: Empty,
	report: Empty,
	reply: obj({
		delivered: bool("handed to the live worker"),
		saved: bool("kept for its next start (PK-5)"),
		stopped: opt(bool()),
		respawned: opt(bool()),
		error: opt(str()),
		duplicate: opt(bool()),
	}),
	ack: Empty,
	respawn: obj({ results: arr(obj({ id: str(), started: bool(), error: opt(str()) })) }),
	pin: obj({ id: str(), pinned: bool() }),
	rename: obj({ id: str(), name: str() }),
	reorder: Empty,
	events: obj({ events: arr(domain<RoostEvent>("RoostEvent", "An event of the feed (events.ts).")), cursor: num() }),
	schedules: obj({
		schedules: arr(ScheduleRowSchema),
		problem: opt(
			str("The file could not be read when the daemon started: where it was moved; the daemon started with none."),
		),
		unread: opt(
			num("Entries of the file this daemon cannot run (bad, or from a newer xpi): kept in the file as they are."),
		),
	}),
	"schedule-add": ScheduleRowSchema,
	"schedule-edit": ScheduleRowSchema,
	"schedule-rm": obj({ name: str() }),
	"schedule-pause": ScheduleRowSchema,
	"schedule-run": obj({ name: str(), id: str() }),
	"xs-register": obj({
		address: str(),
		name: str(),
		ref: str(),
		verified: bool(
			"Identity verified by the daemon (the session file's write lock names the pid and its start time).",
		),
		secret: opt(
			str(
				"Only when the address was registered fresh: keep it in the process, present it to claim the address again.",
			),
		),
		held: int(),
		queued: int(),
	}),
	"xs-join": XsIdent,
	"xs-update": Empty,
	"xs-list": obj({ self: AgentRowSchema, sessions: arr(AgentRowSchema), next: opt(str()) }),
	"xs-send": SendResultSchema,
	"xs-ack": Empty,
	"xs-inbox": obj({
		held: arr(MsgRowSchema),
		dropped: arr(MsgRowSchema),
		sent: arr(MsgRowSchema),
		unread: int("Held messages plus delivered ones the owner has not seen."),
		text: opt(str()),
	}),
	"xs-release": obj({
		released: int(),
		refused: int(),
		remaining: opt(int("Held messages not released because 20 already wait for the receiver; they stay held.")),
	}),
	"xs-delegate": obj({ token: str() }),
	"xs-child": obj({ address: str(), name: str() }),
};

export type OpArgs = { [O in keyof typeof ArgSchemas]: Infer<(typeof ArgSchemas)[O]> };
export type OpResults = { [O in keyof typeof ResultSchemas]: Infer<(typeof ResultSchemas)[O]> };
/** The names of the ops, in the order of the schemas. */
export const OPS = Object.keys(ArgSchemas) as (keyof typeof ArgSchemas)[];

/** M76, M77: the ops whose arguments the daemon checks at its entry: all of them. Each field is loose or carries the words its hand check said. */
export const ENTRY_CHECKED: ReadonlySet<string> = new Set<string>(OPS);

/** M76: what is wrong with an op's arguments (the daemon's words), or undefined. Arguments that are not an object count as none. */
export function argsProblem(op: string, args: unknown): string | undefined {
	if (!ENTRY_CHECKED.has(op)) return undefined;
	const schema = ArgSchemas[op as keyof typeof ArgSchemas] as Schema;
	// no arguments at all: the op's words for that, if it has any (dispatch: "missing args"); an array was read as one with no fields
	if (typeof args !== "object" || args === null) {
		if (schema.message && !schema["x-loose"]) return schema.message;
		args = {};
	}
	const value = Array.isArray(args) ? {} : args;
	const r = check(schema, value);
	if (!r.ok) return r.message;
	return op === "respawn" ? respawnProblem(value as OpArgs["respawn"]) : undefined;
}

/** Spec 03: what the schema cannot say about `respawn`: `ids` stands alone, and `last` is one of them. */
function respawnProblem(a: OpArgs["respawn"]): string | undefined {
	if (a.ids === undefined) return a.last === undefined ? undefined : "last needs ids";
	if (a.all === true || a.id !== undefined) return "ids is not allowed with all or id";
	if (a.last && !a.ids.includes(a.last.id)) return "last.id must be one of ids";
	return undefined;
}
