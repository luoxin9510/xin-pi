// GitHub URLs in web_fetch: URL parsing, the clone commands, the gh and git fallbacks, killing a child on abort, the
// stale-clone sweep, and the issue and pull request document. No clone, no network: spawn is replaced by a fake that
// records each command, and fetch by a stub.
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { type ChildProcess, type spawn as nodeSpawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { describe, test } from "vitest";
import { type ExtractOptions, extractContent } from "../src/extract.ts";
import { GITHUB_CLONE_DIR, GitHubClones, generateContent } from "../src/github-extract.ts";
import { renderGitHubPrIssue } from "../src/github-issue-pr.ts";
import { type CommandRuntime, runCommand } from "../src/github-run.ts";
import { parseGitHubIssuePrUrl, parseGitHubUrl } from "../src/github-url.ts";
import { makeConfig, makeTempDir, publicLookup } from "./helpers.ts";

describe("GitHub URL parsing", () => {
	test("repository, directory, file and commit URLs", () => {
		assert.deepEqual(parseGitHubUrl("https://github.com/acme/widgets"), {
			owner: "acme",
			repo: "widgets",
			refIsFullSha: false,
			type: "root",
		});
		assert.equal(parseGitHubUrl("https://www.github.com/acme/widgets.git")?.repo, "widgets");
		assert.deepEqual(parseGitHubUrl("https://github.com/acme/widgets/blob/main/src/a%20b.ts"), {
			owner: "acme",
			repo: "widgets",
			ref: "main",
			refIsFullSha: false,
			path: "src/a b.ts",
			type: "blob",
		});
		assert.equal(parseGitHubUrl("https://github.com/acme/widgets/tree/dev")?.path, "");
		const sha = "0123456789abcdef0123456789abcdef01234567";
		assert.equal(parseGitHubUrl(`https://github.com/acme/widgets/blob/${sha}/x.ts`)?.refIsFullSha, true);
	});

	test("other hosts, other pages and unsafe names are not GitHub code URLs", () => {
		for (const url of [
			"https://gitlab.com/acme/widgets",
			"https://github.com.evil.example/acme/widgets",
			"https://evil.example/github.com/acme/widgets",
			"ftp://github.com/acme/widgets",
			"https://github.com/acme",
			"https://github.com/acme/widgets/issues",
			"https://github.com/acme/widgets/pull/3",
			"https://github.com/acme/widgets/releases",
			"https://github.com/-bad/widgets",
			"https://github.com/ac--me/widgets",
			"https://github.com/acme/wid%3Bgets",
			"https://github.com/acme/..",
			"https://github.com/acme/widgets/tree/--upload-pack=x/path",
			"https://github.com/acme/widgets/tree/%00x",
			"not a url",
		]) {
			assert.equal(parseGitHubUrl(url), null, url);
		}
	});

	test("issues and pull requests", () => {
		assert.deepEqual(parseGitHubIssuePrUrl("https://github.com/acme/widgets/issues/12#issuecomment-5"), {
			owner: "acme",
			repo: "widgets",
			kind: "issue",
			number: 12,
		});
		assert.equal(parseGitHubIssuePrUrl("https://github.com/acme/widgets/pull/7/files")?.kind, "pull");
		for (const url of [
			"https://github.com/acme/widgets/pull/7/unknown",
			"https://github.com/acme/widgets/issues/7/files",
			"https://github.com/acme/widgets/pull/x",
			"https://github.com/acme/widgets/pull/0",
			"https://example.com/acme/widgets/pull/7",
		]) {
			assert.equal(parseGitHubIssuePrUrl(url), null, url);
		}
	});
});

interface Command {
	command: string;
	args: string[];
}

interface Reply {
	code?: number;
	stdout?: string;
	stderr?: string;
	/** Fail to start, as a missing program does. */
	missing?: boolean;
	/** Never finish by itself: only the kill closes it. */
	hang?: boolean;
	/** Finish (with the rest of this reply) once this promise resolves, unless a kill closed it first. */
	until?: Promise<void>;
	effect?: () => void;
}

class FakeChild extends EventEmitter {
	pid: number;
	stdout = new PassThrough();
	stderr = new PassThrough();
	killed: NodeJS.Signals[] = [];
	constructor(pid: number) {
		super();
		this.pid = pid;
	}
	kill() {
		return true;
	}
}

interface Fake {
	runtime: CommandRuntime;
	commands: Command[];
	killed: { pid: number; signal: NodeJS.Signals }[];
}

/** Replaces spawn: `answer` decides each command's outcome. The kill seam closes a hanging child, so no real signal is sent. */
function fakeProcesses(answer: (command: Command) => Reply): Fake {
	const commands: Command[] = [];
	const killed: Fake["killed"] = [];
	let next = 41000;
	const spawn = ((command: string, args: readonly string[]) => {
		const entry = { command, args: [...args] };
		commands.push(entry);
		const child = new FakeChild(next++);
		const reply = answer(entry);
		setImmediate(() => {
			if (reply.missing) {
				child.emit("error", Object.assign(new Error(`spawn ${command} ENOENT`), { code: "ENOENT" }));
				return;
			}
			if (reply.hang) return;
			const complete = () => {
				reply.effect?.();
				if (reply.stdout) child.stdout.write(reply.stdout);
				if (reply.stderr) child.stderr.write(reply.stderr);
				// Stream 'data' events come on a later tick; a real process closes after its pipes drain.
				setImmediate(() => child.emit("close", reply.code ?? 0));
			};
			if (reply.until) void reply.until.then(complete);
			else complete();
		});
		return child as unknown as ChildProcess;
	}) as unknown as typeof nodeSpawn;
	const kill: CommandRuntime["kill"] = (child, signal) => {
		killed.push({ pid: child.pid ?? 0, signal });
		child.emit("close", null);
	};
	return { runtime: { spawn, kill }, commands, killed };
}

const installed: Reply = { stdout: "version 1\n" };

function localPathOf(command: Command): string {
	return command.command === "gh" ? command.args[3] : command.args[command.args.length - 1];
}

/** A clone that "succeeds": it makes the directory the command was told to clone into, with a README and a source file. */
function cloneInto(command: Command): Reply {
	return {
		effect: () => {
			const path = localPathOf(command);
			mkdirSync(join(path, "src"), { recursive: true });
			writeFileSync(join(path, "README.md"), "# Widgets\n\nA library of widgets.\n");
			writeFileSync(join(path, "src", "index.ts"), "export const widget = 1;\n");
			mkdirSync(join(path, ".git"));
			mkdirSync(join(path, "node_modules"));
		},
	};
}

function setup(answer: (command: Command) => Reply, overrides: Partial<ExtractOptions> = {}) {
	const fake = fakeProcesses(answer);
	const config = makeConfig();
	const github = new GitHubClones(config.cacheDir);
	const pageFetches: string[] = [];
	const page = `<!doctype html><html><head><title>Page</title></head><body><article><h1>Page</h1><p>${"A readable page about widgets. ".repeat(30)}</p></article></body></html>`;
	const fetchStub = (async (input: string | URL | Request) => {
		pageFetches.push(String(input));
		return new Response(page, { headers: { "content-type": "text/html" } });
	}) as typeof fetch;
	const options: ExtractOptions = {
		config,
		lookup: publicLookup,
		fetch: fetchStub,
		github,
		runtime: fake.runtime,
		...overrides,
	};
	return { fake, config, github, options, pageFetches };
}

const isVersion = (command: Command) => command.args[0] === "--version";

describe("cloning a repository", () => {
	test("gh repo clone with an argument array, shallow, one branch, into a directory under the cache dir", async () => {
		const { fake, config, github, options } = setup((command) => {
			if (isVersion(command)) return installed;
			if (command.args[0] === "api") return { stdout: JSON.stringify({ size: 2048, default_branch: "main" }) };
			return cloneInto(command);
		});
		const result = await extractContent("https://github.com/acme/widgets/tree/release%2F1", undefined, options);
		assert.equal(result.error, null);

		const clone = fake.commands.find((c) => c.args[0] === "repo");
		assert.ok(clone);
		assert.equal(clone.command, "gh");
		assert.deepEqual(clone.args.slice(0, 3), ["repo", "clone", "acme/widgets"]);
		// --no-upstream: a fork is not given an upstream remote. It sits before the -- that starts git's own options.
		assert.deepEqual(clone.args.slice(4), [
			"--no-upstream",
			"--",
			"--depth",
			"1",
			"--single-branch",
			"--branch=release/1",
		]);
		const target = localPathOf(clone);
		assert.ok(target.startsWith(join(realpathSync(config.cacheDir), GITHUB_CLONE_DIR)), target);
		assert.match(result.content, /Repository cloned to:/);
		github.dispose();
		assert.equal(existsSync(target), false);
	});

	test("git clone without gh: https from github.com only, protocols restricted, the URL after --", async () => {
		const { fake, config, github, options } = setup((command) => {
			if (command.command === "gh") return { missing: true };
			if (isVersion(command)) return installed;
			return cloneInto(command);
		});
		const result = await extractContent("https://github.com/acme/widgets", undefined, options);
		assert.equal(result.error, null);
		assert.match(result.content, /## README\.md\n# Widgets/);
		assert.match(result.content, /^src\/$/m);
		assert.match(result.content, /^src\/index\.ts$/m);
		assert.match(result.content, /node_modules\/ {2}\[skipped\]/);
		assert.doesNotMatch(result.content, /\.git\b/);

		const clone = fake.commands.find((c) => c.command === "git" && c.args.includes("clone"));
		assert.ok(clone);
		assert.deepEqual(clone.args.slice(0, 4), ["-c", "protocol.allow=never", "-c", "protocol.https.allow=always"]);
		assert.deepEqual(clone.args.slice(4, 8), ["clone", "--depth", "1", "--single-branch"]);
		const separator = clone.args.indexOf("--");
		assert.equal(clone.args[separator + 1], "https://github.com/acme/widgets.git");
		assert.ok(clone.args[separator + 2].startsWith(join(realpathSync(config.cacheDir), GITHUB_CLONE_DIR)));
		// Without gh the size check is an anonymous REST call (the stub answers it with a page, so the clone goes ahead).
		assert.equal(
			fake.commands.some((c) => c.args[0] === "api"),
			false,
		);
		github.dispose();
	});

	test("a file URL shows the file from the clone, and a second URL of the same repository reuses it", async () => {
		const { fake, github, options } = setup((command) => {
			if (isVersion(command)) return installed;
			if (command.args[0] === "api") return { stdout: JSON.stringify({ size: 10, default_branch: "main" }) };
			return cloneInto(command);
		});
		const first = await extractContent("https://github.com/acme/widgets/blob/main/src/index.ts", undefined, options);
		assert.match(first.content, /## src\/index\.ts\nexport const widget = 1;/);
		const second = await extractContent("https://github.com/acme/widgets/blob/main/README.md", undefined, options);
		assert.match(second.content, /A library of widgets/);
		assert.equal(fake.commands.filter((c) => c.args[0] === "repo").length, 1);
		github.dispose();
	});

	test("a repository above the size threshold gets an API view and a hint, not a clone; forceClone clones it", async () => {
		const answer = (command: Command): Reply => {
			if (isVersion(command)) return installed;
			if (command.args[1] === "repos/acme/big")
				return { stdout: JSON.stringify({ size: 900 * 1024, default_branch: "main" }) };
			if (command.args[1]?.startsWith("repos/acme/big/git/trees/main")) {
				return { stdout: JSON.stringify({ tree: [{ path: "a.ts" }, { path: "b.ts" }] }) };
			}
			if (command.args[1]?.startsWith("repos/acme/big/readme")) {
				return { stdout: JSON.stringify({ content: Buffer.from("# Big\n").toString("base64") }) };
			}
			return cloneInto(command);
		};
		const { fake, github, options } = setup(answer);
		const view = await extractContent("https://github.com/acme/big", undefined, options);
		assert.match(view.content, /Repository is 900MB/);
		assert.match(view.content, /forceClone: true/);
		assert.match(view.content, /## Structure\na\.ts\nb\.ts/);
		assert.equal(
			fake.commands.some((c) => c.args[0] === "repo"),
			false,
		);

		const forced = await extractContent("https://github.com/acme/big", undefined, { ...options, forceClone: true });
		assert.match(forced.content, /Repository cloned to:/);
		assert.equal(fake.commands.filter((c) => c.args[0] === "repo").length, 1);
		github.dispose();
	});

	test("a commit URL uses the API, never a clone", async () => {
		const sha = "0123456789abcdef0123456789abcdef01234567";
		const { fake, github, options } = setup((command) => {
			if (isVersion(command)) return installed;
			if (command.args[1]?.includes("/contents/")) {
				return { stdout: JSON.stringify({ content: Buffer.from("const a = 1;\n").toString("base64") }) };
			}
			return { code: 1 };
		});
		const result = await extractContent(`https://github.com/acme/widgets/blob/${sha}/a.ts`, undefined, options);
		assert.match(result.content, /Commit SHA URLs use the GitHub API/);
		assert.match(result.content, /const a = 1;/);
		assert.equal(
			fake.commands.some((c) => c.args[0] === "repo" || c.args.includes("clone")),
			false,
		);
		github.dispose();
	});

	test("a failed clone falls back to the API view, then to the page", async () => {
		const { github, options, pageFetches } = setup((command) => {
			if (isVersion(command)) return installed;
			return { code: 128, stderr: "fatal: repository not found" };
		});
		const result = await extractContent("https://github.com/acme/private", undefined, options);
		assert.equal(result.error, null);
		assert.match(result.content, /A readable page about widgets/);
		// The failed gh api call is retried anonymously (the stub answers it with a page, which is no JSON), then the page.
		assert.deepEqual(
			pageFetches.filter((url) => !url.startsWith("https://api.github.com/")),
			["https://github.com/acme/private"],
		);
		github.dispose();
	});
});

describe("git and gh missing", () => {
	test("neither installed: the URL is fetched as a page, with a note", async () => {
		const { fake, github, options, pageFetches } = setup(() => ({ missing: true }));
		const result = await extractContent("https://github.com/acme/widgets", undefined, options);
		assert.equal(result.error, null);
		assert.match(result.content, /A readable page about widgets/);
		assert.match(result.content, /Note: git and gh are not installed/);
		assert.deepEqual(pageFetches, ["https://github.com/acme/widgets"]);
		assert.deepEqual(fake.commands.map((c) => c.command).sort(), ["gh", "git"]);
		github.dispose();
	});

	test("an issue without gh is fetched as a page, with a note", async () => {
		const { fake, github, options } = setup((command) => (command.command === "gh" ? { missing: true } : installed));
		const result = await extractContent("https://github.com/acme/widgets/issues/4", undefined, options);
		assert.match(result.content, /Note: gh is not installed/);
		assert.equal(
			fake.commands.some((c) => c.args[0] === "issue"),
			false,
		);
		github.dispose();
	});

	test("without a GitHubClones in the options, a GitHub URL is an ordinary page", async () => {
		const { options: withGithub, fake, pageFetches } = setup(() => installed);
		const { github: _github, ...options } = withGithub;
		const result = await extractContent("https://github.com/acme/widgets", undefined, options);
		assert.doesNotMatch(result.content, /Note:/);
		assert.deepEqual(fake.commands, []);
		assert.equal(pageFetches.length, 1);
	});
});

describe("abort and timeout", () => {
	test("aborting a clone kills the child's process group and the call returns only once it has closed", async () => {
		const { fake, github, options } = setup((command) => {
			if (isVersion(command)) return installed;
			if (command.args[0] === "api") return { stdout: JSON.stringify({ size: 1, default_branch: "main" }) };
			return { hang: true };
		});
		const controller = new AbortController();
		const pending = extractContent("https://github.com/acme/widgets", controller.signal, options);
		while (!fake.commands.some((c) => c.args[0] === "repo")) await new Promise((resolve) => setImmediate(resolve));
		assert.equal(fake.killed.length, 0);
		controller.abort();
		const result = await pending;
		assert.equal(result.error, "Aborted");
		const killed = fake.killed.slice();
		assert.ok(killed.length >= 1);
		assert.equal(killed[0].signal, "SIGTERM");
		// Only the clone was running: no API view or page fetch follows an abort.
		assert.equal(fake.commands.filter((c) => c.args[0] === "repo").length, 1);
		github.dispose();
	});

	test("an already aborted signal starts nothing", async () => {
		const { fake, github, options } = setup(() => installed);
		const result = await extractContent("https://github.com/acme/widgets", AbortSignal.abort(), options);
		assert.equal(result.error, "Aborted");
		assert.deepEqual(fake.commands, []);
		github.dispose();
	});

	test("a real process is gone when runCommand returns after an abort", async () => {
		const controller = new AbortController();
		const started = Date.now();
		const pending = runCommand(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
			timeoutMs: 60_000,
			signal: controller.signal,
		});
		setTimeout(() => controller.abort(), 200);
		const result = await pending;
		assert.equal(result.aborted, true);
		assert.equal(result.ok, false);
		assert.ok(Date.now() - started < 5000);
		assert.ok(result.pid);
		assert.throws(() => process.kill(result.pid as number, 0), { code: "ESRCH" });
	});

	test("a command that outlives its timeout is killed", async () => {
		const result = await runCommand(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { timeoutMs: 200 });
		assert.equal(result.timedOut, true);
		assert.equal(result.ok, false);
		assert.throws(() => process.kill(result.pid as number, 0), { code: "ESRCH" });
	});

	test("a program that is not installed is reported as missing, not thrown", async () => {
		const result = await runCommand("xpi-no-such-program", [], { timeoutMs: 1000 });
		assert.equal(result.missing, true);
		assert.equal(result.ok, false);
	});
});

describe("clone directories", () => {
	test("a runtime directory of a dead process is removed by the next session; a live one is kept; dispose removes its own", async () => {
		const cacheDir = makeTempDir();
		const parent = join(cacheDir, GITHUB_CLONE_DIR);
		const stale = join(parent, "runtime-stale");
		mkdirSync(stale, { recursive: true });
		const gone = spawnSync(process.execPath, ["-e", ""]).pid;
		writeFileSync(
			join(stale, ".owner.json"),
			JSON.stringify({ version: 1, pid: gone, platform: process.platform, bootId: "old-boot", startTime: "1" }),
		);
		const unowned = join(parent, "runtime-unowned");
		mkdirSync(unowned);

		const answer = (command: Command): Reply => {
			if (isVersion(command)) return installed;
			if (command.args[0] === "api") return { stdout: JSON.stringify({ size: 1, default_branch: "main" }) };
			return cloneInto(command);
		};
		const make = () => {
			const fake = fakeProcesses(answer);
			const config = makeConfig({ cacheDir });
			const github = new GitHubClones(cacheDir);
			return {
				github,
				options: { config, lookup: publicLookup, github, runtime: fake.runtime } satisfies ExtractOptions,
			};
		};
		const a = make();
		await extractContent("https://github.com/acme/widgets", undefined, a.options);
		assert.equal(existsSync(stale), false);
		assert.equal(existsSync(unowned), true, "a directory without an owner file is not ours to remove");
		const live = readdirSync(parent).filter((name) => name.startsWith("runtime-") && name !== "runtime-unowned");
		assert.equal(live.length, 1);

		const b = make();
		await extractContent("https://github.com/acme/other", undefined, b.options);
		assert.equal(existsSync(join(parent, live[0])), true, "the other session's directory is kept");
		assert.equal(readdirSync(parent).filter((name) => name.startsWith("runtime-")).length, 3);

		a.github.dispose();
		assert.equal(existsSync(join(parent, live[0])), false);
		b.github.dispose();
		assert.deepEqual(readdirSync(parent), ["runtime-unowned"]);
		assert.ok(statSync(parent).isDirectory());
	});
});

describe("issues and pull requests", () => {
	const view = {
		title: "Fix the thing",
		number: 7,
		state: "OPEN",
		isDraft: true,
		author: { login: "alice" },
		baseRefName: "main",
		headRefName: "fix",
		headRepositoryOwner: { login: "bob" },
		createdAt: "2026-01-01",
		labels: [{ name: "bug" }],
		milestone: null,
		additions: 3,
		deletions: 1,
		changedFiles: 1,
		files: [{ path: "src/a.ts", additions: 3, deletions: 1 }],
		commits: [{ oid: "abcdef1234", messageHeadline: "fix it" }],
		reviews: [{ author: { login: "carol" }, state: "APPROVED", body: "ok" }],
		statusCheckRollup: [{ name: "ci", conclusion: "SUCCESS" }],
		comments: [{ id: 1, author: { login: "dave" }, body: "me too", createdAt: "2026-01-02" }],
		body: "It is broken.",
		closingIssuesReferences: [{ number: 5, title: "Broken" }],
	};

	test("a pull request is read with gh and rendered with checks, reviews, files, commits and comments", async () => {
		const { fake, github, options } = setup((command) => {
			if (isVersion(command)) return installed;
			if (command.args[0] === "pr") return { stdout: JSON.stringify(view) };
			if (command.args[0] === "api") {
				return {
					stdout: JSON.stringify([{ id: 9, user: { login: "erin" }, path: "src/a.ts", line: 4, body: "nit" }]),
				};
			}
			return { code: 1 };
		});
		const result = await extractContent("https://github.com/acme/widgets/pull/7", undefined, options);
		assert.equal(result.error, null);
		assert.equal(result.title, "acme/widgets pull #7: Fix the thing");
		for (const expected of [
			"- state: OPEN draft",
			"- branch: main <- bob:fix",
			"- ci: SUCCESS",
			"- carol: APPROVED - ok",
			"- src/a.ts (+3/-1)",
			"- abcdef1 fix it",
			"- dave at 2026-01-02:\n  me too",
			"- src/a.ts:4 - erin:\n  nit",
			"gh pr diff 7 --repo acme/widgets",
		]) {
			assert.ok(result.content.includes(expected), expected);
		}
		const pr = fake.commands.find((c) => c.args[0] === "pr");
		assert.deepEqual(pr?.args.slice(0, 5), ["pr", "view", "7", "--repo", "acme/widgets"]);
		github.dispose();
	});

	test("a gh without a field retries with the core fields and says so", async () => {
		let tries = 0;
		const { fake, github, options } = setup((command) => {
			if (isVersion(command)) return installed;
			if (command.args[0] === "issue") {
				tries++;
				return tries === 1
					? { code: 1, stderr: 'Unknown JSON field: "closedByPullRequestsReferences"' }
					: { stdout: JSON.stringify({ title: "Bug", number: 4, state: "CLOSED", comments: [] }) };
			}
			return { code: 1 };
		});
		const result = await extractContent("https://github.com/acme/widgets/issues/4", undefined, options);
		assert.match(result.content, /retried with the core field set/);
		assert.equal(tries, 2);
		assert.equal(
			fake.commands
				.filter((c) => c.args[0] === "issue")[1]
				.args.at(-1)
				?.includes("closedByPull"),
			false,
		);
		github.dispose();
	});

	test("gh cannot read it: the page is fetched with a note", async () => {
		const { github, options, pageFetches } = setup((command) =>
			isVersion(command) ? installed : { code: 1, stderr: "not found" },
		);
		const result = await extractContent("https://github.com/acme/widgets/pull/99", undefined, options);
		assert.match(result.content, /gh could not read this issue or pull request/);
		assert.equal(pageFetches.length, 1);
		github.dispose();
	});

	test("rendering is a pure function of the view", () => {
		const doc = renderGitHubPrIssue(
			"https://github.com/acme/widgets/issues/4",
			{ owner: "acme", repo: "widgets", kind: "issue", number: 4 },
			{ title: "Bug", state: "OPEN", assignees: [{ login: "zed" }], body: "" },
			[],
			[],
		);
		assert.match(doc.content, /- assignees: zed/);
		assert.match(doc.content, /## Body\n\(empty\)/);
		assert.match(doc.content, /gh issue view 4 --repo acme\/widgets -c/);
	});
});

describe("symbolic links in a clone", () => {
	const secret = "TOP-SECRET-TOKEN";

	function repoWithOutsideSecret() {
		const base = makeTempDir("xpi-web-link-");
		const outside = join(base, "secret.txt");
		writeFileSync(outside, secret);
		const repo = join(base, "repo");
		mkdirSync(join(repo, "docs"), { recursive: true });
		return { base, outside, repo };
	}
	const root = { owner: "o", repo: "r", refIsFullSha: false, type: "root" } as const;
	const blob = (path: string) =>
		({ owner: "o", repo: "r", ref: "main", refIsFullSha: false, type: "blob", path }) as const;

	test("a README, a file and a directory that link out of the clone are not read", () => {
		const { base, outside, repo } = repoWithOutsideSecret();
		symlinkSync(outside, join(repo, "README.md"));
		symlinkSync(outside, join(repo, "docs", "a.md"));
		symlinkSync(base, join(repo, "up"));
		for (const text of [
			generateContent(repo, root),
			generateContent(repo, blob("docs/a.md")),
			generateContent(repo, blob("up/secret.txt")),
			generateContent(repo, blob("../secret.txt")),
			generateContent(repo, { ...blob("up"), type: "tree" }),
		]) {
			assert.doesNotMatch(text, new RegExp(secret));
		}
		assert.doesNotMatch(generateContent(repo, root), /## README\.md/);
		assert.match(generateContent(repo, root), /outside repo skipped/);

		// A link to an absolute path is refused as well.
		rmSync(join(repo, "README.md"));
		symlinkSync(resolve(outside), join(repo, "README.md"));
		assert.doesNotMatch(generateContent(repo, root), new RegExp(secret));
	});

	test("a link that stays inside the clone is followed, consistently for the README and a file view", () => {
		const { repo } = repoWithOutsideSecret();
		writeFileSync(join(repo, "docs", "real.md"), "inside text");
		symlinkSync(join("docs", "real.md"), join(repo, "README.md"));
		assert.match(generateContent(repo, root), /## README\.md\ninside text/);
		symlinkSync("real.md", join(repo, "docs", "alias.md"));
		assert.match(generateContent(repo, blob("docs/alias.md")), /## docs\/alias\.md\ninside text/);
	});

	test("a cloned repository whose README links out shows no secret", async () => {
		const { outside } = repoWithOutsideSecret();
		const { github, options } = setup((command) => {
			if (isVersion(command)) return installed;
			if (command.args[0] === "api") return { stdout: JSON.stringify({ size: 1, default_branch: "main" }) };
			return {
				effect: () => {
					const path = localPathOf(command);
					mkdirSync(path, { recursive: true });
					symlinkSync(outside, join(path, "README.md"));
					writeFileSync(join(path, "index.ts"), "export {};\n");
				},
			};
		});
		const result = await extractContent("https://github.com/acme/widgets", undefined, options);
		assert.match(result.content, /Repository cloned to:/);
		assert.doesNotMatch(result.content, new RegExp(secret));
		github.dispose();
	});
});

describe("a gh that fails", () => {
	test("a failed gh clone is retried with git", async () => {
		const { fake, github, options } = setup((command) => {
			if (isVersion(command)) return installed;
			if (command.args[0] === "api")
				return { code: 1, stderr: "gh: To get started with GitHub CLI, please run: gh auth login" };
			if (command.command === "gh") return { code: 4, stderr: "gh auth login required" };
			return cloneInto(command);
		});
		const result = await extractContent("https://github.com/acme/widgets", undefined, options);
		assert.match(result.content, /Repository cloned to:/);
		const clones = fake.commands.filter((c) => c.args[0] === "repo" || c.args.includes("clone"));
		assert.deepEqual(
			clones.map((c) => c.command),
			["gh", "git"],
		);
		github.dispose();
	});

	test("a failed gh api call is retried anonymously over REST", async () => {
		const rest: string[] = [];
		const fetchStub = (async (input: string | URL | Request) => {
			rest.push(String(input));
			const url = String(input);
			if (url.endsWith("/repos/acme/widgets")) return Response.json({ size: 900 * 1024, default_branch: "main" });
			if (url.includes("/git/trees/")) return Response.json({ tree: [{ path: "a.ts" }] });
			if (url.includes("/readme")) return Response.json({ content: Buffer.from("# Rest\n").toString("base64") });
			return new Response("nope", { status: 404 });
		}) as typeof fetch;
		const { fake, github, options } = setup(
			(command) => {
				if (isVersion(command)) return installed;
				return { code: 1, stderr: "gh: not logged in" };
			},
			{ fetch: fetchStub },
		);
		const result = await extractContent("https://github.com/acme/widgets", undefined, options);
		assert.match(result.content, /Repository is 900MB/);
		assert.match(result.content, /## Structure\na\.ts/);
		assert.match(result.content, /# Rest/);
		assert.ok(rest.every((url) => url.startsWith("https://api.github.com/")));
		assert.ok(fake.commands.some((c) => c.command === "gh" && c.args[0] === "api"));
		assert.equal(
			fake.commands.some((c) => c.args[0] === "repo"),
			false,
		);
		github.dispose();
	});

	test("an aborted gh call is not retried", async () => {
		const rest: string[] = [];
		const fetchStub = (async (input: string | URL | Request) => {
			rest.push(String(input));
			return new Response("x", { status: 500 });
		}) as typeof fetch;
		const { fake, github, options } = setup((command) => (isVersion(command) ? installed : { hang: true }), {
			fetch: fetchStub,
		});
		const controller = new AbortController();
		const pending = extractContent("https://github.com/acme/widgets", controller.signal, options);
		while (!fake.commands.some((c) => c.args[0] === "api")) await new Promise((resolve) => setImmediate(resolve));
		controller.abort();
		const result = await pending;
		assert.equal(result.error, "Aborted");
		assert.deepEqual(rest, []);
		github.dispose();
	});
});

describe("tracking git and gh children, dispose", () => {
	test("each child is tracked with its pid and untracked once it has closed", async () => {
		const tracked: number[] = [];
		const untracked: number[] = [];
		const fake = fakeProcesses((command) => {
			if (isVersion(command)) return installed;
			if (command.args[0] === "api") return { stdout: JSON.stringify({ size: 1, default_branch: "main" }) };
			return cloneInto(command);
		});
		const config = makeConfig();
		const github = new GitHubClones(config.cacheDir, {
			trackChild: (pid) => tracked.push(pid),
			untrackChild: (pid) => untracked.push(pid),
		});
		const options: ExtractOptions = { config, lookup: publicLookup, github, runtime: fake.runtime };
		const result = await extractContent("https://github.com/acme/widgets", undefined, options);
		assert.match(result.content, /Repository cloned to:/);
		assert.ok(tracked.length >= 4, "gh and git probes, the size call and the clone");
		assert.deepEqual(untracked.slice().sort(), tracked.slice().sort());
		github.dispose();
	});

	test("runCommand tracks the pid while the child runs", async () => {
		const events: string[] = [];
		const fake = fakeProcesses(() => installed);
		await runCommand("gh", ["--version"], {
			timeoutMs: 1000,
			runtime: {
				...fake.runtime,
				trackChild: (pid) => events.push(`track ${pid}`),
				untrackChild: (pid) => events.push(`untrack ${pid}`),
			},
		});
		assert.deepEqual(events, ["track 41000", "untrack 41000"]);
	});

	test("dispose aborts a clone that is still running before it removes the runtime directory", async () => {
		const { fake, config, github, options } = setup((command) => {
			if (isVersion(command)) return installed;
			if (command.args[0] === "api") return { stdout: JSON.stringify({ size: 1, default_branch: "main" }) };
			return { hang: true };
		});
		const pending = extractContent("https://github.com/acme/widgets", undefined, options);
		while (!fake.commands.some((c) => c.args[0] === "repo")) await new Promise((resolve) => setImmediate(resolve));
		assert.equal(fake.killed.length, 0);
		github.dispose();
		assert.ok(fake.killed.length >= 1);
		assert.equal(fake.killed[0].signal, "SIGTERM");
		await pending;
		assert.deepEqual(readdirSync(join(realpathSync(config.cacheDir), GITHUB_CLONE_DIR)), []);
	});

	test("a shared clone survives the abort of one caller and stops when every caller has aborted", async () => {
		let release!: () => void;
		const until = new Promise<void>((resolve) => {
			release = resolve;
		});
		const answer = (command: Command): Reply => {
			if (isVersion(command)) return installed;
			if (command.args[0] === "api") return { stdout: JSON.stringify({ size: 1, default_branch: "main" }) };
			return { ...cloneInto(command), until };
		};
		const { fake, github, options } = setup(answer);
		const a = new AbortController();
		const b = new AbortController();
		const first = extractContent("https://github.com/acme/widgets", a.signal, options);
		while (!fake.commands.some((c) => c.args[0] === "repo")) await new Promise((resolve) => setImmediate(resolve));
		const second = extractContent("https://github.com/acme/widgets", b.signal, options);
		await new Promise((resolve) => setTimeout(resolve, 50));
		a.abort();
		assert.equal((await first).error, "Aborted");
		assert.equal(fake.killed.length, 0, "the other caller still waits for the clone");
		release();
		const shared = await second;
		assert.match(shared.content, /Repository cloned to:/);
		assert.equal(fake.commands.filter((c) => c.args[0] === "repo").length, 1);
		github.dispose();

		// Every caller aborts: the clone is stopped.
		const hanging = setup((command) =>
			isVersion(command) ? installed : command.args[0] === "api" ? { stdout: "{}" } : { hang: true },
		);
		const c = new AbortController();
		const d = new AbortController();
		const one = extractContent("https://github.com/acme/widgets", c.signal, hanging.options);
		while (!hanging.fake.commands.some((x) => x.args[0] === "repo"))
			await new Promise((resolve) => setImmediate(resolve));
		const two = extractContent("https://github.com/acme/widgets", d.signal, hanging.options);
		await new Promise((resolve) => setTimeout(resolve, 50));
		c.abort();
		await one;
		assert.equal(hanging.fake.killed.length, 0);
		d.abort();
		await two;
		assert.ok(hanging.fake.killed.length >= 1);
		hanging.github.dispose();
	});
});

describe("aborted callers and a shared clone", () => {
	test("a new clone of the same repository survives the old aborted clone's exit", async () => {
		let release!: () => void;
		const exit = new Promise<void>((resolve) => {
			release = resolve;
		});
		let repoCommands = 0;
		const base = setup((command) => {
			if (isVersion(command)) return installed;
			if (command.args[0] === "api") return { stdout: JSON.stringify({ size: 1, default_branch: "main" }) };
			return repoCommands++ === 0 ? { hang: true } : cloneInto(command);
		});
		// The first git ignores the kill until `exit`: it is aborted but still running.
		const kill: CommandRuntime["kill"] = (child) => {
			void exit.then(() => child.emit("close", null));
		};
		const options = { ...base.options, runtime: { ...base.fake.runtime, kill } };
		const a = new AbortController();
		const first = extractContent("https://github.com/acme/widgets", a.signal, options);
		while (!base.fake.commands.some((c) => c.args[0] === "repo"))
			await new Promise((resolve) => setImmediate(resolve));
		a.abort();
		const second = extractContent("https://github.com/acme/widgets", undefined, options);
		while (base.fake.commands.filter((c) => c.args[0] === "repo").length < 2)
			await new Promise((resolve) => setImmediate(resolve));
		const [old, fresh] = base.fake.commands.filter((c) => c.args[0] === "repo").map(localPathOf);
		assert.notEqual(old, fresh);
		const result = await second;
		assert.match(result.content, /Repository cloned to:/);
		release();
		assert.equal((await first).error, "Aborted");
		assert.equal(existsSync(join(fresh, "README.md")), true);
		base.github.dispose();
	});

	test("joining a finished clone with an already aborted signal leaves it cached", async () => {
		const { fake, github, options } = setup((command) => {
			if (isVersion(command)) return installed;
			if (command.args[0] === "api") return { stdout: JSON.stringify({ size: 1, default_branch: "main" }) };
			return cloneInto(command);
		});
		const url = "https://github.com/acme/widgets";
		assert.match((await extractContent(url, undefined, options)).content, /Repository cloned to:/);
		const joined = await extractContent(url, AbortSignal.abort(), options);
		assert.equal(joined.error, "Aborted");
		const again = await extractContent(url, undefined, options);
		assert.match(again.content, /Repository cloned to:/);
		assert.equal(fake.commands.filter((c) => c.args[0] === "repo").length, 1);
		github.dispose();
	});
});

describe("apiOnly", () => {
	test("a GitHub repository URL gets the API view and no clone", async () => {
		const answer = (command: Command): Reply => {
			if (isVersion(command)) return installed;
			if (command.args[1] === "repos/acme/widgets")
				return { stdout: JSON.stringify({ size: 1, default_branch: "main" }) };
			if (command.args[1]?.startsWith("repos/acme/widgets/git/trees/main")) {
				return { stdout: JSON.stringify({ tree: [{ path: "a.ts" }] }) };
			}
			if (command.args[1]?.startsWith("repos/acme/widgets/readme")) {
				return { stdout: JSON.stringify({ content: Buffer.from("# Api\n").toString("base64") }) };
			}
			return cloneInto(command);
		};
		const { fake, github, options } = setup(answer);
		const result = await extractContent("https://github.com/acme/widgets", undefined, { ...options, apiOnly: true });
		assert.match(result.content, /## Structure\na\.ts/);
		assert.match(result.content, /API-only view/);
		assert.equal(
			fake.commands.some((c) => c.args[0] === "repo" || c.args.includes("clone")),
			false,
		);
		github.dispose();
	});
});

describe("killing the whole process group", () => {
	test("a helper that ignores SIGTERM is killed too before runCommand returns", async () => {
		if (process.platform === "win32") return;
		const grandchild = "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)";
		const leader = `const { spawn } = require("node:child_process");
const child = spawn(process.execPath, ["-e", ${JSON.stringify(grandchild)}], { stdio: "ignore" });
process.stdout.write(String(child.pid) + "\\n");
setInterval(() => {}, 1000);`;
		const controller = new AbortController();
		const pending = runCommand(process.execPath, ["-e", leader], {
			timeoutMs: 60_000,
			signal: controller.signal,
			capture: true,
		});
		await new Promise((resolve) => setTimeout(resolve, 700));
		controller.abort();
		const result = await pending;
		const helper = Number(result.stdout.trim());
		assert.ok(Number.isInteger(helper) && helper > 0, `helper pid in ${JSON.stringify(result.stdout)}`);
		let alive = true;
		for (let i = 0; i < 40 && alive; i++) {
			try {
				process.kill(helper, 0);
				await new Promise((resolve) => setTimeout(resolve, 50));
			} catch {
				alive = false;
			}
		}
		assert.equal(alive, false, "the SIGTERM-ignoring helper is gone");
	});
});
