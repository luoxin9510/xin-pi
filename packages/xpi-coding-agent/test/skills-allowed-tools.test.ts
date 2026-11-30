import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadSkillsFromDir, resolveSkillTools } from "../src/core/skills.ts";

let root: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "skills-allowed-tools-"));
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

function load(field: string | undefined) {
	const dir = join(root, "demo");
	mkdirSync(dir, { recursive: true });
	const line = field === undefined ? "" : `${field}\n`;
	writeFileSync(join(dir, "SKILL.md"), `---\nname: demo\ndescription: A demo skill.\n${line}---\nBody\n`);
	const { skills, diagnostics } = loadSkillsFromDir({ dir: root, source: "test" });
	return { skill: skills[0], diagnostics };
}

describe("allowed-tools parsing", () => {
	it("is empty without the field", () => {
		expect(load(undefined).skill.allowedTools).toEqual([]);
	});

	it("splits a string on whitespace", () => {
		expect(load("allowed-tools: Read Bash  Glob").skill.allowedTools).toEqual(["Read", "Bash", "Glob"]);
	});

	it("splits a string on commas", () => {
		expect(load("allowed-tools: Read, Bash,Glob").skill.allowedTools).toEqual(["Read", "Bash", "Glob"]);
	});

	it("takes a list as it is, trimmed and deduplicated", () => {
		const { skill } = load("allowed-tools:\n  - Read\n  - ' Bash '\n  - Read");
		expect(skill.allowedTools).toEqual(["Read", "Bash"]);
	});

	it("keeps a parenthesised qualifier whole", () => {
		const { skill } = load("allowed-tools: Read Bash(git commit:*) Bash(git push, pull) mcp__x__*");
		expect(skill.allowedTools).toEqual(["Read", "Bash(git commit:*)", "Bash(git push, pull)", "mcp__x__*"]);
	});

	it("skips a non-string entry with a diagnostic", () => {
		const { skill, diagnostics } = load("allowed-tools:\n  - Read\n  - 5\n  - {a: b}");
		expect(skill.allowedTools).toEqual(["Read"]);
		expect(diagnostics.filter((d) => d.message.includes("allowed-tools"))).toHaveLength(2);
	});

	it("ignores a value that is neither a string nor a list, with a diagnostic", () => {
		const { skill, diagnostics } = load("allowed-tools: 7");
		expect(skill.allowedTools).toEqual([]);
		expect(diagnostics.some((d) => d.message.includes("allowed-tools"))).toBe(true);
	});
});

describe("resolveSkillTools", () => {
	const registered = [
		"read",
		"bash",
		"find",
		"web_fetch",
		"mcp__x__a",
		"mcp__x__b",
		"mcp__tickets__list",
		"custom_tool",
	];
	const namespaces = ["mcp__x", "mcp__tickets"];
	const resolve = (entries: string[], toolMap?: Record<string, string>) =>
		resolveSkillTools(entries, { toolMap, registered, namespaces });

	it("maps Claude names to pi names", () => {
		expect(resolve(["Read", "Glob", "WebFetch"])).toEqual({
			tools: ["read", "find", "web_fetch"],
			namespaces: [],
			missing: [],
		});
	});

	it("drops a qualifier", () => {
		expect(resolve(["Bash(git commit:*)", "Read(src/**)"]).tools).toEqual(["bash", "read"]);
	});

	it("expands a pattern", () => {
		expect(resolve(["mcp__x__*"]).tools).toEqual(["mcp__x__a", "mcp__x__b"]);
	});

	it("passes a pi name through", () => {
		expect(resolve(["custom_tool"]).tools).toEqual(["custom_tool"]);
	});

	it("expands a namespace name", () => {
		expect(resolve(["mcp__tickets"])).toEqual({
			tools: ["mcp__tickets__list"],
			namespaces: ["mcp__tickets"],
			missing: [],
		});
	});

	it("applies the toolMap override", () => {
		expect(resolve(["Fetch", "Read"], { Fetch: "web_fetch", Read: "custom_tool" }).tools).toEqual([
			"web_fetch",
			"custom_tool",
		]);
	});

	it("lists names with no pi equivalent or not registered as missing", () => {
		expect(resolve(["Task", "Read", "NotebookEdit", "web_search", "mcp__gone__*", "Task"])).toEqual({
			tools: ["read"],
			namespaces: [],
			missing: ["Task", "NotebookEdit", "web_search", "mcp__gone__*"],
		});
	});
});
