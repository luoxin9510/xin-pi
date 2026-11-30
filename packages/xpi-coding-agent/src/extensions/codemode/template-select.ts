/**
 * Which templates a script gets compiled into its VM (spec 02, 3.2). The host never injects every template into every
 * script: a script without the word `templates` gets none, and otherwise only the templates whose name (and
 * namespace) the script spells out, or all of them up to a byte cap when it indexes `templates[...]` dynamically.
 */

import type { CodemodeTemplate as SandboxTemplate } from "xpi-codemode";
import { type CodemodeTemplate, templateDottedName } from "./templates.ts";

/** Template source compiled for one script, in bytes. */
export const MAX_COMPILED_TEMPLATE_BYTES = 256 * 1024;

export interface TemplateSelection {
	/** The templates compiled for the script. */
	compiled: CodemodeTemplate[];
	/** The `templates` option of the sandbox: every name, with a source for the compiled ones. */
	table: SandboxTemplate[];
	/** Whether the script has a `templates` global at all. */
	enabled: boolean;
}

const NONE: TemplateSelection = { compiled: [], table: [], enabled: false };

/** `templates[x]` with something other than a string literal inside the brackets. */
const DYNAMIC_ACCESS = /\btemplates\s*\[(?!\s*["'`])/;

export function selectTemplates(code: string, templates: readonly CodemodeTemplate[]): TemplateSelection {
	const words = new Set(code.match(/\w+/g) ?? []);
	if (!words.has("templates")) return NONE;
	const dynamic = DYNAMIC_ACCESS.test(code);
	const named = (template: CodemodeTemplate): boolean => {
		const spelled = [template.name, ...template.rawName.split(/\W+/).filter(Boolean)];
		return spelled.every((word) => words.has(word)) || words.has(template.name);
	};
	const wanted = templates.filter(
		(template) => dynamic || (named(template) && (template.namespace === undefined || words.has(template.namespace))),
	);
	const compiled: CodemodeTemplate[] = [];
	let bytes = 0;
	let overflow = false;
	for (const template of wanted) {
		const size = Buffer.byteLength(template.wrapped, "utf8");
		if (bytes + size > MAX_COMPILED_TEMPLATE_BYTES) {
			overflow = true;
			continue;
		}
		bytes += size;
		compiled.push(template);
	}
	const loaded = new Set(compiled);
	const table = templates.map((template): SandboxTemplate => {
		const path = template.namespace === undefined ? [template.name] : [template.namespace, template.name];
		const rawName = template.rawName === template.name ? {} : { rawName: template.rawName };
		if (loaded.has(template)) return { path, ...rawName, source: template.wrapped };
		const reason = overflow
			? `this script's templates reach the ${MAX_COMPILED_TEMPLATE_BYTES / 1024} KiB limit; name the templates you use`
			: `the script does not name it as ${templateDottedName(template)}; write the call out so the template is loaded`;
		return { path, ...rawName, reason };
	});
	return { compiled, table, enabled: true };
}
