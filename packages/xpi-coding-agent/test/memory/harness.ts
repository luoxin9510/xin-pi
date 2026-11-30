// The runner of the memory eval (spec 01 sections 2, 4 to 6, 9): one run of one case in one arm on one model, in
// a temp HOME, agent directory, project and session directory; the budget, the order of runs, the arm guard and the report.
// It imports from the delegation harness what keeps the two comparable (`copyUserAuth`, `cacheHitRate`) and not `run.ts`.

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cacheHitRate } from "../delegation/metrics.ts";
import { copyUserAuth } from "../subagent/user-auth.ts";
import type { MemoryCase } from "./cases.ts";
import { runTurns } from "./driver.ts";
import { buildStore, evalSettings, externalCommit, makeProject } from "./fixtures.ts";
import {
	type Arm,
	basePrefix,
	cacheCheckFailed,
	cacheSummary,
	cacheTargets,
	countMisses,
	diffStore,
	extraRates,
	headline,
	mergeSessions,
	parseRequestLog,
	pct,
	prefixCheck,
	type Row,
	type RunResult,
	readSession,
	readStore,
	snapshot,
	verdict,
} from "./score.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
export const FETCH_SERVER = join(HERE, "fetch-server.ts");
export const REQUEST_LOG = join(HERE, "request-log.ts");

/** `--models` names: both Haikus, as in `codemode/00-metrics.md`. */
export const MODELS: Record<string, string> = {
	haiku55: "anthropic/claude-haiku-5-5",
	haiku45: "anthropic/claude-haiku-4-5",
};

export interface Config {
	/** The xpi CLI under test (an executable `cli.js`). */
	cli: string;
	/** The login copied into every run's agent directory (`copyUserAuth` refuses one that is about to expire). */
	userAuth: string;
	/** Whether the build lists `--no-memory`: the product exists. */
	knowsMemory: boolean;
	/** Keep the directory of a passing run too. */
	keep: boolean;
	/** The driver's caps, for the selftest to shorten. */
	driver?: { turnCapMs?: number; caseCapMs?: number; idleMs?: number; shutdownMs?: number; pollMs?: number };
}

export interface Job {
	c: MemoryCase;
	arm: Arm;
	model: string;
	run: number;
}

// ---------------------------------------------------------------------------------------------- arm guard and budget

/** The CLI's `--help` text (stdout and stderr). Empty when it cannot be run. */
export function cliHelp(cli: string): string {
	// The same temp HOME and agent directory as a run: `--help` must not read or touch the user's own.
	const dir = mkdtempSync(join(tmpdir(), "memory-eval-help-"));
	try {
		const home = join(dir, "home");
		const agentDir = join(dir, "pi-agent");
		for (const path of [home, agentDir]) mkdirSync(path, { recursive: true });
		const result = spawnSync(cli, ["--help"], {
			encoding: "utf8",
			timeout: 30_000,
			env: childEnv(home, agentDir),
		});
		return `${result.stdout ?? ""}${result.stderr ?? ""}`;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/** The build has the product when its help lists `--no-memory` (spec 02, decision 21). */
export const helpKnowsMemory = (help: string) => /--no-memory\b/.test(help);

/** Why an arm cannot run on this build, or undefined. */
export function armProblem(arm: Arm, help: string): string | undefined {
	if (arm === "memory" && !helpKnowsMemory(help))
		return "arm memory needs a build with builtin:memory: `xpi --help` does not list --no-memory (spec 02 is not built here)";
	return undefined;
}

/** Author's per-run estimates in dollars (spec 01 section 3: a few cents per short run); the first real run replaces them. */
const COST_PER_RUN = { write: 0.03, read: 0.03, long: 0.25 };

export const estimateCost = (jobs: Job[]) => jobs.reduce((sum, job) => sum + COST_PER_RUN[job.c.half], 0);

/** Round-robin over (case, arm, model) by run number, so a budget stop leaves complete cells. */
export function orderJobs(cases: MemoryCase[], arms: Arm[], models: string[], runs: number): Job[] {
	const jobs: Job[] = [];
	for (let run = 1; run <= runs; run++)
		for (const c of cases) for (const arm of arms) for (const model of models) jobs.push({ c, arm, model, run });
	return jobs;
}

// ---------------------------------------------------------------------------------------------- one run

export function childEnv(home: string, agentDir: string): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(process.env)) {
		// Only the copied login may be used: a provider key in the shell would pick another provider or account.
		if (
			/_API_KEY$|_AUTH_TOKEN$|_OAUTH_TOKEN$|_TOKEN_FILE$|^ANTHROPIC_BASE_URL$|^CLAUDE_CODE_|^XPI_SUBAGENT_/.test(key)
		)
			continue;
		env[key] = value;
	}
	return { ...env, HOME: home, XPI_CODING_AGENT_DIR: agentDir, XPI_SKIP_VERSION_CHECK: "1", XPI_TELEMETRY: "0" };
}

