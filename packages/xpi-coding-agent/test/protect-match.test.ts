import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SETTINGS_DEFAULTS } from "../src/core/settings-defaults.ts";
import {
	isProtectEnforcing,
	memoryStoreDirs,
	registeredSessionDirs,
	registerProtectedDirs,
	setProtectEnforcing,
} from "../src/extensions/protect/dirs.ts";
import protect from "../src/extensions/protect/index.ts";
import {
	dirLevelOf,
	type ProtectRules,
	protectLevel,
	relativeForMatch,
	validEntries,
} from "../src/extensions/protect/match.ts";

const DEFAULTS: ProtectRules = {
	secret: SETTINGS_DEFAULTS.protect.secret,
	readOnly: SETTINGS_DEFAULTS.protect.readOnly,
};

describe("protect matching", () => {
	let root: string;
	let project: string;

	beforeEach(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "protect-match-")));
		project = join(root, "project");
		mkdirSync(project);
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	const level = (path: string, rules: ProtectRules = DEFAULTS, cwd = project) => protectLevel(rules, path, cwd);

	it("applies the default lists", () => {
		expect(level(".env")).toBe("secret");
		expect(level(".env.local")).toBe("secret");
		expect(level("sub/dir/.env")).toBe("secret");
		expect(level(".env.example")).toBeUndefined();
		expect(level(".env.sample")).toBeUndefined();
		expect(level("foo.environment")).toBeUndefined();
		expect(level("keys/server.pem")).toBe("secret");
		expect(level("id_rsa")).toBe("secret");
		expect(level("id_ed25519")).toBe("secret");
		expect(level("id_rsa.pub")).toBeUndefined();
		expect(level(".git/config")).toBe("readOnly");
		expect(level("node_modules/x/index.js")).toBe("readOnly");
		expect(level("src/index.ts")).toBeUndefined();
	});

	it("matches a directory pattern against a file of that name, as in a git worktree", () => {
		writeFileSync(join(project, ".git"), "gitdir: /elsewhere\n");
		expect(level(".git")).toBe("readOnly");
		expect(level("vendor", { secret: [], readOnly: ["vendor/"] })).toBe("readOnly");
	});

	it("reads user and project entries in order, and lets ! undo a default", () => {
		const rules: ProtectRules = {
			secret: [...DEFAULTS.secret, "config/credentials.json", "!.env.local"],
			readOnly: [...DEFAULTS.readOnly, "vendor/", "!vendor/"],
		};
		expect(level("config/credentials.json", rules)).toBe("secret");
		expect(level(".env.local", rules)).toBeUndefined();
		expect(level(".env.production", rules)).toBe("secret");
		expect(level("vendor/a.js", rules)).toBeUndefined();
		// A file under an excluded directory cannot be re-included.
		const keep: ProtectRules = { secret: [], readOnly: ["node_modules/", "!node_modules/keep.js"] };
		expect(level("node_modules/keep.js", keep)).toBe("readOnly");
	});

	it("is a secret when a path is in both lists", () => {
		expect(level("a.txt", { secret: ["a.txt"], readOnly: ["a.txt"] })).toBe("secret");
	});

	it("never matches the root and does not throw on it", () => {
		const everything: ProtectRules = { secret: ["*"], readOnly: ["*"] };
		expect(level(".", everything)).toBeUndefined();
		expect(level("", everything)).toBeUndefined();
		expect(level(project, everything)).toBeUndefined();
	});

	it("matches paths outside the project by their absolute path", () => {
		expect(level(join(homedir(), ".ssh", "id_rsa"))).toBe("secret");
		expect(level("~/.ssh/id_ed25519")).toBe("secret");
		expect(level(join(root, "other", ".env"))).toBe("secret");
		// An anchored pattern only matches inside the project.
		const anchored: ProtectRules = { secret: ["config/x"], readOnly: [] };
		expect(level("config/x", anchored)).toBe("secret");
		expect(level(join(root, "other", "config", "x"), anchored)).toBeUndefined();
	});

	it("follows a symlink to a protected file", () => {
		writeFileSync(join(project, ".env"), "SECRET=1\n");
		symlinkSync(join(project, ".env"), join(project, "notes.txt"));
		expect(level("notes.txt")).toBe("secret");
		mkdirSync(join(project, ".git"));
		symlinkSync(join(project, ".git"), join(project, "innocent"));
		expect(level("innocent/config")).toBe("readOnly");
	});

	it("follows a symlink when the project is under a symlinked directory", () => {
		const link = join(root, "link");
		symlinkSync(project, link);
		writeFileSync(join(project, ".env"), "x");
		symlinkSync(join(project, ".env"), join(project, "alias"));
		const anchored: ProtectRules = { secret: ["secrets/a"], readOnly: [] };
		mkdirSync(join(project, "secrets"));
		writeFileSync(join(project, "secrets", "a"), "x");
		expect(level("alias", DEFAULTS, link)).toBe("secret");
		expect(level("secrets/a", anchored, link)).toBe("secret");
		expect(level(join(project, "secrets", "a"), anchored, link)).toBe("secret");
	});

	it("matches a new file under a protected directory", () => {
		mkdirSync(join(project, ".git"));
		expect(level(".git/hooks/pre-commit")).toBe("readOnly");
		expect(level("node_modules/new/dir/file.js")).toBe("readOnly");
	});

	it("is case-insensitive on darwin and win32 only", () => {
		expect(protectLevel(DEFAULTS, ".ENV", project, "darwin")).toBe("secret");
		expect(protectLevel(DEFAULTS, ".ENV", project, "win32")).toBe("secret");
		expect(protectLevel(DEFAULTS, ".ENV", project, "linux")).toBeUndefined();
		expect(protectLevel(DEFAULTS, ".Git/config", project, "linux")).toBeUndefined();
		expect(protectLevel(DEFAULTS, ".Git/config", project, "darwin")).toBe("readOnly");
	});

	it("skips entries that are not strings and counts them", () => {
		expect(validEntries([".env", 5, null, "a"])).toEqual({ entries: [".env", "a"], skipped: 2 });
		expect(level(".env", { secret: [42, ".env"], readOnly: [] })).toBe("secret");
	});
});

