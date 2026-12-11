import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import type { AgentTool } from "xpi-agent-core";
import type { ToolNamespace } from "../src/core/extensions/types.ts";
import { createCodemodeDescription } from "../src/extensions/codemode/tool.ts";

function tool(name: string, description: string, properties: Record<string, unknown> = {}): AgentTool {
	return {
		name,
		label: name,
		description,
		parameters: Type.Unsafe({ type: "object", properties }),
		execute: async () => ({ content: [], details: undefined }),
	};
}

describe("codemode description index", () => {
	const read = tool("read", "Read the contents of a file. Supports text.");
	const bash = tool("bash", "Run a shell command.");
	const grep = tool("grep", "Search file contents with ripgrep. Respects ignore files.");
	const find = tool("find", "Find files by glob pattern.");
	const github = ["a", "b", "c"].map((suffix) => tool(`mcp__github__${suffix}`, `GitHub ${suffix}.`));
	const docs = [tool("mcp__docs__search", "Search docs."), tool("mcp__docs__long", "Long ".repeat(200))];
	const all = [bash, grep, read, find, ...github, ...docs];
	const namespaces = new Map<string, ToolNamespace>([
		...github.map((entry) => [entry.name, { name: "mcp__github", description: "GitHub server. Issues." }] as const),
		...docs.map((entry) => [entry.name, { name: "mcp__docs" }] as const),
	]);

	it("declares the core tools in the order of coreTools and gives every other namespace one line", () => {
		const description = createCodemodeDescription(all, { namespaces });
		expect(description).toContain("Core tools (full declarations):");
		expect(description.indexOf("### `read`")).toBeLessThan(description.indexOf("### `bash`"));
		expect(description).toContain("Other namespaces. One line each:");
		expect(description).toContain("- mcp__github: GitHub server (3 tools)");
		expect(description).toContain("- mcp__docs: long, search (2 tools)");
		expect(description).toContain("- grep: Search file contents with ripgrep (1 tool)");
		expect(description).not.toContain("### `grep`");
		// #10555: the lookup helpers are async; without `await` scripts serialize the promise as {}.
		expect(description).toContain("`await searchTools(query, { limit?, namespace? })`");
		expect(description).toContain("`await describeTool(name | names)`");
		expect(description).toContain("`await describeNamespace(name | names, { json? })`");
		expect(description).toContain("`await listNamespaces({ json? })`");
	});

	it("skips core names that are not registered and prints (none) when no core tool is left", () => {
		expect(createCodemodeDescription(all, { coreTools: ["powershell", "read"] })).toContain("### `read`");
		const none = createCodemodeDescription([grep], { coreTools: ["bash"] });
		expect(none).toContain("Core tools (full declarations):\n\n(none)");
		expect(none).toContain("- grep:");
	});

	it("orders lines by group then name and leaves out what does not fit indexBudget", () => {
		const full = createCodemodeDescription(all, { namespaces });
		const lines = full.slice(full.indexOf("Other namespaces. One line each:")).split("\n").slice(1);
		const names = lines.map((line) => line.slice(2, line.indexOf(":")));
		// Namespace with a description, other namespace, then single tools by name.
		expect(names.filter((name) => ["mcp__github", "mcp__docs", "find", "grep"].includes(name))).toEqual([
			"mcp__github",
			"mcp__docs",
			"find",
			"grep",
		]);
		const budget = Math.ceil(lines[0].length / 4) + Math.ceil(lines[1].length / 4);
		const cut = createCodemodeDescription(all, { namespaces, indexBudget: budget });
		expect(cut).toContain("- mcp__github:");
		expect(cut).toContain("- mcp__docs:");
		expect(cut).not.toContain("- find:");
		expect(cut).toContain("- ... 2 more namespaces not listed here.");
		const zero = createCodemodeDescription(all, { namespaces, indexBudget: 0 });
		expect(zero).not.toContain("- mcp__github:");
		expect(zero).toContain("- ... 4 more namespaces not listed here.");
	});

	it("shows a server that has no tools yet as (connecting)", () => {
		const described = createCodemodeDescription([read], {
			pending: [{ name: "mcp__metrics", description: "Metrics." }, { name: "mcp__other" }],
		});
		expect(described).toContain("- mcp__metrics: Metrics (connecting)");
		expect(described).toContain("- mcp__other: (connecting)");
	});

	it("cuts a long sentence at 100 characters", () => {
		const long = tool("zz", `${"word ".repeat(40)}. Second.`);
		const line = createCodemodeDescription([long], { coreTools: [] })
			.split("\n")
			.find((entry) => entry.startsWith("- zz:"));
		expect(line).toMatch(/^- zz: .{99}… \(1 tool\)$/);
	});

	it("is deterministic", () => {
		const first = createCodemodeDescription(all, { namespaces });
		expect(createCodemodeDescription([...all], { namespaces })).toBe(first);
		// Lines are ordered by name, so the order tools were registered in does not move them.
		const lineNames = (text: string) =>
			text
				.split("\n")
				.filter((line) => /^- [\w]+: /.test(line))
				.map((line) => line.slice(2, line.indexOf(":")));
		expect(lineNames(createCodemodeDescription([...all].reverse(), { namespaces }))).toEqual(lineNames(first));
	});

	it("moves a core tool that does not fit inlineBudget to the index", () => {
		const description = createCodemodeDescription([read, bash], { inlineBudget: 0 });
		expect(description).not.toContain("codemode tool declaration:");
		expect(description).toContain("- read:");
	});
});
