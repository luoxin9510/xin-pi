import { existsSync, readdirSync, readFileSync, statSync } from "fs";
import ignore from "ignore";
import { basename, dirname, join, relative, resolve, sep } from "path";
import { CONFIG_DIR_NAME, getAgentDir } from "../config.ts";
import { parseFrontmatter } from "../utils/frontmatter.ts";
import { isPathWithin, resolvePath } from "../utils/paths.ts";
import {
	CLAUDE_UNSUPPORTED_FIELDS,
	type ClaudeSkillCandidate,
	type ClaudeSkillsSetting,
	discoverClaudeSkillFiles,
	hasShellInjection,
} from "./claude-skills.ts";
import { mapClaudeToolName } from "./claude-tool-names.ts";
import type { ResourceDiagnostic } from "./diagnostics.ts";
import { createToolNameMatcher } from "./mcp-servers.ts";
import { createSyntheticSourceInfo, getResourcePathKey, type SourceInfo } from "./source-info.ts";

/** Max name length per spec */
const MAX_NAME_LENGTH = 64;

/** Max description length per spec */
const MAX_DESCRIPTION_LENGTH = 1024;

/** Max length of `description` plus `when_to_use` of a Claude skill (Claude Code's cap). */
const MAX_CLAUDE_DESCRIPTION_LENGTH = 1536;

const IGNORE_FILE_NAMES = [".gitignore", ".ignore", ".fdignore"];

type IgnoreMatcher = ReturnType<typeof ignore>;

function toPosixPath(p: string): string {
	return p.split(sep).join("/");
}

function prefixIgnorePattern(line: string, prefix: string): string | null {
	const trimmed = line.trim();
	if (!trimmed) return null;
	if (trimmed.startsWith("#") && !trimmed.startsWith("\\#")) return null;

	let pattern = line;
	let negated = false;

	if (pattern.startsWith("!")) {
		negated = true;
		pattern = pattern.slice(1);
	} else if (pattern.startsWith("\\!")) {
		pattern = pattern.slice(1);
	}

	if (pattern.startsWith("/")) {
		pattern = pattern.slice(1);
	}

	const prefixed = prefix ? `${prefix}${pattern}` : pattern;
	return negated ? `!${prefixed}` : prefixed;
}

function addIgnoreRules(ig: IgnoreMatcher, dir: string, rootDir: string): void {
	const relativeDir = relative(rootDir, dir);
	const prefix = relativeDir ? `${toPosixPath(relativeDir)}/` : "";

	for (const filename of IGNORE_FILE_NAMES) {
		const ignorePath = join(dir, filename);
		if (!existsSync(ignorePath)) continue;
		try {
			const content = readFileSync(ignorePath, "utf-8");
			const patterns = content
				.split(/\r?\n/)
				.map((line) => prefixIgnorePattern(line, prefix))
				.filter((line): line is string => Boolean(line));
			if (patterns.length > 0) {
				ig.add(patterns);
			}
		} catch {}
	}
}

export interface SkillFrontmatter {
	name?: string;
	description?: string;
	"disable-model-invocation"?: boolean;
	/** Tools the skill uses (Claude Code spelling): a string split on whitespace and commas, or a list. */
	"allowed-tools"?: string | string[];
	/** Claude Code: `false` hides the skill from the user's command list. */
	"user-invocable"?: boolean;
	/** Claude Code: appended to the description for the listing. */
	when_to_use?: string;
	/** Claude Code: shown after `/skill:<name>` in the command list. */
	"argument-hint"?: string;
	[key: string]: unknown;
}

export interface Skill {
	name: string;
	description: string;
	filePath: string;
	baseDir: string;
	sourceInfo: SourceInfo;
	disableModelInvocation: boolean;
	/** Entries of the `allowed-tools` field (trimmed, unique); empty without the field. */
	allowedTools: string[];
	/** `false` when `user-invocable: false`: the skill is not offered to the user as a command (absent means true). */
	userInvocable?: boolean;
	/** From `argument-hint`. */
	argumentHint?: string;
	/** Set only for skills read from Claude Code's directories. */
	claude?: ClaudeSkillInfo;
}

