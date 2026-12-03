// biome-ignore-all lint/suspicious/noTemplateCurlyInString: the tests spell Claude skill variables as plain strings
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	CLAUDE_SKILLS_DEFAULTS,
	discoverClaudeSkillFiles,
	hasShellInjection,
	readClaudeSkillsSettings,
	resolveClaudeDir,
	resolveClaudeProjectDir,
	scanClaudeSkillChildren,
	splitClaudeArguments,
	substituteClaudeSkillBody,
} from "../src/core/claude-skills.ts";
import { BUILTIN_TOOL_MAP, CLAUDE_ONLY_TOOLS, claudeToolNamesParagraph } from "../src/core/claude-tool-names.ts";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { formatSkillsForPrompt, loadSkills, type Skill, skillCommandDescription } from "../src/core/skills.ts";
import { buildSystemPrompt } from "../src/core/system-prompt.ts";

let root: string;
let claudeDir: string;
let agentDir: string;
let cwd: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "xpi-claude-skills-"));
	claudeDir = join(root, "home", ".claude");
	agentDir = join(root, "agent");
	cwd = join(root, "project");
	for (const dir of [claudeDir, agentDir, cwd]) mkdirSync(dir, { recursive: true });
});

afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(root, { recursive: true, force: true });
});

function writeSkill(dir: string, name: string, extra = "", body = "Body.", description = `The ${name} skill.`): string {
	mkdirSync(dir, { recursive: true });
	const file = join(dir, "SKILL.md");
	writeFileSync(file, `---\nname: ${name}\ndescription: ${description}\n${extra}---\n${body}\n`);
	return file;
}

function userSkill(name: string, extra = "", body = "Body."): string {
	return writeSkill(join(claudeDir, "skills", name), name, extra, body);
}

interface FakePlugin {
	id: string;
	installPath: string;
}

function registerPlugins(plugins: FakePlugin[], extra: Record<string, unknown[]> = {}): void {
	mkdirSync(join(claudeDir, "plugins"), { recursive: true });
	const entries: Record<string, unknown[]> = { ...extra };
	for (const plugin of plugins) {
		entries[plugin.id] = [{ scope: "user", installPath: plugin.installPath, version: "1.0.0" }];
	}
	writeFileSync(
		join(claudeDir, "plugins", "installed_plugins.json"),
		JSON.stringify({ version: 2, plugins: entries }),
	);
}

function pluginDir(name: string): string {
	const dir = join(root, "cache", name);
	mkdirSync(dir, { recursive: true });
	return dir;
}

function load(
	setting: Partial<typeof CLAUDE_SKILLS_DEFAULTS> = { user: true, plugins: true },
	skillPaths: string[] = [],
) {
	return loadSkills({
		cwd,
		agentDir,
		skillPaths,
		includeDefaults: false,
		claudeSkills: { setting: { ...CLAUDE_SKILLS_DEFAULTS, ...setting }, claudeDir },
	});
}

const names = (skills: Skill[]): string[] => skills.map((skill) => skill.name);

