import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { registerTemplateCommand } from "../src/extensions/codemode/template-command.ts";
import type { TemplateSession } from "../src/extensions/codemode/template-session.ts";
import { parseTemplate } from "../src/extensions/codemode/templates.ts";

const SCRIPT = `const r = await tools.mcp__tickets__search({ q: "open" });\nreturn r;`;

interface Fixture {
	run(args: string, ctx?: Partial<{ hasUI: boolean; trusted: boolean }>): Promise<void>;
	notes: string[];
	rescans: number;
	userDir: string;
	cwd: string;
	editorTexts: string[];
	inputs: string[][];
	selects: string[][];
	script(code: string, extra?: { description?: string; isError?: boolean; details?: unknown }): void;
}

let root: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "codemode-template-cmd-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function setup(answers: {
	input?: (string | undefined)[];
	editor?: ((text: string) => string | undefined)[];
	confirm?: boolean[];
	select?: number;
}): Fixture {
	const userDir = join(root, "user");
	const cwd = join(root, "project");
	mkdirSync(cwd, { recursive: true });
	const entries: unknown[] = [];
	let n = 0;
	const fixture: Fixture = {
		notes: [],
		rescans: 0,
		userDir,
		cwd,
		editorTexts: [],
		inputs: [],
		selects: [],
		script(code, extra = {}) {
			const id = `c${n++}`;
			entries.push({
				type: "message",
				timestamp: new Date(2026, 0, 1, 10, n).toISOString(),
				message: {
					role: "assistant",
					content: [
						{
							type: "toolCall",
							id,
							name: "codemode",
							arguments: { code, ...(extra.description ? { description: extra.description } : {}) },
						},
					],
				},
			});
			entries.push({
				type: "message",
				timestamp: new Date().toISOString(),
				message: {
					role: "toolResult",
					toolCallId: id,
					toolName: "codemode",
					content: [],
					isError: extra.isError === true,
					details: extra.details ?? { calls: [{}, {}] },
				},
			});
		},
		async run(args, opts = {}) {
			let handler: ((args: string, ctx: never) => Promise<void>) | undefined;
			const session = {
				templates: () => [],
				diagnostics: () => [],
				hiddenDiagnostics: () => [],
				userDir: () => userDir,
			} as unknown as TemplateSession;
			registerTemplateCommand(
				{
					registerCommand: (_name: string, def: { handler: typeof handler }) => {
						handler = def.handler;
					},
				} as never,
				{ session, rescan: () => void fixture.rescans++ },
			);
			const inputs = [...(answers.input ?? [])];
			const editors = [...(answers.editor ?? [])];
			const confirms = [...(answers.confirm ?? [])];
			const ctx = {
				hasUI: opts.hasUI ?? true,
				cwd,
				isProjectTrusted: () => opts.trusted ?? true,
				sessionManager: { getBranch: () => entries },
				ui: {
					notify: (m: string) => fixture.notes.push(m),
					select: async (_t: string, options: string[]) => {
						fixture.selects.push(options);
						return options[answers.select ?? 0];
					},
					input: async (title: string, placeholder?: string) => {
						fixture.inputs.push([title, placeholder ?? ""]);
						return inputs.shift();
					},
					editor: async (_t: string, text: string) => {
						fixture.editorTexts.push(text);
						const f = editors.shift();
						return f ? f(text) : text;
					},
					confirm: async () => confirms.shift() ?? false,
				},
			};
			await handler!(args, ctx as never);
		},
	};
	return fixture;
}