export interface ClaudeSkillInfo {
	origin: "user" | "plugin";
	plugin?: string;
	/** The plugin's `installPath`. */
	pluginRoot?: string;
	/** The name before a collision rename. */
	originalName?: string;
	/** The body contains `${CLAUDE_SKILL_DIR}`. */
	usesSkillDir: boolean;
}

export interface LoadSkillsResult {
	skills: Skill[];
	diagnostics: ResourceDiagnostic[];
}

/**
 * Validate skill name per Agent Skills spec.
 * Returns array of validation error messages (empty if valid).
 */
function validateName(name: string): string[] {
	const errors: string[] = [];

	if (name.length > MAX_NAME_LENGTH) {
		errors.push(`name exceeds ${MAX_NAME_LENGTH} characters (${name.length})`);
	}

	if (!/^[a-z0-9-]+$/.test(name)) {
		errors.push(`name contains invalid characters (must be lowercase a-z, 0-9, hyphens only)`);
	}

	if (name.startsWith("-") || name.endsWith("-")) {
		errors.push(`name must not start or end with a hyphen`);
	}

	if (name.includes("--")) {
		errors.push(`name must not contain consecutive hyphens`);
	}

	return errors;
}

/**
 * Validate description per Agent Skills spec.
 */
function validateDescription(description: unknown): string[] {
	const errors: string[] = [];

	if (typeof description !== "string" || description.trim() === "") {
		errors.push("description is required");
	} else if (description.length > MAX_DESCRIPTION_LENGTH) {
		errors.push(`description exceeds ${MAX_DESCRIPTION_LENGTH} characters (${description.length})`);
	}

	return errors;
}

/** Cap the listing text of a Claude skill at 1,536 characters with `…`. */
function capClaudeDescription(text: string): string {
	const trimmed = text.trim();
	return trimmed.length > MAX_CLAUDE_DESCRIPTION_LENGTH
		? `${trimmed.slice(0, MAX_CLAUDE_DESCRIPTION_LENGTH - 1)}…`
		: trimmed;
}

/** Description check for Claude skills: required, no 1,024 limit (the combined text is capped instead). */
function validateClaudeDescription(description: unknown): string[] {
	return typeof description !== "string" || description.trim() === "" ? ["description is required"] : [];
}

export interface LoadSkillsFromDirOptions {
	/** Directory to scan for skills */
	dir: string;
	/** Source identifier for these skills */
	source: string;
}

function createSkillSourceInfo(filePath: string, baseDir: string, source: string): SourceInfo {
	switch (source) {
		case "user":
			return createSyntheticSourceInfo(filePath, {
				source: "local",
				scope: "user",
				baseDir,
			});
		case "project":
			return createSyntheticSourceInfo(filePath, {
				source: "local",
				scope: "project",
				baseDir,
			});
		case "path":
			return createSyntheticSourceInfo(filePath, {
				source: "local",
				baseDir,
			});
		case "claude-user":
		case "claude-plugin":
			return createSyntheticSourceInfo(filePath, { source, scope: "user", baseDir });
		default:
			return createSyntheticSourceInfo(filePath, { source, baseDir });
	}
}

/**
 * Load skills from a directory.
 *
 * Discovery rules:
 * - if a directory contains SKILL.md, treat it as a skill root and do not recurse further
 * - otherwise, load direct .md children in the root
 * - recurse into subdirectories to find SKILL.md
 */
export function loadSkillsFromDir(options: LoadSkillsFromDirOptions): LoadSkillsResult {
	const { dir, source } = options;
	return loadSkillsFromDirInternal(dir, source, true);
}