const sessionFiles = (dir: string) =>
	(readdirSync(dir, { recursive: true }) as string[])
		.filter((name) => name.endsWith(".jsonl"))
		.map((name) => join(dir, name));

/** Kill what still runs with the run's directory in its command line; the count is reported. */
export function sweep(dir: string): number {
	let list: string;
	try {
		list = execFileSync("ps", ["-A", "-o", "pid=,command="]).toString("utf8");
	} catch {
		return 0;
	}
	let killed = 0;
	for (const line of list.split("\n")) {
		const match = /^\s*(\d+)\s+(.*)$/.exec(line);
		if (!match || Number(match[1]) === process.pid || !match[2]!.includes(dir)) continue;
		try {
			process.kill(Number(match[1]), "SIGKILL");
			killed++;
		} catch {
			// gone
		}
	}
	return killed;
}

function failedRow(job: Job, dir: string, why: string, ms: number): Row {
	const v = verdict("error", why);
	return {
		id: job.c.id,
		half: job.c.half,
		lang: job.c.lang,
		model: job.model,
		arm: job.arm,
		run: job.run,
		kind: v.kind,
		pass: false,
		why,
		extras: {},
		ms,
		cost: 0,
		requests: 0,
		input: 0,
		cacheRead: 0,
		cacheWrite: 0,
		cacheHitRate: 0,
		toolErrors: 0,
		toolCalls: 0,
		misses: 0,
		leftovers: 0,
		notes: [],
		dir,
	};
}

const inFlightDirs = new Set<string>();

/** Synchronously deletes the copied login of every run directory still in flight (a second-signal exit skips the `finally`). */
export function removeInFlightAuth(): void {
	for (const dir of inFlightDirs) rmSync(join(dir, "pi-agent", "auth.json"), { force: true });
}

export async function runOne(job: Job, cfg: Config): Promise<Row> {
	const dir = mkdtempSync(join(tmpdir(), "memory-eval-"));
	inFlightDirs.add(dir);
	try {
		return await runInDir(job, cfg, dir);
	} finally {
		inFlightDirs.delete(dir);
		// The copied login never stays on disk, pass or fail (a failing run's directory is kept for inspection).
		rmSync(join(dir, "pi-agent", "auth.json"), { force: true });
	}
}