describe("user source", () => {
	it("reads only <name>/SKILL.md direct children, in name order", () => {
		userSkill("zeta");
		userSkill("alpha");
		userSkill("mid");
		writeSkill(join(claudeDir, "skills", "synced", "uuid-1", "x"), "synced-x");
		writeSkill(join(claudeDir, "skills", ".trash", "gone"), "trashed");
		writeFileSync(join(claudeDir, "skills", "loose.md"), "---\nname: loose\ndescription: Loose.\n---\nx\n");
		writeFileSync(join(claudeDir, "skills", "alpha", "notes.md"), "---\nname: notes\ndescription: Notes.\n---\nx\n");
		const { skills } = load({ user: true });
		expect(names(skills)).toEqual(["alpha", "mid", "zeta"]);
		expect(skills[0].sourceInfo.source).toBe("claude-user");
		expect(skills[0].claude?.origin).toBe("user");
	});

	it("loads a symlinked repository with a root SKILL.md and sibling .md files as exactly one skill", () => {
		const repo = join(root, "repo");
		writeSkill(repo, "repo-skill");
		writeFileSync(join(repo, "README.md"), "---\nname: readme\ndescription: Readme.\n---\nx\n");
		writeFileSync(join(repo, "CHANGES.md"), "---\nname: changes\ndescription: Changes.\n---\nx\n");
		mkdirSync(join(claudeDir, "skills"), { recursive: true });
		symlinkSync(repo, join(claudeDir, "skills", "repo-skill"));
		symlinkSync(repo, join(claudeDir, "skills", "repo-skill-again"));
		const { skills } = load({ user: true });
		expect(names(skills)).toEqual(["repo-skill"]);
	});

	it("sorts by name even when readdir returns another order", () => {
		for (const name of ["b", "c", "a"]) userSkill(name);
		const files = scanClaudeSkillChildren(join(claudeDir, "skills"));
		expect(files.map((file) => file.split("/").at(-2))).toEqual(["a", "b", "c"]);
	});

	it("terminates on a symlink from a skill directory back to the skills directory", () => {
		userSkill("loopy");
		symlinkSync(join(claudeDir, "skills"), join(claudeDir, "skills", "loopy", "back"));
		const { skills } = load({ user: true });
		expect(names(skills)).toEqual(["loopy"]);
	});

	it("reads nothing, silently, when the directory does not exist", () => {
		const result = load({ user: true });
		expect(result.skills).toEqual([]);
		expect(result.diagnostics).toEqual([]);
	});

	it("takes the git root as the project directory from a subdirectory, and the cwd outside a repository", () => {
		const repo = join(root, "repo");
		mkdirSync(join(repo, ".git"), { recursive: true });
		writeFileSync(join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
		mkdirSync(join(repo, "a", "b"), { recursive: true });
		expect(resolveClaudeProjectDir(join(repo, "a", "b"))).toBe(repo);
		expect(resolveClaudeProjectDir(cwd)).toBe(cwd);
	});

	it("uses CLAUDE_CONFIG_DIR when set, else ~/.claude", () => {
		expect(resolveClaudeDir({ CLAUDE_CONFIG_DIR: "/cfg/claude" }, "/home/u")).toBe("/cfg/claude");
		expect(resolveClaudeDir({}, "/home/u")).toBe("/home/u/.claude");
	});
});

describe("plugin source", () => {
	it("uses installPath (not a stale cache directory) and reads skills/<name>/SKILL.md one level deep", () => {
		const current = pluginDir("p-2.0");
		const stale = pluginDir("p-1.0");
		writeSkill(join(current, "skills", "one"), "one");
		writeSkill(join(current, "skills", "group", "nested"), "nested");
		writeSkill(join(stale, "skills", "old"), "old");
		registerPlugins([{ id: "p@market", installPath: current }]);
		const { skills } = load({ plugins: true });
		expect(names(skills)).toEqual(["one"]);
		expect(skills[0].sourceInfo.source).toBe("claude-plugin");
		expect(skills[0].claude).toMatchObject({ origin: "plugin", plugin: "p", pluginRoot: current });
	});

	it("honours manifest skills entries (the mattpocock case) and ignores unlisted nested skills", () => {
		const dir = pluginDir("mp");
		writeSkill(join(dir, "skills", "engineering", "tdd"), "tdd");
		writeSkill(join(dir, "skills", "in-progress", "x"), "x");
		writeSkill(join(dir, "skills", "misc", "y"), "y");
		mkdirSync(join(dir, ".claude-plugin"), { recursive: true });
		writeFileSync(
			join(dir, ".claude-plugin", "plugin.json"),
			JSON.stringify({ skills: ["./skills/engineering/tdd"] }),
		);
		registerPlugins([{ id: "mp@m", installPath: dir }]);
		expect(names(load({ plugins: true }).skills)).toEqual(["tdd"]);
	});

	it("accepts a string entry that is a directory of skills and one that is itself a skill", () => {
		const dir = pluginDir("multi");
		writeSkill(join(dir, "extra", "a"), "a");
		writeSkill(join(dir, "extra", "b"), "b");
		writeSkill(join(dir, "single"), "single");
		mkdirSync(join(dir, ".claude-plugin"), { recursive: true });
		writeFileSync(join(dir, ".claude-plugin", "plugin.json"), JSON.stringify({ skills: ["./extra", "./single"] }));
		registerPlugins([{ id: "multi@m", installPath: dir }]);
		expect(names(load({ plugins: true }).skills)).toEqual(["a", "b", "single"]);
		writeFileSync(join(dir, ".claude-plugin", "plugin.json"), JSON.stringify({ skills: "./extra" }));
		expect(names(load({ plugins: true }).skills)).toEqual(["a", "b"]);
	});

	it("ignores a manifest path outside the plugin root (relative, absolute, symlink) with a warning", () => {
		const dir = pluginDir("esc");
		const outside = join(root, "outside");
		writeSkill(join(outside, "evil"), "evil");
		symlinkSync(outside, join(dir, "link"));
		mkdirSync(join(dir, ".claude-plugin"), { recursive: true });
		writeFileSync(
			join(dir, ".claude-plugin", "plugin.json"),
			JSON.stringify({ skills: ["../../outside", outside, "./link"] }),
		);
		registerPlugins([{ id: "esc@m", installPath: dir }]);
		const result = load({ plugins: true });
		expect(result.skills).toEqual([]);
		const warnings = result.diagnostics.filter((d) => d.message.includes("outside the plugin root"));
		expect(warnings).toHaveLength(3);
	});

	it("warns and falls back to skills/ for a bad plugin.json", () => {
		const dir = pluginDir("bad");
		writeSkill(join(dir, "skills", "ok"), "ok");
		mkdirSync(join(dir, ".claude-plugin"), { recursive: true });
		writeFileSync(join(dir, ".claude-plugin", "plugin.json"), JSON.stringify({ skills: 5 }));
		registerPlugins([{ id: "bad@m", installPath: dir }]);
		const result = load({ plugins: true });
		expect(names(result.skills)).toEqual(["ok"]);
		expect(result.diagnostics.some((d) => d.message.includes("plugin.json skills ignored"))).toBe(true);
	});

	it("skips plugins disabled in enabledPlugins or by enabled === false, and non-user scopes", () => {
		const off = pluginDir("off");
		const flagged = pluginDir("flagged");
		const project = pluginDir("project");
		const on = pluginDir("on");
		for (const [dir, name] of [
			[off, "off-skill"],
			[flagged, "flagged-skill"],
			[project, "project-skill"],
			[on, "on-skill"],
		] as const) {
			writeSkill(join(dir, "skills", name), name);
		}
		registerPlugins(
			[
				{ id: "off@m", installPath: off },
				{ id: "on@m", installPath: on },
			],
			{
				"flagged@m": [{ scope: "user", installPath: flagged, enabled: false }],
				"project@m": [{ scope: "project", installPath: project }],
			},
		);
		writeFileSync(
			join(claudeDir, "settings.json"),
			JSON.stringify({ enabledPlugins: { "off@m": false, "on@m": true } }),
		);
		expect(names(load({ plugins: true }).skills)).toEqual(["on-skill"]);
	});

	it("warns for a missing installPath, a missing directory and an id without @", () => {
		registerPlugins([], {
			noat: [{ scope: "user", installPath: join(root, "nowhere") }],
			"nopath@m": [{ scope: "user" }],
			"gone@m": [{ scope: "user", installPath: join(root, "nowhere") }],
		});
		const messages = load({ plugins: true }).diagnostics.map((d) => d.message);
		expect(messages).toHaveLength(3);
		expect(messages.join("\n")).toContain("not name@marketplace");
		expect(messages.join("\n")).toContain("no installPath");
		expect(messages.join("\n")).toContain("installPath does not exist");
	});

	it("gives one warning for an unparsable registry", () => {
		mkdirSync(join(claudeDir, "plugins"), { recursive: true });
		writeFileSync(join(claudeDir, "plugins", "installed_plugins.json"), "{not json");
		const result = load({ plugins: true });
		expect(result.skills).toEqual([]);
		expect(result.diagnostics).toHaveLength(1);
	});

	it("does not unload an enabled plugin whose manifest says defaultEnabled: false", () => {
		const dir = pluginDir("de");
		writeSkill(join(dir, "skills", "kept"), "kept");
		mkdirSync(join(dir, ".claude-plugin"), { recursive: true });
		writeFileSync(join(dir, ".claude-plugin", "plugin.json"), JSON.stringify({ defaultEnabled: false }));
		registerPlugins([{ id: "de@m", installPath: dir }]);
		expect(names(load({ plugins: true }).skills)).toEqual(["kept"]);
	});

	it("orders plugins by registry key and terminates on a skills/ symlink to its own parent", () => {
		const b = pluginDir("b");
		const a = pluginDir("a");
		writeSkill(join(b, "skills", "from-b"), "from-b");
		writeSkill(join(a, "skills", "from-a"), "from-a");
		symlinkSync(a, join(a, "skills", "up"));
		registerPlugins([
			{ id: "b@m", installPath: b },
			{ id: "a@m", installPath: a },
		]);
		expect(names(load({ plugins: true }).skills)).toEqual(["from-a", "from-b"]);
	});

	it("discovery returns candidates in a fixed order", () => {
		const dir = pluginDir("o");
		writeSkill(join(dir, "skills", "pskill"), "pskill");
		registerPlugins([{ id: "o@m", installPath: dir }]);
		userSkill("uskill");
		const { candidates } = discoverClaudeSkillFiles({ claudeDir, user: true, plugins: true });
		expect(candidates.map((c) => c.origin)).toEqual(["user", "plugin"]);
	});
});

describe("collisions and names", () => {
	it("a native skill beats a Claude user skill, silently deduped when it is the same file, one aggregated line otherwise", () => {
		const native = join(root, "native");
		writeSkill(join(native, "deploy"), "deploy");
		writeSkill(join(native, "cs-101"), "cs-101");
		userSkill("deploy");
		userSkill("docx");
		// the cs-101 pair: the same file reached through a symlink
		mkdirSync(join(claudeDir, "skills"), { recursive: true });
		symlinkSync(join(native, "cs-101"), join(claudeDir, "skills", "cs-101"));
		const { skills, diagnostics } = load({ user: true }, [native]);
		expect(names(skills).sort()).toEqual(["cs-101", "deploy", "docx"]);
		expect(skills.find((s) => s.name === "deploy")?.claude).toBeUndefined();
		const lines = diagnostics.map((d) => d.message);
		expect(lines).toEqual([
			"Claude skills: 1 skipped because a native skill has the same name: deploy. Native wins.",
		]);
	});

	it("a Claude user skill beats a plugin skill, which is renamed with a description prefix", () => {
		const dir = pluginDir("pl");
		writeSkill(join(dir, "skills", "tdd"), "tdd");
		userSkill("tdd");
		registerPlugins([{ id: "pl@m", installPath: dir }]);
		const { skills, diagnostics } = load();
		expect(names(skills)).toEqual(["tdd", "pl-tdd"]);
		const renamed = skills[1];
		expect(renamed.description).toBe("[pl:tdd] The tdd skill.");
		expect(renamed.claude?.originalName).toBe("tdd");
		expect(diagnostics.map((d) => d.message)).toEqual(["Claude skills: 1 plugin skill renamed to pl-<name>: tdd."]);
	});

	it("renames the second of two plugins' same-named skills, and reports a rename that also collides", () => {
		const first = pluginDir("first");
		const second = pluginDir("second");
		writeSkill(join(first, "skills", "x"), "x");
		writeSkill(join(second, "skills", "x"), "x");
		registerPlugins([
			{ id: "first@m", installPath: first },
			{ id: "second@m", installPath: second },
		]);
		expect(names(load({ plugins: true }).skills)).toEqual(["x", "second-x"]);

		// now `second-x` is taken by a Claude user skill: the rename collides and the loser is reported
		userSkill("second-x");
		const result = load();
		expect(names(result.skills)).toEqual(["second-x", "x"]);
		expect(result.diagnostics.map((d) => d.message)).toEqual([
			"Claude skills: 1 skipped because another Claude skill has the same name: x.",
		]);
	});

	it("excludes by final name, plain name and plugin:name; an excluded plugin skill does not rename a later one", () => {
		const dir = pluginDir("ex");
		writeSkill(join(dir, "skills", "docx"), "docx");
		writeSkill(join(dir, "skills", "tdd"), "tdd");
		writeSkill(join(dir, "skills", "keep"), "keep");
		registerPlugins([{ id: "ex@m", installPath: dir }]);
		userSkill("docx");
		expect(names(load({ user: true, plugins: true, exclude: ["tdd"] }).skills)).toEqual(["docx", "ex-docx", "keep"]);
		expect(names(load({ user: true, plugins: true, exclude: ["ex:tdd", "ex-docx"] }).skills)).toEqual([
			"docx",
			"keep",
		]);
		expect(names(load({ user: true, plugins: true, exclude: ["docx"] }).skills)).toEqual(["keep", "tdd"]);

		// excluded skill is dropped before the collision check: the later plugin's skill keeps its plain name
		const other = pluginDir("other");
		writeSkill(join(other, "skills", "tdd"), "tdd");
		registerPlugins([
			{ id: "ex@m", installPath: dir },
			{ id: "other@m", installPath: other },
		]);
		const kept = load({ plugins: true, exclude: ["ex:tdd"] }).skills.map((s) => `${s.claude?.plugin}:${s.name}`);
		expect(kept).toContain("other:tdd");
	});

	it("loads nothing when both sources are off or the option is absent", () => {
		userSkill("a");
		expect(load({ user: false, plugins: false }).skills).toEqual([]);
		expect(loadSkills({ cwd, agentDir, skillPaths: [], includeDefaults: false }).skills).toEqual([]);
	});
});

describe("settings", () => {
	it("defaults to off and the project can only tighten", () => {
		expect(readClaudeSkillsSettings(undefined, undefined)).toEqual(CLAUDE_SKILLS_DEFAULTS);
		const on = { user: true, plugins: true, exclude: ["a"] };
		expect(readClaudeSkillsSettings(on, { ...on, user: false })).toMatchObject({ user: false, plugins: true });
		expect(readClaudeSkillsSettings({ user: false }, { user: true })).toMatchObject({ user: false });
		expect(
			readClaudeSkillsSettings({ user: true, exclude: ["a"] }, { user: true, exclude: ["b", "a"] }).exclude,
		).toEqual(["a", "b"]);
		// an untrusted project's settings are {}: the merged block is the user's own
		expect(readClaudeSkillsSettings(on, on)).toEqual(on);
	});

	it("SettingsManager exposes the merged result", () => {
		const manager = SettingsManager.inMemory({ claudeSkills: { user: true, exclude: ["x"] } });
		expect(manager.getClaudeSkills()).toEqual({ user: true, plugins: false, exclude: ["x"] });
		expect(SettingsManager.inMemory().getClaudeSkills()).toEqual(CLAUDE_SKILLS_DEFAULTS);
	});

	async function loaderSkills(options: { noSkills?: boolean; skill?: string }): Promise<string[]> {
		vi.stubEnv("CLAUDE_CONFIG_DIR", claudeDir);
		vi.stubEnv("HOME", join(root, "home"));
		const loader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager: SettingsManager.inMemory({ claudeSkills: { user: true } }),
			noSkills: options.noSkills,
			additionalSkillPaths: options.skill ? [options.skill] : [],
		});
		await loader.reload();
		return names(loader.getSkills().skills);
	}

	it("the resource loader reads Claude skills, and --no-skills (also with --skill) turns them off", async () => {
		userSkill("claude-one");
		const explicit = writeSkill(join(root, "explicit"), "explicit");
		expect(await loaderSkills({})).toEqual(["claude-one"]);
		expect(await loaderSkills({ noSkills: true })).toEqual([]);
		expect(await loaderSkills({ noSkills: true, skill: explicit })).toEqual(["explicit"]);
		expect(await loaderSkills({ skill: explicit })).toEqual(["explicit", "claude-one"]);
	});
});

