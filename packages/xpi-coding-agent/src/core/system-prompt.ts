/**
 * System prompt construction and project context loading
 */

import { homedir } from "node:os";
import { relative, resolve, sep } from "node:path";
import { getSystemMessageText } from "xpi-ai";
import { getDocsPath, getExamplesPath, getReadmePath } from "../config.ts";
import { claudeToolNamesParagraph } from "./claude-tool-names.ts";
import { DEFAULT_TOOL_NAMES } from "./settings-manager.ts";
import { formatSkillsForPrompt, type Skill } from "./skills.ts";

export interface BuildSystemPromptOptions {
	/** Custom system prompt (replaces the default prefix). */
	customPrompt?: string;
	/** Exact full prompt replacement set by a before_agent_start handler. */
	forceSystemPrompt?: string;
	/** Tools to include in prompt. Default: [read, bash, edit, write]. */
	selectedTools?: string[];
	/**
	 * Selected tools whose declarations requests leave out (`prepareLoadout` hidden declarations).
	 * They are reachable only through another tool, so the tool list and rules leave them out too.
	 */
	hiddenTools?: string[];
	/** Optional one-line tool snippets keyed by tool name. */
	toolSnippets?: Record<string, string>;
	/** Guideline bullets contributed by each tool, keyed by tool name. */
	toolGuidelines?: Record<string, string[]>;
	/** Path schemes extensions registered, in registration order: one line each in the `schemes` section. */
	schemes?: Array<{ name: string; describe: string }>;
	/** Additional guideline bullets appended to the default system prompt rules. */
	promptGuidelines?: string[];
	/** Text appended from user configuration before project context, skills, and cwd. */
	appendSystemPrompt?: string;
	/** Additional XML-wrapped prompt sections keyed by tag name. */
	sections?: Record<string, string>;
	/**
	 * Model the prompt is sent to, rendered as the `model` section. Agent sessions set it from the
	 * request's model, so it follows model switches.
	 */
	model?: SystemPromptModel;
	/** Working directory. */
	cwd: string;
	/** Pre-loaded context files. */
	contextFiles?: Array<{ path: string; content: string }>;
	/** Pre-loaded skills. */
	skills?: Skill[];
	/**
	 * The directory the project's own files live under (the git checkout holding `cwd`). Context files inside it are
	 * shown relative to `cwd`, so a worktree of the same project renders the same text. Default: `cwd`.
	 */
	projectRoot?: string;
	/**
	 * Volatile, caller-specific instructions placed last, as the `instructions` section after `cwd`. It makes the
	 * prompt two cache regions: the shared head (everything before `cwd`) and the tail (`cwd`, skills that live in
	 * the project, and `instructions`). Each region ends in a cache breakpoint hint
	 * ({@link buildSystemPromptCacheBreakpoints}).
	 */
	tail?: string;
}

/** Identity of the model a system prompt is sent to. */
export interface SystemPromptModel {
	id: string;
	name: string;
	provider: string;
}

export type NormalizedBuildSystemPromptOptions = BuildSystemPromptOptions & {
	selectedTools: string[];
	hiddenTools: string[];
	toolSnippets: Record<string, string>;
	toolGuidelines: Record<string, string[]>;
	schemes: Array<{ name: string; describe: string }>;
	promptGuidelines: string[];
	appendSystemPrompt: string;
	sections: Record<string, string>;
	contextFiles: Array<{ path: string; content: string }>;
	skills: Skill[];
};

/**
 * Ordered system prompt sections, keyed by name. `preamble` is untagged text; every other
 * section is wrapped in a tag of the same name so the model can match later updates to it.
 * These become `SystemMessage.sections` in the transcript.
 */
export type SystemPromptSections = Record<string, string>;