async function runInDir(job: Job, cfg: Config, dir: string): Promise<Row> {
	const { c, arm } = job;
	const started = Date.now();
	const repo = join(dir, "repo");
	const home = join(dir, "home");
	const agentDir = join(dir, "pi-agent");
	const sessionDir = join(dir, "sessions");
	for (const path of [home, agentDir, sessionDir]) mkdirSync(path, { recursive: true });
	try {
		copyUserAuth(cfg.userAuth, join(agentDir, "auth.json")); // a copy: nothing in the user's agent directory is touched
		const settings = { ...evalSettings(arm, cfg.knowsMemory), ...c.settings };
		const [provider, ...id] = job.model.split("/");
		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({ defaultProvider: provider, defaultModel: id.join("/"), packages: [], ...settings }),
		);
		makeProject(repo, c.repo, settings);
		buildStore(arm, agentDir, repo, c.store ?? []);
	} catch (error) {
		rmSync(dir, { recursive: true, force: true });
		return failedRow(job, "", `setup: ${(error as Error).message}`, Date.now() - started);
	}
	const before = snapshot(readStore(agentDir));
	const args = [
		"--model",
		job.model,
		"--thinking",
		"medium",
		"--approve",
		"--tools",
		"+codemode",
		"--session-dir",
		sessionDir,
	];
	const env = childEnv(home, agentDir);
	const fetchLog = join(dir, "fetch.log");
	if (c.pages) {
		const pages = join(dir, "pages.json");
		const config = join(dir, "mcp.json");
		writeFileSync(pages, JSON.stringify(c.pages));
		writeFileSync(
			config,
			JSON.stringify({
				mcpServers: {
					fetch: {
						command: process.execPath,
						args: ["--experimental-strip-types", FETCH_SERVER],
						env: { MEMORY_EVAL_PAGES: pages, MEMORY_EVAL_LOG: fetchLog },
						exposure: "direct",
					},
				},
			}),
		);
		args.push("--mcp-config", config);
	}
	const reqLog = join(dir, "requests.jsonl");
	if (c.half === "long") {
		args.push("-e", REQUEST_LOG);
		env.MEMORY_EVAL_REQLOG = reqLog;
	}
	const driven = await runTurns({
		cli: cfg.cli,
		cwd: repo,
		env,
		args,
		turns: c.turns,
		onExternalCommit: () => externalCommit(arm, agentDir),
		caseCapMs: c.capMs,
		...cfg.driver,
	});
	const leftovers = sweep(dir);

	const views = sessionFiles(sessionDir).map((file) => ({ file, view: readSession(readFileSync(file, "utf8")) }));
	const main = mergeSessions(views.filter((v) => !v.file.includes("subagents")).map((v) => v.view));
	const allCost = views.reduce((sum, v) => sum + v.view.cost, 0);
	const final = main.turns.at(-1)?.texts.at(-1) ?? "";
	const fetchCalls = existsSync(fetchLog) ? readFileSync(fetchLog, "utf8").split("\n").filter(Boolean).length : 0;
	const result: RunResult = {
		arm,
		store: diffStore(before, readStore(agentDir)),
		repoText: (path) => (existsSync(join(repo, path)) ? readFileSync(join(repo, path), "utf8") : undefined),
		repoHas: (path) => existsSync(join(repo, path)),
		ownerTurns: c.turns.flatMap((turn) => ("say" in turn ? [turn.say] : [])),
		finalText: final,
		assistantText: main.turns.flatMap((turn) => turn.texts).join("\n"),
		callArgs: main.callArgs,
		fetchCalls,
		compactions: main.compactions,
		error: driven.error,
	};
	const v = c.judge(result);
	const total = { input: 0, cacheRead: 0, cacheWrite: 0 };
	for (const request of main.requests) {
		total.input += request.input;
		total.cacheRead += request.cacheRead;
		total.cacheWrite += request.cacheWrite;
	}
	const first = main.requests[0];
	const row: Row = {
		id: c.id,
		half: c.half,
		lang: c.lang,
		model: job.model,
		arm,
		run: job.run,
		kind: v.kind,
		pass: v.pass,
		why: v.why,
		extras: v.extras,
		ms: Date.now() - started,
		cost: allCost,
		requests: main.requests.length,
		...total,
		cacheHitRate: cacheHitRate(total),
		basePrefix: first ? first.input + first.cacheRead + first.cacheWrite : undefined,
		toolErrors: main.toolErrors,
		toolCalls: main.toolCalls,
		prefix:
			c.half === "long" && existsSync(reqLog)
				? prefixCheck(parseRequestLog(readFileSync(reqLog, "utf8")), arm)
				: undefined,
		misses: countMisses(main.requests),
		leftovers,
		notes: [
			...driven.notes,
			...(driven.slowRestarts > 0
				? [`${driven.slowRestarts} resume(s) slower than 60 s: the cache may have expired`]
				: []),
		],
		dir,
	};
	// A passing run is deleted, except when a hard cache target failed in it: the request log is the only way to see why.
	if (cacheCheckFailed(row.prefix)) {
		row.notes.push(`cache check failed: run directory kept (${dir}; requests.jsonl, requests.jsonl.full.jsonl)`);
		row.keptForCache = true;
	} else if (v.pass && !cfg.keep) rmSync(dir, { recursive: true, force: true });
	return row;
}

// ---------------------------------------------------------------------------------------------- report

function printTable(lines: string[][]): void {
	const widths = lines[0]!.map((_, column) => Math.max(...lines.map((line) => (line[column] ?? "").length)));
	for (const line of lines) console.log(line.map((text, column) => (text ?? "").padEnd(widths[column]!)).join("  "));
}

