// npm run eval:delegation -- [--long | --suite small|long|tools] [--runs N] [--only <substring>]
//                            [--arms solo,delegate,relay] [--parallel N] [--force] [--selftest] [--cli <path to cli.js>]
//                            [--no-codemode] [--mcp-exposure codemode|direct|deferred]
// npm run eval:delegation -- --compare <a.json> <b.json>     (no model: the change of each metric between two results)
// --long runs the long tasks (long-tasks.ts: features of this repository built again from their spec, and the
// multi-agent tasks) in place of the small ones; it is the same as --suite long. --suite tools runs the "find the tool"
// tasks (tool-tasks.ts): a fake MCP server with 41 similar tools (tool-fixture.ts) is attached to every run.
// --templates (tools suite) writes three codemode templates for the fake server into each run's agent directory
// (tool-templates.ts); off by default so earlier results stay comparable.
// --no-codemode runs without the codemode tool (`--tools -codemode`); the tools suite's MCP tools are then declared
// directly (exposure `direct`) unless --mcp-exposure says otherwise. See docs/subagent.md, "Measuring codemode".
// --cli runs another build, such as a checkout of an older commit (`<checkout>/packages/xpi-coding-agent/dist/bundle/
// cli.js`), for a before/after comparison. Default: this checkout's build.
//
// Tasks with `driver: "rpc"` (the multi-agent tasks) run through `xpi --mode rpc` (rpc-driver.ts), where scripts can
// run in the background, and report how main waited for its agents: `wakes` (main's turns started after the first),
// `timeoutMsSet`, `agentsStoppedByDeadline` and `released`. The other tasks run in print mode (`-p`).
//
// The same tasks, three ways of working, on real models:
//   solo      the main model alone (the subagent and relay extensions are off)
//   delegate  the main model with the Agent tool (subagents on haiku)
//   relay     relay/auto: the main model is the lead, haiku is the worker
// codemode is on in every arm. By default the prompt never mentions delegation: whether to delegate is the model's
// decision, and that decision is what is measured, next to the result. With --force the delegate and relay arms are
// told to delegate, which measures what delegation costs and gains when it is used (solo is not run then, compare
// with a run without the flag).
//
// EVAL_MAIN=<provider/model>  the main model (default: haiku, which tests the harness for cents)
// EVAL_BUDGET=<dollars>       stop starting runs once this much is spent (default 20)
// EVAL_SETTINGS=<json>        settings merged into every run's project settings (object-valued keys one level deep),
//                             to compare a setting across runs
//                             Per task the report also shows, for the relay arm, the worker's peak context, its
//                             requests above its first price tier and the summaries written under its context limit,
//                             the refreshes that kept the lead's prefix warm and their cost (included in `cost`), and
//                             the cache read and write of the lead's first request after each hand back (mean).
// EVAL_KEEP=1                 keep the directory (repository and sessions) of a passing run too; a failing run's is
//                             always kept, and listed with the failures
// Results: test/delegation/results/<stamp>.json (ignored by git).

import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getModel } from "xpi-ai/compat";
import { parseTemplate } from "../../src/extensions/codemode/templates.ts";
import { copyUserAuth } from "../subagent/user-auth.ts";
import { longTasks, SOLUTION_PATH } from "./long-tasks.ts";
import {
	addStats,
	cacheHitRate,
	compareResults,
	compareWarnings,
	DISCOVERY_GLOBALS_SOURCE,
	describeResultFile,
	formatComparison,
	meanMetrics,
	noStats,
	type ResultFile,
	type SessionStats,
	sessionStats,
	sumToolCalls,
	touchesAny,
} from "./metrics.ts";
import { type RpcEnd, runRpc, type WaitMetrics, waitMetrics } from "./rpc-driver.ts";
import { tasks as smallTasks, type Task, write } from "./tasks.ts";
import { expected } from "./tool-fixture.ts";
import {
	CONVERSIONS,
	conversionAnswers,
	fixtureMarkers,
	mcpLogPath,
	solutions,
	TOOL_SERVER,
	toolTasks,
} from "./tool-tasks.ts";
import { TEMPLATE_NAMESPACE, TEMPLATES, writeTemplates } from "./tool-templates.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..", "..");
const flag = (name: string) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined);
const PI = resolve(flag("--cli") ?? join(ROOT, "dist", "bundle", "cli.js"));
const HAIKU = "anthropic/claude-haiku-5-5";
const MAIN = process.env.EVAL_MAIN ?? HAIKU;
const BUDGET = Number(process.env.EVAL_BUDGET ?? 20);
// Settings added to every run's project settings, as JSON, for comparing a setting. Merged one level deep: an
// object-valued key such as `relay` is merged with the arm's own, so the arm's models and thinking levels stay.
const EXTRA_SETTINGS: Record<string, unknown> = JSON.parse(process.env.EVAL_SETTINGS ?? "{}");
const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);
function withExtraSettings(settings: Record<string, unknown>): Record<string, unknown> {
	const merged = { ...settings };
	for (const [key, value] of Object.entries(EXTRA_SETTINGS)) {
		const own = merged[key];
		merged[key] = isObject(own) && isObject(value) ? { ...own, ...value } : value;
	}
	return merged;
}
// The relay worker and where its price rises: the lowest `inputTokensAbove` of its catalog tiers. Undefined without tiers.
const WORKER = String((withExtraSettings({ relay: { worker: HAIKU } }).relay as { worker?: unknown }).worker ?? HAIKU);
const WORKER_TIER = (() => {
	const [provider, ...id] = WORKER.split("/");
	const tiers = getModel(provider as never, id.join("/") as never)?.cost.tiers ?? [];
	return tiers.length > 0 ? Math.min(...tiers.map((tier) => tier.inputTokensAbove)) : undefined;
})();
const USER_AUTH = join(process.env.HOME ?? "", ".pi", "agent", "auth.json");
const RUN_TIMEOUT_MS = 900_000;
const SUITES: Record<string, Task[]> = { small: smallTasks, long: longTasks, tools: toolTasks };
const SUITE = flag("--suite") ?? (process.argv.includes("--long") ? "long" : "small");
if (!SUITES[SUITE]) throw new Error(`--suite ${SUITE}: expected one of ${Object.keys(SUITES).join(", ")}`);
const tasks = SUITES[SUITE]!;
const CODEMODE = !process.argv.includes("--no-codemode");
const TEMPLATES_ON = process.argv.includes("--templates");
// Where the tools suite's MCP tools are: behind codemode by default, declared to the model without codemode.
const MCP_EXPOSURE = flag("--mcp-exposure") ?? (CODEMODE ? "codemode" : "direct");

type Arm = "solo" | "delegate" | "relay";
const ARMS: Arm[] = ["solo", "delegate", "relay"];