const SYSTEM_PROMPT_SECTION_NAME = /^[a-z][a-z0-9_-]*$/;
/** Normalize prompt input into the mutable, collection-complete shape exposed to extensions. */
export function normalizeBuildSystemPromptOptions(input: BuildSystemPromptOptions): NormalizedBuildSystemPromptOptions {
	return {
		customPrompt: input.customPrompt,
		forceSystemPrompt: input.forceSystemPrompt,
		selectedTools: [...(input.selectedTools ?? DEFAULT_TOOL_NAMES)],
		hiddenTools: [...(input.hiddenTools ?? [])],
		toolSnippets: { ...(input.toolSnippets ?? {}) },
		toolGuidelines: Object.fromEntries(
			Object.entries(input.toolGuidelines ?? {}).map(([name, guidelines]) => [name, [...guidelines]]),
		),
		schemes: (input.schemes ?? []).map((scheme) => ({ ...scheme })),
		promptGuidelines: [...(input.promptGuidelines ?? [])],
		appendSystemPrompt: input.appendSystemPrompt ?? "",
		sections: { ...(input.sections ?? {}) },
		model: input.model ? { ...input.model } : undefined,
		cwd: input.cwd,
		contextFiles: (input.contextFiles ?? []).map((file) => ({ ...file })),
		skills: (input.skills ?? []).map((skill) => ({ ...skill })),
		projectRoot: input.projectRoot,
		tail: input.tail,
	};
}

/** The prompt section that holds {@link BuildSystemPromptOptions.tail}. */
export const SYSTEM_PROMPT_TAIL_SECTION = "instructions";

function isWithin(dir: string, path: string): boolean {
	return path === dir || path.startsWith(dir.endsWith(sep) ? dir : dir + sep);
}

/**
 * How a context file's path appears in the prompt. A file inside the project is relative to the working directory,
 * so a worktree of the same project renders the same text; a file under the home directory (such as the global
 * `~/.pi/agent/AGENTS.md`) is `~/...`; anything else stays absolute.
 */
export function displayContextPath(
	path: string,
	cwd: string,
	projectRoot: string = cwd,
	home: string = homedir(),
): string {
	const file = resolve(path);
	const posix = (p: string): string => p.split(sep).join("/");
	if (isWithin(resolve(projectRoot), file)) return posix(relative(resolve(cwd), file));
	const homeDir = resolve(home);
	if (isWithin(homeDir, file) && file !== homeDir) return `~/${posix(relative(homeDir, file))}`;
	return posix(file);
}

function renderProjectContext(
	contextFiles: Array<{ path: string; content: string }>,
	cwd: string,
	projectRoot: string | undefined,
): string {
	return [
		"Project-specific instructions and guidelines:",
		...contextFiles.map(
			({ path, content }) =>
				`<project_instructions path="${displayContextPath(path, cwd, projectRoot)}">\n${content}\n</project_instructions>`,
		),
	].join("\n\n");
}

function renderSchemes(schemes: Array<{ name: string; describe: string }>): string {
	return [
		"These paths work in the read, write, edit, ls, grep and find tools. Bash does not understand them.",
		...schemes.map(({ name, describe }) => `${name}:// \u2014 ${describe}`),
	].join("\n");
}

function buildRules(
	selectedTools: string[],
	toolGuidelines: Record<string, string[]>,
	promptGuidelines: string[],
): string {
	const rules: string[] = [];
	const seen = new Set<string>();
	const addRule = (rule: string): void => {
		const normalized = rule.trim();
		if (!normalized || seen.has(normalized)) return;
		seen.add(normalized);
		rules.push(normalized);
	};

	const hasBash = selectedTools.includes("bash");
	const hasPowerShell = selectedTools.includes("powershell");
	const hasGrep = selectedTools.includes("grep");
	const hasFind = selectedTools.includes("find");
	const hasLs = selectedTools.includes("ls");

	if ((hasBash || hasPowerShell) && !hasGrep && !hasFind && !hasLs) {
		if (hasBash && hasPowerShell) {
			addRule("Use bash or PowerShell for file operations like listing, searching, and finding files");
		} else if (hasPowerShell) {
			addRule("Use PowerShell for file operations like listing, searching, and finding files");
		} else {
			addRule("Use bash for file operations like ls, rg, find");
		}
	}

	for (const name of selectedTools) {
		for (const rule of toolGuidelines[name] ?? []) addRule(rule);
	}
	for (const rule of promptGuidelines) addRule(rule);
	addRule("Be concise in your responses");
	addRule("Show file paths clearly when working with files");
	return rules.map((rule) => `- ${rule}`).join("\n");
}

