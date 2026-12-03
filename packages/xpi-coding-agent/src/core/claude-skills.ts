// Reading Claude Code skills (`claudeSkills` setting): discovery of the skill files under the Claude config
// directory and the `/skill:` body substitution. Discovery returns candidate SKILL.md paths only; `skills.ts`
// loads them, so this file does not import it (type imports excepted).

import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "fs";
import { homedir } from "os";
import { join, resolve } from "path";
import { isPathWithin } from "../utils/paths.ts";
import type { ResourceDiagnostic } from "./diagnostics.ts";
import { findGitPaths } from "./footer-data-provider.ts";
import { getResourcePathKey } from "./source-info.ts";

export interface ClaudeSkillsSetting {
	/** Read `<claude dir>/skills` (direct children). */
	user: boolean;
	/** Read the skills of enabled Claude Code plugins. */
	plugins: boolean;
	/** Skill names to leave out (final name, plain name or `plugin:name`). */
	exclude: string[];
}

export const CLAUDE_SKILLS_DEFAULTS: ClaudeSkillsSetting = { user: false, plugins: false, exclude: [] };

interface Block {
	user?: unknown;
	plugins?: unknown;
	exclude?: unknown;
}

const asBlock = (value: unknown): Block => (value && typeof value === "object" ? (value as Block) : {});

const asNames = (value: unknown): string[] =>
	Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];

/**
 * `user` is the user's `claudeSkills` block, `merged` the one in the merged settings (a project's keys over the
 * user's). A source is on only when both say so (a project can switch one off, never on); `exclude` is the union.
 * Like `readXsSettings`.
 */
export function readClaudeSkillsSettings(user: unknown, merged: unknown): ClaudeSkillsSetting {
	const u = asBlock(user);
	const m = asBlock(merged);
	const on = (key: "user" | "plugins"): boolean => u[key] === true && m[key] !== false;
	return {
		user: on("user"),
		plugins: on("plugins"),
		exclude: [...new Set([...asNames(u.exclude), ...asNames(m.exclude)])],
	};
}

/** `${CLAUDE_PROJECT_DIR}`: the git root of `cwd`, or `cwd` outside a repository. */
export function resolveClaudeProjectDir(cwd: string): string {
	return findGitPaths(cwd)?.repoDir ?? cwd;
}

/** `CLAUDE_CONFIG_DIR` when set, else `~/.claude`. */
export function resolveClaudeDir(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
	const configured = env.CLAUDE_CONFIG_DIR?.trim();
	return configured ? resolve(configured) : join(home, ".claude");
}

export interface ClaudeSkillCandidate {
	/** Absolute path of the SKILL.md. */
	filePath: string;
	origin: "user" | "plugin";
	/** Plugin name (the part of the id before `@`). */
	plugin?: string;
	/** The plugin's `installPath`. */
	pluginRoot?: string;
}

export interface ClaudeDiscoveryOptions {
	claudeDir: string;
	user: boolean;
	plugins: boolean;
}

export interface ClaudeDiscoveryResult {
	candidates: ClaudeSkillCandidate[];
	diagnostics: ResourceDiagnostic[];
}

const byName = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function isDirectory(path: string): boolean {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}