describe("protect path forms on Windows", () => {
	it("drops the drive colon, the UNC and the extended prefixes, and uses / throughout", () => {
		const root = "C:\\work\\project";
		expect(relativeForMatch("C:\\work\\project\\.env", root, "win32")).toBe(".env");
		expect(relativeForMatch("c:\\WORK\\project\\sub\\a", root, "win32")).toBe("sub/a");
		expect(relativeForMatch("C:\\Users\\x\\.ssh\\id_rsa", root, "win32")).toBe("C/Users/x/.ssh/id_rsa");
		expect(relativeForMatch("\\\\server\\share\\x\\.env", root, "win32")).toBe("server/share/x/.env");
		expect(relativeForMatch("\\\\?\\C:\\x", root, "win32")).toBe("C/x");
		expect(relativeForMatch("\\\\?\\C:\\work\\project\\a", root, "win32")).toBe("a");
		expect(relativeForMatch("C:\\work\\project", root, "win32")).toBeUndefined();
		expect(relativeForMatch("C:\\work\\project-two\\a", root, "win32")).toBe("C/work/project-two/a");
	});

	it("gives ignore a path it accepts, with ignore loaded while the platform is win32", () => {
		// `ignore` is CommonJS and decides its Windows mode when it loads, so this runs in a child process.
		const script = `
			Object.defineProperty(process, "platform", { value: "win32" });
			const ig = require("ignore");
			let threw = false;
			try { ig().add("x").ignores("C:/x"); } catch { threw = true; }
			const matched = ig({ ignorecase: true }).add("id_rsa*").ignores("C/Users/x/.ssh/id_rsa");
			process.stdout.write(JSON.stringify({ threw, matched }));
		`;
		const out = execFileSync(process.execPath, ["-e", script], {
			cwd: fileURLToPath(new URL("..", import.meta.url)),
			encoding: "utf8",
		});
		expect(JSON.parse(out)).toEqual({ threw: true, matched: true });
		expect(relativeForMatch("C:\\Users\\x\\.ssh\\id_rsa", "C:\\work", "win32")).toBe("C/Users/x/.ssh/id_rsa");
	});
});