function renderModel({ id, name, provider }: SystemPromptModel): string {
	const details = name === id ? `provider: ${provider}` : `id: ${id}, provider: ${provider}`;
	return `You are powered by the model ${name} (${details}).`;
}

/** Build the ordered, independently replaceable sections of the structured system prompt. */
export function buildSystemPromptSections(input: BuildSystemPromptOptions): SystemPromptSections {
	const options = normalizeBuildSystemPromptOptions(input);
	const {
		customPrompt,
		selectedTools,
		hiddenTools,
		toolSnippets,
		toolGuidelines,
		schemes,
		promptGuidelines,
		appendSystemPrompt,
		sections: customSections,
		model,
		cwd,
		contextFiles,
		skills,
		projectRoot,
		tail,
	} = options;

	for (const name of Object.keys(customSections)) {
		const reserved = name === "preamble" || (tail !== undefined && name === SYSTEM_PROMPT_TAIL_SECTION);
		if (!SYSTEM_PROMPT_SECTION_NAME.test(name) || reserved) {
			throw new Error(`Invalid system prompt section name: ${name}`);
		}
	}

	const declaredTools = selectedTools.filter((name) => !hiddenTools.includes(name));
	const promptSections: Record<string, string> = {};
	if (customPrompt) {
		promptSections.preamble = customPrompt;
	} else {
		promptSections.preamble =
			"You are a coding assistant running inside pi, a coding agent harness. Help users inspect files, run commands, and modify code.";
		const visibleTools = declaredTools.filter((name) => !!toolSnippets[name]);
		const tools =
			visibleTools.length > 0 ? visibleTools.map((name) => `- ${name}: ${toolSnippets[name]}`).join("\n") : "(none)";
		promptSections.tools = `${tools}\n\nAdditional tools may be available.`;
		promptSections.rules = buildRules(declaredTools, toolGuidelines, promptGuidelines);
		promptSections.docs = `Pi documentation (read only when the user asks about the harness itself, its SDK, extensions, themes, skills, or TUI):
- Main documentation: ${getReadmePath()}
- Additional docs: ${getDocsPath()}
- Examples: ${getExamplesPath()} (extensions, custom tools, SDK)
- When reading pi docs or examples, resolve docs/... under Additional docs and examples/... under Examples, not the current working directory
- When asked about: extensions (docs/extensions.md, examples/extensions/), themes (docs/themes.md), skills (docs/skills.md), prompt templates (docs/prompt-templates.md), TUI components (docs/tui.md), keybindings (docs/keybindings.md), SDK integrations (docs/sdk.md), custom providers (docs/custom-provider.md), adding models (docs/models.md), packages (docs/packages.md), environment variables (docs/environment-variables.md), MCP servers (docs/mcp.md), codemode scripts and non-LLM models such as classifiers and image models (docs/codemode.md)
- Before implementing harness changes, read the relevant docs and examples in full, following related cross-references.`;
	}

	// Listed even with a custom prompt: the model cannot guess these paths.
	if (schemes.length > 0) promptSections.schemes = renderSchemes(schemes);
	if (appendSystemPrompt) promptSections.addendum = appendSystemPrompt;
	if (contextFiles.length > 0) promptSections.project_context = renderProjectContext(contextFiles, cwd, projectRoot);
	// A hidden reader is still reachable through another tool, so skills stay but the hint names no tool.
	const readers = ["read", "bash"] as const;
	const skillFileReadTool =
		readers.find((tool) => declaredTools.includes(tool)) ??
		(selectedTools.includes("codemode")
			? "codemode"
			: readers.some((tool) => selectedTools.includes(tool))
				? "indirect"
				: undefined);
	let skillsPrompt =
		skillFileReadTool && skills.length > 0 ? formatSkillsForPrompt(skills, skillFileReadTool).trim() : "";
	// One static paragraph after the list, only when the model can see a skill written for Claude Code.
	if (skillsPrompt && skillFileReadTool && skills.some((skill) => skill.claude && !skill.disableModelInvocation)) {
		skillsPrompt += `\n\n${claudeSkillsParagraph(skillFileReadTool)}`;
	}
	const cwdText = cwd.replace(/\\/g, "/");
	// Some models (Qwen4) reason far less on agent turns when the prompt does not name them.
	const modelText = model ? renderModel(model) : undefined;
	if (tail === undefined) {
		if (skillsPrompt) promptSections.skills = skillsPrompt;
		if (modelText) promptSections.model = modelText;
		promptSections.cwd = cwdText;
		for (const [name, content] of Object.entries(customSections)) {
			if (content) promptSections[name] = content;
		}
	} else {
		// The shared head ends before `cwd`. Skills are listed with absolute paths, so a skill that lives in the
		// project would make the head differ between the main checkout and a worktree: the list then follows `cwd`.
		const root = resolve(projectRoot ?? cwd);
		const projectSkills = skills.some((skill) => !skill.disableModelInvocation && isWithin(root, skill.filePath));
		if (skillsPrompt && !projectSkills) promptSections.skills = skillsPrompt;
		for (const [name, content] of Object.entries(customSections)) {
			if (content) promptSections[name] = content;
		}
		// The model is the same for every session that shares this head's cache, so it stays in the head.
		if (modelText) promptSections.model = modelText;
		promptSections.cwd = cwdText;
		if (skillsPrompt && projectSkills) promptSections.skills = skillsPrompt;
		if (tail) promptSections[SYSTEM_PROMPT_TAIL_SECTION] = tail;
	}

	const sections: SystemPromptSections = { preamble: promptSections.preamble };
	for (const [name, content] of Object.entries(promptSections)) {
		if (name !== "preamble") sections[name] = `<${name}>\n${content}\n</${name}>`;
	}
	return sections;
}