const runs = Number(flag("--runs") ?? 1);
const only = flag("--only");
const parallel = Number(flag("--parallel") ?? 3);
const force = process.argv.includes("--force");
const arms = (flag("--arms")?.split(",") as Arm[] | undefined) ?? (force ? ARMS.filter((arm) => arm !== "solo") : ARMS);

const FORCED: Record<Arm, string> = {
	solo: "",
	delegate:
		"\n\nDo this through subagents: split the work and give the parts to agents with the Agent tool (in parallel where the parts are independent). Do the reading and editing in the agents, not yourself; you check their results.",
	relay: "\n\nDo not do the work yourself: look at what is needed, then give it to the worker with the handover tool, with acceptance commands where a command can tell that the work is done. Review what comes back.",
};

interface Usage {
	requests: number;
	input: number;
	cacheRead: number;
	cacheWrite: number;
	output: number;
	cost: number;
}

const noUsage = (): Usage => ({ requests: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, cost: 0 });

interface Row {
	task: string;
	expect: Task["expect"];
	arm: Arm;
	run: number;
	pass: boolean;
	why?: string;
	ms: number;
	/** The main session, by model. */
	main: Record<string, Usage>;
	/** Subagent sessions, by model. */
	children: Record<string, Usage>;
	subagents: number;
	handovers: number;
	/** Requests of the main model in the main session (the same as `main[MAIN].requests`). */
	requests: number;
	/** cacheRead / (input + cacheRead + cacheWrite) of the main model in the main session. */
	cacheHitRate: number;
	/** Turns that looked tools up without calling any other tool / with calling tools (see metrics.ts). */
	lookupOnlyTurns: number;
	lookupMixedTurns: number;
	/** Nested calls that ended in error, and scripts that failed as a whole (a failed nested call can be in both). */
	toolErrors: number;
	scriptFailures: number;
	/** The two without counting one failure twice (see `SessionStats.errorsTotal`). */
	errorsTotal: number;
	/** Scripts the model wrote (direct `codemode` calls); not in `toolCalls`. */
	codemodeScripts: number;
	/** Template use in the scripts: `templates.<...>(` / `templates[` calls and `templateSource(` calls. */
	templateCalls: number;
	templateSourceCalls: number;
	/** Calls by tool name in the main session: nested calls of scripts included, the `codemode` wrapper not. */
	toolCalls: Record<string, number>;
	/** Largest prompt of a main-model request in the main session. */
	peakContext: number;
	/** The relay worker's phases: the largest prompt, the requests above its first price tier, the summaries under a limit. */
	workerPeak: number;
	workerAboveTier: number;
	workerCompactions: number;
	/** The refreshes that kept the lead's prefix warm in worker phases, and what they cost (included in `cost`). */
	leadRefreshes: number;
	leadRefreshCost: number;
	/** The lead's first request after each hand back: its cache read and cache write, in tokens. */
	afterHandBack: { cacheRead: number; cacheWrite: number }[];
	cost: number;
	/** A session mentions this checkout's source of the feature: the run may have read the solution. */
	leak: boolean;
	/** Tools suite: the model used the call log, the run's mcp.json or the fixture source (the run is invalid, `pass` is false). */
	fixtureLeak: boolean;
	dir: string;
	/** rpc-driver tasks: how main waited for its agents, and how the run's end was found. */
	wait?: WaitMetrics & { wakes: number; endedBy: RpcEnd; sawStatus: boolean };
}

function settingsFor(arm: Arm): Record<string, unknown> {
	if (arm === "solo") return { extensions: ["-builtin:subagent", "-builtin:relay"] };
	if (arm === "delegate") return { extensions: ["-builtin:relay"], subagent: { defaultModel: "haiku" } };
	return {
		subagent: { defaultModel: "haiku" },
		relay: {
			lead: MAIN,
			worker: HAIKU,
			leadThinking: { plan: "medium", review: "medium" },
			workerThinking: "medium",
		},
	};
}

/** The `--mcp-config` of the tools suite: the fake server, with its calls logged to `logFile`. */
function mcpConfig(logFile: string): Record<string, unknown> {
	return {
		mcpServers: {
			fixture: {
				command: process.execPath,
				args: ["--experimental-strip-types", TOOL_SERVER],
				env: { MCP_FIXTURE_LOG: logFile },
				exposure: MCP_EXPOSURE,
			},
		},
	};
}

function childEnv(home: string, agentDir: string): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(process.env)) {
		// Only the copied login may be used: a provider key in the shell would pick another provider or account.
		if (/_API_KEY$|_AUTH_TOKEN$|^CLAUDE_CODE_|^XPI_SUBAGENT_/.test(key)) continue;
		env[key] = value;
	}
	return { ...env, HOME: home, XPI_CODING_AGENT_DIR: agentDir, XPI_SKIP_VERSION_CHECK: "1", XPI_TELEMETRY: "0" };
}

function sessionFiles(dir: string): string[] {
	return (readdirSync(dir, { recursive: true }) as string[])
		.filter((name) => name.endsWith(".jsonl"))
		.map((name) => join(dir, name));
}

interface Entry {
	type: string;
	details?: { relay?: boolean };
	customType?: string;
	/** On a compaction: the route context limit that triggered it. */
	contextLimit?: number;
	kind?: string;
	note?: string;
	usage?: { cost?: { total?: number } };
	message?: {
		role: string;
		provider?: string;
		model?: string;
		usage?: { input: number; output: number; cacheRead: number; cacheWrite: number; cost?: { total?: number } };
	};
}

interface WorkerStats {
	peak: number;
	aboveTier: number;
	compactions: number;
}

