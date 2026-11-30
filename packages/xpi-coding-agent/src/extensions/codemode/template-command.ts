/**
 * `/codemode-template save [name] [--project] [--namespace <ns>]` and `/codemode-template list` (spec 02, section 5).
 *
 * `save` turns a script of the current branch into a template file: the script is the body, unchanged; the user writes
 * the description and edits the draft. The file is written with `node:fs` (not a tool), then the sources are rescanned.
 */

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseCodemodeSource } from "xpi-codemode";
import { toCodemodeIdentifier } from "xpi-codemode/declarations";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "../../core/extensions/types.ts";
import { CODEMODE_TEMPLATES_DIR, type TemplateSession } from "./template-session.ts";
import { parseTemplate, templateDottedName } from "./templates.ts";
import { CODEMODE_TOOL_NAME } from "./tool.ts";

export interface TemplateCommandDeps {
	session: TemplateSession;
	/** Scan the sources again (and show diagnostics). */
	rescan(ctx: ExtensionContext): void;
}

const USAGE = "usage: /codemode-template save [name] [--project] [--namespace <ns>] | list";
const NAME_PATTERN = /^[A-Za-z0-9_-]+$/;
const NAMESPACE_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_CHOICES = 10;

interface Candidate {
	code: string;
	description?: string;
	calls?: number;
	time: string;
	/** `background` or `interrupted`. */
	mark?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

/** Successful `codemode` calls of the branch, newest first. */
function collectCandidates(ctx: ExtensionCommandContext): Candidate[] {
	const entries = ctx.sessionManager.getBranch();
	const results = new Map<string, Record<string, unknown>>();
	for (const entry of entries) {
		if (entry.type !== "message") continue;
		const message: unknown = entry.message;
		if (isRecord(message) && message.role === "toolResult" && typeof message.toolCallId === "string") {
			results.set(message.toolCallId, message);
		}
	}
	const found: Candidate[] = [];
	for (const entry of entries) {
		if (entry.type !== "message") continue;
		const message: unknown = entry.message;
		if (!isRecord(message) || message.role !== "assistant" || !Array.isArray(message.content)) continue;
		for (const block of message.content as unknown[]) {
			if (!isRecord(block) || block.type !== "toolCall" || block.name !== CODEMODE_TOOL_NAME) continue;
			const args = block.arguments;
			if (!isRecord(args) || typeof args.code !== "string" || typeof block.id !== "string") continue;
			const result = results.get(block.id);
			if (!result || result.isError) continue;
			let code: string;
			try {
				code = parseCodemodeSource(args.code).code;
			} catch {
				continue;
			}
			if (code.trim() === "") continue;
			const details = isRecord(result.details) ? result.details : {};
			const calls = Array.isArray(details.calls) ? (details.calls as unknown[]) : undefined;
			const interrupted = calls?.some(
				(call) => isRecord(call) && (call.status === "cancelled" || call.status === "released"),
			);
			const date = new Date(entry.timestamp);
			found.push({
				code: code.replace(/^\r?\n/, ""),
				...(typeof args.description === "string" && args.description.trim() !== ""
					? { description: args.description.trim() }
					: {}),
				...(calls ? { calls: calls.length } : {}),
				time: Number.isNaN(date.getTime())
					? entry.timestamp
					: date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
				...(details.background === true ? { mark: "background" } : interrupted ? { mark: "interrupted" } : {}),
			});
		}
	}
	return found.reverse();
}

function labelOf(candidate: Candidate): string {
	const first = candidate.code.split("\n").find((line) => line.trim() !== "") ?? "";
	const title = candidate.description ?? first.trim();
	const short = title.length > 70 ? `${title.slice(0, 69)}…` : title;
	const detail = [candidate.calls === undefined ? undefined : `${candidate.calls} calls`, candidate.time].filter(
		(part): part is string => part !== undefined,
	);
	return `${candidate.mark ? `[${candidate.mark}] ` : ""}${short} (${detail.join(", ")})`;
}

/** The namespaces whose tools the script calls: `tools.mcp__x__tool` gives `mcp__x`. */
function namespacesOf(code: string): string[] {
	const found = new Set<string>();
	for (const match of code.matchAll(/\btools\.([A-Za-z_$][\w$]*)/g)) {
		const id = match[1]!;
		const cut = id.lastIndexOf("__");
		if (cut > 0) found.add(id.slice(0, cut));
	}
	return [...found];
}

function kebab(text: string): string {
	return text
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
}

function assemble(name: string, description: string, code: string): string {
	const body = code.replace(/\s+$/, "");
	// Indenting would change the text of a multi-line template literal, so a script with a backtick stays as it is.
	const indented = body.includes("`")
		? body
		: body
				.split("\n")
				.map((line) => (line === "" ? line : `  ${line}`))
				.join("\n");
	return [
		"/**",
		` * ${description}`,
		" *",
		" * @param {unknown} params.TODO - TODO",
		" * @returns {unknown} TODO",
		" */",
		`export default async function ${toCodemodeIdentifier(name)}(params) {`,
		indented,
		"}",
		"",
	].join("\n");
}

interface SaveOptions {
	name?: string;
	project: boolean;
	namespace?: string;
}

function parseSaveArgs(words: string[]): SaveOptions | string {
	const options: SaveOptions = { project: false };
	for (let i = 0; i < words.length; i++) {
		const word = words[i]!;
		if (word === "--project") options.project = true;
		else if (word === "--namespace") {
			const value = words[++i];
			if (value === undefined) return "--namespace needs a value";
			options.namespace = value;
		} else if (word.startsWith("--")) return `unknown option ${word}`;
		else if (options.name === undefined) options.name = word;
		else return `unexpected argument ${word}`;
	}
	return options;
}

export function registerTemplateCommand(pi: ExtensionAPI, deps: TemplateCommandDeps): void {
	const { session } = deps;

	const list = (ctx: ExtensionCommandContext): void => {
		const templates = session.templates();
		const lines: string[] = [];
		if (templates.length === 0) lines.push("No codemode templates.");
		else {
			const groups = new Map<string, string[]>();
			for (const template of templates) {
				const rows = groups.get(template.origin) ?? [];
				rows.push(`  ${templateDottedName(template)}  ${template.path}`);
				groups.set(template.origin, rows);
			}
			for (const [origin, rows] of groups) lines.push(`${origin}:`, ...rows);
		}
		const diagnostics = [...session.diagnostics(), ...session.hiddenDiagnostics()];
		if (diagnostics.length > 0) lines.push("", "Diagnostics:", ...diagnostics.map((line) => `  ${line}`));
		ctx.ui.notify(lines.join("\n"), "info");
	};

	const save = async (words: string[], ctx: ExtensionCommandContext): Promise<void> => {
		const { ui } = ctx;
		if (!ctx.hasUI) {
			ui.notify("codemode-template save needs the interactive UI", "error");
			return;
		}
		const options = parseSaveArgs(words);
		if (typeof options === "string") {
			ui.notify(`${options}\n${USAGE}`, "error");
			return;
		}
		if (options.name !== undefined && !NAME_PATTERN.test(options.name)) {
			ui.notify(`Template name "${options.name}" must match [A-Za-z0-9_-]+`, "error");
			return;
		}
		if (options.namespace !== undefined && options.namespace !== "" && !NAMESPACE_PATTERN.test(options.namespace)) {
			ui.notify(`Namespace "${options.namespace}" must be an identifier ([A-Za-z_][A-Za-z0-9_]*)`, "error");
			return;
		}
		if (options.project && !ctx.isProjectTrusted()) {
			ui.notify("The project is not trusted; project templates are not saved or read", "error");
			return;
		}

		const candidates = collectCandidates(ctx);
		if (candidates.length === 0) {
			ui.notify("No successful codemode script in this branch to save", "error");
			return;
		}
		let chosen = candidates[0]!;
		if (options.name === undefined) {
			const shown = candidates.slice(0, MAX_CHOICES);
			const labels = shown.map(labelOf);
			const picked = await ui.select("Save which script as a template?", labels);
			if (picked === undefined) return;
			const index = labels.indexOf(picked);
			if (index === -1) return;
			chosen = shown[index]!;
		}

		const asked = await ui.input("Template description (one line)", chosen.description ?? "");
		if (asked === undefined) return;
		const description = asked.replace(/\s+/g, " ").trim() || "TODO";

		let name = options.name;
		if (name === undefined) {
			name = kebab(description);
			if (!NAME_PATTERN.test(name) || description === "TODO") {
				const typed = await ui.input("Template name ([A-Za-z0-9_-]+)", name);
				if (typed === undefined) return;
				name = typed.trim();
			}
			if (!NAME_PATTERN.test(name)) {
				ui.notify(`Template name "${name}" must match [A-Za-z0-9_-]+`, "error");
				return;
			}
		}

		let namespace: string | undefined = options.namespace === "" ? undefined : options.namespace;
		if (options.namespace === undefined) {
			const suggestions = namespacesOf(chosen.code);
			if (suggestions.length === 1) {
				const typed = await ui.input("Namespace (empty for none)", suggestions[0]!);
				if (typed === undefined) return;
				namespace = typed.trim() === "" ? undefined : typed.trim();
				if (namespace !== undefined && !NAMESPACE_PATTERN.test(namespace)) {
					ui.notify(`Namespace "${namespace}" must be an identifier ([A-Za-z_][A-Za-z0-9_]*)`, "error");
					return;
				}
			}
		}

		const root = options.project ? join(ctx.cwd, ".pi", CODEMODE_TEMPLATES_DIR) : session.userDir();
		const path = join(root, ...(namespace === undefined ? [] : [namespace]), `${name}.js`);
		const origin = options.project ? "project" : "user";

		let text = assemble(name, description, chosen.code);
		let template: ReturnType<typeof parseTemplate>["template"];
		for (;;) {
			const edited = await ui.editor(`Template ${path}`, text);
			if (edited === undefined) {
				ui.notify("codemode-template save cancelled", "info");
				return;
			}
			text = edited;
			const result = parseTemplate({
				text,
				path,
				...(namespace === undefined ? {} : { namespace }),
				fileName: name,
				origin,
				rejectTodo: true,
			});
			if (result.template) {
				template = result.template;
				break;
			}
			const problems = result.diagnostics.join("\n");
			ui.notify(problems, "error");
			if (!(await ui.confirm("The template has problems", `${problems}\n\nEdit it again?`))) return;
		}

		if (existsSync(path) && !(await ui.confirm("Overwrite template?", `${path} exists. Overwrite it?`))) {
			ui.notify("codemode-template save cancelled; the file is unchanged", "info");
			return;
		}
		try {
			mkdirSync(dirname(path), { recursive: true });
			writeFileSync(path, text);
		} catch (error) {
			ui.notify(`Cannot write ${path}: ${error instanceof Error ? error.message : String(error)}`, "error");
			return;
		}
		deps.rescan(ctx);
		ui.notify(`Saved ${templateDottedName(template)} to ${path}`, "info");
	};

	pi.registerCommand("codemode-template", {
		description: "Save a codemode script of this session as a template, or list the templates [save|list]",
		handler: async (args, ctx) => {
			const words = args.trim().split(/\s+/).filter(Boolean);
			const sub = words.shift();
			if (sub === "list" && words.length === 0) return list(ctx);
			if (sub === "save") return save(words, ctx);
			ctx.ui.notify(USAGE, sub === undefined ? "info" : "warning");
		},
	});
}