describe("frontmatter", () => {
	it("reads user-invocable, argument-hint and when_to_use (capped at 1,536)", () => {
		userSkill("plain", 'user-invocable: false\nargument-hint: "[file]"\nwhen_to_use: Use for plain things.\n');
		const { skills } = load({ user: true });
		expect(skills[0].userInvocable).toBe(false);
		expect(skills[0].argumentHint).toBe("[file]");
		expect(skills[0].description).toBe("The plain skill. Use for plain things.");
		expect(skillCommandDescription(skills[0])).toBe("[file] - The plain skill. Use for plain things.");

		userSkill("long", `when_to_use: ${"w".repeat(2000)}\n`);
		const long = load({ user: true }).skills.find((s) => s.name === "long");
		expect(long?.description).toHaveLength(1536);
		expect(long?.description.endsWith("…")).toBe(true);
		expect(long && load({ user: true }).diagnostics).toEqual([]);
	});

	it("warns once per skill for unsupported fields, silently ignores metadata, license and unknown keys", () => {
		userSkill("fields", "context: fork\nhooks: {}\nmodel: haiku\nmetadata: {a: 1}\nlicense: MIT\nwhatever: 1\n");
		const { diagnostics } = load({ user: true });
		expect(diagnostics.map((d) => d.message)).toEqual([
			'Claude skill "fields": not supported here and ignored: context, hooks, model.',
		]);
		const dir = pluginDir("pf");
		writeSkill(join(dir, "skills", "pskill"), "pskill", "effort: high\n");
		registerPlugins([{ id: "pf@m", installPath: dir }]);
		expect(load({ plugins: true }).diagnostics.map((d) => d.message)).toEqual([
			'Claude skill "pskill" (plugin pf): not supported here and ignored: effort.',
		]);
	});

	it("warns that shell injection is never run", () => {
		expect(hasShellInjection("run !`ls` now")).toBe(true);
		expect(hasShellInjection("```!\nls\n```")).toBe(true);
		expect(hasShellInjection("no injection ! here")).toBe(false);
		userSkill("inj", "", "Today: !`date`");
		expect(load({ user: true }).diagnostics[0].message).toContain("injection is never run");
	});

	it("applies user-invocable to native skills as well", () => {
		const native = join(root, "native");
		writeSkill(join(native, "n"), "n", "user-invocable: false\n");
		const { skills } = load({}, [native]);
		expect(skills[0].userInvocable).toBe(false);
		expect(skills[0].claude).toBeUndefined();
	});

	it("does not touch native skills: no when_to_use merge, no Claude info", () => {
		const native = join(root, "native");
		writeSkill(join(native, "n"), "n", "when_to_use: later\ncontext: fork\n");
		const { skills, diagnostics } = load({}, [native]);
		expect(skills[0].description).toBe("The n skill.");
		expect(diagnostics).toEqual([]);
	});
});

