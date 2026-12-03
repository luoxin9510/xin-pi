// biome-ignore-all lint/suspicious/noTemplateCurlyInString: the tests spell Claude skill variables as plain strings
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fauxAssistantMessage } from "xpi-ai";
import type { SlashCommandInfo } from "../../src/core/extensions/index.ts";
import { loadSkills } from "../../src/core/skills.ts";
import { createTestResourceLoader } from "../utilities.ts";
import { createHarness, getMessageText, type Harness } from "./harness.ts";

describe("AgentSession with Claude skills", () => {
	const harnesses: Harness[] = [];
	const dirs: string[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
		while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
	});

	function fixture() {
		const dir = realpathSync(mkdtempSync(join(tmpdir(), "xpi-claude-session-")));
		dirs.push(dir);
		const claudeDir = join(dir, ".claude");
		const skillDir = (name: string, frontmatter: string, body: string) => {
			mkdirSync(join(claudeDir, "skills", name), { recursive: true });
			writeFileSync(
				join(claudeDir, "skills", name, "SKILL.md"),
				`---\nname: ${name}\ndescription: The ${name} skill.\n${frontmatter}---\n${body}\n`,
			);
		};
		return { dir, claudeDir, skillDir };
	}

	async function start(claudeDir: string, dir: string, extra: Parameters<typeof createHarness>[0] = {}) {
		const skills = loadSkills({
			cwd: dir,
			agentDir: join(dir, "agent"),
			skillPaths: [],
			includeDefaults: false,
			claudeSkills: { setting: { user: true, plugins: false, exclude: [] }, claudeDir },
		});
		const harness = await createHarness(extra);
		harness.session.resourceLoader.getSkills = () => skills;
		harnesses.push(harness);
		return harness;
	}

	async function expandedPrompt(harness: Harness, text: string): Promise<string> {
		let seen = "";
		harness.setResponses([
			(context) => {
				const user = context.messages.findLast((message) => message.role === "user");
				seen = user ? getMessageText(user) : "";
				return fauxAssistantMessage("ok");
			},
		]);
		await harness.session.prompt(text);
		return seen;
	}

	it("substitutes the variables of a Claude skill and does not append arguments that a placeholder used", async () => {
		const { dir, claudeDir, skillDir } = fixture();
		skillDir(
			"echo",
			"",
			"first=$0 second=$ARGUMENTS[1] all=$ARGUMENTS dir=${CLAUDE_SKILL_DIR} sid=${CLAUDE_SESSION_ID}",
		);
		const harness = await start(claudeDir, dir);
		const text = await expandedPrompt(harness, '/skill:echo "hello world" two');
		expect(text).toContain('first=hello world second=two all="hello world" two');
		expect(text).toContain(`dir=${join(claudeDir, "skills", "echo")}`);
		expect(text).toContain(`sid=${harness.session.sessionId}`);
		expect(text).not.toContain('</skill>\n\n"hello world"');
	});

	it("appends the arguments after the block when no placeholder consumed them", async () => {
		const { dir, claudeDir, skillDir } = fixture();
		skillDir("plain", "", "Just a body.");
		const harness = await start(claudeDir, dir);
		const text = await expandedPrompt(harness, "/skill:plain do it");
		expect(text).toMatch(/Just a body\.\n<\/skill>\n\ndo it$/);
	});

	it("uses the session cwd as CLAUDE_PROJECT_DIR outside a git repository", async () => {
		const { dir, claudeDir, skillDir } = fixture();
		skillDir("where", "", "project=${CLAUDE_PROJECT_DIR}");
		const harness = await start(claudeDir, dir);
		// the harness session runs in its own temp directory, which is not in a repository
		expect(await expandedPrompt(harness, "/skill:where")).toMatch(/project=\S*pi-suite-[^\s/]+\n/);
	});

	it("refuses /skill:<name> for user-invocable: false, passes unknown names through, and keeps the skill in getCommands", async () => {
		const { dir, claudeDir, skillDir } = fixture();
		skillDir("model-only", "user-invocable: false\n", "Hidden from users.");
		let commands: SlashCommandInfo[] = [];
		const harness = await start(claudeDir, dir, {
			extensionFactories: [
				(pi) => {
					pi.on("before_agent_start", () => {
						commands = pi.getCommands();
					});
				},
			],
		});
		await harness.session.bindExtensions({});
		harness.setResponses([fauxAssistantMessage("ok")]);
		await harness.session.prompt("hello");
		await expect(harness.session.prompt("/skill:model-only now")).rejects.toThrow(
			'Skill "model-only" cannot be run as a command (user-invocable: false). The model loads it itself.',
		);
		expect(harness.session.messages.filter((message) => message.role === "user")).toHaveLength(1);
		expect(commands.map((command) => command.name)).toContain("skill:model-only");

		expect(await expandedPrompt(harness, "/skill:unknown-thing hi")).toBe("/skill:unknown-thing hi");
	});

	it("leaves the expansion of a native skill unchanged, variables included", async () => {
		const { dir } = fixture();
		const native = join(dir, "native", "nat");
		mkdirSync(native, { recursive: true });
		writeFileSync(
			join(native, "SKILL.md"),
			"---\nname: nat\ndescription: Native.\n---\nraw $ARGUMENTS ${CLAUDE_SKILL_DIR}\n",
		);
		const skills = loadSkills({
			cwd: dir,
			agentDir: join(dir, "agent"),
			skillPaths: [native],
			includeDefaults: false,
		});
		const harness = await createHarness({
			resourceLoader: { ...createTestResourceLoader(), getSkills: () => skills },
		});
		harnesses.push(harness);
		const text = await expandedPrompt(harness, "/skill:nat some args");
		expect(text).toBe(
			`<skill name="nat" location="${join(native, "SKILL.md")}">\nReferences are relative to ${native}.\n\nraw $ARGUMENTS \${CLAUDE_SKILL_DIR}\n</skill>\n\nsome args`,
		);
	});
});