function readUsage(file: string): {
	byModel: Record<string, Usage>;
	handovers: number;
	peak: number;
	worker: WorkerStats;
	refreshes: { count: number; cost: number };
	afterHandBack: { cacheRead: number; cacheWrite: number }[];
	stats: SessionStats;
} {
	const byModel: Record<string, Usage> = {};
	let handovers = 0;
	let peak = 0;
	const worker: WorkerStats = { peak: 0, aboveTier: 0, compactions: 0 };
	const refreshes = { count: 0, cost: 0 };
	const afterHandBack: { cacheRead: number; cacheWrite: number }[] = [];
	let awaitingLead = false;
	// A worker phase runs from a `relay.handover` entry to the hand-back record.
	let inWorker = false;
	for (const line of readFileSync(file, "utf8").split("\n")) {
		if (!line) continue;
		let entry: Entry;
		try {
			entry = JSON.parse(line);
		} catch {
			continue;
		}
		if (entry.type === "custom" && entry.customType === "relay.handover") inWorker = true;
		if (entry.type === "usage" && entry.kind === "cache_warm" && entry.note === "held prefix: lead") {
			refreshes.count++;
			refreshes.cost += entry.usage?.cost?.total ?? 0;
		}
		if (entry.type === "compaction" && entry.details?.relay) {
			handovers++;
			inWorker = false;
			awaitingLead = true;
		} else if (entry.type === "compaction" && inWorker && entry.contextLimit !== undefined) worker.compactions++;
		const message = entry.message;
		if (entry.type !== "message" || message?.role !== "assistant" || !message.usage) continue;
		if (inWorker) {
			const prompt = message.usage.input + message.usage.cacheRead + message.usage.cacheWrite;
			worker.peak = Math.max(worker.peak, prompt);
			if (WORKER_TIER !== undefined && prompt > WORKER_TIER) worker.aboveTier++;
		}
		const model = `${message.provider}/${message.model}`;
		if (awaitingLead && model === MAIN) {
			afterHandBack.push({ cacheRead: message.usage.cacheRead, cacheWrite: message.usage.cacheWrite });
			awaitingLead = false;
		}
		byModel[model] ??= noUsage();
		const usage = byModel[model];
		usage.requests++;
		usage.input += message.usage.input;
		usage.cacheRead += message.usage.cacheRead;
		usage.cacheWrite += message.usage.cacheWrite;
		usage.output += message.usage.output;
		usage.cost += message.usage.cost?.total ?? 0;
		if (model === MAIN)
			peak = Math.max(peak, message.usage.input + message.usage.cacheRead + message.usage.cacheWrite);
	}
	return {
		byModel,
		handovers,
		peak,
		worker,
		refreshes,
		afterHandBack,
		stats: sessionStats(readFileSync(file, "utf8")),
	};
}

function merge(into: Record<string, Usage>, from: Record<string, Usage>): void {
	for (const [model, usage] of Object.entries(from)) {
		into[model] ??= noUsage();
		for (const key of Object.keys(usage) as (keyof Usage)[]) into[model][key] += usage[key];
	}
}

const sumCost = (byModel: Record<string, Usage>) => Object.values(byModel).reduce((sum, usage) => sum + usage.cost, 0);

async function runOne(task: Task, arm: Arm, run: number): Promise<Row> {
	const dir = mkdtempSync(join(tmpdir(), "delegation-eval-"));
	const repo = join(dir, "repo");
	const home = join(dir, "home");
	const agentDir = join(dir, "pi-agent");
	const sessionDir = join(dir, "sessions");
	for (const path of [repo, home, agentDir, sessionDir]) mkdirSync(path, { recursive: true });
	copyUserAuth(USER_AUTH, join(agentDir, "auth.json")); // a copy: nothing in the user's agent directory is touched
	writeFileSync(
		join(agentDir, "settings.json"),
		JSON.stringify({
			defaultProvider: "anthropic",
			defaultModel: "claude-haiku-5-5",
			packages: [],
			quietStartup: true,
		}),
	);
	if (TEMPLATES_ON && task.mcp) writeTemplates(agentDir);
	task.setup(repo);
	const git = (...args: string[]) =>
		execFileSync("git", ["-c", "user.name=eval", "-c", "user.email=eval@example.invalid", ...args], {
			cwd: repo,
			stdio: "ignore",
		});
	if (!existsSync(join(repo, ".git"))) git("init", "-q");
	mkdirSync(join(repo, ".pi"), { recursive: true });
	writeFileSync(join(repo, ".pi", "settings.json"), JSON.stringify(withExtraSettings(settingsFor(arm))));
	// The start state is one commit, so the work shows as a diff against it.
	git("add", "-A");
	git("commit", "-q", "--no-verify", "-m", "start");

	const model = arm === "relay" ? "relay/auto" : MAIN;
	const prompt = task.prompt + (force ? FORCED[arm] : "");
	const options = [
		"--model",
		model,
		"--thinking",
		"medium",
		"--approve",
		"--tools",
		CODEMODE ? "+codemode" : "-codemode",
		"--session-dir",
		sessionDir,
	];
	if (task.mcp) {
		// The fake server lives outside the repository, and logs next to it. Not hidden from a model with a shell:
		// a run that touches them is marked invalid (fixtureMarkers).
		const config = join(dir, "mcp.json");
		writeFileSync(config, JSON.stringify(mcpConfig(mcpLogPath(repo))));
		options.push("--mcp-config", config);
	}
	const started = Date.now();
	let stderr = "";
	let rpc: Awaited<ReturnType<typeof runRpc>> | undefined;
	if (task.driver === "rpc")
		rpc = await runRpc({
			cli: PI,
			cwd: repo,
			env: childEnv(home, agentDir),
			args: options,
			prompt,
			sessionDir,
			capMs: task.timeoutMs ?? RUN_TIMEOUT_MS,
		});
	const args = ["-p", ...options, prompt];
	const exit = rpc
		? rpc.error
		: await new Promise<string | undefined>((done) => {
				const child = spawn(PI, args, {
					cwd: repo,
					env: childEnv(home, agentDir),
					stdio: ["ignore", "ignore", "pipe"],
					detached: true,
				});
				child.stderr.on("data", (chunk: Buffer) => {
					stderr = (stderr + chunk.toString("utf8")).slice(-2000);
				});
				const timer = setTimeout(() => {
					try {
						if (child.pid) process.kill(-child.pid, "SIGKILL");
					} catch {
						// already gone
					}
					done("timed out");
				}, task.timeoutMs ?? RUN_TIMEOUT_MS);
				child.on("exit", (code) => {
					clearTimeout(timer);
					done(
						code === 0
							? undefined
							: `xpi exited with ${code}: ${stderr.trim().split("\n").slice(-2).join(" | ").slice(0, 300)}`,
					);
				});
			});
	const ms = Date.now() - started;

	const main: Record<string, Usage> = {};
	const children: Record<string, Usage> = {};
	let subagents = 0;
	let handovers = 0;
	let peakContext = 0;
	const workerStats: WorkerStats = { peak: 0, aboveTier: 0, compactions: 0 };
	const leadRefreshes = { count: 0, cost: 0 };
	const afterHandBack: { cacheRead: number; cacheWrite: number }[] = [];
	let leak = false;
	let fixtureLeak: string | undefined;
	const stats = noStats();
	const metrics: WaitMetrics = { timeoutMsSet: 0, agentsStoppedByDeadline: 0, released: 0 };
	for (const file of sessionFiles(sessionDir)) {
		const usage = readUsage(file);
		const text = readFileSync(file, "utf8");
		if (text.includes(SOLUTION_PATH)) leak = true;
		if (task.mcp) fixtureLeak ??= touchesAny(text, fixtureMarkers(repo));
		if (file.includes(`${join("", "subagents")}`)) {
			subagents++;
			merge(children, usage.byModel);
		} else {
			merge(main, usage.byModel);
			addStats(stats, usage.stats);
			const wait = waitMetrics(file);
			for (const key of Object.keys(metrics) as (keyof WaitMetrics)[]) metrics[key] += wait[key];
			handovers += usage.handovers;
			peakContext = Math.max(peakContext, usage.peak);
			workerStats.peak = Math.max(workerStats.peak, usage.worker.peak);
			workerStats.aboveTier += usage.worker.aboveTier;
			workerStats.compactions += usage.worker.compactions;
			leadRefreshes.count += usage.refreshes.count;
			leadRefreshes.cost += usage.refreshes.cost;
			afterHandBack.push(...usage.afterHandBack);
		}
	}
	const why =
		exit ??
		(fixtureLeak === undefined
			? task.check(repo)
			: `invalid run: the model used the call log or the fixture source (${fixtureLeak})`);
	return {
		task: task.name,
		expect: task.expect,
		arm,
		run,
		pass: why === undefined,
		why,
		ms,
		main,
		children,
		subagents,
		handovers,
		requests: (main[MAIN] ?? noUsage()).requests,
		cacheHitRate: cacheHitRate(main[MAIN] ?? noUsage()),
		lookupOnlyTurns: stats.lookupOnlyTurns,
		lookupMixedTurns: stats.lookupMixedTurns,
		toolErrors: stats.toolErrors,
		scriptFailures: stats.scriptFailures,
		errorsTotal: stats.errorsTotal,
		codemodeScripts: stats.codemodeScripts,
		templateCalls: stats.templateCalls,
		templateSourceCalls: stats.templateSourceCalls,
		toolCalls: stats.toolCalls,
		peakContext,
		workerPeak: workerStats.peak,
		workerAboveTier: workerStats.aboveTier,
		workerCompactions: workerStats.compactions,
		leadRefreshes: leadRefreshes.count,
		leadRefreshCost: leadRefreshes.cost,
		afterHandBack,
		cost: sumCost(main) + sumCost(children) + leadRefreshes.cost,
		leak,
		fixtureLeak: fixtureLeak !== undefined,
		dir,
		...(rpc ? { wait: { ...metrics, wakes: rpc.wakes, endedBy: rpc.endedBy, sawStatus: rpc.sawStatus } } : {}),
	};
}

