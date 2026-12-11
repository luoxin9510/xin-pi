import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	partitionTemplates,
	scanTemplateSources,
	templateWordsReach,
} from "../src/extensions/codemode/template-registry.ts";
import { parseTemplate, renderTemplateBlock } from "../src/extensions/codemode/templates.ts";

const FULL = `/**
 * Triage the open issues of a project: group them by label. Then list the oldest of each group.
 *
 * @param {string} params.project - Project key, for example "ENG".
 * @param {number} [params.limit=5] - Oldest issues to show per label.
 * @param {string} [params.since] - ISO date;
 *   only issues created after it.
 * @returns {Promise<string>} One block of text per label.
 * @example
 * await templates.x()
 */
export default async function triage(params) {
  const { project } = params;
  const issues = await tools.mcp__tickets__search({ project });
  return issues.items.join("\\n");
}
`;

function parse(text: string, extra: { fileName?: string; namespace?: string; rejectTodo?: boolean } = {}) {
	return parseTemplate({ text, path: "/t/x.js", fileName: "x", origin: "user", ...extra });
}

function doc(body: string, description = "Does a thing."): string {
	return `/**\n * ${description}\n */\n${body}\n`;
}

describe("parseTemplate", () => {
	it("parses a full header", () => {
		const { template, diagnostics, warnings } = parse(
			FULL.replace("@example\n * await templates.x()", "@deprecated"),
			{
				fileName: "triage",
				namespace: "mcp__tickets",
			},
		);
		expect(diagnostics).toEqual([]);
		expect(warnings).toEqual([]);
		expect(template).toBeDefined();
		const t = template!;
		expect(t.namespace).toBe("mcp__tickets");
		expect(t.name).toBe("triage");
		expect(t.description).toBe(
			"Triage the open issues of a project: group them by label. Then list the oldest of each group.",
		);
		expect(t.summary).toBe("Triage the open issues of a project: group them by label");
		expect(t.params).toEqual([
			{ name: "params.project", type: "string", description: 'Project key, for example "ENG".', optional: false },
			{
				name: "params.limit",
				type: "number",
				description: "Oldest issues to show per label.",
				optional: true,
				defaultValue: "5",
			},
			{
				name: "params.since",
				type: "string",
				description: "ISO date; only issues created after it.",
				optional: true,
			},
		]);
		expect(t.returns).toEqual({ type: "Promise<string>", description: "One block of text per label." });
		expect(t.signature).toBe("triage({ project: string, limit?: number, since?: string }): string");
		expect(t.tags).toEqual(["@deprecated"]);
		expect(t.header.startsWith("/**")).toBe(true);
		expect(t.header.endsWith("*/")).toBe(true);
		expect(t.source).toBe(FULL.replace("@example\n * await templates.x()", "@deprecated"));
		expect(t.words).toContain("tools__mcp__tickets__search");
		expect(t.words).not.toContain("Triage");
	});

	it("keeps other tags verbatim", () => {
		const { template } = parse(FULL.replace("`", ""), { fileName: "x" });
		// `@example` mentions "templates" only in the header, which is allowed
		expect(template?.tags).toEqual(["@example\nawait templates.x()"]);
	});

	it("skips a file with no header", () => {
		const { template, diagnostics } = parse("export default async function f() {}\n");
		expect(template).toBeUndefined();
		expect(diagnostics).toEqual(["/t/x.js: no JSDoc header"]);
	});

	it("accepts leading whitespace and a shebang before the header", () => {
		const { template, diagnostics } = parse(
			`#!/usr/bin/env node\n\n  /** Does it. */\nexport default function f() {}\n`,
		);
		expect(diagnostics).toEqual([]);
		expect(template?.wrapped).not.toContain("#!");
		expect(template?.description).toBe("Does it.");
	});

	it("skips a header that is not first", () => {
		const { diagnostics } = parse(`const a = 1;\n/** Late. */\nexport default function f() {}\n`);
		expect(diagnostics).toEqual(["/t/x.js: no JSDoc header"]);
	});

	it("skips a header with no description", () => {
		const { template, diagnostics } = parse(
			`/**\n * @param {string} params.a - x\n */\nexport default function f() {}\n`,
		);
		expect(template).toBeUndefined();
		expect(diagnostics).toEqual(["/t/x.js: no description in the JSDoc header"]);
	});

	it("rejects TODO in the description only when asked", () => {
		const text = doc("export default function f() {}", "TODO describe this.");
		expect(parse(text).template).toBeDefined();
		expect(parse(text, { rejectTodo: true }).template).toBeUndefined();
	});

	it("limits the summary to 100 characters", () => {
		const long = `${"word ".repeat(40).trim()}. Second.`;
		const { template } = parse(doc("export default function f() {}", long));
		expect(template?.summary.length).toBeLessThanOrEqual(100);
		expect(template?.summary.startsWith("word word")).toBe(true);
	});

	it("warns, but keeps the template, when there is no @param", () => {
		const { template, diagnostics, warnings } = parse(doc("export default function f() {}"));
		expect(diagnostics).toEqual([]);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toMatch(/^warning: \/t\/x\.js: /);
		expect(template?.signature).toBe("x(params?)");
	});

	it("shows no return type without @returns, and accepts @return", () => {
		const a = parse(doc("export default function f() {}"));
		expect(a.template?.returns).toBeUndefined();
		expect(a.template?.signature).toBe("x(params?)");
		const b = parse(
			`/**\n * Does.\n * @param {string} params.a - a\n * @return {Promise<number[]>} nums\n */\nexport default function f() {}\n`,
		);
		expect(b.template?.returns).toEqual({ type: "Promise<number[]>", description: "nums" });
		expect(b.template?.signature).toBe("x({ a: string }): number[]");
	});

	it("handles nested params and braces in types", () => {
		const { template } = parse(
			`/**\n * Does.\n * @param {{a: string}} params.opts - Options.\n * @param {string} params.opts.a - Inner.\n * @param {Array<{x: number}>} [params.list=[1]] - List.\n */\nexport default function f() {}\n`,
		);
		expect(template?.params.map((p) => [p.name, p.type, p.optional, p.defaultValue])).toEqual([
			["params.opts", "{a: string}", false, undefined],
			["params.opts.a", "string", false, undefined],
			["params.list", "Array<{x: number}>", true, "[1]"],
		]);
		expect(template?.signature).toBe("x({ opts: {a: string}, list?: Array<{x: number}> })");
	});

	it("keeps a free-form param as written", () => {
		const { template, warnings } = parse(
			`/**\n * Does.\n * @param {string} project\n */\nexport default function f() {}\n`,
		);
		expect(template?.params).toEqual([{ name: "project", type: "string", description: "", optional: false }]);
		expect(template?.signature).toBe("x(params?)");
		expect(warnings).toHaveLength(1);
	});

	it("turns the file name into an identifier and keeps the raw name", () => {
		const { template } = parse(doc("export default function f() {}"), { fileName: "triage-open" });
		expect(template?.name).toBe("triage_open");
		expect(template?.rawName).toBe("triage-open");
		expect(template?.signature.startsWith("triage_open(")).toBe(true);
	});

	describe("export default", () => {
		const forms: [string, string][] = [
			["named async function", "export default async function triage(params) { return 1; }"],
			["anonymous async function", "export default async function (params) { return 1; }"],
			["async arrow", "export default async (params) => { return 1; };"],
			["async expression arrow with await", "export default async (params) => await tools.a(params);"],
			["async arrow with one argument", "export default async params => 1;"],
			["plain function", "export default function (params) { return 1; }"],
		];
		for (const [label, body] of forms) {
			it(`accepts ${label}`, () => {
				const { template, diagnostics } = parse(doc(body));
				expect(diagnostics).toEqual([]);
				expect(template?.wrapped).toContain("__template =");
				expect(template?.wrapped).not.toContain("export default");
				expect(template?.wrapped.startsWith("((tools, console) => { let __template;")).toBe(true);
				expect(template?.wrapped.endsWith("\n;\n return __template; })")).toBe(true);
			});
		}

		it("writes `__template = function name` for a named function", () => {
			const { template } = parse(doc("export default function triage() {}"));
			expect(template?.wrapped).toContain("__template = function triage() {}");
		});

		it("allows helpers around the export", () => {
			const body = `const LIMIT = 5;\nfunction helper(x) { return x * LIMIT; }\nexport default async function f(p) { return helper(p.n); }`;
			expect(parse(doc(body)).diagnostics).toEqual([]);
		});

		it("refuses none", () => {
			const { template, diagnostics } = parse(doc("function f() {}"));
			expect(template).toBeUndefined();
			expect(diagnostics).toEqual(["/t/x.js: no export default"]);
		});

		it("refuses two", () => {
			const { diagnostics } = parse(doc("export default function a() {}\nexport default function b() {}"));
			expect(diagnostics).toEqual(["/t/x.js: only one export default; no import"]);
		});

		it("refuses import and other exports", () => {
			for (const extra of [
				'import fs from "node:fs";',
				'import "x";',
				"import { a } from 'x';",
				"export const a = 1;",
				"export function g() {}",
				"export { a };",
			]) {
				const { template, diagnostics } = parse(doc(`${extra}\nexport default function f() {}`));
				expect(template, extra).toBeUndefined();
				expect(diagnostics, extra).toEqual(["/t/x.js: only one export default; no import"]);
			}
		});

		it("does not look inside comments, strings and nested code", () => {
			const body = `// export default nothing\nconst s = "export default import x";\nconst t = \`export \${1 + 1} default\`;\nexport default function f() { const o = { export: 1 }; return import("x"); }`;
			expect(parse(doc(body)).diagnostics).toEqual([]);
		});

		it("refuses a default export that is not a function", () => {
			expect(parse(doc("export default 5;")).template).toBeUndefined();
			expect(parse(doc("export default class A {}")).template).toBeUndefined();
		});

		it("refuses top-level await", () => {
			const { diagnostics } = parse(doc("const x = await tools.a();\nexport default function f() {}"));
			expect(diagnostics).toEqual(["/t/x.js: no top-level await"]);
			expect(parse(doc("export default function f() {}\nawait tools.b();")).template).toBeUndefined();
		});
	});

	it("reports a syntax error as a diagnostic and runs nothing", () => {
		const marker = "__xpiTemplateRan";
		const globals = globalThis as Record<string, unknown>;
		delete globals[marker];
		const ok = parse(doc(`globalThis.${marker} = true;\nexport default function f() {}`));
		expect(ok.template).toBeDefined();
		expect(globals[marker]).toBeUndefined();
		const { template, diagnostics } = parse(doc("export default function f( {"));
		expect(template).toBeUndefined();
		expect(diagnostics).toHaveLength(1);
		expect(diagnostics[0]).toMatch(/^\/t\/x\.js: syntax error: /);
	});

	it("refuses a body that closes the wrapper early, and runs nothing", () => {
		const marker = "__xpiTemplateEscaped";
		const globals = globalThis as Record<string, unknown>;
		delete globals[marker];
		// Ends the wrapper function, runs a comma expression of its own, and opens a function the wrapper's tail closes.
		const payload = `export default async function f() { return 1; }\n}), (globalThis.${marker} = 1), (() => {`;
		for (const body of [
			payload,
			"export default async function f() { return 1; }\n})",
			"export default async function f() { return 1; }\n}); globalThis.x = 1; (() => {",
			"export default async function f() { return 1; }\n(() => {",
			"export default async function f() { return 1; }\n]",
		]) {
			const { template, diagnostics } = parse(doc(body));
			expect(template).toBeUndefined();
			expect(diagnostics).toHaveLength(1);
			expect(diagnostics[0]).toMatch(/syntax error|no export default/);
		}
		expect(globals[marker]).toBeUndefined();
		// Brackets inside strings, comments and regular expressions are not a break-out.
		const fine = parse(doc("export default async function f() { return /[(]/.test('})') + '}'; /* }) */ }"));
		expect(fine.template).toBeDefined();
	});

	it("refuses the word templates in the body, but not in the header, comments' absence aside", () => {
		const { template, diagnostics } = parse(doc("export default async function f() { return templates.a(); }"));
		expect(template).toBeUndefined();
		expect(diagnostics).toEqual(["/t/x.js: templates cannot call templates"]);
		expect(parse(doc("export default function f() { return 'templates'; }")).template).toBeUndefined();
		expect(parse(doc("export default function f() { return mytemplates + templates_x; }")).template).toBeDefined();
		expect(parse(doc("// not templates\nexport default function f() {}")).template).toBeDefined();
	});

	it("limits the file to 64 KiB", () => {
		const big = doc(`export default function f() { return "${"a".repeat(64 * 1024)}"; }`);
		const { template, diagnostics } = parse(big);
		expect(template).toBeUndefined();
		expect(diagnostics).toEqual(["/t/x.js: larger than 64 KiB"]);
	});
});