describe("warnings of skills that are left out", () => {
	it("an excluded skill and a hand-linked duplicate of a native skill produce no warning", () => {
		const native = join(root, "native");
		writeSkill(join(native, "cs-101"), "cs-101", "context: fork\n");
		mkdirSync(join(claudeDir, "skills"), { recursive: true });
		symlinkSync(join(native, "cs-101"), join(claudeDir, "skills", "cs-101"));
		userSkill("skipme", "context: fork\nhooks: {}\n", "Run !`ls`");
		userSkill("Bad_Name");
		const result = load({ user: true, exclude: ["skipme", "Bad_Name"] }, [native]);
		// only the native skill's own warning-free load; nothing from the Claude copies
		expect(result.diagnostics).toEqual([]);
	});
});

describe("plugin manifest paths that do not exist", () => {
	it("are skipped silently, also when installPath is behind a symlink", () => {
		const real = pluginDir("real");
		writeSkill(join(real, "skills", "kept"), "kept");
		mkdirSync(join(real, ".claude-plugin"), { recursive: true });
		writeFileSync(join(real, ".claude-plugin", "plugin.json"), JSON.stringify({ skills: ["./missing"] }));
		const link = join(root, "cache", "link");
		symlinkSync(real, link);
		registerPlugins([{ id: "l@m", installPath: link }]);
		const result = load({ plugins: true });
		expect(names(result.skills)).toEqual(["kept"]);
		expect(result.diagnostics).toEqual([]);
	});

	it("a renamed plugin skill is capped at 1,536 characters after the prefix", () => {
		userSkill("big");
		const dir = pluginDir("capp");
		writeSkill(join(dir, "skills", "big"), "big", "", "Body.", "d".repeat(1530));
		registerPlugins([{ id: "capp@m", installPath: dir }]);
		const renamed = load().skills.find((s) => s.name === "capp-big");
		expect(renamed?.description).toHaveLength(1536);
		expect(renamed?.description.startsWith("[capp:big] ")).toBe(true);
	});
});