describe("/codemode-template save", () => {
	it("keeps the script as the body, drops @options and round-trips through parseTemplate", async () => {
		const f = setup({
			input: ["Search open tickets.", "mcp__tickets"],
			editor: [(t) => t.replace("params.TODO - TODO", "params.q - Query.")],
		});
		f.script(`// @options: {"timeout_ms": 5000}\n${SCRIPT}`, { description: "search" });
		await f.run("save search-open");
		const path = join(f.userDir, "mcp__tickets", "search-open.js");
		const text = readFileSync(path, "utf8");
		expect(text).not.toContain("@options");
		for (const line of SCRIPT.split("\n")) expect(text).toContain(`  ${line}`);
		expect(text).toContain("export default async function search_open(params) {");
		const parsed = parseTemplate({
			text,
			path,
			namespace: "mcp__tickets",
			fileName: "search-open",
			origin: "user",
			rejectTodo: true,
		});
		expect(parsed.template?.description).toBe("Search open tickets.");
		expect(f.rescans).toBe(1);
		expect(f.notes.at(-1)).toBe(`Saved mcp__tickets.search_open to ${path}`);
		// the namespace question was prefilled with the single namespace the script calls
		expect(f.inputs[1]).toEqual(["Namespace (empty for none)", "mcp__tickets"]);
	});

	it("an empty namespace answer clears it; the name defaults to the kebab-case description", async () => {
		const f = setup({ input: ["Search open tickets", ""] });
		f.script(SCRIPT);
		await f.run("save");
		expect(existsSync(join(f.userDir, "search-open-tickets.js"))).toBe(true);
	});

	it("refuses a TODO description, then saves after the second round", async () => {
		const f = setup({
			input: ["Search open tickets", ""],
			editor: [(t) => t.replace("Search open tickets", "TODO"), (t) => t.replace("TODO\n", "Fixed.\n")],
			confirm: [true],
		});
		f.script(SCRIPT);
		await f.run("save a");
		expect(f.editorTexts).toHaveLength(2);
		expect(f.notes.some((n) => n.includes("TODO"))).toBe(true);
		expect(readFileSync(join(f.userDir, "a.js"), "utf8")).toContain("Fixed.");
	});

	it("declining a second round, or cancelling the editor, aborts without writing", async () => {
		const f = setup({ input: ["Search", ""], editor: [(t) => t.replace("Search", "TODO")], confirm: [false] });
		f.script(SCRIPT);
		await f.run("save a");
		expect(existsSync(join(f.userDir, "a.js"))).toBe(false);
		const g = setup({ input: ["Search", ""], editor: [() => undefined] });
		g.script(SCRIPT);
		await g.run("save a");
		expect(existsSync(join(g.userDir, "a.js"))).toBe(false);
		expect(g.rescans).toBe(0);
	});

	it("overwrites only after a confirm; declining keeps the file", async () => {
		const declined = setup({ input: ["Search", ""], confirm: [false] });
		declined.script(SCRIPT);
		mkdirSync(declined.userDir, { recursive: true });
		writeFileSync(join(declined.userDir, "a.js"), "old");
		await declined.run("save a");
		expect(readFileSync(join(declined.userDir, "a.js"), "utf8")).toBe("old");
		expect(declined.rescans).toBe(0);

		const accepted = setup({ input: ["Search", ""], confirm: [true] });
		accepted.script(SCRIPT);
		mkdirSync(accepted.userDir, { recursive: true });
		writeFileSync(join(accepted.userDir, "a.js"), "old");
		await accepted.run("save a");
		expect(readFileSync(join(accepted.userDir, "a.js"), "utf8")).toContain("export default");
	});

	it("--project writes under the project and --namespace skips the question; untrusted is refused", async () => {
		const f = setup({ input: ["Search"] });
		f.script(SCRIPT);
		await f.run("save a --project --namespace team");
		expect(existsSync(join(f.cwd, ".pi", "codemode-templates", "team", "a.js"))).toBe(true);
		expect(f.inputs).toHaveLength(1);

		const g = setup({ input: ["Search"] });
		g.script(SCRIPT);
		await g.run("save a --project", { trusted: false });
		expect(g.notes[0]).toContain("not trusted");
		expect(existsSync(join(g.cwd, ".pi", "codemode-templates", "a.js"))).toBe(false);
	});

	it("needs the UI", async () => {
		const f = setup({});
		f.script(SCRIPT);
		await f.run("save a", { hasUI: false });
		expect(f.notes).toEqual(["codemode-template save needs the interactive UI"]);
	});

	it("without a name shows the last scripts, newest first, skipping failures and marking background", async () => {
		const f = setup({ input: ["Search", ""] });
		f.script("return 1;", { description: "old" });
		f.script("return 2;", { isError: true });
		f.script("return 3;", { details: { calls: [], background: true } });
		f.script("return 4;");
		await f.run("save");
		expect(f.selects[0]).toHaveLength(3);
		expect(f.selects[0]![0]).toContain("return 4;");
		expect(f.selects[0]![0]).toContain("2 calls");
		expect(f.selects[0]![1]).toContain("[background]");
		expect(f.selects[0]![2]).toContain("old");
	});

	it("has no remove subcommand", async () => {
		const f = setup({});
		await f.run("remove x");
		expect(f.notes[0]).toContain("usage: /codemode-template save");
		expect(f.notes[0]).not.toContain("remove");
	});
});

describe("/codemode-template list", () => {
	it("prints templates by origin and the diagnostics", async () => {
		const f = setup({});
		let handler: ((a: string, c: never) => Promise<void>) | undefined;
		const session = {
			templates: () => [
				{ name: "triage", namespace: "mcp__t", origin: "user", path: "/u/t.js" },
				{ name: "x", origin: "project", path: "/p/x.js" },
			],
			diagnostics: () => ["skipped /u/bad.js: no JSDoc header"],
			hiddenDiagnostics: () => [],
			userDir: () => f.userDir,
		} as unknown as TemplateSession;
		registerTemplateCommand(
			{
				registerCommand: (_n: string, d: { handler: typeof handler }) => {
					handler = d.handler;
				},
			} as never,
			{ session, rescan: () => {} },
		);
		const notes: string[] = [];
		await handler!("list", { ui: { notify: (m: string) => notes.push(m) } } as never);
		expect(notes[0]).toContain("user:\n  mcp__t.triage  /u/t.js");
		expect(notes[0]).toContain("project:\n  x  /p/x.js");
		expect(notes[0]).toContain("Diagnostics:\n  skipped /u/bad.js");
	});
});
