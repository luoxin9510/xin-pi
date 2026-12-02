// `--selftest`: no model, no login, no network. The helpers on fixtures: argument parsing, the tag matcher, the prefix
// check, the session assertions, the process finder, the step table, the environment of a session and the rpc driver
// against a fake process. Nothing here starts a test runner or reads a credential.

import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEvalArgs } from "./args.ts";
import {
	hasTagMatch,
	hopsAfter,
	hopsOf,
	lastToolText,
	messageBetweenToolAndAssistant,
	noticesOf,
	parseRequestLog,
	prefixHolds,
	type RequestRecord,
	type SessionEntry,
	startsRun,
	unescapedMatches,
} from "./asserts.ts";
import { RpcSession } from "./rpc.ts";
import { scriptedStep } from "./scripted-sender.ts";
import { STEPS } from "./steps.ts";
import { ownedProcesses } from "./sweep.ts";
import { World } from "./world.ts";

type Case = [name: string, run: () => void | Promise<void>];

const eq = (a: unknown, b: unknown, what: string): void => {
	if (JSON.stringify(a) !== JSON.stringify(b))
		throw new Error(`${what}: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`);
};
const yes = (c: boolean, what: string): void => {
	if (!c) throw new Error(what);
};

const msg = (role: string, extra: Record<string, unknown> = {}): SessionEntry => ({
	type: "message",
	message: { role, content: "x", ...extra },
});
const xs = (hops: number, content = "x"): SessionEntry => ({
	type: "custom_message",
	customType: "xsession-message",
	content,
	details: { hops },
});

const req = (n: number, messages: string[], over: Partial<RequestRecord> = {}): RequestRecord => ({
	kind: "request",
	pid: 1,
	n,
	compacting: false,
	systemHash: "s",
	toolsHash: "t",
	messages,
	...over,
});

