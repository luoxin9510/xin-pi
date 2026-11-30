/**
 * The templates of one session: scanning the sources (user, project, skills, extensions) and the `loadSkill` lookup.
 *
 * `scan()` runs at `session_start`, on `/reload` and after `/codemode-template save`. The result is a snapshot shared by
 * every script of the session. A project directory is read only for a trusted project; the skills a session has are
 * already limited to trusted ones by the resource loader.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { toCodemodeIdentifier } from "xpi-codemode/declarations";
import { getAgentDir } from "../../config.ts";
import type { ExtensionAPI, ExtensionContext } from "../../core/extensions/types.ts";
import { resolveSkillTools, type SkillFrontmatter } from "../../core/skills.ts";
import { parseFrontmatter } from "../../utils/frontmatter.ts";
import { scanTemplateSources } from "./template-registry.ts";
import type { CodemodeTemplate } from "./templates.ts";
import type { LoadedSkill, SkillLoader } from "./tool.ts";

/** Directory name of the templates of a user, a project or a skill. */
export const CODEMODE_TEMPLATES_DIR = "codemode-templates";

interface SkillEntry {
	name: string;
	filePath: string;
	baseDir: string;
	disabled: boolean;
	allowedTools: string[];
}

export interface TemplateSession {
	/** Scan the sources again. */
	scan(ctx: ExtensionContext): void;
	templates(): readonly CodemodeTemplate[];
	/** Diagnostics of the last scan: skipped files, shadowed templates, hidden `mcp__` groups. */
	diagnostics(): readonly string[];
	skillLoader(): SkillLoader;
	/** The namespace of a skill's own templates. */
	userDir(): string;
}

function skillNamespace(name: string): string {
	return `skill__${toCodemodeIdentifier(name)}`;
}

function readSkill(name: string, filePath: string): SkillEntry | undefined {
	try {
		const { frontmatter } = parseFrontmatter<SkillFrontmatter>(readFileSync(filePath, "utf8"));
		const raw = frontmatter["allowed-tools"];
		const entries = typeof raw === "string" ? raw.split(/[\s,]+(?![^(]*\))/) : Array.isArray(raw) ? raw : [];
		return {
			name,
			filePath,
			baseDir: dirname(filePath),
			disabled: frontmatter["disable-model-invocation"] === true,
			allowedTools: [
				...new Set(
					entries
						.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "")
						.map((entry) => entry.trim()),
				),
			],
		};
	} catch {
		return undefined;
	}
}

export function createTemplateSession(
	pi: ExtensionAPI,
	hasNamespace: (identifier: string) => boolean,
): TemplateSession {
	let templates: CodemodeTemplate[] = [];
	let diagnostics: string[] = [];
	const userDir = join(getAgentDir(), CODEMODE_TEMPLATES_DIR);
	const skillEntries = (): SkillEntry[] =>
		pi
			.getCommands()
			.filter((command) => command.source === "skill")
			.flatMap((command) => {
				const entry = readSkill(command.name.replace(/^skill:/, ""), command.sourceInfo.path);
				return entry ? [entry] : [];
			});
	return {
		scan(ctx) {
			const skills = skillEntries().filter((skill) => !skill.disabled);
			const result = scanTemplateSources({
				userDir,
				...(ctx.isProjectTrusted() ? { projectDir: join(ctx.cwd, ".pi", CODEMODE_TEMPLATES_DIR) } : {}),
				skills: skills.map((skill) => ({ name: skill.name, baseDir: skill.baseDir })),
				extensions: pi.getCodemodeTemplateDirs(),
				hasNamespace,
			});
			templates = result.templates;
			diagnostics = [...result.diagnostics, ...result.warnings];
		},
		templates: () => templates,
		diagnostics: () => diagnostics,
		userDir: () => userDir,
		skillLoader: () => ({
			names: () =>
				skillEntries()
					.filter((skill) => !skill.disabled)
					.map((skill) => skill.name),
			load(name): LoadedSkill | { refused: string } | undefined {
				const skill = skillEntries().find((entry) => entry.name === name);
				if (!skill) return undefined;
				if (skill.disabled) return { refused: `Skill "${name}" is for the user to invoke (/skill:${name}).` };
				let body: string;
				try {
					// Read now, so an edit shows without a reload.
					body = parseFrontmatter(readFileSync(skill.filePath, "utf8")).body;
				} catch (error) {
					return {
						refused: `Skill "${name}" cannot be read: ${error instanceof Error ? error.message : String(error)}`,
					};
				}
				const all = pi.getAllTools();
				const namespaces = [...new Set(all.flatMap((tool) => (tool.namespace ? [tool.namespace.name] : [])))];
				const resolved = resolveSkillTools(skill.allowedTools, {
					toolMap: pi.getSettings().subagent?.toolMap,
					registered: all.map((tool) => tool.name),
					namespaces,
				});
				return {
					name: skill.name,
					baseDir: skill.baseDir,
					body,
					tools: resolved.tools,
					namespaces: resolved.namespaces,
					missing: resolved.missing,
				};
			},
		}),
	};
}

export { skillNamespace };
