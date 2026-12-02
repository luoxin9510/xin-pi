// Real-model acceptance of xsession (spec .scratch/xpi-xsession/01-xsession.md, "Real-model acceptance", decision 20).
// Run by hand before the release, never in CI. It spends a little on Claude Haiku (and only Haiku).
//
//   npm run build                                          (once, from the repository root)
//   npm run test:xsession:real --workspace packages/xpi-coding-agent
//   npm run test:xsession:real --workspace packages/xpi-coding-agent -- --only 1,2,7   (some steps; they share sessions, so
//                                                           run steps in order: 7 needs 1 and 2, 6 needs a roost)
//   npm run test:xsession:real --workspace packages/xpi-coding-agent -- --selftest      (no model, no login, no network)
//
// Options: --cli <cli.js> (default dist/bundle/cli.js), --auth <auth.json> (default ~/.pi/agent/auth.json, copied only
// when its OAuth token is not near its expiry), --model <haiku model>, --keep (keep the temp directory), --allow-no-cache (step 7: cacheRead 0 is a warning, not a failure), --only <n,n>.
//
// What it does: two xpi sessions (`alpha`, `beta`) from the built CLI, driven over `--mode rpc`, in temp project
// directories with one temp agent directory, temp HOME and a temp roost (so they share one daemon), plus a daemon-run
// session `gamma` started by a manual schedule. Step 6's attacks are sent by `mallory`, a scripted session (scripted-sender.ts: a faux model, no login, still a registered xsession session) so that they do not depend on a Haiku sender relaying them; `alpha`, the receiver, is Haiku. The steps assert on session files, the request logs, files that must not
// change and counts, never on wording. Leftover processes carrying the run's directory are checked and removed at the end.

import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEvalArgs } from "./args.ts";
import { selftest } from "./selftest.ts";
import { STEPS, type StepResult } from "./steps.ts";
import { World } from "./world.ts";

const HERE = dirname(fileURLToPath(import.meta.url));

async function main(): Promise<number> {
	const args = parseEvalArgs(process.argv.slice(2), {
		cli: join(HERE, "..", "..", "dist", "bundle", "cli.js"),
		auth: join(homedir(), ".pi", "agent", "auth.json"),
	});
	if (args.selftest) return selftest();
	const w = new World(args.cli, args.model);
	w.allowNoCache = args.allowNoCache;
	// whatever happens (a failed step, an exception, a signal), the temp directories go unless --keep
	if (!args.keep) process.once("exit", () => w.removeDirs());
	const results: StepResult[] = [];
	const stop = () => {
		void w.finish(args.keep).finally(() => process.exit(130));
	};
	process.on("SIGINT", stop);
	process.on("SIGTERM", stop);
	try {
		w.setup(args.auth);
		for (const step of STEPS) {
			if (args.only.length > 0 && !args.only.includes(step.n)) continue;
			const r: StepResult = { n: step.n, name: step.name, ok: true, notes: [] };
			console.log(`step ${step.n}: ${step.name} ...`);
			try {
				await step.run(w, r);
			} catch (error) {
				r.ok = false;
				r.notes.push((error as Error).message);
			}
			results.push(r);
			console.log(`  ${r.ok ? (r.skipped ? "skipped" : "ok") : "FAILED"}${r.skipped ? `: ${r.skipped}` : ""}`);
			for (const n of r.notes) console.log(`  - ${n}`);
		}
	} finally {
		const end = await w.finish(args.keep);
		if (end.killed > 0) console.log(`killed ${end.killed} leftover process(es): ${end.left.join(" | ")}`);
		if (args.keep) console.log(`kept ${w.dir}`);
	}
	const failed = results.filter((r) => !r.ok);
	console.log(`\n${results.length - failed.length} of ${results.length} steps passed`);
	return failed.length === 0 ? 0 : 1;
}

main().then(
	(code) => process.exit(code),
	(error: unknown) => {
		console.error((error as Error).message);
		process.exit(1);
	},
);