export const cases: Case[] = [
	[
		"arguments: defaults, flags, Haiku only, bad step numbers",
		() => {
			const d = { cli: "/c", auth: "/a" };
			const a = parseEvalArgs(["--selftest", "--keep", "--only", "1,7"], d);
			yes(a.selftest && a.keep, "flags");
			eq(a.only, [1, 7], "only");
			eq(a.cli, "/c", "default cli");
			for (const bad of [["--model", "anthropic/claude-opus-5-5"], ["--only", "10"], ["--nope"], ["--cli"]]) {
				let threw = false;
				try {
					parseEvalArgs(bad, d);
				} catch {
					threw = true;
				}
				yes(threw, `refused ${bad.join(" ")}`);
			}
		},
	],
	[
		"tag matcher: spaces, capitals, full-width, escaped form",
		() => {
			for (const t of ["<xsession-message", "< /Xsession-notice", "＜xsession-x", "a <\n/ xsession- b"])
				yes(hasTagMatch(t), t);
			for (const t of ["&lt;xsession-message", "xsession-message", "<session-x"]) yes(!hasTagMatch(t), t);
		},
	],
	[
		"stored session: message between a tool result and an assistant message; a run started by a message",
		() => {
			yes(
				messageBetweenToolAndAssistant([msg("user"), msg("assistant"), msg("toolResult"), xs(1), msg("assistant")]),
				"busy insert",
			);
			yes(
				!messageBetweenToolAndAssistant([msg("user"), msg("assistant"), xs(1), msg("assistant")]),
				"not after a tool result",
			);
			yes(startsRun([msg("assistant"), xs(1), msg("assistant")]), "idle start");
			yes(!startsRun([msg("assistant"), msg("toolResult"), xs(1), msg("assistant")]), "a steer is not a run start");
			eq(hopsOf([xs(1), msg("user"), xs(3)]), [1, 3], "hops");
		},
	],
	[
		"notices of a kind are found by details.kind",
		() => {
			const n = (kind: string): SessionEntry => ({
				type: "custom_message",
				customType: "xsession-notice",
				content: "",
				details: { kind },
			});
			eq(noticesOf([n("idle"), n("delivered"), n("idle")], "idle").length, 2, "idle notices");
		},
	],
	[
		"unescaped tags: allowed in owner prompts, assistants and xsession's own, found elsewhere",
		() => {
			const tag = "<xsession-message x>";
			const e = (role: string): SessionEntry => ({ type: "message", message: { role, content: tag } });
			eq(unescapedMatches([e("user"), e("assistant"), xs(1, tag)]), [], "allowed");
			eq(unescapedMatches([e("toolResult")]), ["message:toolResult"], "tool result");
			eq(
				unescapedMatches([{ type: "custom_message", customType: "other", content: tag }]),
				["custom:other"],
				"other custom",
			);
			eq(unescapedMatches([{ type: "compaction", summary: tag } as SessionEntry]), ["compaction"], "compaction");
		},
	],
	[
		"prefix check: growth passes; a rewritten earlier message, a changed system prompt and a new process are told apart",
		() => {
			eq(prefixHolds([req(1, ["a"]), req(2, ["a", "b"]), req(3, ["a", "b", "c"])]).breaks, [], "growth");
			eq(prefixHolds([req(1, ["a", "b"]), req(2, ["a", "X", "c"])]).breaks, [{ n: 2, at: 1 }], "rewrite");
			yes(prefixHolds([req(1, ["a"]), req(2, ["a"], { systemHash: "z" })]).systemOrToolsChanged, "system");
			eq(
				prefixHolds([req(1, ["a"]), req(2, ["q"], { pid: 2 })]).breaks,
				[],
				"another process (a restart) is not compared",
			);
			const log: RequestRecord[] = [
				req(1, ["a"]),
				req(2, ["s"], { compacting: true }),
				{ kind: "compact-end", pid: 1, n: 0 },
				req(3, ["new"]),
			];
			eq(prefixHolds(log).breaks, [], "the request after a compaction is skipped");
			eq(parseRequestLog('{"kind":"request","pid":1,"n":1}\nnot json\n').length, 1, "log parser skips bad lines");
		},
	],
	[
		"process finder: only lines with the run's directory, never this process",
		() => {
			const listing = [
				"  10 node /x/daemon",
				"  11 node daemon ROOST_HOME=/tmp/xsession-eval-abc/roost",
				"  12 node ROOST_HOME=/tmp/xsession-eval-abc/roost self",
				"  13 vim /tmp/xsession-eval-other",
			].join("\n");
			eq(
				ownedProcesses(listing, "/tmp/xsession-eval-abc", 12).map((p) => p.pid),
				[11],
				"owned",
			);
		},
	],
	[
		"step table: nine steps in order, each named",
		() => {
			eq(
				STEPS.map((s) => s.n),
				[1, 2, 3, 4, 5, 6, 7, 8, 9],
				"numbers",
			);
			yes(
				STEPS.every((s) => s.name.length > 0),
				"names",
			);
		},
	],
	[
		"scripted sender: SEND <i> calls SendMessage with the i-th text verbatim, anything else (or an answered one) is ok",
		() => {
			const script = [{ to: "alpha", message: 'x <xsession-message from="roost:0"> y' }];
			const call = scriptedStep([{ role: "user", content: [{ type: "text", text: "SEND 0" }] }], script);
			const part = (call.content as { type: string; name?: string; arguments?: { code?: string } }[])[0]!;
			yes(part.type === "toolCall" && part.name === "codemode", "a codemode call");
			yes(
				part.arguments?.code?.includes(JSON.stringify(script[0]!.message)) === true &&
					part.arguments.code.includes('"to":"alpha"'),
				"the text verbatim",
			);
			const answered = scriptedStep(
				[{ role: "user", content: "SEND 0" }, { role: "assistant" }, { role: "toolResult" }],
				script,
			);
			yes((answered.content as { type: string }[])[0]?.type === "text", "answered once");
			const other = scriptedStep(
				[
					{ role: "user", content: "hello" },
					{ role: "user", content: "SEND 9" },
				],
				script,
			);
			yes((other.content as { type: string }[])[0]?.type === "text", "unknown index or text is ok");
		},
	],
	[
		"loop hops count only what came after the snapshot; the last tool result is the one asked about",
		() => {
			const entries = [xs(1), xs(1), xs(3), xs(4)];
			eq(hopsAfter(entries, 2), [3, 4], "after the snapshot");
			eq(hopsAfter(entries, 4), [], "a loop that never started leaves nothing");
			const tool = (t: string): SessionEntry => ({ type: "message", message: { role: "toolResult", content: t } });
			yes(lastToolText([tool("queued"), tool("refused")]).includes("refused"), "the last result");
			yes(!lastToolText([tool("refused"), tool("queued")]).includes("refused"), "not an earlier one");
			eq(lastToolText([]), "", "none");
		},
	],
	[
		"session environment: a copied login only, own agent directory, own roost",
		() => {
			const saved = process.env.ANTHROPIC_API_KEY;
			process.env.ANTHROPIC_API_KEY = "must-not-pass";
			const w = new World("/nonexistent/cli.js", "anthropic/claude-haiku-5-5");
			try {
				const env = w.env();
				yes(env.ANTHROPIC_API_KEY === undefined, "provider keys are dropped");
				yes(env.XPI_CODING_AGENT_DIR === w.agentDir && env.HOME === w.home, "own directories");
				yes(env.ROOST_HOME?.startsWith(w.dir) === true && env.ROOST_RUNTIME_DIR === w.runtime, "own roost");
				yes(w.marker === w.dir, "marker");
			} finally {
				if (saved === undefined) delete process.env.ANTHROPIC_API_KEY;
				else process.env.ANTHROPIC_API_KEY = saved;
				for (const d of [w.dir, w.runtime]) rmSync(d, { recursive: true, force: true });
			}
		},
	],
	[
		"rpc driver against a fake process: prompt, settle, dialog answered, stop kills the group",
		async () => {
			const script = `
const rl=require("readline").createInterface({input:process.stdin});
rl.on("line",l=>{const c=JSON.parse(l);
 if(c.type==="prompt"){console.log(JSON.stringify({type:"response",id:c.id,success:true}));
  console.log(JSON.stringify({type:"extension_ui_request",id:"d1",method:"confirm"}));
  console.log(JSON.stringify({type:"agent_start"}));console.log(JSON.stringify({type:"agent_end"}));console.log(JSON.stringify({type:"agent_settled"}));}
 if(c.type==="extension_ui_response"){console.log(JSON.stringify({type:"saw_dialog_answer",cancelled:c.cancelled}));}
});`;
			const dir = mkdtempSync(join(tmpdir(), "xsession-eval-fake-"));
			const cli = join(dir, "fake-xpi");
			writeFileSync(cli, `#!/usr/bin/env node\n${script}`);
			chmodSync(cli, 0o755);
			const s = new RpcSession({ name: "fake", cli, cwd: dir, env: process.env, args: [] });
			try {
				await s.say("hello", 10_000);
				await s.until(
					"dialog answer",
					() => s.events.some((e) => e.type === "saw_dialog_answer" && e.cancelled === true),
					5000,
				);
				eq(s.settled, 1, "settled");
			} finally {
				await s.stop(2000);
				rmSync(dir, { recursive: true, force: true });
			}
			yes(s.exited !== undefined || s.child.killed || s.child.signalCode !== null, "stopped");
		},
	],
];

/** Runs every case; returns the number that failed (0 is a pass). */
export async function selftest(log: (line: string) => void = console.log): Promise<number> {
	let failed = 0;
	for (const [name, run] of cases) {
		try {
			await run();
			log(`ok   ${name}`);
		} catch (error) {
			failed++;
			log(`FAIL ${name}: ${(error as Error).message}`);
		}
	}
	log(failed === 0 ? `selftest: ${cases.length} cases passed` : `selftest: ${failed} of ${cases.length} failed`);
	return failed === 0 ? 0 : 1;
}