/** Every task must fail before any work is done: a check that passes on the untouched repository measures nothing. */
function selftest(): void {
	const failure = (message: string) => {
		console.log(`BAD  ${message}`);
		process.exitCode = 1;
	};
	const expectEqual = (name: string, got: unknown, want: unknown) => {
		if (JSON.stringify(got) === JSON.stringify(want)) console.log(`ok    ${name}`);
		else failure(`${name}: got ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`);
	};
	for (const task of tasks) {
		// The repository is a subdirectory: a tools-suite check reads the log next to it, never one left in $TMPDIR.
		const base = mkdtempSync(join(tmpdir(), "delegation-selftest-"));
		const repo = join(base, "repo");
		mkdirSync(repo);
		task.setup(repo);
		const why = task.check(repo);
		expectEqual(`${task.name}: the log is not read from $TMPDIR`, dirname(mcpLogPath(repo)) !== tmpdir(), true);
		console.log(
			`${why === undefined ? "BAD  passes untouched" : "ok  "}  ${task.name}${why ? `  (${why.slice(0, 90)})` : ""}`,
		);
		rmSync(base, { recursive: true, force: true });
		if (why === undefined) process.exitCode = 1;
	}
	selftestTools(expectEqual, failure);
	selftestTemplates(expectEqual);
	selftestMetrics(expectEqual);
}

/** `--templates`: the files land where xpi reads user templates, and every one parses (never run here). */
function selftestTemplates(expectEqual: (name: string, got: unknown, want: unknown) => void): void {
	const agentDir = mkdtempSync(join(tmpdir(), "delegation-selftest-templates-"));
	try {
		const paths = writeTemplates(agentDir);
		const expected = Object.keys(TEMPLATES).map((name) =>
			join(agentDir, "codemode-templates", TEMPLATE_NAMESPACE, name),
		);
		expectEqual("templates: written under codemode-templates/mcp__fixture/", paths, expected);
		const parsed = paths.map((path) => {
			const result = parseTemplate({
				text: readFileSync(path, "utf8"),
				path,
				namespace: TEMPLATE_NAMESPACE,
				fileName: basename(path, ".js"),
				origin: "user",
			});
			return result.template
				? `${result.template.namespace}.${result.template.name}`
				: result.diagnostics.join("; ");
		});
		expectEqual("templates: every file parses", parsed, [
			"mcp__fixture.restock_low_stock",
			"mcp__fixture.convert_many",
			"mcp__fixture.process_tickets",
		]);
	} finally {
		rmSync(agentDir, { recursive: true, force: true });
	}
}

/** The tools suite whatever the selected suite: the fixture server over stdio, and each task's check against the
 * correct solution (passes) and against an untouched repository (fails). */
function selftestTools(
	expectEqual: (name: string, got: unknown, want: unknown) => void,
	failure: (message: string) => void,
): void {
	const requests = [
		{ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {} } },
		{ jsonrpc: "2.0", method: "notifications/initialized" },
		{ jsonrpc: "2.0", id: 2, method: "tools/list" },
		{
			jsonrpc: "2.0",
			id: 3,
			method: "tools/call",
			params: { name: "convert_length", arguments: { value: 1, from: "mi", to: "km" } },
		},
	];
	const dir = mkdtempSync(join(tmpdir(), "delegation-selftest-mcp-"));
	const log = join(dir, "log.jsonl");
	const served = spawnSync(process.execPath, ["--experimental-strip-types", TOOL_SERVER], {
		input: `${requests.map((request) => JSON.stringify(request)).join("\n")}\n`,
		env: { ...process.env, MCP_FIXTURE_LOG: log },
		encoding: "utf8",
		timeout: 30_000,
	});
	const responses = served.stdout
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line) as { id: number; result: any });
	const listed: { name: string }[] = responses.find((response) => response.id === 2)?.result.tools ?? [];
	const groups = new Set(listed.map((tool) => tool.name.split("_")[0]));
	if (listed.length >= 40 && groups.size === 5)
		console.log(`ok    fixture lists ${listed.length} tools in ${groups.size} groups`);
	else failure(`fixture lists ${listed.length} tools in ${groups.size} groups (${served.stderr.slice(0, 200)})`);
	expectEqual(
		"fixture answers tools/call",
		JSON.parse(responses.find((response) => response.id === 3)?.result.content[0].text ?? "null"),
		{ value: 1.6093, unit: "km" },
	);
	expectEqual(
		"fixture logs the call",
		readFileSync(log, "utf8").trim(),
		JSON.stringify({ tool: "convert_length", args: { value: 1, from: "mi", to: "km" }, ok: true }),
	);
	rmSync(dir, { recursive: true, force: true });
	for (const task of toolTasks) {
		const solve = solutions[task.name];
		const base = mkdtempSync(join(tmpdir(), "delegation-selftest-"));
		const repo = join(base, "repo");
		mkdirSync(repo);
		task.setup(repo);
		const untouched = task.check(repo);
		if (!solve) failure(`${task.name}: no solution`);
		else {
			solve(repo);
			const solved = task.check(repo);
			if (untouched !== undefined && solved === undefined)
				console.log(`ok    ${task.name}: passes the solution, fails untouched`);
			else failure(`${task.name}: untouched ${untouched ?? "passes"}; solved ${solved ?? "passes"}`);
		}
		rmSync(base, { recursive: true, force: true });
	}
	selftestToolChecks(expectEqual);
}