describe("protect handler", () => {
	function install(settings: Record<string, unknown>) {
		const handlers = new Map<string, (...args: never[]) => unknown>();
		const notifications: string[] = [];
		const pi = {
			on: (name: string, handler: (...args: never[]) => unknown) => handlers.set(name, handler),
			registerCommand: () => {},
			getSettings: () => settings,
		};
		protect(pi as never);
		const ctx = {
			cwd: "/nonexistent-protect-cwd",
			hasUI: true,
			ui: { notify: (m: string) => notifications.push(m) },
		};
		const call = (input: Record<string, unknown>, effect = "read") =>
			(handlers.get("tool_call") as (e: unknown, c: unknown) => unknown)({ effect, input }, ctx);
		const callBash = (command: string) =>
			(handlers.get("tool_call") as (e: unknown, c: unknown) => unknown)(
				{ toolName: "bash", effect: "exec", input: { command } },
				ctx,
			);
		return { call, callBash, notifications };
	}

	it("skips a path with a scheme", () => {
		const { call } = install({});
		expect(call({ path: "docs://.env" })).toBeUndefined();
		expect(call({ path: "@docs://.env" })).toBeUndefined();
		expect(call({ path: ".env" })).toMatchObject({ block: true });
	});

	it("reports non-string entries once per session and keeps the rest", () => {
		const { call, notifications } = install({ protect: { secret: [7, "a.txt"] } });
		expect(call({ path: "a.txt" })).toMatchObject({ block: true });
		expect(call({ path: "a.txt" })).toMatchObject({ block: true });
		expect(notifications.filter((text) => text.includes("not strings"))).toHaveLength(1);
	});

	it("reports non-string bashExempt entries and a bashExempt that is not an array, on the bash path too", () => {
		const entries = install({ protect: { bashExempt: [7, "build/"] } });
		expect(entries.callBash("echo x > .git/a")).toMatchObject({ block: true });
		expect(entries.callBash("echo x > .git/a")).toMatchObject({ block: true });
		expect(entries.notifications.filter((text) => text.includes("not strings"))).toHaveLength(1);
		const notList = install({ protect: { bashExempt: "oops" } });
		expect(notList.callBash("echo x > .git/a")).toMatchObject({ block: true });
		expect(notList.notifications.filter((text) => text.includes("not an array"))).toHaveLength(1);
		// the file-tool path reports it as well, and only once for the two paths together
		const both = install({ protect: { bashExempt: [1] } });
		both.call({ path: "a.txt" });
		both.callBash("echo x > .git/a");
		expect(both.notifications.filter((text) => text.includes("not strings"))).toHaveLength(1);
	});

	it("reports a list that is not an array", () => {
		const { call, notifications } = install({ protect: { secret: "oops" } });
		expect(call({ path: ".env" })).toMatchObject({ block: true });
		expect(notifications.filter((text) => text.includes("not an array"))).toHaveLength(1);
	});
});

