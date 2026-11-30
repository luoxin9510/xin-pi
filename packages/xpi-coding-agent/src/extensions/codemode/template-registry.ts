/**
 * Codemode templates: scanning the template directories (sync file system, never throws).
 *
 * The caller passes the directories to read. A project directory is passed only for a trusted project; nothing here
 * decides trust.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { toCodemodeIdentifier } from "xpi-codemode/declarations";
import { type CodemodeTemplate, MAX_TEMPLATE_BYTES, parseTemplate, templateDottedName } from "./templates.ts";

/** Templates a session keeps; the rest are skipped with a diagnostic. */
export const MAX_TEMPLATES = 500;

/** The name of the group of templates in no namespace, a lookup name only. */
const MY_TEMPLATES = "my_templates";

export interface ScanTemplateOptions {
	userDir?: string;
	/** Pass only for a trusted project. */
	projectDir?: string;
	skills: { name: string; baseDir: string }[];
	extensions: { name: string; dir: string }[];
}

export interface TemplateScanResult {
	/** Sorted by (namespace, name) in code-unit order. */
	templates: CodemodeTemplate[];
	/** Skipped files, shadowed templates, refused directories. */
	diagnostics: string[];
	/** Problems that skip nothing, each prefixed with `warning: `. */
	warnings: string[];
}

interface SourceRoot {
	dir: string;
	origin: string;
	/** Namespace of the files directly in `dir`. */
	namespace?: string;
}

function compare(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

function entries(dir: string): { name: string; path: string; isDirectory: boolean }[] {
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch {
		return [];
	}
	const result: { name: string; path: string; isDirectory: boolean }[] = [];
	for (const name of names.sort(compare)) {
		const path = join(dir, name);
		try {
			const stats = statSync(path);
			if (stats.isDirectory() || stats.isFile()) result.push({ name, path, isDirectory: stats.isDirectory() });
		} catch {
			// unreadable entry: ignored
		}
	}
	return result;
}

function sortTemplates(templates: CodemodeTemplate[]): void {
	templates.sort((a, b) => compare(a.namespace ?? "", b.namespace ?? "") || compare(a.name, b.name));
}

/** Reads the template directories and returns the templates of the session with the reasons for what is left out. */
export function scanTemplateSources(options: ScanTemplateOptions): TemplateScanResult {
	const diagnostics: string[] = [];
	const warnings: string[] = [];

	const roots: SourceRoot[] = [];
	if (options.projectDir !== undefined) roots.push({ dir: options.projectDir, origin: "project" });
	if (options.userDir !== undefined) roots.push({ dir: options.userDir, origin: "user" });
	for (const skill of options.skills) {
		roots.push({
			dir: join(skill.baseDir, "codemode-templates"),
			origin: `skill:${skill.name}`,
			namespace: `skill__${toCodemodeIdentifier(skill.name)}`,
		});
	}
	for (const extension of options.extensions)
		roots.push({ dir: extension.dir, origin: `extension:${extension.name}` });

	const readFile = (path: string, namespace: string | undefined, origin: string): CodemodeTemplate | undefined => {
		const fileName = path.slice(path.lastIndexOf("/") + 1).slice(0, -".js".length);
		try {
			if (statSync(path).size > MAX_TEMPLATE_BYTES) {
				diagnostics.push(`${path}: larger than 64 KiB`);
				return undefined;
			}
			const text = readFileSync(path, "utf8");
			const parsed = parseTemplate({
				text,
				path,
				...(namespace === undefined ? {} : { namespace }),
				fileName,
				origin,
			});
			diagnostics.push(...parsed.diagnostics);
			warnings.push(...parsed.warnings);
			return parsed.template;
		} catch (error) {
			diagnostics.push(`${path}: cannot read: ${error instanceof Error ? error.message : String(error)}`);
			return undefined;
		}
	};

	// Parse every root, in priority order. Each root yields its templates sorted by (namespace, name).
	const perRoot: CodemodeTemplate[][] = [];
	const directoryNamespaces = new Set<string>();
	for (const root of roots) {
		const found: CodemodeTemplate[] = [];
		for (const entry of entries(root.dir)) {
			if (!entry.isDirectory) {
				if (entry.name.endsWith(".js")) {
					const template = readFile(entry.path, root.namespace, root.origin);
					if (template) found.push(template);
				}
				continue;
			}
			const namespace = toCodemodeIdentifier(entry.name);
			if (namespace === MY_TEMPLATES) {
				diagnostics.push(`${entry.path}: ${MY_TEMPLATES} is a lookup name, not a directory; skipped`);
				continue;
			}
			const group: CodemodeTemplate[] = [];
			for (const child of entries(entry.path)) {
				if (child.isDirectory) {
					diagnostics.push(`${child.path}: template directories nest one level only; skipped`);
				} else if (child.name.endsWith(".js")) {
					const template = readFile(child.path, namespace, root.origin);
					if (template) group.push(template);
				}
			}
			directoryNamespaces.add(namespace);
			found.push(...group);
		}
		sortTemplates(found);
		perRoot.push(found);
	}

	// A template in no namespace named like a namespace directory loses to the directory.
	const accepted: CodemodeTemplate[] = [];
	const winners = new Map<string, CodemodeTemplate>();
	const survivors: CodemodeTemplate[] = [];
	for (const found of perRoot) {
		for (const template of found) {
			if (template.namespace === undefined && directoryNamespaces.has(template.name)) {
				diagnostics.push(`${template.path}: ${template.name} is also a template directory; the directory wins`);
				continue;
			}
			const dotted = templateDottedName(template);
			const winner = winners.get(dotted);
			if (winner !== undefined) {
				diagnostics.push(`${dotted} from ${template.path} is shadowed by ${winner.path}`);
				continue;
			}
			winners.set(dotted, template);
			survivors.push(template);
		}
	}
	if (survivors.length > MAX_TEMPLATES) {
		const skipped = survivors.slice(MAX_TEMPLATES);
		diagnostics.push(
			`${skipped.length} templates skipped: at most ${MAX_TEMPLATES} templates per session (first skipped: ${skipped[0]!.path})`,
		);
	}
	accepted.push(...survivors.slice(0, MAX_TEMPLATES));
	sortTemplates(accepted);
	return { templates: accepted, diagnostics, warnings };
}

/** Whether a template belongs to an `mcp__<server>` directory, whose visibility depends on the server. */
export function isMcpTemplate(template: CodemodeTemplate): boolean {
	return template.namespace?.startsWith("mcp__") === true;
}

/**
 * Splits the scanned templates by whether their `mcp__` namespace has tools (or is still connecting) right now.
 * Visibility is decided when the templates are used, not when the directories are read: the MCP extension loads after
 * codemode, so at the first scan no server has registered anything yet.
 */
export function partitionTemplates(
	templates: readonly CodemodeTemplate[],
	hasNamespace: (identifier: string) => boolean,
): { visible: CodemodeTemplate[]; hidden: CodemodeTemplate[] } {
	const visible: CodemodeTemplate[] = [];
	const hidden: CodemodeTemplate[] = [];
	for (const template of templates) {
		if (isMcpTemplate(template) && !hasNamespace(template.namespace!)) hidden.push(template);
		else visible.push(template);
	}
	return { visible, hidden };
}

/** The distinct words of the bodies of `templates`, for reach analysis of the tools they call. */
export function templateWordsReach(templates: readonly CodemodeTemplate[]): string[] {
	const words = new Set<string>();
	for (const template of templates) for (const word of template.words) words.add(word);
	return [...words];
}