function isFile(path: string): boolean {
	try {
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

/**
 * `<dir>/<name>/SKILL.md` for each direct child (symlinks followed), sorted by name. No recursion: a child without
 * SKILL.md (`synced/`, `.trash/`, a group directory) is ignored, and loose `.md` files are not skills.
 */
export function scanClaudeSkillChildren(dir: string): string[] {
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch {
		return [];
	}
	const files: string[] = [];
	for (const name of [...names].sort(byName)) {
		if (name.startsWith(".")) continue;
		const child = join(dir, name);
		if (!isDirectory(child)) continue;
		const skillFile = join(child, "SKILL.md");
		if (isFile(skillFile)) files.push(skillFile);
	}
	return files;
}

/** A SKILL.md directly in `dir` is one skill, plus every `<dir>/<name>/SKILL.md`. One level only. */
function scanPluginRoot(dir: string): string[] {
	const files: string[] = [];
	const self = join(dir, "SKILL.md");
	if (isFile(self)) files.push(self);
	files.push(...scanClaudeSkillChildren(dir));
	return files;
}

interface RegistryEntry {
	scope?: unknown;
	installPath?: unknown;
	enabled?: unknown;
}

function readJson(path: string): { value?: unknown; error?: string } {
	try {
		return { value: JSON.parse(readFileSync(path, "utf-8")) };
	} catch (error) {
		return { error: error instanceof Error ? error.message : String(error) };
	}
}

function safeRealpath(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return resolve(path);
	}
}

/** Skill roots of one plugin: `skills/` first, then the `plugin.json` `skills` entries in order. */
function resolvePluginRoots(id: string, installPath: string, diagnostics: ResourceDiagnostic[]): string[] {
	const roots = [join(installPath, "skills")];
	const manifestPath = join(installPath, ".claude-plugin", "plugin.json");
	if (existsSync(manifestPath)) {
		const manifest = readJson(manifestPath);
		const warn = (reason: string) =>
			diagnostics.push({
				type: "warning",
				message: `Claude plugin ${id}: plugin.json skills ignored: ${reason}`,
				path: manifestPath,
			});
		if (manifest.error !== undefined) {
			warn(manifest.error);
		} else {
			const skills = (manifest.value as { skills?: unknown } | null)?.skills;
			if (skills !== undefined) {
				const entries = typeof skills === "string" ? [skills] : skills;
				if (!Array.isArray(entries) || entries.some((entry) => typeof entry !== "string")) {
					warn("skills must be a string or an array of strings");
				} else {
					const realRoot = safeRealpath(installPath);
					for (const entry of entries as string[]) {
						const resolved = resolve(installPath, entry);
						// A path that does not exist is skipped silently (no skills there, and no symlink to judge).
						if (!existsSync(resolved)) continue;
						if (isPathWithin(realRoot, safeRealpath(resolved))) {
							roots.push(resolved);
						} else {
							diagnostics.push({
								type: "warning",
								message: `Claude plugin ${id}: skills path outside the plugin root ignored: ${entry}`,
								path: manifestPath,
							});
						}
					}
				}
			}
		}
	}
	return roots;
}

function discoverPlugins(
	claudeDir: string,
	diagnostics: ResourceDiagnostic[],
	candidates: ClaudeSkillCandidate[],
): void {
	const registryPath = join(claudeDir, "plugins", "installed_plugins.json");
	if (!existsSync(registryPath)) return;
	const registry = readJson(registryPath);
	if (registry.error !== undefined) {
		diagnostics.push({
			type: "warning",
			message: `Claude plugins: cannot read installed_plugins.json: ${registry.error}`,
			path: registryPath,
		});
		return;
	}
	const plugins = (registry.value as { plugins?: unknown } | null)?.plugins;
	if (!plugins || typeof plugins !== "object" || Array.isArray(plugins)) {
		diagnostics.push({
			type: "warning",
			message: "Claude plugins: installed_plugins.json has no plugins object",
			path: registryPath,
		});
		return;
	}

	let enabledPlugins: Record<string, unknown> = {};
	const settingsPath = join(claudeDir, "settings.json");
	if (existsSync(settingsPath)) {
		const settings = readJson(settingsPath);
		if (settings.error !== undefined) {
			diagnostics.push({
				type: "warning",
				message: `Claude plugins: cannot read settings.json (enabledPlugins ignored): ${settings.error}`,
				path: settingsPath,
			});
		} else {
			const value = (settings.value as { enabledPlugins?: unknown } | null)?.enabledPlugins;
			if (value && typeof value === "object" && !Array.isArray(value)) {
				enabledPlugins = value as Record<string, unknown>;
			}
		}
	}

	const seen = new Set<string>();
	for (const id of Object.keys(plugins).sort(byName)) {
		const at = id.lastIndexOf("@");
		if (at <= 0) {
			diagnostics.push({
				type: "warning",
				message: `Claude plugin "${id}": id is not name@marketplace, skipped`,
				path: registryPath,
			});
			continue;
		}
		if (enabledPlugins[id] === false) continue;
		const pluginName = id.slice(0, at);
		const entries = (plugins as Record<string, unknown>)[id];
		for (const entry of Array.isArray(entries) ? (entries as RegistryEntry[]) : []) {
			if (!entry || entry.scope !== "user" || entry.enabled === false) continue;
			if (typeof entry.installPath !== "string" || entry.installPath === "") {
				diagnostics.push({
					type: "warning",
					message: `Claude plugin ${id}: registry entry has no installPath, skipped`,
					path: registryPath,
				});
				continue;
			}
			const installPath = resolve(entry.installPath);
			if (!isDirectory(installPath)) {
				diagnostics.push({
					type: "warning",
					message: `Claude plugin ${id}: installPath does not exist, skipped`,
					path: installPath,
				});
				continue;
			}
			const rootsSeen = new Set<string>();
			for (const root of resolvePluginRoots(id, installPath, diagnostics)) {
				const rootKey = getResourcePathKey(root);
				if (rootsSeen.has(rootKey) || !isDirectory(root)) continue;
				rootsSeen.add(rootKey);
				for (const filePath of scanPluginRoot(root)) {
					const key = getResourcePathKey(filePath);
					if (seen.has(key)) continue;
					seen.add(key);
					candidates.push({ filePath, origin: "plugin", plugin: pluginName, pluginRoot: installPath });
				}
			}
		}
	}
}

/** The SKILL.md files of the enabled Claude sources, in a fixed order (user, then plugins by registry key). */
export function discoverClaudeSkillFiles(options: ClaudeDiscoveryOptions): ClaudeDiscoveryResult {
	const candidates: ClaudeSkillCandidate[] = [];
	const diagnostics: ResourceDiagnostic[] = [];
	if (options.user) {
		const seen = new Set<string>();
		for (const filePath of scanClaudeSkillChildren(join(options.claudeDir, "skills"))) {
			const key = getResourcePathKey(filePath);
			if (seen.has(key)) continue;
			seen.add(key);
			candidates.push({ filePath, origin: "user" });
		}
	}
	if (options.plugins) discoverPlugins(options.claudeDir, diagnostics, candidates);
	return { candidates, diagnostics };
}

/** Frontmatter keys Claude Code honours that have no effect here. */
export const CLAUDE_UNSUPPORTED_FIELDS = [
	"context",
	"hooks",
	"model",
	"paths",
	"shell",
	"disallowed-tools",
	"effort",
	"arguments",
] as const;

/** Whether a body has a shell injection (`` !`cmd` `` or a ```` ```! ```` block) that is never run here. */
export function hasShellInjection(body: string): boolean {
	return /!`[^`\n]+`/.test(body) || /^```!/m.test(body);
}