describe("renderTemplateBlock", () => {
	it("renders signature, description, params and source line", () => {
		const { template } = parse(FULL, { fileName: "triage", namespace: "mcp__tickets" });
		const block = renderTemplateBlock([template!], "templates.mcp__tickets");
		expect(block).toBe(
			[
				"Templates (call as templates.mcp__tickets.<name>(params)):",
				"- triage({ project: string, limit?: number, since?: string }): string",
				"  Triage the open issues of a project: group them by label. Then list the oldest of each group.",
				'  params.project: Project key, for example "ENG".   params.limit (default 5): Oldest issues to show per label.   params.since (optional): ISO date; only issues created after it.',
				"  @example",
				"  await templates.x()",
				'  Source: await templateSource("mcp__tickets.triage")',
			].join("\n"),
		);
	});

	it("uses the bare name for templates in no namespace", () => {
		const { template } = parse(doc("export default function f() {}"), { fileName: "plain" });
		const block = renderTemplateBlock([template!], "templates");
		expect(block.split("\n")[0]).toBe("Templates (call as templates.<name>(params)):");
		expect(block).toContain('Source: await templateSource("plain")');
	});
});

describe("scanTemplateSources", () => {
	const dirs: string[] = [];
	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	function tmp(): string {
		const dir = mkdtempSync(join(tmpdir(), "codemode-templates-"));
		dirs.push(dir);
		return dir;
	}

	function put(dir: string, rel: string, text = doc("export default function f() {}")): string {
		const path = join(dir, rel);
		mkdirSync(join(path, ".."), { recursive: true });
		writeFileSync(path, text);
		return path;
	}

	const scan = (options: Partial<Parameters<typeof scanTemplateSources>[0]> = {}) =>
		scanTemplateSources({ skills: [], extensions: [], ...options });

	const names = (result: ReturnType<typeof scan>) =>
		result.templates.map((t) => (t.namespace === undefined ? t.name : `${t.namespace}.${t.name}`));

	it("treats missing and unreadable directories as nothing", () => {
		const root = tmp();
		const result = scan({
			userDir: join(root, "missing"),
			skills: [{ name: "s", baseDir: join(root, "nope") }],
			extensions: [{ name: "e", dir: join(root, "nope2") }],
		});
		expect(result).toEqual({ templates: [], diagnostics: [], warnings: [] });
	});

	it("reads top-level files without a namespace and one directory level as namespaces", () => {
		const user = tmp();
		put(user, "triage-open.js");
		put(user, "mcp__tickets/triage.js");
		put(user, "git/log.js");
		put(user, "readme.md", "x");
		const result = scan({ userDir: user });
		expect(result.diagnostics).toEqual([]);
		expect(names(result)).toEqual(["triage_open", "git.log", "mcp__tickets.triage"]);
		expect(result.templates[0]?.rawName).toBe("triage-open");
		expect(result.templates[0]?.origin).toBe("user");
	});

	it("sorts by namespace then name in code-unit order", () => {
		const user = tmp();
		put(user, "a.js");
		put(user, "B.js");
		put(user, "zz/a.js");
		put(user, "aa/a.js");
		put(user, "aa/Z.js");
		expect(names(scan({ userDir: user }))).toEqual(["B", "a", "aa.Z", "aa.a", "zz.a"]);
	});

	it("refuses a deep directory", () => {
		const user = tmp();
		put(user, "git/deep/log.js");
		put(user, "git/ok.js");
		const result = scan({ userDir: user });
		expect(names(result)).toEqual(["git.ok"]);
		expect(result.diagnostics).toEqual([
			`${join(user, "git/deep")}: template directories nest one level only; skipped`,
		]);
	});

	it("lets a namespace directory win over a template of the same name", () => {
		const user = tmp();
		put(user, "git.js");
		put(user, "git/log.js");
		const result = scan({ userDir: user });
		expect(names(result)).toEqual(["git.log"]);
		expect(result.diagnostics).toHaveLength(1);
		expect(result.diagnostics[0]).toContain("the directory wins");
	});

	it("refuses a directory named my_templates", () => {
		const user = tmp();
		put(user, "my_templates/a.js");
		put(user, "b.js");
		const result = scan({ userDir: user });
		expect(names(result)).toEqual(["b"]);
		expect(result.diagnostics).toHaveLength(1);
		expect(result.diagnostics[0]).toContain("my_templates");
	});

	it("keeps mcp__ directories in the scan and hides them only when partitioned against the namespaces now", () => {
		const user = tmp();
		put(user, "mcp__tickets/triage.js");
		put(user, "mcp__tickets/close.js");
		put(user, "mcp__docs/find.js");
		put(user, "plain/x.js");
		const result = scan({ userDir: user });
		expect(names(result)).toEqual(["mcp__docs.find", "mcp__tickets.close", "mcp__tickets.triage", "plain.x"]);
		expect(result.diagnostics).toEqual([]);
		const split = partitionTemplates(result.templates, (id) => id === "mcp__docs");
		expect(split.visible.map((template) => `${template.namespace}.${template.name}`)).toEqual([
			"mcp__docs.find",
			"plain.x",
		]);
		expect(split.hidden.map((template) => `${template.namespace}.${template.name}`)).toEqual([
			"mcp__tickets.close",
			"mcp__tickets.triage",
		]);
		// The same scan, once the server is there.
		expect(partitionTemplates(result.templates, () => true).hidden).toEqual([]);
	});

	it("puts a skill's own files in skill__<identifier> and lets subdirectories attach elsewhere", () => {
		const base = tmp();
		const skill = join(base, "code-review");
		put(skill, "codemode-templates/check.js");
		put(skill, "codemode-templates/mcp__tickets/triage.js");
		const result = scan({ skills: [{ name: "code-review", baseDir: skill }] });
		expect(result.diagnostics).toEqual([]);
		expect(names(result)).toEqual(["mcp__tickets.triage", "skill__code_review.check"]);
		expect(result.templates[1]?.origin).toBe("skill:code-review");
	});

	it("reads an extension directory directly", () => {
		const ext = tmp();
		put(ext, "a.js");
		put(ext, "mcp__x/b.js");
		const result = scan({ extensions: [{ name: "my-ext", dir: ext }] });
		expect(names(result)).toEqual(["a", "mcp__x.b"]);
		expect(result.templates[0]?.origin).toBe("extension:my-ext");
	});

	it("never reads a project directory that is not passed", () => {
		const root = tmp();
		const project = join(root, ".pi/codemode-templates");
		put(project, "secret.js");
		expect(names(scan({}))).toEqual([]);
		expect(names(scan({ projectDir: project }))).toEqual(["secret"]);
		expect(scan({ projectDir: project }).templates[0]?.origin).toBe("project");
	});

	it("prefers project, then user, then skills, then extensions, with one diagnostic per loser", () => {
		const root = tmp();
		const project = join(root, "project");
		const user = join(root, "user");
		const skillBase = join(root, "skill");
		const ext = join(root, "ext");
		const p = put(project, "mcp__tickets/triage.js");
		const u = put(user, "mcp__tickets/triage.js");
		const s = put(skillBase, "codemode-templates/mcp__tickets/triage.js");
		const e = put(ext, "mcp__tickets/triage.js");
		const result = scan({
			projectDir: project,
			userDir: user,
			skills: [{ name: "sk", baseDir: skillBase }],
			extensions: [{ name: "ex", dir: ext }],
		});
		expect(result.templates).toHaveLength(1);
		expect(result.templates[0]?.path).toBe(p);
		expect(result.diagnostics).toEqual([
			`mcp__tickets.triage from ${u} is shadowed by ${p}`,
			`mcp__tickets.triage from ${s} is shadowed by ${p}`,
			`mcp__tickets.triage from ${e} is shadowed by ${p}`,
		]);
	});

	it("user beats a skill and a skill beats an extension when no project", () => {
		const root = tmp();
		const user = join(root, "user");
		const skillBase = join(root, "skill");
		const ext = join(root, "ext");
		put(skillBase, "codemode-templates/mcp__a/t.js");
		put(ext, "mcp__a/t.js");
		const s = put(skillBase, "codemode-templates/mcp__a/t.js");
		const skipped = scan({ skills: [{ name: "sk", baseDir: skillBase }], extensions: [{ name: "ex", dir: ext }] });
		expect(skipped.templates[0]?.path).toBe(s);
		expect(skipped.diagnostics).toHaveLength(1);
		const u = put(user, "mcp__a/t.js");
		const full = scan({ userDir: user, skills: [{ name: "sk", baseDir: skillBase }] });
		expect(full.templates[0]?.path).toBe(u);
	});

	it("shadows top-level templates with the bare dotted name", () => {
		const root = tmp();
		const project = join(root, "p");
		const user = join(root, "u");
		const p = put(project, "triage.js");
		const u = put(user, "triage.js");
		const result = scan({ projectDir: project, userDir: user });
		expect(result.diagnostics).toEqual([`triage from ${u} is shadowed by ${p}`]);
	});

	it("skips a file larger than 64 KiB", () => {
		const user = tmp();
		const big = put(user, "big.js", doc(`export default function f() { return "${"a".repeat(64 * 1024)}"; }`));
		put(user, "small.js");
		const result = scan({ userDir: user });
		expect(names(result)).toEqual(["small"]);
		expect(result.diagnostics).toEqual([`${big}: larger than 64 KiB`]);
	});

	it("keeps 500 templates and reports the rest", () => {
		const user = tmp();
		for (let i = 0; i < 501; i++) put(user, `t${String(i).padStart(3, "0")}.js`);
		const result = scan({ userDir: user });
		expect(result.templates).toHaveLength(500);
		expect(result.diagnostics).toHaveLength(1);
		expect(result.diagnostics[0]).toContain("1 templates skipped");
		expect(result.diagnostics[0]).toContain("t500.js");
	});

	it("reports files that fail to parse and keeps the others", () => {
		const user = tmp();
		const bad = put(user, "bad.js", "export default function f() {}\n");
		put(user, "good.js");
		const result = scan({ userDir: user });
		expect(names(result)).toEqual(["good"]);
		expect(result.diagnostics).toEqual([`${bad}: no JSDoc header`]);
	});

	it("collects warnings apart from diagnostics", () => {
		const user = tmp();
		put(user, "a.js");
		const result = scan({ userDir: user });
		expect(result.diagnostics).toEqual([]);
		expect(result.warnings).toHaveLength(1);
	});

	it("templateWordsReach returns the distinct words of the bodies", () => {
		const user = tmp();
		put(user, "a.js", doc("export default async function f() { return tools.mcp__x__a(); }"));
		put(user, "b.js", doc("export default async function f() { return tools.mcp__x__b(); }"));
		const words = templateWordsReach(scan({ userDir: user }).templates);
		expect(words).toContain("tools__mcp__x__a");
		expect(words).toContain("tools__mcp__x__b");
		expect(new Set(words).size).toBe(words.length);
	});
});