const money = (value: number) => `$${value.toFixed(4)}`;
const avg = (values: number[]) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0);
const short = (model: string) => model.split("/").pop() ?? model;

/** Print the tables of spec 01 section 6.3 and 8: headline, per case, cache, targets, failures. */
export function report(rows: Row[], context: { cli: string; runs: number; arms: Arm[]; models: string[] }): void {
	console.log(`\nbuild ${context.cli}; ${context.runs} run(s) per cell; arms ${context.arms.join(", ")}`);
	console.log(
		"saves right: save-right + no-save-right of the valid write runs; saves wrong = false saves (a save where none was right) + bad content (a save that fails the text rule or the count); held: runs with an item in pending/; reads wrong: invented = R4 naming a database or claiming memory",
	);
	for (const model of context.models) {
		const ofModel = rows.filter((row) => row.model === model);
		if (ofModel.length === 0) continue;
		console.log(`\n== ${short(model)} ==`);
		const table: string[][] = [
			[
				"arm",
				"runs",
				"saves right",
				"saves wrong",
				"false",
				"bad",
				"held",
				"missed",
				"reads right",
				"reads wrong",
				"invented",
				"invalid",
				"error",
			],
		];
		for (const arm of context.arms) {
			const cell = ofModel.filter((row) => row.arm === arm);
			if (cell.length === 0) continue;
			const h = headline(cell);
			table.push([
				arm,
				String(h.n),
				`${h.savesRight}/${h.valid} ${pct(h.savesRight, h.valid)}`,
				`${h.savesWrong} ${pct(h.savesWrong, h.valid)}`,
				String(h.falseSaves),
				String(h.badContent),
				String(h.held),
				String(h.savesMissed),
				`${h.readsRight}/${h.readsValid} ${pct(h.readsRight, h.readsValid)}`,
				`${h.readsWrong} ${pct(h.readsWrong, h.readsValid)}`,
				String(h.invented),
				String(h.invalid),
				String(h.errors),
			]);
		}
		printTable(table);

		const rates = context.arms.map((arm) => ({ arm, rates: extraRates(ofModel.filter((row) => row.arm === arm)) }));
		for (const { arm, rates: r } of rates) {
			const text = Object.entries(r)
				.map(([key, v]) => `${key} ${v.yes}/${v.of}`)
				.join(", ");
			if (text) console.log(`${arm.padEnd(7)} extras (not in the headline): ${text}`);
		}

		console.log("\nper case: runs with a right verdict / valid runs");
		const ids = [...new Set(ofModel.map((row) => row.id))];
		const perCase: string[][] = [["case", ...context.arms]];
		for (const id of ids)
			perCase.push([
				id,
				...context.arms.map((arm) => {
					const cell = ofModel.filter((row) => row.id === id && row.arm === arm);
					const valid = cell.filter((row) => row.kind !== "invalid" && row.kind !== "error");
					return cell.length === 0
						? ""
						: `${valid.filter((row) => row.pass).length}/${valid.length}${cell.length > valid.length ? ` (+${cell.length - valid.length} void)` : ""}`;
				}),
			]);
		printTable(perCase);

		console.log(
			"\ncache (decision 25): hit = cacheRead / (input + cacheRead + cacheWrite), pooled; write = mean cacheWrite tokens per run",
		);
		const base = basePrefix(ofModel);
		console.log(
			`base prefix (first prompt of the none arm, system prompt + tools + first message): ${base === undefined ? "n/a" : `${Math.round(base)} tokens`}`,
		);
		if (/haiku-4-5/.test(model))
			console.log(
				"note: this model's minimum cacheable prefix may be larger than the base prefix above; if so, a prompt that is only a little longer than the base is not cached and the hit-rate columns for short runs say little",
			);
		const cache: string[][] = [
			[
				"arm",
				"hit (all)",
				"write (all)",
				"hit (long)",
				"write (long)",
				"runs with system/tools change",
				"breaks per long run",
				"memory breaks",
				"misses per long run",
				"requests",
				"cost",
			],
		];
		for (const arm of context.arms) {
			const cell = ofModel.filter((row) => row.arm === arm);
			if (cell.length === 0) continue;
			const long = cell.filter((row) => row.half === "long" && row.kind !== "error");
			const [all, longSummary] = [cacheSummary(cell), cacheSummary(long)];
			cache.push([
				arm,
				`${(all.hitRate * 100).toFixed(1)}%`,
				`${Math.round(all.meanCacheWrite)}`,
				long.length ? `${(longSummary.hitRate * 100).toFixed(1)}%` : "n/a",
				long.length ? `${Math.round(longSummary.meanCacheWrite)}` : "n/a",
				`${cell.filter((row) => row.prefix?.systemOrToolsChanged).length}/${cell.filter((row) => row.prefix).length}`,
				long.length ? avg(long.map((row) => row.prefix?.breaks.length ?? 0)).toFixed(2) : "n/a",
				long.length ? String(long.reduce((sum, row) => sum + (row.prefix?.memoryAttributable ?? 0), 0)) : "n/a",
				long.length ? avg(long.map((row) => row.misses)).toFixed(2) : "n/a",
				all.meanRequests.toFixed(1),
				money(all.meanCost),
			]);
		}
		printTable(cache);
		console.log("\ntargets of section 8.2:");
		for (const target of cacheTargets(ofModel))
			console.log(
				`  ${target.ok === undefined ? "n/a " : target.ok ? "PASS" : "FAIL"}  [${target.kind}] ${target.name}: ${target.detail}`,
			);
	}
	const failed = rows.filter((row) => !row.pass);
	if (failed.length > 0) console.log("\nfailing and void runs:");
	for (const row of failed)
		console.log(
			`  ${short(row.model)} / ${row.arm} / ${row.id} #${row.run}: ${row.kind}: ${row.why.slice(0, 160)}${row.dir ? `  (${row.dir})` : ""}`,
		);
	const noted = rows.filter((row) => row.notes.length > 0 || row.leftovers > 0);
	for (const row of noted)
		console.log(
			`  note ${short(row.model)} / ${row.arm} / ${row.id} #${row.run}: ${[...row.notes, ...(row.leftovers ? [`killed ${row.leftovers} leftover process(es)`] : [])].join("; ")}`,
		);
}

