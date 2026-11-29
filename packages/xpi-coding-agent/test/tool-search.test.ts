import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import type { AgentTool } from "xpi-agent-core";
import type { ToolNamespace } from "../src/core/extensions/types.ts";
import { createCodemodeDescription } from "../src/extensions/codemode/tool.ts";
import { Bm25Ranker, createToolSearchDocument, tokenize } from "../src/extensions/tool-search/tool.ts";

function tool(name: string, description: string, properties: Record<string, unknown> = {}): AgentTool {
	return {
		name,
		label: name,
		description,
		parameters: Type.Unsafe({ type: "object", properties }),
		execute: async () => ({ content: [], details: undefined }),
	};
}

describe("tokenize", () => {
	it("splits camelCase and snake_case, drops stop words, and folds plurals", () => {
		expect(tokenize("listIssues for the GitHub_repo")).toEqual(["list", "issue", "git", "hub", "repo"]);
		expect(tokenize("searches queries HTTPServer")).toEqual(["search", "query", "http", "server"]);
		expect(tokenize("repo.issues/search:queries")).toEqual(["repo", "issue", "search", "query"]);
	});

	it.each([
		["搜索仓库问题", ["搜索", "仓库", "问题"]],
		["文書を検索", ["文書", "を", "検索"]],
		["문서 검색", ["문서", "검색"]],
		["ค้นหาเอกสาร", ["ค้นหา", "เอกสาร"]],
		["Поиск документов", ["поиск", "документов"]],
		["البحث عن الملفات", ["البحث", "عن", "الملفات"]],
		["फ़ाइल खोजें", ["फ़ाइल", "खोजें"]],
		["Éléments cafés", ["éléments", "cafés"]],
	])("segments Unicode words in %s", (text, expected) => {
		expect(tokenize(text)).toEqual(expected);
	});

	it("preserves non-ASCII words and splits mixed-language identifiers", () => {
		expect(tokenize("搜索GitHub_repoIssues résumé cafés")).toEqual([
			"搜索",
			"git",
			"hub",
			"repo",
			"issue",
			"résumé",
			"cafés",
		]);
	});

	it("normalizes canonically equivalent Unicode text", () => {
		expect(tokenize("CAFÉ cafe\u0301")).toEqual(["café", "café"]);
	});

	it("ignores whitespace, punctuation, and emoji", () => {
		expect(tokenize(" \t，。!? 😀 ")).toEqual([]);
	});
});