function loadSkillsFromDirInternal(
	dir: string,
	source: string,
	includeRootFiles: boolean,
	ignoreMatcher?: IgnoreMatcher,
	rootDir?: string,
): LoadSkillsResult {
	const skills: Skill[] = [];
	const diagnostics: ResourceDiagnostic[] = [];

	if (!existsSync(dir)) {
		return { skills, diagnostics };
	}

	const root = rootDir ?? dir;
	const ig = ignoreMatcher ?? ignore();
	addIgnoreRules(ig, dir, root);

	try {
		const entries = readdirSync(dir, { withFileTypes: true });

		for (const entry of entries) {
			if (entry.name !== "SKILL.md") {
				continue;
			}

			const fullPath = join(dir, entry.name);

			let isFile = entry.isFile();
			if (entry.isSymbolicLink()) {
				try {
					isFile = statSync(fullPath).isFile();
				} catch {
					continue;
				}
			}

			const relPath = toPosixPath(relative(root, fullPath));
			if (!isFile || ig.ignores(relPath)) {
				continue;
			}

			const result = loadSkillFromFile(fullPath, source);
			if (result.skill) {
				skills.push(result.skill);
			}
			diagnostics.push(...result.diagnostics);
			return { skills, diagnostics };
		}

		for (const entry of entries) {
			if (entry.name.startsWith(".")) {
				continue;
			}

			// Skip node_modules to avoid scanning dependencies
			if (entry.name === "node_modules") {
				continue;
			}

			const fullPath = join(dir, entry.name);

			// For symlinks, check if they point to a directory and follow them
			let isDirectory = entry.isDirectory();
			let isFile = entry.isFile();
			if (entry.isSymbolicLink()) {
				try {
					const stats = statSync(fullPath);
					isDirectory = stats.isDirectory();
					isFile = stats.isFile();
				} catch {
					// Broken symlink, skip it
					continue;
				}
			}

			const relPath = toPosixPath(relative(root, fullPath));
			const ignorePath = isDirectory ? `${relPath}/` : relPath;
			if (ig.ignores(ignorePath)) {
				continue;
			}

			if (isDirectory) {
				const subResult = loadSkillsFromDirInternal(fullPath, source, false, ig, root);
				skills.push(...subResult.skills);
				diagnostics.push(...subResult.diagnostics);
				continue;
			}

			if (!isFile || !includeRootFiles || !entry.name.endsWith(".md")) {
				continue;
			}

			const result = loadSkillFromFile(fullPath, source);
			if (result.skill) {
				skills.push(result.skill);
			}
			diagnostics.push(...result.diagnostics);
		}
	} catch {}

	return { skills, diagnostics };
}

/** Split on whitespace and commas that are outside parentheses, so `Bash(git commit:*)` stays one entry. */
function splitAllowedTools(text: string): string[] {
	const entries: string[] = [];
	let current = "";
	let depth = 0;
	for (const char of text) {
		if (char === "(") depth++;
		else if (char === ")" && depth > 0) depth--;
		if (depth === 0 && (char === "," || /\s/.test(char))) {
			entries.push(current);
			current = "";
		} else {
			current += char;
		}
	}
	entries.push(current);
	return entries;
}

function parseAllowedTools(value: unknown, filePath: string, diagnostics: ResourceDiagnostic[]): string[] {
	if (value === undefined || value === null) return [];
	let raw: string[];
	if (typeof value === "string") {
		raw = splitAllowedTools(value);
	} else if (Array.isArray(value)) {
		raw = [];
		for (const entry of value) {
			if (typeof entry === "string") raw.push(entry);
			else
				diagnostics.push({
					type: "warning",
					message: `allowed-tools entry is not a string: ${JSON.stringify(entry)}`,
					path: filePath,
				});
		}
	} else {
		diagnostics.push({
			type: "warning",
			message: "allowed-tools must be a string or a list of strings",
			path: filePath,
		});
		return [];
	}
	return [...new Set(raw.map((entry) => entry.trim()).filter((entry) => entry !== ""))].map(copyString);
}

export interface SkillToolsContext {
	/** The user's `subagent.toolMap` setting. */
	toolMap?: Record<string, string>;
	/** Names of the tools registered in this session. */
	registered: readonly string[];
	/** Names of the tool namespaces (`mcp__tickets`); a tool belongs to the namespace named by its `<namespace>__` prefix. */
	namespaces: readonly string[];
}

export interface SkillTools {
	tools: string[];
	namespaces: string[];
	missing: string[];
}

/**
 * Which tools a skill's `allowed-tools` entries stand for in this session. A qualifier (`Bash(git:*)`) is dropped;
 * names map through Claude's names (and `toolMap`); an entry may be a namespace or a pattern with `*`. Entries that
 * match nothing registered are `missing`.
 */