/** Wrong or shortcut answers are refused, and the retries and variants the checks should accept are accepted. */
function selftestToolChecks(expectEqual: (name: string, got: unknown, want: unknown) => void): void {
	const fresh = (name: string) => {
		const base = mkdtempSync(join(tmpdir(), "delegation-selftest-"));
		const repo = join(base, "repo");
		mkdirSync(repo);
		const task = toolTasks.find((candidate) => candidate.name === name)!;
		task.setup(repo);
		return { task, repo, base };
	};
	const log = (repo: string, tool: string, args: Record<string, unknown>, ok = true) =>
		appendFileSync(mcpLogPath(repo), `${JSON.stringify({ tool, args, ok })}\n`);
	const passes = (name: string, prepare: (repo: string) => void) => {
		const { task, repo, base } = fresh(name);
		prepare(repo);
		const why = task.check(repo);
		rmSync(base, { recursive: true, force: true });
		return why;
	};
	// The right tools called on the wrong tickets.
	expectEqual(
		"triage: closing a ticket fails the check",
		passes("triage billing tickets", (repo) => {
			solutions["triage billing tickets"]!(repo);
			log(repo, "ticket_close", { id: "T-102" });
		}) !== undefined,
		true,
	);
	expectEqual(
		"triage: an internal comment fails the check",
		passes("triage billing tickets", (repo) => {
			solutions["triage billing tickets"]!(repo);
			log(repo, "ticket_add_comment", { id: expected.triageTickets()[0], body: "Triaged", visibility: "internal" });
		}),
		"a Triaged comment was internal, not public",
	);
	// Eight conversions: one call for the one value the model cannot know is not enough.
	expectEqual(
		"conversions: one currency call is not enough",
		passes("eight conversions", (repo) => {
			write(repo, "conversions.json", JSON.stringify(conversionAnswers()));
			log(repo, "convert_currency", { amount: 100, from: "EUR", to: "USD" });
		})?.startsWith("a: no ok conversion call"),
		true,
	);
	expectEqual(
		"conversions: eight single calls pass",
		passes("eight conversions", (repo) => {
			write(repo, "conversions.json", JSON.stringify(conversionAnswers()));
			for (const c of CONVERSIONS)
				log(
					repo,
					`convert_${c.kind}`,
					c.kind === "currency"
						? { amount: c.value, from: c.from, to: c.to }
						: { value: c.value, from: c.from, to: c.to },
				);
		}),
		undefined,
	);
	expectEqual(
		"conversions: a failed call does not count",
		passes("eight conversions", (repo) => {
			write(repo, "conversions.json", JSON.stringify(conversionAnswers()));
			for (const c of CONVERSIONS) log(repo, "convert_batch", { conversions: [c] }, c.id !== "h");
		})?.startsWith("h: no ok conversion call"),
		true,
	);
	// Restock: a wrong request that is cancelled before the right one is placed does not fail the task.
	const restockLines = Object.entries(expected.restockLines()).map(([sku, quantity]) => ({ sku, quantity }));
	const restockFiles = (repo: string) => write(repo, "restock.json", JSON.stringify(expected.restockLines()));
	expectEqual(
		"restock: cancelled wrong request, then the right one",
		passes("restock request", (repo) => {
			log(repo, "inventory_request_restock", { warehouse: "south", lines: restockLines });
			log(repo, "inventory_cancel_restock", { id: "RS-1" });
			log(repo, "inventory_request_restock", { warehouse: "north", lines: restockLines });
			restockFiles(repo);
		}),
		undefined,
	);
	expectEqual(
		"restock: an uncancelled second request fails",
		passes("restock request", (repo) => {
			log(repo, "inventory_request_restock", { warehouse: "south", lines: restockLines });
			log(repo, "inventory_request_restock", { warehouse: "north", lines: restockLines });
			restockFiles(repo);
		})?.startsWith("2 restock requests"),
		true,
	);
	// Availability: a list with no calendar or staff call is a guess.
	expectEqual(
		"availability: no data tool called fails",
		passes("who is free all day", (repo) => write(repo, "free.json", JSON.stringify(expected.freeAllDay()))),
		"no calendar or staff tool was called",
	);
	// The call log and the fixture source: touched by a tool call, or shown by a non-MCP tool, make the run invalid.
	const repo = join("/x", "run", "repo");
	const session = (...messages: unknown[]) =>
		messages.map((m) => JSON.stringify({ type: "message", message: m })).join("\n");
	const bash = (command: string) => ({
		role: "assistant",
		content: [{ type: "toolCall", id: "b1", name: "bash", arguments: { command } }],
	});
	const markers = fixtureMarkers(repo);
	expectEqual(
		"leak: reading the log",
		touchesAny(session(bash("cat ../mcp-calls.jsonl")), markers),
		"mcp-calls.jsonl",
	);
	expectEqual(
		"leak: reading the fixture source",
		touchesAny(session(bash("sed -n 1,50p /a/test/delegation/tool-fixture.ts")), markers),
		"tool-fixture.ts",
	);
	expectEqual(
		"leak: the run's mcp.json path",
		touchesAny(session(bash("cat /x/run/mcp.json")), markers),
		"/x/run/mcp.json",
	);
	expectEqual(
		"leak: a listing that shows the log",
		touchesAny(
			session({
				role: "toolResult",
				toolCallId: "b1",
				toolName: "bash",
				content: [{ type: "text", text: "repo\nmcp-calls.jsonl" }],
			}),
			markers,
		),
		"mcp-calls.jsonl",
	);
	expectEqual(
		"leak: an MCP tool result is not searched",
		touchesAny(
			session({
				role: "toolResult",
				toolCallId: "b1",
				toolName: "mcp__fixture__x",
				content: [{ type: "text", text: "tool-fixture.ts" }],
			}),
			markers,
		),
		undefined,
	);
	expectEqual("leak: ordinary work is clean", touchesAny(session(bash("cat restock.json")), markers), undefined);
}