describe("aggregation", () => {
	it("folds 10 bad-named skills of one source into one warning line", () => {
		for (let i = 0; i < 10; i++) writeSkill(join(claudeDir, "skills", `Bad_${i}`), `Bad_${i}`);
		const { skills, diagnostics } = load({ user: true });
		expect(skills).toHaveLength(10);
		expect(diagnostics).toHaveLength(1);
		expect(diagnostics[0].message).toMatch(/^Claude skills \(user\): \d+ warnings, e\.g\. /);
	});
});

describe("listing and system prompt", () => {
	it("adds a <note> only for skills using ${CLAUDE_SKILL_DIR}", () => {
		userSkill("with-dir", "", "Run ${CLAUDE_SKILL_DIR}/run.sh");
		userSkill("without-dir");
		const { skills } = load({ user: true });
		const listing = formatSkillsForPrompt(skills);
		expect(listing.match(/<note>/g)).toHaveLength(1);
		expect(listing).toContain(
			`<note>In this skill, \${CLAUDE_SKILL_DIR} means ${join(claudeDir, "skills", "with-dir")}.</note>`,
		);
	});

	const promptOptions = (skills: Skill[], selectedTools: string[] = ["read", "bash"]) => ({
		selectedTools,
		contextFiles: [],
		skills,
		cwd: root,
	});

	it("generates the tool-name paragraph from the tool map", () => {
		expect(claudeToolNamesParagraph()).toBe(
			"Claude Code tool names in skills mean: Read = read, Write = write, Edit = edit, Bash = bash, Grep = grep, Glob = find, LS = ls, WebSearch = web_search, WebFetch = web_fetch. These Claude Code tools do not exist here: AskUserQuestion, TaskCreate, TaskUpdate, TaskList, TaskOutput, TaskStop, TodoWrite, BashOutput, KillShell, Skill, NotebookEdit, ExitPlanMode; do the step another way or ask the user in plain text. Task and Agent mean the Agent tool, and SendMessage the SendMessage tool, when they are available; WebSearch and WebFetch only when the web tools are on.",
		);
		for (const name of CLAUDE_ONLY_TOOLS) expect(Object.keys(BUILTIN_TOOL_MAP)).not.toContain(name);
	});

	it("appends the paragraph after the list only with a model-visible Claude skill, following the file read tool", () => {
		userSkill("claude-one");
		userSkill("hidden-one", "disable-model-invocation: true\n");
		const all = load({ user: true }).skills;
		const hidden = all.filter((s) => s.name === "hidden-one");
		const visible = all.filter((s) => s.name === "claude-one");

		const prompt = buildSystemPrompt(promptOptions(visible));
		expect(prompt).toContain(
			"</available_skills>\n\nSome of these skills were written for Claude Code. To use one, read its SKILL.md with the read tool;",
		);
		expect(prompt).toContain(claudeToolNamesParagraph());
		expect(buildSystemPrompt(promptOptions(visible, ["bash"]))).toContain("read its SKILL.md with bash;");
		expect(buildSystemPrompt(promptOptions(visible, ["codemode"]))).toContain(
			"load it with `await loadSkill(name)` in a codemode script;",
		);

		expect(buildSystemPrompt({ ...promptOptions(visible, ["read"]), hiddenTools: ["read"] })).toContain(
			"To use one, load its SKILL.md;",
		);
		expect(buildSystemPrompt(promptOptions(hidden))).not.toContain("written for Claude Code");
		expect(buildSystemPrompt(promptOptions([]))).not.toContain("written for Claude Code");
	});

	it("is byte-identical across builds and unchanged when the switch is off", () => {
		userSkill("claude-one");
		const first = buildSystemPrompt(promptOptions(load({ user: true }).skills));
		const second = buildSystemPrompt(promptOptions(load({ user: true }).skills));
		expect(second).toBe(first);
		const off = buildSystemPrompt(promptOptions(load({ user: false }).skills));
		expect(off).toBe(buildSystemPrompt(promptOptions([])));
		userSkill("claude-one", "", "changed");
		userSkill("claude-two");
		expect(buildSystemPrompt(promptOptions(load({ user: true }).skills))).not.toBe(first);
	});
});

