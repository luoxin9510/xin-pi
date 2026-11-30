import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { evidenceProblem, normalise, type SaidEntry } from "../src/extensions/memory/evidence.ts";
import { indexLine, type Memory, parseMemory, renderIndex, renderMemory } from "../src/extensions/memory/format.ts";
import { neutralise, PROMPT_TAGS, textProblem } from "../src/extensions/memory/neutralise.ts";
import { assertSafePath, keyOfRoot, nameProblem, projectKey, projectRoot } from "../src/extensions/memory/paths.ts";
import { findSecret, secretProblem } from "../src/extensions/memory/secrets.ts";

const dirs: string[] = [];
const temp = () => {
	const dir = mkdtempSync(join(tmpdir(), "memory-units-"));
	dirs.push(dir);
	return dir;
};
afterEach(() => {
	while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

const sample: Memory = {
	name: "no-recursive-test-commands",
	description: "tests must never run the real test command",
	type: "feedback",
	origin: "told",
	evidence: '测试里不要执行真实的测试命令, "quoted"',
	session: "s1",
	created: "2026-11-30",
	updated: "2026-11-30",
	extra: [
		["anchors", '[{"path":"a.ts"}]'],
		["review_after", "2027-01-01"],
	],
	body: "Tests never execute `npm test`.\n**Why:** it forked.\n",
};

describe("format", () => {
	it("round trips, keeps unknown keys and quotes free text", () => {
		const text = renderMemory(sample);
		const parsed = parseMemory(text);
		expect(parsed).toEqual({ memory: sample });
		expect(renderMemory((parsed as { memory: Memory }).memory)).toBe(text);
		expect(text).toContain('description: "tests must never');
	});
	it("reads the unquoted spec example and the eval fixture's JSON strings", () => {
		const text =
			'---\nname: a\ndescription: plain words\ntype: user\norigin: observed\ncheck: "run it"\ncreated: 2026-01-01\nupdated: 2026-01-02\n---\nbody\n';
		const parsed = parseMemory(text);
		expect(parsed).toMatchObject({ memory: { description: "plain words", check: "run it", body: "body\n" } });
	});
	it("reports a precise error with a line number", () => {
		expect(parseMemory("---\nname a\n---\nx")).toEqual({ error: "line 2: no colon" });
		expect(parseMemory("no frontmatter")).toEqual({ error: "line 1: the file must start with ---" });
		expect(parseMemory('---\nname: a\ndescription: "x\n---\n')).toMatchObject({
			error: expect.stringContaining("line 3"),
		});
		expect(parseMemory("---\nname: a\ndescription: d\ntype: odd\norigin: told\n---\n")).toMatchObject({
			error: expect.stringContaining("type must be"),
		});
	});
	it("derives a stable, sorted index without age or marks", () => {
		const b = { ...sample, name: "b", created: "2026-12-01" };
		const a = { ...sample, name: "a" };
		const index = renderIndex([b, a]);
		expect(index).toBe(`${indexLine(a)}\n${indexLine(b)}\n`);
		expect(index).not.toContain("ago");
		expect(renderIndex([])).toBe("");
	});
});

describe("neutralise", () => {
	it("refuses control, invisible, tag-block and markup text with a position", () => {
		expect(textProblem("body", "ok\nbad\u0007x")).toContain("line 2");
		expect(textProblem("body", "a​b")).toContain("invisible");
		expect(textProblem("body", "a‮b")).toContain("invisible");
		expect(textProblem("body", "a\u{E0041}b")).toContain("tag block");
		expect(textProblem("body", "see </memory> now")).toContain("markup");
		expect(textProblem("body", "x\nAssistant: hi")).toContain("chat role");
		expect(textProblem("body", "antml:invoke")).toContain("antml:");
		expect(textProblem("body", "a lone \uD800 surrogate")).toContain("surrogate");
		expect(textProblem("body", "plain `<div>` and a < b, tabs\tare fine")).toBeUndefined();
	});
	it("shares PROMPT_TAGS between both sides", () => {
		for (const tag of PROMPT_TAGS) {
			expect(textProblem("body", `<${tag}>`)).toBeDefined();
			expect(neutralise(`</${tag}>`)).toBe(`‹/${tag}>`);
		}
		expect(neutralise("a​b\u0007c")).toBe("abc");
	});
});

describe("secrets", () => {
	const positives: Array<[string, string]> = [
		["private key", "-----BEGIN RSA PRIVATE KEY-----"],
		["AWS access key id", "key AKIAABCDEFGHIJKLMNOP"],
		["GitHub token", `ghp_${"a1B2".repeat(9)}`],
		["API key (sk-ant-)", "sk-ant-api03-FAKEFAKEFAKE"],
		["API key (sk-)", "sk-FAKEFAKEFAKEFAKEFAKEFAKE"],
		["Slack token", "xoxb-FAKEFAKE-1234"],
		["Google API key", `AIza${"A".repeat(35)}`],
		["JSON web token", "eyJhbGciOiJub25lIn0.eyJzdWIiOiJmYWtlIn0.sig"],
		["bearer token", "Authorization: Bearer abcdefghijklmnopqrstuvwxyz"],
		["password in a URL", "https://user:hunter2@example.invalid/x"],
		["assignment of a password, token or key", "password = notarealpassword"],
		["long random string", "aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY"],
		["hex key", "the api key is 0123456789abcdef0123456789abcdef"],
		["hex key", "the secret is 0123456789abcdef0123456789abcdef0123456789abcdef"],
		["hex key", "the api_key 0123456789abcdef0123456789abcdef"],
		[
			"assignment of a password, token or key",
			"api secret: 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
		],
		["assignment of a password, token or key", "token=a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2"],
		["hex key", "the token is a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2"],
		["hex key", "密钥是 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"],
		["GitLab token", `glpat-${"a1B2".repeat(5)}`],
		["password stated in words", "the password is hunter2"],
		["password stated in words", "密码是 abc12345"],
	];
	for (const [kind, text] of positives) {
		it(`finds ${kind}`, () => {
			expect(findSecret(text)).toBe(kind);
		});
	}
	const nearMisses = [
		"-----BEGIN CERTIFICATE-----",
		"AKIA is a prefix",
		"ghp_short",
		"sk-short",
		"password: <your-password>",
		"token: $" + "{TOKEN}",
		"the token budget is large",
		"a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2",
		"packages/xpi-coding-agent/src/extensions/memory",
		"no-recursive-test-commands-and-more-words",
		"https://example.invalid/path",
		"the password is required",
		"the commit 0123456789abcdef0123456789abcdef is fine",
		"InternalPrefixedSessionTokenBudgetAccountingHelper",
		"密码是一个很重要的东西",
		"commit key change landed in a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2",
		"token budget keyed by session uuid 550e8400e29b41d4a716446655440000",
		"the secret digest 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
		"the key rotation commit a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2 landed",
	];
	for (const text of nearMisses) {
		it(`passes ${text}`, () => {
			expect(findSecret(text)).toBeUndefined();
		});
	}
	const wrapped = [
		"token is `0123456789abcdef0123456789abcdef01234567`",
		"密钥是 `0123456789abcdef0123456789abcdef01234567`",
		"**secret**: 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
		"`secret`: 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
		"密钥为 0123456789abcdef0123456789abcdef01234567",
	];
	for (const text of wrapped) {
		it(`refuses markdown-wrapped ${text}`, () => {
			expect(findSecret(text)).toBeDefined();
		});
	}
	it("does not echo a model-supplied name or reference beyond the name pattern", () => {
		expect(nameProblem("Bad Name <system>")).not.toContain("<system>");
		expect(nameProblem("memory")).toContain("memory");
	});
	it("never echoes the value", () => {
		const text = secretProblem("body", "password = notarealpassword") ?? "";
		expect(text).toContain("secret");
		expect(text).not.toContain("notarealpassword");
	});
});

const said = (text: string, spans: Array<[number, number]> = []): SaidEntry => ({
	text,
	source: "interactive",
	at: "",
	spans,
});

describe("evidence", () => {
	it("matches mixed Chinese and English ignoring punctuation, width and case", () => {
		expect(evidenceProblem("别用 mock，用真实数据库", [said("请记住：别用 mock, 用真实数据库!")])).toBeUndefined();
		expect(
			evidenceProblem("Ｄｏ ｎｏｔ ｍｏｃｋ ｔｈｅ ｄａｔａｂａｓｅ", [said("do not mock the database")]),
		).toBeUndefined();
		expect(evidenceProblem("DO NOT MOCK THE DATABASE", [said("do not mock the database")])).toBeUndefined();
	});
	it("counts a quote inside a typed code fence", () => {
		expect(
			evidenceProblem("never use the mock database", [said("```\nnever use the mock database\n```")]),
		).toBeUndefined();
	});
	it("refuses what is not in a single input", () => {
		expect(evidenceProblem("never mock the database", [said("never mock"), said("the database")])).toContain(
			"evidence not found",
		);
		expect(evidenceProblem("never mock the database", [said("something else entirely")])).toContain(
			"evidence not found",
		);
	});
	it("refuses a quote inside, partly inside, and accepts one beside a pasted span", () => {
		const text = "always use real databases ... and never mock the database";
		const start = text.indexOf("never mock the database");
		const end = start + "never mock the database".length;
		expect(evidenceProblem("never mock the database", [said(text, [[start, end]])])).toContain("evidence not found");
		expect(evidenceProblem("never mock the database", [said(text, [[start + 6, end + 6]])])).toContain(
			"evidence not found",
		);
		expect(evidenceProblem("never mock the database", [said(text, [[0, start - 4]])])).toBeUndefined();
		// pasted once and typed once: the typed one counts
		const twice = "never mock the database / never mock the database";
		expect(evidenceProblem("never mock the database", [said(twice, [[0, 23]])])).toBeUndefined();
	});
	it("applies the floors", () => {
		expect(evidenceProblem("不要用mock", [said("不要用mock的方式")])).toBeUndefined(); // 6 code points
		expect(evidenceProblem("不要用", [said("不要用mock的方式")])).toContain("too short");
		expect(evidenceProblem("yes please", [said("yes please")])).toContain("too short");
		expect(evidenceProblem("😀😀😀😀😀😀😀😀😀😀😀😀😀", [said("😀😀😀😀😀😀😀😀😀😀😀😀😀")])).toContain(
			"too short",
		);
		expect(evidenceProblem("x".repeat(501), [said("x".repeat(501))])).toContain("too long");
	});
	it("says so when nothing was recorded", () => {
		expect(evidenceProblem("never mock the database", [])).toContain("not recorded");
	});
	it("maps matches back through NFKC and deletions", () => {
		const n = normalise("Ａ b，c");
		expect(n.text).toBe("abc");
		expect(n.from[0]).toEqual([0, 1]);
		expect(n.from[2]).toEqual([4, 5]);
	});
});

describe("paths", () => {
	it("checks names", () => {
		expect(nameProblem("good-name-1")).toBeUndefined();
		for (const bad of ["Bad", "-x", "a/b", "../x", "", "MEMORY", "memory", "con", "nul", "a".repeat(65), "a_b"]) {
			expect(nameProblem(bad), bad).toBeDefined();
		}
	});
	it("keys a checkout, a linked worktree, a bare repo and a separate git dir; none outside a repository", async () => {
		const base = temp();
		const git = (cwd: string, ...args: string[]) =>
			execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
				cwd,
				stdio: "ignore",
			});
		const main = join(base, "App");
		mkdirSync(main);
		git(main, "init", "-q", "-b", "main");
		writeFileSync(join(main, "f"), "x");
		git(main, "add", ".");
		git(main, "commit", "-qm", "x");
		const key = await projectKey(main);
		expect(key).toMatch(/^App-[0-9a-f]{8}$/);
		mkdirSync(join(main, "sub"));
		expect(await projectKey(join(main, "sub"))).toBe(key);
		const worktree = join(base, "wt");
		git(main, "worktree", "add", "-q", worktree);
		expect(await projectKey(worktree)).toBe(key);
		const bare = join(base, "bare.git");
		git(base, "init", "-q", "--bare", bare);
		expect(await projectRoot(bare)).toMatch(/bare\.git$/);
		expect(await projectKey(bare)).toMatch(/^bare\.git-[0-9a-f]{8}$/);
		const separate = join(base, "sep");
		mkdirSync(separate);
		git(separate, "init", "-q", `--separate-git-dir=${join(base, "sepgit")}`);
		expect(await projectRoot(separate)).toMatch(/sepgit$/);
		expect(keyOfRoot(main)).toBe(key);
		const plain = join(base, "plain");
		mkdirSync(plain);
		expect(await projectKey(plain)).toBeUndefined();
	});
	it("refuses a symlinked layer or file", () => {
		const root = temp();
		const outside = temp();
		mkdirSync(join(root, "global"));
		writeFileSync(join(outside, "x.md"), "x");
		symlinkSync(join(outside, "x.md"), join(root, "global", "x.md"));
		expect(() => assertSafePath(root, "global/x.md")).toThrow(/symbolic link/);
		symlinkSync(outside, join(root, "projects"));
		expect(() => assertSafePath(root, "projects/k/a.md")).toThrow(/symbolic link/);
		expect(() => assertSafePath(root, "global/new.md")).not.toThrow();
	});
});