describe("protect and codemode templates", () => {
	let root: string;
	let project: string;
	let home: string;

	beforeEach(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "protect-templates-")));
		project = join(root, "project");
		home = join(root, "home");
		mkdirSync(project);
		mkdirSync(join(home, ".pi", "agent", "codemode-templates"), { recursive: true });
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	function install() {
		const handlers = new Map<string, (...args: never[]) => unknown>();
		const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
		const pi = {
			on: (name: string, handler: (...args: never[]) => unknown) => handlers.set(name, handler),
			registerCommand: (name: string, options: { handler: (args: string, ctx: unknown) => Promise<void> }) =>
				commands.set(name, options),
			getSettings: () => ({}),
		};
		protect(pi as never);
		const ctx = { cwd: project, hasUI: true, ui: { notify: () => {} } };
		const call = (path: string, effect: "read" | "write") =>
			(handlers.get("tool_call") as (e: unknown, c: unknown) => unknown)({ effect, input: { path } }, ctx);
		const command = (args: string) => commands.get("protect")?.handler(args, ctx);
		return { call, command };
	}

	const paths = (): Record<string, string> => ({
		"user directory (absolute, outside the project)": join(home, ".pi", "agent", "codemode-templates", "x.js"),
		"project .pi directory": ".pi/codemode-templates/x.js",
		"skill directory": ".pi/skills/foo/codemode-templates/x.js",
		"another agent directory": join(root, "other-agent", "codemode-templates", "triage.js"),
	});

	it("is in the default read-only list", () => {
		expect(SETTINGS_DEFAULTS.protect.readOnly).toContain("codemode-templates/");
	});

	it("blocks write and edit (the write effect) in every directory form, and allows read", () => {
		const { call } = install();
		for (const [label, path] of Object.entries(paths())) {
			expect(call(path, "write"), label).toMatchObject({ block: true });
			expect(call(path, "read"), label).toBeUndefined();
		}
		expect(call("src/index.ts", "write")).toBeUndefined();
	});

	it("matches protectLevel in each form", () => {
		for (const [label, path] of Object.entries(paths())) {
			expect(protectLevel(DEFAULTS, path, project), label).toBe("readOnly");
		}
	});

	it("follows a symlink into a template directory", () => {
		const real = join(home, ".pi", "agent", "codemode-templates");
		writeFileSync(join(real, "x.js"), "export default 1\n");
		symlinkSync(real, join(project, "notes"));
		symlinkSync(join(real, "x.js"), join(project, "alias.js"));
		const { call } = install();
		expect(call("notes/x.js", "write")).toMatchObject({ block: true });
		expect(call("alias.js", "write")).toMatchObject({ block: true });
		expect(call("alias.js", "read")).toBeUndefined();
	});

	it("is lifted by /protect off and restored by /protect on", async () => {
		const { call, command } = install();
		const path = join(home, ".pi", "agent", "codemode-templates", "x.js");
		expect(call(path, "write")).toMatchObject({ block: true });
		await command("off");
		expect(call(path, "write")).toBeUndefined();
		await command("on");
		expect(call(path, "write")).toMatchObject({ block: true });
	});

	it("does not see a direct file system write (what the save command does)", () => {
		const { call } = install();
		const file = join(home, ".pi", "agent", "codemode-templates", "saved.js");
		// protect only hears tool_call events; the save command writes with fs and raises none.
		writeFileSync(file, "export default 1\n");
		expect(readFileSync(file, "utf8")).toBe("export default 1\n");
		expect(call(file, "write")).toMatchObject({ block: true });
	});
});