describe("substitution", () => {
	const context = {
		args: '"hello world" second',
		skillDir: "/skills/s",
		sessionId: "sess-1",
		projectDir: "/repo",
		pluginRoot: undefined as string | undefined,
	};
	const sub = (body: string, overrides: Partial<typeof context> = {}) =>
		substituteClaudeSkillBody(body, { ...context, ...overrides });

	it("expands every token", () => {
		const body =
			"A=$ARGUMENTS|0=$0|1=$1|2=$2|b=$ARGUMENTS[1]|d=${CLAUDE_SKILL_DIR}|s=${CLAUDE_SESSION_ID}|p=${CLAUDE_PROJECT_DIR}";
		expect(sub(body).text).toBe(
			'A="hello world" second|0=hello world|1=second|2=|b=second|d=/skills/s|s=sess-1|p=/repo',
		);
		expect(sub(body).usedArguments).toBe(true);
	});

	it("expands ${CLAUDE_PLUGIN_ROOT} for plugin skills and leaves it literal for user skills", () => {
		expect(sub("${CLAUDE_PLUGIN_ROOT}/x", { pluginRoot: "/cache/p" }).text).toBe("/cache/p/x");
		expect(sub("${CLAUDE_PLUGIN_ROOT}/x").text).toBe("${CLAUDE_PLUGIN_ROOT}/x");
	});

	it("splits arguments shell-style", () => {
		expect(splitClaudeArguments(`a "b c" 'd e' f\\ g`)).toEqual(["a", "b c", "d e", "f\\", "g"]);
		expect(splitClaudeArguments('say "unterminated rest of it')).toEqual(["say", "unterminated rest of it"]);
		expect(splitClaudeArguments('"a \\"q\\" b" ""')).toEqual(['a "q" b', ""]);
		expect(splitClaudeArguments("")).toEqual([]);
	});

	it("handles \\$ escapes, and substitutes in a single pass", () => {
		expect(sub("cost \\$1.00", { args: "x" }).text).toBe("cost $1.00");
		expect(sub("$ARGUMENTS", { args: "${CLAUDE_SKILL_DIR} $ARGUMENTS" }).text).toBe("${CLAUDE_SKILL_DIR} $ARGUMENTS");
		expect(sub("\\\\$0", { args: "z" }).text).toBe("\\\\z");
	});

	it("leaves everything else literal and never reads the environment", () => {
		const body = "${CLAUDE_EFFORT} ${CLAUDE_PLUGIN_DATA} ${user_config.KEY} $name !`cmd` ${HOME} $";
		const result = sub(body);
		expect(result.text).toBe(body);
		expect(result.usedArguments).toBe(false);
	});
});