export function resolveSkillTools(allowedTools: string[], context: SkillToolsContext): SkillTools {
	const tools: string[] = [];
	const namespaces: string[] = [];
	const missing: string[] = [];
	const addTool = (name: string) => {
		if (!tools.includes(name)) tools.push(name);
	};
	const addNamespace = (name: string) => {
		if (!namespaces.includes(name)) namespaces.push(name);
		for (const tool of context.registered) if (tool.startsWith(`${name}__`)) addTool(tool);
	};
	for (const entry of allowedTools) {
		const name = entry.replace(/\(.*\)$/, "").trim();
		if (name === "") continue;
		const mapped = name.includes("*") ? name : mapClaudeToolName(name, context.toolMap);
		if (mapped === undefined) {
			if (!missing.includes(entry)) missing.push(entry);
		} else if (context.namespaces.includes(mapped)) {
			addNamespace(mapped);
		} else if (mapped.includes("*")) {
			const matches = createToolNameMatcher([mapped]);
			const found = context.registered.filter((tool) => matches(tool));
			for (const tool of found) addTool(tool);
			if (found.length === 0 && !missing.includes(entry)) missing.push(entry);
		} else if (context.registered.includes(mapped)) {
			addTool(mapped);
		} else if (!missing.includes(entry)) {
			missing.push(entry);
		}
	}
	return { tools, namespaces, missing };
}

interface ClaudeLoadInfo {
	origin: "user" | "plugin";
	plugin?: string;
	pluginRoot?: string;
}

function loadSkillFromFile(
	filePath: string,
	source: string,
	claudeInfo?: ClaudeLoadInfo,
): { skill: Skill | null; diagnostics: ResourceDiagnostic[]; notices: ResourceDiagnostic[] } {
	const diagnostics: ResourceDiagnostic[] = [];
	const notices: ResourceDiagnostic[] = [];
	const isDeclaredSkill = basename(filePath) === "SKILL.md";

	let rawContent: string;
	try {
		rawContent = readFileSync(filePath, "utf-8");
	} catch (error) {
		const message = error instanceof Error ? error.message : "failed to read skill file";
		diagnostics.push({ type: "warning", message, path: filePath });
		return { skill: null, diagnostics, notices };
	}

	let frontmatter: SkillFrontmatter;
	let body: string;
	try {
		({ frontmatter, body } = parseFrontmatter<SkillFrontmatter>(rawContent));
	} catch (error) {
		if (isDeclaredSkill) {
			const message = error instanceof Error ? error.message : "failed to parse skill file";
			diagnostics.push({ type: "warning", message, path: filePath });
		}
		return { skill: null, diagnostics, notices };
	}

	const description = frontmatter.description;
	const hasDescription = typeof description === "string" && description.trim() !== "";
	if (!isDeclaredSkill && !hasDescription) {
		return { skill: null, diagnostics, notices };
	}

	const skillDir = dirname(filePath);
	const parentDirName = basename(skillDir);

	// Validate description
	const descErrors = claudeInfo ? validateClaudeDescription(description) : validateDescription(description);
	for (const error of descErrors) {
		diagnostics.push({ type: "warning", message: error, path: filePath });
	}

	// Use name from frontmatter, or fall back to parent directory name
	const frontmatterName = typeof frontmatter.name === "string" ? frontmatter.name : undefined;
	const name = frontmatterName || parentDirName;

	// Validate name
	const nameErrors = validateName(name);
	for (const error of nameErrors) {
		diagnostics.push({ type: "warning", message: error, path: filePath });
	}

	// Still load the skill even with warnings, unless description is missing or empty.
	if (!hasDescription) {
		return { skill: null, diagnostics, notices };
	}

	const allowedTools = parseAllowedTools(frontmatter["allowed-tools"], filePath, diagnostics);
	const argumentHint =
		typeof frontmatter["argument-hint"] === "string" && frontmatter["argument-hint"].trim() !== ""
			? copyString(frontmatter["argument-hint"].trim())
			: undefined;

	const skill: Skill = {
		name: copyString(name),
		description: copyString(description),
		filePath,
		baseDir: skillDir,
		sourceInfo: createSkillSourceInfo(filePath, skillDir, source),
		disableModelInvocation: frontmatter["disable-model-invocation"] === true,
		allowedTools,
		...(frontmatter["user-invocable"] === false ? { userInvocable: false } : {}),
		...(argumentHint ? { argumentHint } : {}),
	};

	if (claudeInfo) {
		const whenToUse = typeof frontmatter.when_to_use === "string" ? frontmatter.when_to_use.trim() : "";
		const combined = whenToUse ? `${description.trim()} ${whenToUse}` : description;
		skill.description = copyString(capClaudeDescription(combined));
		skill.claude = {
			origin: claudeInfo.origin,
			...(claudeInfo.plugin ? { plugin: claudeInfo.plugin } : {}),
			...(claudeInfo.pluginRoot ? { pluginRoot: claudeInfo.pluginRoot } : {}),
			usesSkillDir: body.includes(`\${CLAUDE_SKILL_DIR}`),
		};
		const label = `Claude skill "${name}"${claudeInfo.plugin ? ` (plugin ${claudeInfo.plugin})` : ""}`;
		const unsupported = CLAUDE_UNSUPPORTED_FIELDS.filter((key) => frontmatter[key] !== undefined);
		if (unsupported.length > 0) {
			notices.push({
				type: "warning",
				message: `${label}: not supported here and ignored: ${unsupported.join(", ")}.`,
				path: filePath,
			});
		}
		if (hasShellInjection(body)) {
			notices.push({
				type: "warning",
				message: `${label}: !\`cmd\` injection is never run; the line is shown to the model as written.`,
				path: filePath,
			});
		}
	}

	return { skill, diagnostics, notices };
}

