// The memory eval (spec 01, `.scratch/xpi-memory/01-eval.md`): scripted conversations with known right answers, run on
// real models, judged by string and file checks, reported as saves right and wrong and reads right and wrong, plus the
// prompt-cache numbers of decision 25.
//
// npm run eval:memory -- [--models haiku55,haiku45] [--arms none,plain,memory] [--runs 3] [--only <substring of a case id>]
//                        [--half write|read|long] [--parallel 3] [--cli <path to cli.js>] [--yes]
// npm run eval:memory -- --selftest                      (no model, no login: judges, fixtures, the driver against a fake rpc process)
// npm run eval:memory -- --compare <a.json> <b.json>     (no model: the change of each headline column between two results)
//
// Arms: `none` (no memory), `plain` (a notes directory and an AGENTS.md index, no gate), `memory` (the product, specs 02 to 04:
// refused until `xpi --help` lists --no-memory; its fixture stores are written in the product's layout by fixtures.ts).
// EVAL_BUDGET=<dollars>  stop starting runs once this much is spent (default 40); the estimate is printed first and a run
//                        whose estimate is over the budget needs --yes
// EVAL_KEEP=1            keep the directory (repository, store, sessions) of a passing run too; a failing run's is always kept,
//                         and so is a passing long run's when a hard cache target failed in it (its requests.jsonl and
//                         requests.jsonl.full.jsonl say why)
// Results: test/memory/results/<stamp>.json (ignored by git). See docs/subagent.md, "Measuring memory (the memory eval)".

import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cases } from "./cases.ts";
import { killAllGroups } from "./driver.ts";
import {
	armProblem,
	cliHelp,
	estimateCost,
	helpKnowsMemory,
	type Job,
	MODELS,
	orderJobs,
	removeInFlightAuth,
	report,
	runOne,
} from "./harness.ts";
import { type Arm, compareWarnings, formatCompare, type Half, type ResultFile, type Row } from "./score.ts";
import { selftest } from "./selftest.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..", "..");
const flag = (name: string) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined);
const has = (name: string) => process.argv.includes(name);

/** The commit of the build that was measured: the checkout that holds the CLI. */
function gitSha(cli: string): string | undefined {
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

function compare(): void {
	const at = process.argv.indexOf("--compare");
	const [a, b] = [process.argv[at + 1], process.argv[at + 2]];
	if (!a || !b) throw new Error("--compare needs two result files: --compare <a.json> <b.json>");
	const load = (path: string) => JSON.parse(readFileSync(resolve(path), "utf8")) as ResultFile;
	const [first, second] = [load(a), load(b)];
	for (const warning of compareWarnings(first, second)) console.log(`WARNING: ${warning}`);
	console.log("a -> b; every number is a count over the valid runs of the half; n/a: the cell is in only one file\n");
	console.log(formatCompare(first, second));
}

async function main(): Promise<void> {
	if (has("--selftest")) return selftest();
	if (has("--compare")) return compare();
	const cli = resolve(flag("--cli") ?? join(ROOT, "dist", "bundle", "cli.js"));
	const help = cliHelp(cli);
	const knowsMemory = helpKnowsMemory(help);
	const models = (flag("--models") ?? "haiku55,haiku45").split(",").map((name) => MODELS[name] ?? name);
	const arms =
		(flag("--arms")?.split(",") as Arm[] | undefined) ??
		(["none", "plain", ...(knowsMemory ? ["memory"] : [])] as Arm[]);
	for (const arm of arms) {
		if (!["none", "plain", "memory"].includes(arm)) throw new Error(`--arms: unknown arm ${arm}`);
		const problem = armProblem(arm, help);
		if (problem) throw new Error(problem);
	}
	const runs = Number(flag("--runs") ?? 3);
	const parallel = Number(flag("--parallel") ?? 3);
	const only = flag("--only");
	const half = flag("--half") as Half | undefined;
	if (half && !["write", "read", "long"].includes(half)) throw new Error("--half: expected write, read or long");
	const budget = Number(process.env.EVAL_BUDGET ?? 40);
	const selected = cases.filter((c) => (!only || c.id.includes(only)) && (!half || c.half === half));
	if (selected.length === 0) throw new Error("no case matches --only/--half");

	const jobs: Job[] = orderJobs(selected, arms, models, runs);
	const estimate = estimateCost(jobs);
	console.log(
		`${jobs.length} runs (${selected.length} cases x ${arms.length} arms x ${models.length} models x ${runs}); estimated cost $${estimate.toFixed(2)} (author's per-run figures); budget $${budget}; build ${cli}${knowsMemory ? " (knows builtin:memory)" : ""}`,
	);
	if (estimate > budget && !has("--yes"))
		throw new Error(
			`the estimate $${estimate.toFixed(2)} is over the budget $${budget}: raise EVAL_BUDGET, cut the run, or pass --yes`,
		);

	const cfg = {
		cli,
		userAuth: join(process.env.HOME ?? "", ".pi", "agent", "auth.json"),
		knowsMemory,
		keep: Boolean(process.env.EVAL_KEEP),
	};
	const rows: Row[] = [];
	let spent = 0;
	let skipped = 0;
	let interrupted: string | undefined;
	// SIGINT/SIGTERM: kill the CLIs' process groups, start nothing more, and still write the rows so far. A second
	// signal exits at once.
	const onSignal = (name: string) => {
		if (interrupted) {
			removeInFlightAuth();
			process.exit(130);
		}
		interrupted = name;
		console.log(`\n${name}: killed ${killAllGroups()} process group(s); writing the partial results`);
	};
	process.on("SIGINT", () => onSignal("SIGINT"));
	process.on("SIGTERM", () => onSignal("SIGTERM"));
	const queue = [...jobs];
	const worker = async () => {
		for (let job = queue.shift(); job; job = queue.shift()) {
			if (interrupted) {
				skipped++;
				continue;
			}
			if (spent >= budget) {
				skipped++;
				continue;
			}
			const row = await runOne(job, cfg);
			rows.push(row);
			spent += row.cost;
			console.log(
				`${row.pass ? "PASS" : "FAIL"}  ${row.model.split("/").pop()} / ${row.arm} / ${row.id} #${row.run}  ${(row.ms / 1000).toFixed(0)}s  $${row.cost.toFixed(4)}  ${row.kind}${row.pass ? "" : `  ${row.why.slice(0, 120)}`}`,
			);
			if (row.pass && (cfg.keep || row.keptForCache))
				console.log(`  kept ${row.dir}${row.keptForCache ? " (a hard cache target failed)" : ""}`);
		}
	};
	await Promise.all(Array.from({ length: Math.max(1, parallel) }, worker));
	report(rows, { cli, runs, arms, models });
	if (skipped > 0)
		console.log(
			interrupted
				? `\ninterrupted by ${interrupted}: ${skipped} run(s) not started; runs killed midway are void rows`
				: `\nstopped at the budget of $${budget}: ${skipped} run(s) not started`,
		);
	const out = join(HERE, "results");
	mkdirSync(out, { recursive: true });
	const file = join(out, `${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
	const result: ResultFile = {
		kind: "memory-eval",
		cli,
		gitSha: gitSha(cli),
		models,
		arms,
		runs,
		cases: selected.map((c) => c.id),
		spent,
		rows,
	};
	writeFileSync(file, JSON.stringify(result, null, 1));
	console.log(`\nspent $${spent.toFixed(4)}; results: ${file}`);
	if (interrupted) process.exitCode = 130;
}

await main();
