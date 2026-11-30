// A child inherits the parent's project trust on its command line (`--approve` / `--no-approve`), so a child started
// in an untrusted project never reads that project's codemode templates, project skills or extensions. Argument level
// only: no child is started and no model is called.
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readConfig } from "../../../src/extensions/subagent/config.ts";
import { parseDefinition } from "../../../src/extensions/subagent/definition.ts";
import { resolveFork } from "../../../src/extensions/subagent/fork.ts";
import { type ParentContext, resolveChild } from "../../../src/extensions/subagent/resolve.ts";
import { agentFile } from "../helpers.ts";

const config = readConfig(undefined);
const cwd = realpathSync(mkdtempSync(join(tmpdir(), "subagent-trust-")));
const parentOf = (trusted: boolean): ParentContext => ({
	cwd,
	thinking: "off",
	trusted,
	model: "faux/model",
	sessionFile: join(cwd, "parent.jsonl"),
	sessionId: "p",
});
const trustFlags = (args: string[]) => args.filter((arg) => arg === "--approve" || arg === "--no-approve");

test("an agent's child gets the parent's trust: untrusted gives --no-approve, trusted --approve", () => {
	const parsed = parseDefinition("x.md", agentFile("name: x\ndescription: d"));
	assert.ok(parsed.ok);
	const resolve = (trusted: boolean) =>
		resolveChild(parsed.def, { description: "d", prompt: "p" }, config, parentOf(trusted));
	assert.deepEqual(trustFlags(resolve(false).args), ["--no-approve"]);
	assert.deepEqual(trustFlags(resolve(true).args), ["--approve"]);
});

test("a fork gets the parent's trust too", () => {
	const resolve = (trusted: boolean) =>
		resolveFork({ description: "d", prompt: "p" }, config, parentOf(trusted), { agentId: "a1" });
	assert.deepEqual(trustFlags(resolve(false).args), ["--no-approve"]);
	assert.deepEqual(trustFlags(resolve(true).args), ["--approve"]);
});