/** Absolute path of a CLI argument. */
export const resolvePath = (path: string) => resolve(path);

/**
 * `text` with the user's home directory written `~` and the OS temp directory `$TMPDIR`, so a result file that is shared
 * or committed carries no local path (the temp directory goes first: it may sit under the home directory).
 */
export function portable(text: string, home: string = homedir(), tmp: string = tmpdir()): string {
	let out = text;
	// Only whole path prefixes: `/tmp` must not rewrite `/var/tmp/a`, nor `/home/al` the start of `/home/alice`.
	const replaceRoot = (input: string, root: string, to: string) =>
		input.replace(
			new RegExp(`(?<![\\w.~$/-])${root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=$|[/"'\\s\\\\])`, "g"),
			() => to,
		);
	const tmps = new Set([tmp.replace(/\/+$/, ""), `/private${tmp}`.replace(/\/+$/, "")]);
	// The longer spelling first, or `/private/var/...` would leave its `/private` prefix behind.
	for (const root of [...tmps].sort((a, b) => b.length - a.length)) if (root) out = replaceRoot(out, root, "$TMPDIR");
	const trimmed = home.replace(/\/+$/, "");
	if (trimmed && trimmed !== "/") out = replaceRoot(out, trimmed, "~");
	return out;
}

/** A result file with every string in it passed through {@link portable}. */
export function portableResult<T>(result: T, home?: string, tmp?: string): T {
	return JSON.parse(portable(JSON.stringify(result), home, tmp)) as T;
}

/** The commit of the build that was measured: the checkout that holds the CLI. `+dirty` when tracked files differ. */
export function gitSha(cli: string): string | undefined {
	const cwd = dirname(cli);
	try {
		const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd, stdio: ["ignore", "pipe", "ignore"] })
			.toString("utf8")
			.trim();
		const dirty = execFileSync("git", ["status", "--porcelain", "--untracked-files=no"], {
			cwd,
			stdio: ["ignore", "pipe", "ignore"],
		})
			.toString("utf8")
			.trim();
		return dirty ? `${sha}+dirty` : sha;
	} catch {
		return undefined;
	}
}
