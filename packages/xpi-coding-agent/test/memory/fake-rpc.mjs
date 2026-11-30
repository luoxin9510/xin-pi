#!/usr/bin/env node
// Scripted stand-in for `xpi --mode rpc`, for the memory eval's selftest (driver.ts and the end-to-end run with a fake CLI).
// FAKE_RPC_SCENARIO: JSON, all optional:
//   settleMs   how long after a prompt until agent_end and agent_settled (default 20)
//   hangOn     a prompt containing this text starts a run and never ends it
//   dialog     true: the first prompt also asks a `confirm` dialog (the driver must answer it cancelled)
//   compact    "refuse": the compact command fails
//   effects    [{ prompt: <1-based index of the prompt command in this process>, writes: [{ base: "agent" | "repo",
//              path, text }], session: [<session file lines as objects>] }] applied when that prompt arrives
// FAKE_RPC_RECORD: where each command received is written, as JSON lines `{ pid, argv, command }`.
// Help: `--help` prints the flags the scenario's FAKE_HELP names, for the arm guard's test.
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

if (process.argv.includes("--help")) {
	process.stdout.write(`${process.env.FAKE_HELP ?? "Usage: xpi [options]"}\n`);
	process.exit(0);
}

const scenario = JSON.parse(process.env.FAKE_RPC_SCENARIO ?? "{}");
const out = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
const argv = process.argv.slice(2);
const sessionDir = argv[argv.indexOf("--session-dir") + 1];
let prompts = 0;
const apply = (effect) => {
	for (const write of effect.writes ?? []) {
		const base = write.base === "agent" ? process.env.XPI_CODING_AGENT_DIR : process.cwd();
		const file = join(base, write.path);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, write.text);
	}
	if (effect.session && sessionDir) {
		mkdirSync(sessionDir, { recursive: true });
		for (const line of effect.session) appendFileSync(join(sessionDir, "fake.jsonl"), `${JSON.stringify(line)}\n`);
	}
};

createInterface({ input: process.stdin }).on("line", (line) => {
	const command = JSON.parse(line);
	if (process.env.FAKE_RPC_RECORD)
		appendFileSync(process.env.FAKE_RPC_RECORD, `${JSON.stringify({ pid: process.pid, argv, command })}\n`);
	if (command.type === "extension_ui_response") return;
	if (command.type === "prompt") {
		prompts++;
		out({ id: command.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
		out({ type: "agent_start" });
		if (scenario.dialog && prompts === 1)
			out({ type: "extension_ui_request", id: "dlg1", method: "confirm", title: "sure?", message: "?" });
		if (scenario.hangOn && String(command.message).includes(scenario.hangOn)) return;
		for (const effect of scenario.effects ?? []) if (effect.prompt === prompts) apply(effect);
		setTimeout(() => {
			out({ type: "agent_end", messages: [] });
			out({ type: "agent_settled", aborted: false });
		}, scenario.settleMs ?? 20);
	} else if (command.type === "compact") {
		if (scenario.compact === "refuse")
			out({ id: command.id, type: "response", command: "compact", success: false, error: "Nothing to compact" });
		else {
			if (sessionDir) {
				mkdirSync(sessionDir, { recursive: true });
				appendFileSync(join(sessionDir, "fake.jsonl"), `${JSON.stringify({ type: "compaction", summary: "s" })}\n`);
			}
			out({ id: command.id, type: "response", command: "compact", success: true, data: { summary: "s" } });
		}
	}
});
setInterval(() => {}, 1 << 30); // stays up until it is stopped, like xpi in rpc mode