/** The text of a skill's `/skill:` command in command lists: `<argument-hint> - <description>` with a hint. */
export function skillCommandDescription(skill: Skill): string {
	return skill.argumentHint ? `${skill.argumentHint} - ${skill.description}` : skill.description;
}

// V8 keeps long substrings as slices of their parent, so a parsed name or description would keep the
// whole SKILL.md alive for as long as the skill lives (#12649). Slicing a concatenation forces a flat copy.
function copyString(value: string): string {
	return ` ${value}`.slice(1);
}

/**
 * Format skills for inclusion in a system prompt.
 * Uses XML format per Agent Skills standard.
 * See: https://agentskills.io/integrate-skills
 *
 * Skills with disableModelInvocation=true are excluded from the prompt
 * (they can only be invoked explicitly via /skill:name commands).
 *
 * `fileReadTool` names the tool that loads skill files; `indirect` names none, for a reader that
 * is reachable only through another tool; `codemode` points at `loadSkill()` in a codemode script.
 */
export function formatSkillsForPrompt(
	skills: Skill[],
	fileReadTool: "read" | "bash" | "indirect" | "codemode" = "read",
): string {
	const visibleSkills = skills.filter((s) => !s.disableModelInvocation);

	if (visibleSkills.length === 0) {
		return "";
	}

	const lines = [
		"\n\nThe following skills provide specialized instructions for specific tasks.",
		fileReadTool === "read"
			? "Use the read tool to load a skill's file when the task matches its description."
			: fileReadTool === "bash"
				? "Use bash to load a skill's file when the task matches its description."
				: fileReadTool === "codemode"
					? "Load a skill with `await loadSkill(name)` in a codemode script: it returns the skill, its templates and the signatures of the tools it uses. Resolve relative paths against the skill's directory."
					: "Load a skill's file when the task matches its description: in a codemode script, `await tools.read({ path })`.",
		"Resolve relative paths against the skill's directory (parent of SKILL.md). Use absolute paths in tool calls.",
		"",
		"<available_skills>",
	];

	for (const skill of visibleSkills) {
		lines.push("  <skill>");
		lines.push(`    <name>${escapeXml(skill.name)}</name>`);
		lines.push(`    <description>${escapeXml(skill.description)}</description>`);
		lines.push(`    <location>${escapeXml(skill.filePath)}</location>`);
		if (skill.claude?.usesSkillDir) {
			lines.push(`    <note>${escapeXml(`In this skill, \${CLAUDE_SKILL_DIR} means ${skill.baseDir}.`)}</note>`);
		}
		lines.push("  </skill>");
	}

	lines.push("</available_skills>");

	return lines.join("\n");
}