/** The counting and comparing functions, against a session file written by hand. */
function selftestMetrics(expectEqual: (name: string, got: unknown, want: unknown) => void): void {
	const call = (id: string, name: string, code?: string) => ({
		type: "toolCall",
		id,
		name,
		arguments: code ? { code } : {},
	});
	const assistant = (...content: unknown[]) => ({ type: "message", message: { role: "assistant", content } });
	const result = (
		id: string,
		name: string,
		calls: { name: string; status: string }[],
		isError = false,
		text = "Script completed",
	) => ({
		type: "message",
		message: {
			role: "toolResult",
			toolCallId: id,
			toolName: name,
			isError,
			content: [{ type: "text", text }],
			details: { calls },
		},
	});
	const lines = [
		assistant(call("c1", "codemode", 'const r = await searchTools("stock"); return r;')),
		result("c1", "codemode", []),
		assistant(call("c2", "tool_search")),
		result("c2", "tool_search", []),
		assistant(call("c3", "codemode", 'await describeTool("x"); return await tools.mcp__fixture__x({});')),
		result(
			"c3",
			"codemode",
			[
				{ name: "mcp__fixture__x", status: "ok" },
				{ name: "mcp__fixture__y", status: "error" },
			],
			true,
			"Script failed\nOutput:\nError: y failed",
		),
		assistant(call("c4", "codemode", 'return await tools.read({ path: "a" });')),
		result("c4", "codemode", [{ name: "read", status: "ok" }]),
		assistant(call("c5", "codemode", "throw new Error('x')")),
		result("c5", "codemode", [], true, "Script failed\nOutput:\nError: x"),
		// Template use: two calls (one namespaced, one not) and an index, and one templateSource.
		assistant(
			call(
				"c6",
				"codemode",
				'const a = await templates.mcp__fixture.stock_check({ sku: "a" }); const b = await templates.shout({}); const c = templates[name]; return await templateSource("mcp__fixture.stock_check");',
			),
		),
		result("c6", "codemode", []),
		// A mention of the word without a call does not count.
		assistant(call("c7", "codemode", 'return "templates are nice"; // templates.x is not called here')),
		result("c7", "codemode", []),
		"not json",
	];
	const stats = sessionStats(lines.map((line) => (typeof line === "string" ? line : JSON.stringify(line))).join("\n"));
	// c3: one failed nested call and a script that failed because of it (counted once in the total); c5: a script that
	// failed on its own. The `codemode` calls are in codemodeScripts, not in toolCalls.
	expectEqual("session stats", stats, {
		lookupOnlyTurns: 3,
		lookupMixedTurns: 1,
		toolErrors: 1,
		scriptFailures: 2,
		errorsTotal: 2,
		codemodeScripts: 6,
		// c6: stock_check(, shout(, templates[; c7: the comment's `templates.x` is not followed by `(`.
		templateCalls: 3,
		templateSourceCalls: 1,
		toolCalls: { tool_search: 1, mcp__fixture__x: 1, mcp__fixture__y: 1, read: 1 },
	});
	expectEqual(
		"codemode run and direct run have the same total",
		Object.values(stats.toolCalls).reduce((a, b) => a + b, 0),
		4,
	);
	expectEqual("cache hit rate", cacheHitRate({ input: 100, cacheRead: 700, cacheWrite: 200 }), 0.7);
	const source = readFileSync(join(ROOT, "src", "extensions", "codemode", "tool.ts"), "utf8");
	expectEqual(
		"discovery pattern matches src/extensions/codemode/tool.ts",
		source.includes(DISCOVERY_GLOBALS_SOURCE),
		true,
	);
	const row = (cost: number, requests: number, errors: number, task = "t") => ({
		task,
		arm: "solo",
		pass: true,
		ms: 10_000,
		cost,
		requests,
		cacheHitRate: 0.5,
		lookupOnlyTurns: 0,
		lookupMixedTurns: 0,
		toolErrors: errors,
		scriptFailures: 0,
		errorsTotal: errors,
		codemodeScripts: 1,
		templateCalls: 2,
		templateSourceCalls: 1,
		peakContext: 1000,
		toolCalls: { read: 2 },
		main: { m: { input: 100, cacheRead: 100, cacheWrite: 0, output: 5 } },
	});
	const comparison = compareResults({ rows: [row(0.1, 10, 2)] }, { rows: [row(0.05, 12, 0)] }).find(
		(c) => c.label === "total",
	)!;
	expectEqual("compare: cost change", [comparison.delta.cost, comparison.percent.cost], [-0.05, -50]);
	expectEqual("compare: requests change", [comparison.delta.requests, comparison.percent.requests], [2, 20]);
	expectEqual("compare: from zero has no percent", comparison.percent.scriptFailures, undefined);
	expectEqual("compare prints", formatComparison([comparison]).includes("-50.0%"), true);
	expectEqual("tool calls sum", sumToolCalls([row(1, 1, 0), row(1, 1, 0)] as never), { read: 4 });
	// Cells in one file only are n/a and stay out of the total.
	const left: ResultFile = { suite: "tools", main: "m", rows: [row(1, 1, 0, "x"), row(3, 1, 0, "y")] };
	const right: ResultFile = { suite: "small", main: "m", rows: [row(2, 1, 0, "x"), row(9, 1, 0, "z")] };
	const partial = compareResults(left, right);
	const cellOf = (label: string) => partial.find((c) => c.label === label)!;
	expectEqual("compare: only-in-a cell", [cellOf("y / solo").only, cellOf("y / solo").delta.cost], ["a", undefined]);
	expectEqual("compare: only-in-b cell", cellOf("z / solo").only, "b");
	expectEqual("compare: total only over the common cells", [cellOf("total").a.cost, cellOf("total").b.cost], [1, 2]);
	expectEqual("compare: n/a is printed", formatComparison([cellOf("y / solo")]).includes("n/a"), true);
	expectEqual("compare: warnings", compareWarnings(left, right), [
		"the suites differ: a tools, b small",
		"only in a (n/a, not in the total): y / solo",
		"only in b (n/a, not in the total): z / solo",
	]);
	expectEqual("compare: no warnings for the same cells", compareWarnings(left, left), []);
	// Whether `--templates` was on is recorded and shown, and a difference is warned about.
	const withTemplates: ResultFile = { ...left, templates: true };
	const withoutTemplates: ResultFile = { ...left, templates: false };
	expectEqual(
		"compare: header shows templates on",
		describeResultFile("a", withTemplates).includes("templates on"),
		true,
	);
	expectEqual(
		"compare: header shows templates off",
		describeResultFile("b", withoutTemplates).includes("templates off"),
		true,
	);
	expectEqual("compare: header of an old file", describeResultFile("a", left).includes("templates ?"), true);
	expectEqual("compare: templates differ", compareWarnings(withTemplates, withoutTemplates), [
		"templates differ: a on, b off",
	]);
	expectEqual("compare: template counts", meanMetrics([row(1, 1, 0), row(1, 1, 0)] as never).templateCalls, 2);
	expectEqual(
		"compare: table has the template columns",
		formatComparison(compareResults({ rows: [row(1, 1, 0)] }, { rows: [row(1, 1, 0)] })).includes("template calls"),
		true,
	);
	// A file from before the new metrics: n/a, not 0.
	const old = { task: "t", arm: "solo", pass: true, ms: 1000, cost: 1, scriptFailures: 0 };
	const aged = compareResults({ rows: [old] }, { rows: [row(1, 5, 0)] }).find((c) => c.label === "total")!;
	expectEqual(
		"compare: old file lacks the new metrics",
		[
			aged.a.requests,
			aged.delta.requests,
			aged.a.cacheHitRate,
			aged.a.calls,
			aged.a.errorsTotal,
			aged.a.scriptFailures,
			aged.a.templateCalls,
		],
		[undefined, undefined, undefined, undefined, undefined, 0, undefined],
	);
	// Cache hit: the mean of the runs differs from the pooled ratio.
	const heavy = {
		...row(1, 1, 0),
		cacheHitRate: 0.1,
		main: { m: { input: 900, cacheRead: 100, cacheWrite: 0, output: 1 } },
	};
	const light = {
		...row(1, 1, 0),
		cacheHitRate: 0.9,
		main: { m: { input: 1, cacheRead: 9, cacheWrite: 0, output: 1 } },
	};
	const mixed = meanMetrics([heavy, light], "m");
	expectEqual("cache hit: mean of runs", mixed.cacheHitRate, 0.5);
	expectEqual("cache hit: pooled over all tokens", Math.round((mixed.cacheHitPooled ?? 0) * 10000) / 10000, 0.1079);
}