describe("Bm25Ranker", () => {
	const tools = [
		tool("mcp__github__list_issues", "List issues in a repository.", {
			state: { type: "string", description: "open or closed" },
		}),
		tool("mcp__github__create_pull_request", "Open a pull request."),
		tool("mcp__linear__search_issues", "Search Linear issues by text."),
		tool("mcp__docs__search", "Search the documentation."),
	];
	const documents = tools.map((entry) => createToolSearchDocument(entry));

	it("ranks by term relevance and respects the limit", () => {
		const ranker = new Bm25Ranker();
		expect(ranker.rank("issue", documents, 8).map((match) => match.name)).toEqual([
			"mcp__linear__search_issues",
			"mcp__github__list_issues",
		]);
		expect(ranker.rank("pull requests", documents, 8)[0].name).toBe("mcp__github__create_pull_request");
		expect(ranker.rank("search", documents, 1)).toHaveLength(1);
		// Property names and descriptions are searchable.
		expect(ranker.rank("closed", documents, 8).map((match) => match.name)).toEqual(["mcp__github__list_issues"]);
	});

	it.each([
		["搜索仓库问题", "问题"],
		["文書を検索", "検索"],
		["문서 검색", "검색"],
		["ค้นหาเอกสาร", "เอกสาร"],
		["Поиск документов", "документов"],
		["البحث عن الملفات", "الملفات"],
		["फ़ाइल खोजें", "खोजें"],
		["Rechercher un café", "cafe\u0301"],
	])("matches Unicode queries against %s", (description, query) => {
		const localized = createToolSearchDocument(tool("localized", description));
		expect(new Bm25Ranker().rank(query, [...documents, localized], 8)).toEqual([
			{ name: "localized", score: expect.any(Number) },
		]);
	});

	it("returns nothing for unknown or empty queries", () => {
		const ranker = new Bm25Ranker();
		expect(ranker.rank("kubernetes", documents, 8)).toEqual([]);
		expect(ranker.rank("the", documents, 8)).toEqual([]);
		// Known v1 limit: no synonyms, so "tickets" does not find "issues".
		expect(ranker.rank("tickets", documents, 8)).toEqual([]);
	});

	// https://github.com/earendil-works/pi/issues/11331
	it("ranks a tool first when the query is its name", () => {
		const named = [
			tool("mcp__app__queue_read", "Read a queued message of this thread."),
			tool(
				"mcp__dev-app__thread_read",
				"Read durable state and a paginated timeline from any thread. The default view returns user messages, assistant messages and plans. Continue with afterPosition until hasMore is false.",
			),
		].map((entry) => createToolSearchDocument(entry));
		const ranker = new Bm25Ranker();
		for (const query of [
			"thread_read",
			"dev_app__thread_read",
			"mcp__dev-app__thread_read",
			"Thread_Read",
			"thread read",
		]) {
			expect(ranker.rank(query, named, 1).map((match) => match.name)).toEqual(["mcp__dev-app__thread_read"]);
		}
		// Partial names still rank by BM25.
		expect(ranker.rank("read", named, 1).map((match) => match.name)).toEqual(["mcp__app__queue_read"]);
	});

	// https://github.com/earendil-works/pi/issues/11331
	it("ranks a name match above mentions in descriptions", () => {
		const documents = [
			tool("mcp__ci__status", "Deploy status: last deploy, deploy log, deploy errors."),
			tool(
				"mcp__ci__deploy_release",
				"Start a release of the current branch to an environment, run the migrations, switch traffic over, and wait until the new version is live and healthy.",
			),
		].map((entry) => createToolSearchDocument(entry));
		expect(new Bm25Ranker().rank("deploy", documents, 1).map((match) => match.name)).toEqual([
			"mcp__ci__deploy_release",
		]);
	});

	// https://github.com/earendil-works/pi/issues/11331
	it("ranks a tool first when the query contains its whole name", () => {
		const peekaboo = { name: "mcp__peekaboo", instructions: "Peekaboo controls macOS apps by app name." };
		const documents = [
			tool("mcp__peekaboo__see", "Capture the app window of the peekaboo app and describe the app."),
			tool("mcp__peekaboo__menu", "Click a menu item of an app."),
			tool(
				"mcp__peekaboo__app",
				"Launch, quit, relaunch, focus, hide, or switch applications. Targets an application by name, bundle identifier, or process ID, and can wait until it is ready.",
			),
			tool("mcp__app__queue_read", "Read a queued message of this thread."),
			tool(
				"mcp__dev-app__thread_read",
				"Read durable state and a paginated timeline from any thread. The default view returns user messages, assistant messages and plans.",
			),
		].map((entry) =>
			createToolSearchDocument(entry, entry.name.startsWith("mcp__peekaboo__") ? peekaboo : undefined),
		);
		const ranker = new Bm25Ranker();
		const first = (query: string) => ranker.rank(query, documents, 1).map((match) => match.name);
		expect(first("peekaboo app")).toEqual(["mcp__peekaboo__app"]);
		expect(first("open the peekaboo app tool")).toEqual(["mcp__peekaboo__app"]);
		expect(first("read thread_read state")).toEqual(["mcp__dev-app__thread_read"]);
		// Without the whole name, mentions in descriptions decide.
		expect(first("describe window")).toEqual(["mcp__peekaboo__see"]);
	});

	// https://github.com/earendil-works/pi/issues/11331
	it("ranks a tool matching more query terms first, whatever the scores", () => {
		const documents = [
			tool("mcp__peekaboo__app", "Launch, quit, focus, or switch applications by name or bundle identifier."),
			tool("mcp__peekaboo__see", "Capture the app window and describe the UI elements of the app."),
			tool("mcp__peekaboo__window", "Move, resize, or close a window of an app."),
			tool("mcp__peekaboo__image", "Take a screenshot of the screen, an app, or a window."),
		].map((entry) => createToolSearchDocument(entry));
		const ranker = new Bm25Ranker();
		const first = (query: string) => ranker.rank(query, documents, 1).map((match) => match.name);
		// `window` and `app` are whole names, but each covers one of the two terms.
		expect(first("screenshot window")).toEqual(["mcp__peekaboo__image"]);
		expect(first("describe app")).toEqual(["mcp__peekaboo__see"]);
		// An exact name still ranks first.
		expect(first("window")).toEqual(["mcp__peekaboo__window"]);
	});

	it("includes the namespace in the search text", () => {
		const document = createToolSearchDocument(tool("mcp__x__run", "Run it."), {
			name: "mcp__x",
			description: "Kubernetes cluster tools",
		});
		expect(new Bm25Ranker().rank("kubernetes", [document], 8)).toEqual([
			{ name: "mcp__x__run", score: expect.any(Number) },
		]);
	});
});

// #11803
describe("schema references in the search text", () => {
	function searchText(parameters: Record<string, unknown>): string {
		const entry = tool("mcp__ledger__inspect", "Inspect records");
		return createToolSearchDocument({ ...entry, parameters: Type.Unsafe(parameters) }).text;
	}

	it("reads names and descriptions behind local references", () => {
		const text = searchText({
			type: "object",
			properties: { options: { $ref: "#/$defs/options" } },
			$defs: {
				options: { type: "object", properties: { mode: { type: "string", description: "reconciliation" } } },
			},
		});
		expect(text).toBe("Inspect records options mode reconciliation");
	});

	it("follows escaped pointer segments", () => {
		const text = searchText({
			type: "object",
			properties: { range: { $ref: "#/$defs/date~1range" } },
			$defs: { "date/range": { description: "fiscal period" } },
		});
		expect(text).toBe("Inspect records range fiscal period");
	});

	it("reads recursive and shared definitions once", () => {
		const text = searchText({
			type: "object",
			properties: { root: { $ref: "#/$defs/node" }, other: { $ref: "#/$defs/node" }, self: { $ref: "#" } },
			$defs: {
				node: {
					description: "tree node",
					properties: { children: { type: "array", items: { $ref: "#/$defs/node" } } },
				},
			},
		});
		expect(text).toBe("Inspect records root tree node children other self");
	});

	it("leaves out unreferenced definitions and remote or missing references", () => {
		const text = searchText({
			type: "object",
			properties: {
				remote: { $ref: "https://example.com/schema.json#/$defs/x" },
				missing: { $ref: "#/$defs/missing" },
				malformed: { $ref: "#/$defs/%E0%A4%A" },
			},
			$defs: { unused: { description: "reconciliation" } },
		});
		expect(text).toBe("Inspect records remote missing malformed");
	});
});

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

	it("has no core block in on mode, and lists the tools it is given", () => {
		const description = createCodemodeDescription([grep, ...github], { mode: "on", namespaces });
		expect(description).not.toContain("Core tools (full declarations):");
		expect(description).toContain("Other namespaces. One line each:");
		expect(description).toContain("- grep:");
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