function escapeXml(str: string): string {
	return str
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&apos;");
}

export interface LoadSkillsOptions {
	/** Working directory for project-local skills. */
	cwd: string;
	/** Agent config directory for global skills. */
	agentDir: string;
	/** Explicit skill paths (files or directories) */
	skillPaths: string[];
	/** Include default skills directories. */
	includeDefaults: boolean;
	/** Claude Code skill sources; absent or both sources off reads nothing. */
	claudeSkills?: { setting: ClaudeSkillsSetting; claudeDir: string };
}

/**
 * Load skills from all configured locations.
 * Returns skills and any validation diagnostics.
 */
export function loadSkills(options: LoadSkillsOptions): LoadSkillsResult {
	const { agentDir, skillPaths, includeDefaults } = options;

	// Resolve agentDir - if not provided, use default from config
	const resolvedCwd = resolvePath(options.cwd);
	const resolvedAgentDir = resolvePath(agentDir ?? getAgentDir());

	const skillMap = new Map<string, Skill>();
	const realPathSet = new Set<string>();
	const allDiagnostics: ResourceDiagnostic[] = [];
	const collisionDiagnostics: ResourceDiagnostic[] = [];

	function addSkills(result: LoadSkillsResult) {
		allDiagnostics.push(...result.diagnostics);
		for (const skill of result.skills) {
			// Resolve symlinks to detect duplicate files
			const realPath = getResourcePathKey(skill.filePath);

			// Skip silently if we've already loaded this exact file (via symlink)
			if (realPathSet.has(realPath)) {
				continue;
			}

			const existing = skillMap.get(skill.name);
			if (existing) {
				collisionDiagnostics.push({
					type: "collision",
					message: `name "${skill.name}" collision`,
					path: skill.filePath,
					collision: {
						resourceType: "skill",
						name: skill.name,
						winnerPath: existing.filePath,
						loserPath: skill.filePath,
					},
				});
			} else {
				skillMap.set(skill.name, skill);
				realPathSet.add(realPath);
			}
		}
	}

	if (includeDefaults) {
		addSkills(loadSkillsFromDirInternal(join(resolvedAgentDir, "skills"), "user", true));
		addSkills(loadSkillsFromDirInternal(resolve(resolvedCwd, CONFIG_DIR_NAME, "skills"), "project", true));
	}

	const userSkillsDir = join(resolvedAgentDir, "skills");
	const projectSkillsDir = resolve(resolvedCwd, CONFIG_DIR_NAME, "skills");

	const getSource = (resolvedPath: string): "user" | "project" | "path" => {
		if (!includeDefaults) {
			if (isPathWithin(userSkillsDir, resolvedPath)) return "user";
			if (isPathWithin(projectSkillsDir, resolvedPath)) return "project";
		}
		return "path";
	};

	for (const rawPath of skillPaths) {
		const resolvedPath = resolvePath(rawPath, resolvedCwd, { trim: true });
		if (!existsSync(resolvedPath)) {
			allDiagnostics.push({ type: "warning", message: "skill path does not exist", path: resolvedPath });
			continue;
		}

		try {
			const stats = statSync(resolvedPath);
			const source = getSource(resolvedPath);
			if (stats.isDirectory()) {
				addSkills(loadSkillsFromDirInternal(resolvedPath, source, true));
			} else if (stats.isFile() && resolvedPath.endsWith(".md")) {
				const result = loadSkillFromFile(resolvedPath, source);
				if (result.skill) {
					addSkills({ skills: [result.skill], diagnostics: result.diagnostics });
				} else {
					allDiagnostics.push(...result.diagnostics);
				}
			} else {
				allDiagnostics.push({ type: "warning", message: "skill path is not a markdown file", path: resolvedPath });
			}
		} catch (error) {
			const message = error instanceof Error ? error.message : "failed to read skill path";
			allDiagnostics.push({ type: "warning", message, path: resolvedPath });
		}
	}

	const claudeDiagnostics: ResourceDiagnostic[] = [];
	const claude = options.claudeSkills;
	if (claude && (claude.setting.user || claude.setting.plugins)) {
		claudeDiagnostics.push(...addClaudeSkills(claude.claudeDir, claude.setting));
	}

	return {
		skills: Array.from(skillMap.values()),
		diagnostics: [...allDiagnostics, ...claudeDiagnostics, ...collisionDiagnostics],
	};

	/** Load the Claude sources after every native one, so a native skill always wins. Returns their diagnostics. */
	function addClaudeSkills(claudeDir: string, setting: ClaudeSkillsSetting): ResourceDiagnostic[] {
		const out: ResourceDiagnostic[] = [];
		const found = discoverClaudeSkillFiles({ claudeDir, user: setting.user, plugins: setting.plugins });
		out.push(...found.diagnostics);
		const excluded = new Set(setting.exclude);
		const warnings = new Map<string, ResourceDiagnostic[]>();
		const skippedNative: string[] = [];
		const skippedClaude: string[] = [];
		const renamed = new Map<string, string[]>();
		const addWarnings = (key: string, list: ResourceDiagnostic[]) => {
			if (list.length > 0) warnings.set(key, [...(warnings.get(key) ?? []), ...list]);
		};

		for (const candidate of found.candidates) {
			const result = loadClaudeCandidate(candidate);
			const key = candidate.origin === "user" ? "user" : `plugin ${candidate.plugin}`;
			const loaded = result.skill;
			if (!loaded) {
				addWarnings(key, result.diagnostics);
				continue;
			}
			// Decide exclusion and duplicates first, so a skill that is left out produces no warnings.
			const plugin = loaded.claude?.plugin;
			if (excluded.has(loaded.name) || (plugin && excluded.has(`${plugin}:${loaded.name}`))) continue;
			// Skip silently a file already loaded (the same skill through a symlink).
			const realPath = getResourcePathKey(loaded.filePath);
			if (realPathSet.has(realPath)) continue;
			addWarnings(key, result.diagnostics);
			out.push(...result.notices);

			let skill = loaded;
			if (skillMap.has(skill.name) && plugin && skill.claude) {
				const newName = `${plugin}-${skill.name}`;
				if (excluded.has(newName)) continue;
				if (!skillMap.has(newName)) {
					renamed.set(plugin, [...(renamed.get(plugin) ?? []), skill.name]);
					skill = {
						...skill,
						name: newName,
						description: capClaudeDescription(`[${plugin}:${skill.name}] ${skill.description}`),
						claude: { ...skill.claude, originalName: skill.name },
					};
				}
			}
			const existing = skillMap.get(skill.name);
			if (existing) {
				(existing.claude ? skippedClaude : skippedNative).push(skill.name);
				continue;
			}
			skillMap.set(skill.name, skill);
			realPathSet.add(realPath);
		}

		for (const [key, list] of warnings) {
			const first = list[0];
			out.push({
				type: "warning",
				message: `Claude skills (${key}): ${list.length} warning${list.length === 1 ? "" : "s"}, e.g. ${first.message}${first.path ? ` (${first.path})` : ""}; /reload with claudeSkills.exclude to hide.`,
			});
		}
		if (skippedNative.length > 0) {
			out.push({
				type: "warning",
				message: `Claude skills: ${skippedNative.length} skipped because a native skill has the same name: ${skippedNative.join(", ")}. Native wins.`,
			});
		}
		if (skippedClaude.length > 0) {
			out.push({
				type: "warning",
				message: `Claude skills: ${skippedClaude.length} skipped because another Claude skill has the same name: ${skippedClaude.join(", ")}.`,
			});
		}
		for (const [plugin, names] of renamed) {
			out.push({
				type: "warning",
				message: `Claude skills: ${names.length} plugin skill${names.length === 1 ? "" : "s"} renamed to ${plugin}-<name>: ${names.join(", ")}.`,
			});
		}
		return out;
	}
}

function loadClaudeCandidate(candidate: ClaudeSkillCandidate) {
	return loadSkillFromFile(candidate.filePath, candidate.origin === "user" ? "claude-user" : "claude-plugin", {
		origin: candidate.origin,
		plugin: candidate.plugin,
		pluginRoot: candidate.pluginRoot,
	});
}