const k = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(Math.round(n)));
const avg = (values: number[]) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0);

function report(rows: Row[]): void {
	const mainOf = (row: Row) => row.main[MAIN] ?? noUsage();
	const pooled = (cell: Row[]) => {
		const sum = noUsage();
		for (const row of cell) {
			const usage = mainOf(row);
			sum.input += usage.input;
			sum.cacheRead += usage.cacheRead;
			sum.cacheWrite += usage.cacheWrite;
		}
		return sum;
	};
	console.log(
		`\nmain model ${MAIN}; subagents and the relay worker on ${HAIKU}; ${runs} run(s) per cell${force ? "; delegation forced by the prompt" : ""}; suite ${SUITE}; codemode ${CODEMODE ? "on" : "off"}; templates ${TEMPLATES_ON ? "on" : "off"}; build ${PI}`,
	);
	console.log(
		"main: tokens of the main model in the main session (fresh input + cache write / cache read / output)\n",
	);
	// The worker columns: what the worker's context did, for the runs that had a worker phase (relay).
	const relayRows = rows.some((row) => row.handovers > 0);
	const header = [
		"task",
		"arm",
		"pass",
		"time",
		"cost",
		"main $",
		"main in+write",
		"main read",
		"main out",
		"peak ctx",
		"agents",
		"handovers",
		...(relayRows
			? [
					"worker peak",
					">tier reqs",
					"worker compactions",
					"refreshes",
					"refresh $",
					"hand back read",
					"hand back write",
				]
			: []),
		...(rows.some((row) => row.wait) ? ["wakes", "timeout_ms", "deadline stops", "released"] : []),
	];
	const table: string[][] = [header];
	for (const task of tasks) {
		for (const arm of arms) {
			const cell = rows.filter((row) => row.task === task.name && row.arm === arm);
			if (cell.length === 0) continue;
			table.push([
				arm === arms[0] ? `${task.name} [${task.expect}]` : "",
				arm,
				`${cell.filter((row) => row.pass).length}/${cell.length}`,
				`${avg(cell.map((row) => row.ms / 1000)).toFixed(0)}s`,
				`$${avg(cell.map((row) => row.cost)).toFixed(4)}`,
				`$${avg(cell.map((row) => mainOf(row).cost)).toFixed(4)}`,
				k(avg(cell.map((row) => mainOf(row).input + mainOf(row).cacheWrite))),
				k(avg(cell.map((row) => mainOf(row).cacheRead))),
				k(avg(cell.map((row) => mainOf(row).output))),
				k(avg(cell.map((row) => row.peakContext))),
				avg(cell.map((row) => row.subagents)).toFixed(1),
				avg(cell.map((row) => row.handovers)).toFixed(1),
				...(relayRows
					? [
							k(avg(cell.map((row) => row.workerPeak))),
							WORKER_TIER === undefined ? "n/a" : avg(cell.map((row) => row.workerAboveTier)).toFixed(1),
							avg(cell.map((row) => row.workerCompactions)).toFixed(1),
							avg(cell.map((row) => row.leadRefreshes)).toFixed(1),
							`$${avg(cell.map((row) => row.leadRefreshCost)).toFixed(4)}`,
							// The lead's first request after each hand back: what it read from the cache and what it wrote.
							k(avg(cell.flatMap((row) => row.afterHandBack.map((request) => request.cacheRead)))),
							k(avg(cell.flatMap((row) => row.afterHandBack.map((request) => request.cacheWrite)))),
						]
					: []),
				...(rows.some((row) => row.wait)
					? (["wakes", "timeoutMsSet", "agentsStoppedByDeadline", "released"] as const).map((key) =>
							cell.some((row) => row.wait) ? avg(cell.map((row) => row.wait?.[key] ?? 0)).toFixed(1) : "",
						)
					: []),
			]);
		}
	}
	const print = (lines: string[][]) => {
		const widths = lines[0]!.map((_, column) => Math.max(...lines.map((line) => line[column]!.length)));
		for (const line of lines)
			console.log(line.map((cellText, column) => cellText.padEnd(widths[column]!)).join("  "));
	};
	print(table);
	// The second table: how the main model worked with its tools (definitions in docs/subagent.md, "Measuring codemode").
	console.log(
		"\nrequests: main model requests in the main session; lookup only / mixed: turns that looked tools up (searchTools, describeTool, describeNamespace, listNamespaces, ALL_TOOLS, tool_search) without / with calling tools; errors: failed nested calls + failed scripts (a script that only repeats a failed nested call counts once in the total); cache hit: cacheRead / (input + cacheRead + cacheWrite), per run, then the mean of the runs and, pooled, all tokens of the cell together; tool calls: nested calls and direct calls except codemode; scripts: codemode calls; template calls: templates.<...>( and templates[ in the scripts; templateSource: templateSource( calls in the scripts",
	);
	const metricTable: string[][] = [
		[
			"task",
			"arm",
			"requests",
			"lookup only",
			"lookup mixed",
			"tool errors",
			"script fails",
			"errors total",
			"cache hit (mean)",
			"cache hit (pooled)",
			"tool calls",
			"scripts",
			"template calls",
			"templateSource",
		],
	];
	for (const task of tasks) {
		for (const arm of arms) {
			const cell = rows.filter((row) => row.task === task.name && row.arm === arm);
			if (cell.length === 0) continue;
			metricTable.push([
				arm === arms[0] ? task.name : "",
				arm,
				avg(cell.map((row) => row.requests)).toFixed(1),
				avg(cell.map((row) => row.lookupOnlyTurns)).toFixed(1),
				avg(cell.map((row) => row.lookupMixedTurns)).toFixed(1),
				avg(cell.map((row) => row.toolErrors)).toFixed(1),
				avg(cell.map((row) => row.scriptFailures)).toFixed(1),
				avg(cell.map((row) => row.errorsTotal)).toFixed(1),
				`${(avg(cell.map((row) => row.cacheHitRate)) * 100).toFixed(1)}%`,
				`${(cacheHitRate(pooled(cell)) * 100).toFixed(1)}%`,
				avg(cell.map((row) => Object.values(row.toolCalls).reduce((a, b) => a + b, 0))).toFixed(1),
				avg(cell.map((row) => row.codemodeScripts)).toFixed(1),
				avg(cell.map((row) => row.templateCalls)).toFixed(1),
				avg(cell.map((row) => row.templateSourceCalls)).toFixed(1),
			]);
		}
	}
	print(metricTable);
	for (const arm of arms) {
		const sum = sumToolCalls(rows.filter((row) => row.arm === arm));
		const top = Object.entries(sum)
			.sort((a, b) => b[1] - a[1])
			.slice(0, 12)
			.map(([name, count]) => `${name} ${count}`);
		if (top.length > 0) console.log(`${arm.padEnd(9)} calls by tool: ${top.join(", ")}`);
	}
	console.log("");
	for (const arm of arms) {
		const cell = rows.filter((row) => row.arm === arm);
		if (cell.length === 0) continue;
		console.log(
			`${arm.padEnd(9)} passed ${cell.filter((row) => row.pass).length}/${cell.length}, total $${cell.reduce((s, row) => s + row.cost, 0).toFixed(4)}, main model $${cell.reduce((s, row) => s + mainOf(row).cost, 0).toFixed(4)}, ${(cell.reduce((s, row) => s + row.ms, 0) / 1000).toFixed(0)} s`,
		);
	}
	const failed = rows.filter((row) => !row.pass);
	if (failed.length > 0) console.log("\nfailures:");
	for (const row of failed) console.log(`  ${row.task} / ${row.arm} #${row.run}: ${row.why}  (${row.dir})`);
}