/** Shell-style split: quotes group words and are removed, unquoted text splits on whitespace. */
export function splitClaudeArguments(text: string): string[] {
	const args: string[] = [];
	let current = "";
	let inWord = false;
	let quote: '"' | "'" | undefined;
	for (let i = 0; i < text.length; i++) {
		const char = text[i];
		if (quote === "'") {
			if (char === "'") quote = undefined;
			else current += char;
		} else if (quote === '"') {
			if (char === '"') {
				quote = undefined;
			} else if (char === "\\" && (text[i + 1] === '"' || text[i + 1] === "\\")) {
				current += text[++i];
			} else {
				current += char;
			}
		} else if (char === '"' || char === "'") {
			quote = char;
			inWord = true;
		} else if (/\s/.test(char)) {
			if (inWord) args.push(current);
			current = "";
			inWord = false;
		} else {
			current += char;
			inWord = true;
		}
	}
	if (inWord) args.push(current);
	return args;
}

export interface ClaudeSubstitutionContext {
	/** The text after the skill name, as typed (trimmed). */
	args: string;
	skillDir: string;
	sessionId: string;
	projectDir: string;
	/** Set for plugin skills. */
	pluginRoot?: string;
}

const TOKEN =
	/\\\$|\\\\|\$\{CLAUDE_(SKILL_DIR|SESSION_ID|PROJECT_DIR|PLUGIN_ROOT)\}|\$ARGUMENTS\[(\d+)\]|\$ARGUMENTS|\$(\d+)/g;

/**
 * Expand the variables of a Claude skill body in one pass (substituted text is never scanned again). Returns the
 * text and whether an argument placeholder was present. Nothing is executed and no environment variable is read.
 */
export function substituteClaudeSkillBody(
	body: string,
	context: ClaudeSubstitutionContext,
): { text: string; usedArguments: boolean } {
	const words = splitClaudeArguments(context.args);
	let usedArguments = false;
	const text = body.replace(
		TOKEN,
		(match: string, variable?: string, bracketIndex?: string, plainIndex?: string): string => {
			if (match === "\\$") return "$";
			if (match === "\\\\") return match;
			if (variable !== undefined) {
				switch (variable) {
					case "SKILL_DIR":
						return context.skillDir;
					case "SESSION_ID":
						return context.sessionId;
					case "PROJECT_DIR":
						return context.projectDir;
					default:
						return context.pluginRoot ?? match;
				}
			}
			usedArguments = true;
			if (bracketIndex !== undefined) return words[Number(bracketIndex)] ?? "";
			if (plainIndex !== undefined) return words[Number(plainIndex)] ?? "";
			return context.args;
		},
	);
	return { text, usedArguments };
}