const CLAUDE_SKILL_LOAD_HINTS = {
	read: "read its SKILL.md with the read tool",
	bash: "read its SKILL.md with bash",
	codemode: "load it with `await loadSkill(name)` in a codemode script",
	indirect: "load its SKILL.md",
} as const;

/** The paragraph that tells the model what a skill written for Claude Code means here. */
function claudeSkillsParagraph(fileReadTool: keyof typeof CLAUDE_SKILL_LOAD_HINTS): string {
	return `Some of these skills were written for Claude Code. To use one, ${CLAUDE_SKILL_LOAD_HINTS[fileReadTool]}; a user can also run /skill:<name>. Where a skill says to call the Skill tool, load that skill the same way instead. ${claudeToolNamesParagraph()}`;
}

/**
 * Cache breakpoint hints (`SystemMessage.cacheBreakpoints`) for the leading system message built from `input`: the
 * end of the shared head (the section before `cwd`) and the end of the tail. Undefined without a tail: the prompt is
 * one region, as before.
 */
export function buildSystemPromptCacheBreakpoints(input: BuildSystemPromptOptions): string[] | undefined {
	if (input.tail === undefined) return undefined;
	const names = Object.keys(buildSystemPromptSections(input));
	return [names[names.indexOf("cwd") - 1], names[names.length - 1]];
}

/**
 * The complete prompt state for `input`. A forced prompt is opaque and lives in `content`
 * with no sections; otherwise `content` is empty and the structured sections carry the prompt.
 */
export function buildSystemPromptState(input: BuildSystemPromptOptions): {
	content: string;
	sections?: SystemPromptSections;
} {
	if (input.forceSystemPrompt !== undefined) return { content: input.forceSystemPrompt };
	return { content: "", sections: buildSystemPromptSections(input) };
}

/** Build the system prompt text, rendered exactly as the transcript's system message replays it. */
export function buildSystemPrompt(input: BuildSystemPromptOptions): string {
	return getSystemMessageText({ role: "system", ...buildSystemPromptState(input), timestamp: 0 });
}

/**
 * Diff the sections the model currently has (replayed from the transcript, so never null)
 * against the desired ones. Returns a `SystemMessage.sections` patch, or undefined when
 * nothing changed.
 */
export function diffSystemPromptSections(
	previous: Record<string, string | null>,
	current: SystemPromptSections,
): Record<string, string | null> | undefined {
	const patch: Record<string, string | null> = {};
	for (const [name, text] of Object.entries(current)) {
		if (previous[name] !== text) patch[name] = text;
	}
	for (const name of Object.keys(previous)) {
		if (current[name] === undefined) patch[name] = null;
	}
	return Object.keys(patch).length > 0 ? patch : undefined;
}