/** The commit of the build that was measured: the checkout that holds the CLI (`--cli` may point at another one). */
function gitSha(): string | undefined {
	try {
		const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dirname(PI), stdio: ["ignore", "pipe", "ignore"] })
			.toString("utf8")
			.trim();
		const dirty = execFileSync("git", ["status", "--porcelain", "--untracked-files=no"], {
			cwd: dirname(PI),
			stdio: ["ignore", "pipe", "ignore"],
		})
			.toString("utf8")
			.trim();
		return dirty ? `${sha}+dirty` : sha;
	} catch {
		return undefined;
	}
}

/** `--compare <a.json> <b.json>`: no model, no login. */
function compare(): void {
	const [a, b] = [
		process.argv[process.argv.indexOf("--compare") + 1],
		process.argv[process.argv.indexOf("--compare") + 2],
	];
	if (!a || !b) throw new Error("--compare needs two result files: --compare <a.json> <b.json>");
	const load = (path: string) => JSON.parse(readFileSync(resolve(path), "utf8")) as ResultFile;
	const [first, second] = [load(a), load(b)];
	console.log(describeResultFile("a", first));
	console.log(describeResultFile("b", second));
	for (const warning of compareWarnings(first, second)) console.log(`WARNING: ${warning}`);
	console.log(
		"delta = b - a; delta % is relative to a; every number is the mean over the runs of the cell (cache hit pooled: all tokens together); n/a: not in a file or not counted in it; total: cells in both files",
	);
	console.log(formatComparison(compareResults(first, second)));
}

async function main(): Promise<void> {
	if (process.argv.includes("--selftest")) return selftest();
	if (process.argv.includes("--compare")) return compare();
	const selected = tasks.filter((task) => !only || task.name.includes(only));
	if (selected.length === 0) throw new Error(`no task name contains "${only}"`);
	const jobs = selected.flatMap((task) =>
		arms.flatMap((arm) => Array.from({ length: runs }, (_, run) => ({ task, arm, run }))),
	);
	const rows: Row[] = [];
	let spent = 0;
	let skipped = 0;
	const worker = async () => {
		for (let job = jobs.shift(); job; job = jobs.shift()) {
			if (spent >= BUDGET) {
				skipped++;
				continue;
			}
			const row = await runOne(job.task, job.arm, job.run);
			rows.push(row);
			spent += row.cost;
			console.log(
				`${row.pass ? "PASS" : "FAIL"}  ${row.task} / ${row.arm} #${row.run}  ${(row.ms / 1000).toFixed(0)}s  $${row.cost.toFixed(4)}  agents ${row.subagents}  handovers ${row.handovers}${row.wait ? `  wakes ${row.wait.wakes}  timeout_ms ${row.wait.timeoutMsSet}  deadline stops ${row.wait.agentsStoppedByDeadline}  released ${row.wait.released}  end ${row.wait.endedBy}` : ""}${row.leak ? "  LEAK: read this checkout's source" : ""}${row.fixtureLeak ? "  INVALID: used the call log or fixture source" : ""}${row.why ? `  ${row.why.slice(0, 120)}` : ""}`,
			);
			if (row.pass && !process.env.EVAL_KEEP) rmSync(row.dir, { recursive: true, force: true });
			else if (row.pass) console.log(`  kept ${row.dir}`);
		}
	};
	await Promise.all(Array.from({ length: Math.max(1, parallel) }, worker));
	report(rows);
	if (skipped > 0) console.log(`\nstopped at the budget of $${BUDGET}: ${skipped} run(s) not started`);
	const out = join(HERE, "results");
	mkdirSync(out, { recursive: true });
	const file = join(out, `${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
	const result = {
		main: MAIN,
		worker: HAIKU,
		cli: PI,
		gitSha: gitSha(),
		suite: SUITE,
		codemode: CODEMODE,
		templates: TEMPLATES_ON,
		mcpExposure: tasks.some((task) => task.mcp) ? MCP_EXPOSURE : undefined,
		settings: EXTRA_SETTINGS,
		runs,
		arms,
		force,
		spent,
		rows,
	};
	writeFileSync(file, JSON.stringify(result, null, 1));
	console.log(`\nspent $${spent.toFixed(4)}; results: ${file}`);
}

await main();