describe("protected directories", () => {
	let root: string;
	let project: string;
	let store: string;
	let inbox: string;

	beforeEach(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "protect-dirs-match-")));
		project = join(root, "project");
		store = join(root, "Store");
		inbox = join(store, "pending");
		mkdirSync(project);
		mkdirSync(inbox, { recursive: true });
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	const rules = (): ProtectRules => ({ ...DEFAULTS, readOnlyDirs: [store], secretDirs: [inbox] });

	it("matches the directory, what is under it and a path that does not exist yet, by real path", () => {
		const level = (path: string) => protectLevel(rules(), path, project);
		expect(level(store)).toBe("readOnly");
		expect(level(join(store, "global", "a.md"))).toBe("readOnly");
		expect(level(join(store, "a", "b", "c.md"))).toBe("readOnly");
		expect(level(`${store}-other/a.md`)).toBeUndefined();
		expect(level(join(root, "elsewhere", "a.md"))).toBeUndefined();
		expect(level(inbox)).toBe("secret");
		expect(level(join(inbox, "x.md"))).toBe("secret");
		symlinkSync(store, join(project, "link"));
		expect(level("link/global/a.md")).toBe("readOnly");
		expect(level("link/pending/x.md")).toBe("secret");
	});

	it("does not let a negated or exempting pattern lift a directory, and a secret beats a read-only match", () => {
		const lifted = { ...rules(), readOnly: [...DEFAULTS.readOnly, `!${store}/`, "!*"] };
		expect(protectLevel(lifted, join(store, "a.md"), project)).toBe("readOnly");
		const both = { ...rules(), readOnly: [`${inbox}/`.replace(/^\//, "")] };
		expect(protectLevel(both, join(inbox, "x.md"), project)).toBe("secret");
	});

	it("folds case on darwin and win32 only", () => {
		const level = (platform: NodeJS.Platform) =>
			dirLevelOf(rules(), platform)(join(store, "A.md").toUpperCase(), project);
		expect(level("darwin")).toBe("readOnly");
		expect(level("win32")).toBe("readOnly");
		expect(level("linux")).toBeUndefined();
	});

	it("is empty without directories", () => {
		expect(dirLevelOf(DEFAULTS)(join(store, "a.md"), project)).toBeUndefined();
	});

	describe("registered by an extension", () => {
		// Protect adds the memory store of the agent directory itself: keep it away from the real ~/.pi/agent.
		beforeEach(() => vi.stubEnv("XPI_CODING_AGENT_DIR", join(store, "..", "agent-dir")));
		afterEach(() => vi.unstubAllEnvs());
		function install(settings: Record<string, unknown> = {}) {
			const handlers = new Map<string, (...args: never[]) => unknown>();
			const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
			const notes: string[] = [];
			const pi = {
				on: (name: string, handler: (...args: never[]) => unknown) => handlers.set(name, handler),
				registerCommand: (name: string, options: { handler: (args: string, ctx: unknown) => Promise<void> }) =>
					commands.set(name, options),
				getSettings: () => settings,
			};
			protect(pi as never);
			const ctx = { cwd: project, hasUI: true, ui: { notify: (m: string) => notes.push(m) } };
			const tool = (event: Record<string, unknown>) =>
				(handlers.get("tool_call") as (e: unknown, c: unknown) => unknown)(event, ctx);
			return {
				notes,
				file: (effect: string, path: string) => tool({ effect, input: { path } }),
				bash: (command: string) => tool({ toolName: "bash", effect: "exec", input: { command } }),
				command: (args: string) => commands.get("protect")?.handler(args, ctx),
			};
		}

		it("guards the file tools and bash, also with protect.bash false and a bashExempt entry, until withdrawn", () => {
			const off = registerProtectedDirs({ readOnlyDirs: [store], secretDirs: [inbox] });
			try {
				const open = install({ protect: { bashExempt: ["*"] } });
				expect(open.file("write", join(store, "a.md"))).toMatchObject({ block: true });
				expect(open.file("read", join(store, "a.md"))).toBeUndefined();
				expect(open.file("read", join(inbox, "a.md"))).toMatchObject({ block: true });
				expect(open.bash(`echo x > ${store}/a.md`)).toMatchObject({ block: true });
				expect(open.bash(`cat ${store}/a.md`)).toBeUndefined();
				expect(open.bash(`cat ${inbox}/a.md`)).toMatchObject({ block: true });
				const noBash = install({ protect: { bash: false } });
				expect(noBash.bash(`echo x > ${store}/a.md`)).toMatchObject({ block: true });
				expect(noBash.bash(`git -C ${store} commit -m x`)).toMatchObject({ block: true });
				expect(noBash.bash("echo x > .git/config")).toBeUndefined();
				expect(noBash.bash("git commit -m x")).toBeUndefined();
			} finally {
				off();
			}
			const after = install();
			expect(after.file("write", join(store, "a.md"))).toBeUndefined();
			expect(after.bash(`echo x > ${store}/a.md`)).toBeUndefined();
		});

		it("guards the sessions directory with its own reason, and reports whether it enforces", async () => {
			const sessions = join(store, "..", "agent-dir", "sessions", "--p--", "s.jsonl");
			setProtectEnforcing(false);
			const view = install();
			expect(view.file("write", sessions)).toMatchObject({
				block: true,
				reason: expect.stringContaining("session history"),
			});
			expect(view.file("read", sessions)).toBeUndefined();
			expect(view.bash(`echo x >> ${sessions}`)).toMatchObject({ block: true });
			await view.command("");
			expect(view.notes.at(-1)).toContain("session history");
			expect(isProtectEnforcing()).toBe(false);
			await view.command("on");
			expect(isProtectEnforcing()).toBe(true);
			await view.command("off");
			expect(isProtectEnforcing()).toBe(false);
			expect(view.file("write", sessions)).toBeUndefined();
			setProtectEnforcing(false);
		});

		it("withdraws only its own registration and shows the directories in /protect", async () => {
			const off = registerProtectedDirs({ readOnlyDirs: [store] });
			const offOther = registerProtectedDirs({ readOnlyDirs: [store], secretDirs: [inbox] });
			try {
				offOther();
				const view = install();
				expect(view.file("write", join(store, "a.md"))).toMatchObject({ block: true });
				expect(view.file("read", join(inbox, "a.md"))).toBeUndefined();
				await view.command("");
				expect(view.notes.at(-1)).toContain(store);
				expect(view.notes.at(-1)).not.toContain(inbox);
			} finally {
				off();
			}
		});

		it("is switched off by /protect off, like the lists", async () => {
			const off = registerProtectedDirs({ readOnlyDirs: [store] });
			try {
				const view = install();
				await view.command("off");
				expect(view.file("write", join(store, "a.md"))).toBeUndefined();
				expect(view.bash(`echo x > ${store}/a.md`)).toBeUndefined();
			} finally {
				off();
			}
		});
	});
});

describe("the memory store directories", () => {
	it("are derived from the agent directory, with the inbox and archive secret", () => {
		const dirs = memoryStoreDirs("/agent");
		expect(dirs.readOnlyDirs).toEqual(["/agent/memory", "/agent/memory-state", "/agent/sessions"]);
		expect(dirs.secretDirs).toEqual(["/agent/memory/pending", "/agent/memory/archive"]);
		const level = dirLevelOf({ secret: [], readOnly: [], ...dirs });
		expect(level("/agent/memory/global/a.md", "/p")).toBe("readOnly");
		expect(level("/agent/memory-state/head", "/p")).toBe("readOnly");
		expect(level("/agent/memory/pending/x.md", "/p")).toBe("secret");
		expect(level("/agent/memory/archive/x.md", "/p")).toBe("secret");
		expect(level("/agent/sessions/--p--/s.jsonl", "/p")).toBe("readOnly");
		expect(level("/agent/memory-other/a.md", "/p")).toBeUndefined();
		expect(level("/agent/settings.json", "/p")).toBeUndefined();
	});
});

describe("a custom session directory", () => {
	function start(sessionDir: string | undefined) {
		const handlers = new Map<string, (...args: never[]) => unknown>();
		protect({
			on: (name: string, handler: (...args: never[]) => unknown) => handlers.set(name, handler),
			registerCommand: () => {},
			getSettings: () => ({}),
		} as never);
		const ctx = {
			cwd: "/nonexistent-protect-cwd",
			hasUI: true,
			ui: { notify: () => {} },
			sessionManager: { getSessionDir: () => sessionDir },
		};
		const fire = (name: string) => (handlers.get(name) as (e: unknown, c: unknown) => unknown)({}, ctx);
		const write = (path: string) =>
			(handlers.get("tool_call") as (e: unknown, c: unknown) => unknown)(
				{ toolName: "write", effect: "write", input: { path } },
				ctx,
			);
		return { fire, write };
	}

	beforeEach(() => vi.stubEnv("XPI_CODING_AGENT_DIR", "/agent-x"));
	afterEach(() => vi.unstubAllEnvs());

	it("is read-only with the session-history reason, with the memory extension not loaded, and freed at shutdown", () => {
		const { fire, write } = start("/elsewhere/sessions");
		fire("session_start");
		const blocked = write("/elsewhere/sessions/s.jsonl") as { block: boolean; reason: string };
		expect(blocked.block).toBe(true);
		expect(blocked.reason).toContain("session history");
		expect(write("/elsewhere/other/a.txt")).toBeUndefined();
		fire("session_shutdown");
		expect(write("/elsewhere/sessions/s.jsonl")).toBeUndefined();
	});

	it("is not registered again when it is inside the default sessions directory", () => {
		const { fire } = start("/agent-x/sessions/--p--");
		fire("session_start");
		expect(registeredSessionDirs()).toEqual([]);
		fire("session_shutdown");
	});
});
