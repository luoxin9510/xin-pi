/**
 * Codemode templates: parsing of one template file (pure, no file system).
 *
 * A template is a `.js` file with a JSDoc header and one `export default` function. This module turns the text into a
 * `CodemodeTemplate` (signature, description, parameters, the wrapped source a sandbox compiles) or into diagnostics.
 * Nothing here runs a template: the syntax check only constructs a function and throws it away.
 */

import { toCodemodeIdentifier } from "xpi-codemode/declarations";

/** A template file larger than this is skipped. */
export const MAX_TEMPLATE_BYTES = 64 * 1024;

export interface CodemodeTemplateParam {
	/** As written: `params.project`, `params.a.b`, or a free-form name. */
	name: string;
	type: string;
	description: string;
	optional: boolean;
	defaultValue?: string;
}

export interface CodemodeTemplate {
	namespace?: string;
	/** The identifier a script calls: `triage_open`. */
	name: string;
	/** The file name without `.js`: `triage-open`. */
	rawName: string;
	/** First sentence of the description, at most 100 characters, without its closing period. */
	summary: string;
	description: string;
	params: CodemodeTemplateParam[];
	returns?: { type: string; description: string };
	/** Other tags (`@example`, `@deprecated`, ...) verbatim, one entry per tag. */
	tags: string[];
	/** For example `triage({ project: string, limit?: number }): string`. */
	signature: string;
	/** The JSDoc block as written, delimiters included. */
	header: string;
	/** The file as written. */
	source: string;
	/** The source the sandbox compiles: `((tools, console) => { let __template; ... return __template; })`. */
	wrapped: string;
	/** `user`, `project`, `skill:<name>` or `extension:<name>`. */
	origin: string;
	path: string;
	/** Distinct reach words of the body (everything after the header), see `reachWords`. */
	words: string[];
}

export interface ParseTemplateInput {
	text: string;
	path: string;
	namespace?: string;
	/** File name without `.js`. */
	fileName: string;
	origin: string;
	/** Refuse a description that contains the word TODO (used by the save command). */
	rejectTodo?: boolean;
}

export interface ParseTemplateResult {
	/** Undefined when the file is skipped. */
	template?: CodemodeTemplate;
	/** Why the file is skipped. */
	diagnostics: string[];
	/** Problems that do not skip the file, each prefixed with `warning: `. */
	warnings: string[];
}

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (...args: string[]) => unknown;

/** The text of `src` with comments (and, if asked, the inside of string literals) turned into spaces. Same length. */
function mask(src: string, blankStrings: boolean): string {
	const out = src.split("");
	const n = src.length;
	const braceStack: number[] = [];
	const blank = (from: number, to: number): void => {
		for (let k = from; k < to && k < n; k++) if (out[k] !== "\n") out[k] = " ";
	};
	// Scans template-literal text from `start`; returns the index after the closing backtick or after a `${`.
	const scanTemplate = (start: number): number => {
		let j = start;
		while (j < n) {
			const ch = src[j];
			if (ch === "\\") {
				if (blankStrings) blank(j, j + 2);
				j += 2;
			} else if (ch === "`") {
				return j + 1;
			} else if (ch === "$" && src[j + 1] === "{") {
				braceStack.push(0);
				return j + 2;
			} else {
				if (blankStrings) blank(j, j + 1);
				j++;
			}
		}
		return n;
	};
	let i = 0;
	while (i < n) {
		const c = src[i];
		const next = src[i + 1];
		if (c === "/" && next === "/") {
			let end = src.indexOf("\n", i);
			if (end === -1) end = n;
			blank(i, end);
			i = end;
		} else if (c === "/" && next === "*") {
			const close = src.indexOf("*/", i + 2);
			const end = close === -1 ? n : close + 2;
			blank(i, end);
			i = end;
		} else if (c === "'" || c === '"') {
			let j = i + 1;
			while (j < n && src[j] !== c && src[j] !== "\n") j += src[j] === "\\" ? 2 : 1;
			if (blankStrings) blank(i + 1, j);
			i = j + 1;
		} else if (c === "`") {
			i = scanTemplate(i + 1);
		} else if (c === "{") {
			if (braceStack.length > 0) braceStack[braceStack.length - 1]++;
			i++;
		} else if (c === "}") {
			if (braceStack.length > 0) {
				if (braceStack[braceStack.length - 1] === 0) {
					braceStack.pop();
					i = scanTemplate(i + 1);
					continue;
				}
				braceStack[braceStack.length - 1]--;
			}
			i++;
		} else {
			i++;
		}
	}
	return out.join("");
}

/** Nesting depth of ( [ { at every index of `code` (comments and strings already blanked). */
function depthMap(code: string): number[] {
	const depths: number[] = [];
	let depth = 0;
	for (const c of code) {
		if (c === ")" || c === "]" || c === "}") depth = Math.max(0, depth - 1);
		depths.push(depth);
		if (c === "(" || c === "[" || c === "{") depth++;
	}
	return depths;
}

interface Structure {
	/** Index and length of the `export default` span, when there is exactly one and nothing else is refused. */
	exportDefault?: { index: number; length: number };
	problem?: string;
}

/** Looks at the top level of the body: one `export default` of a function, no `import`, no other `export`, no `await`. */
function inspectBody(code: string): Structure {
	const depths = depthMap(code);
	const defaults: { index: number; length: number }[] = [];
	for (const match of code.matchAll(/\bexport\b(\s+default\b)?/g)) {
		if (depths[match.index] !== 0) continue;
		if (match[1] === undefined) return { problem: "only one export default; no import" };
		defaults.push({ index: match.index, length: match[0].length });
	}
	for (const match of code.matchAll(/\bimport\b\s*([^\s])?/g)) {
		if (depths[match.index] !== 0) continue;
		if (match[1] !== "(" && match[1] !== ".") return { problem: "only one export default; no import" };
	}
	if (defaults.length === 0) return { problem: "no export default" };
	if (defaults.length > 1) return { problem: "only one export default; no import" };
	const exportDefault = defaults[0]!;
	const afterExport = code.slice(exportDefault.index + exportDefault.length);
	if (
		!/^\s*(?:(?:async\s+)?function\b|async\b\s*(?:\(|[A-Za-z_$][\w$]*\s*=>)|\(|[A-Za-z_$][\w$]*\s*=>)/.test(
			afterExport,
		)
	) {
		return { problem: "export default must be a function (async function, async arrow or plain function)" };
	}
	// Top-level await: allowed only in the body of an expression arrow of the export default (`async () => await x`).
	let arrowAtTop = false;
	for (let i = exportDefault.index; i < code.length; i++) {
		if (depths[i] !== 0) continue;
		if (code[i] === ";") arrowAtTop = false;
		else if (code[i] === "=" && code[i + 1] === ">") arrowAtTop = true;
		else if (code.startsWith("await", i) && !/[\w$]/.test(code[i - 1] ?? "") && !/[\w$]/.test(code[i + 5] ?? "")) {
			if (!arrowAtTop) return { problem: "no top-level await" };
		}
	}
	for (const match of code.matchAll(/\bawait\b/g)) {
		if (match.index < exportDefault.index && depths[match.index] === 0) return { problem: "no top-level await" };
	}
	return { exportDefault };
}

function collapse(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

/** Reads `{type}` at the start of `text`, with nested braces. */
function takeBraced(text: string): { value: string; rest: string } | undefined {
	if (!text.startsWith("{")) return undefined;
	let depth = 0;
	for (let i = 0; i < text.length; i++) {
		if (text[i] === "{") depth++;
		else if (text[i] === "}") {
			depth--;
			if (depth === 0) return { value: collapse(text.slice(1, i)), rest: text.slice(i + 1).trimStart() };
		}
	}
	return undefined;
}

function parseParam(text: string): CodemodeTemplateParam {
	let rest = text.trim();
	let type = "";
	const braced = takeBraced(rest);
	if (braced !== undefined) {
		type = braced.value;
		rest = braced.rest;
	}
	let name: string;
	let optional = false;
	let defaultValue: string | undefined;
	if (rest.startsWith("[")) {
		let depth = 0;
		let end = rest.length;
		for (let i = 0; i < rest.length; i++) {
			if (rest[i] === "[") depth++;
			else if (rest[i] === "]") {
				depth--;
				if (depth === 0) {
					end = i;
					break;
				}
			}
		}
		const inner = rest.slice(1, end);
		const eq = inner.indexOf("=");
		name = (eq === -1 ? inner : inner.slice(0, eq)).trim();
		if (eq !== -1) defaultValue = inner.slice(eq + 1).trim();
		optional = true;
		rest = rest.slice(end + 1);
	} else {
		const token = /^\S+/.exec(rest)?.[0] ?? "";
		name = token;
		rest = rest.slice(token.length);
	}
	const description = collapse(rest.replace(/^\s*-\s*/, ""));
	return { name, type, description, optional, ...(defaultValue === undefined ? {} : { defaultValue }) };
}

const PARAMS_NAME = /^params(\.[\w$]+)*$/;

function renderSignature(name: string, params: CodemodeTemplateParam[], returns: string | undefined): string {
	const fields = params.filter((param) => /^params\.[\w$]+$/.test(param.name));
	const args =
		fields.length === 0
			? "(params?)"
			: `({ ${fields
					.map(
						(param) =>
							`${param.name.slice("params.".length)}${param.optional ? "?" : ""}: ${param.type || "unknown"}`,
					)
					.join(", ")} })`;
	const promise = returns === undefined ? undefined : /^Promise<([\s\S]*)>$/.exec(returns.trim());
	const returnType = promise === null || promise === undefined ? returns?.trim() : promise[1]!.trim();
	return `${name}${args}${returnType ? `: ${returnType}` : ""}`;
}

function summaryOf(description: string): string {
	const end = description.search(/\.(\s|$)/);
	const sentence = end === -1 ? description : description.slice(0, end);
	return sentence.length > 100 ? sentence.slice(0, 100).trimEnd() : sentence;
}

/** Parses one template file. Never throws and never runs the template. */
export function parseTemplate(input: ParseTemplateInput): ParseTemplateResult {
	const { text, path } = input;
	const diagnostics: string[] = [];
	const warnings: string[] = [];
	const skip = (reason: string): ParseTemplateResult => ({ diagnostics: [`${path}: ${reason}`], warnings });

	if (Buffer.byteLength(text, "utf8") > MAX_TEMPLATE_BYTES) return skip("larger than 64 KiB");

	// Header: the first block comment, after whitespace and an optional `#!` line.
	let start = 0;
	if (text.startsWith("#!")) {
		const eol = text.indexOf("\n");
		start = eol === -1 ? text.length : eol + 1;
	}
	while (start < text.length && /\s/.test(text[start]!)) start++;
	if (!text.startsWith("/**", start) || text.startsWith("/**/", start)) return skip("no JSDoc header");
	const close = text.indexOf("*/", start + 3);
	if (close === -1) return skip("no JSDoc header");
	const headerEnd = close + 2;
	const header = text.slice(start, headerEnd);
	const body = text.slice(headerEnd);

	// Header fields.
	const lines = text
		.slice(start + 3, close)
		.split("\n")
		.map((line) => line.replace(/^\s*\*? ?/, ""));
	const descriptionLines: string[] = [];
	const tagBlocks: string[][] = [];
	for (const line of lines) {
		if (/^\s*@\w+/.test(line)) tagBlocks.push([line.trim()]);
		else if (tagBlocks.length > 0) tagBlocks[tagBlocks.length - 1]!.push(line);
		else descriptionLines.push(line);
	}
	const description = collapse(descriptionLines.join(" "));
	if (description === "") return skip("no description in the JSDoc header");
	if (input.rejectTodo && /\bTODO\b/.test(description)) return skip("the description still says TODO");

	const params: CodemodeTemplateParam[] = [];
	let returns: { type: string; description: string } | undefined;
	const tags: string[] = [];
	for (const block of tagBlocks) {
		const raw = block.join("\n").trimEnd();
		const tag = /^@(\w+)\s*([\s\S]*)$/.exec(raw)!;
		const tagName = tag[1]!;
		const rest = tag[2]!;
		if (tagName === "param") {
			params.push(parseParam(collapse(rest)));
		} else if (tagName === "returns" || tagName === "return") {
			let remaining = collapse(rest);
			let type = "";
			const braced = takeBraced(remaining);
			if (braced !== undefined) {
				type = braced.value;
				remaining = braced.rest;
			}
			returns = { type, description: remaining.replace(/^-\s*/, "") };
		} else {
			tags.push(raw);
		}
	}

	// Body.
	const noComments = mask(body, false);
	const code = mask(body, true);
	const structure = inspectBody(code);
	if (structure.problem !== undefined || structure.exportDefault === undefined) {
		return skip(structure.problem ?? "no export default");
	}
	if (/\btemplates\b/.test(noComments)) return skip("templates cannot call templates");

	const { index, length } = structure.exportDefault;
	const transformedBody = `${body.slice(0, index)}__template =${body.slice(index + length)}`;
	const withoutShebang = text.startsWith("#!") ? text.slice(0, start).replace(/[^\n]/g, " ") : text.slice(0, start);
	const inner = `let __template; ${withoutShebang}${header}${transformedBody}\n;\n return __template;`;
	const wrapped = `((tools, console) => { ${inner} })`;
	try {
		// Parse only: nothing is called. The body is parsed on its own as a function body, so that a stray closing
		// bracket (`}), (globalThis.x = 1), (() => {`) cannot end the wrapper early and run code outside it: a body
		// that is not complete by itself is a syntax error here.
		new AsyncFunction("tools", "console", inner);
		new AsyncFunction(wrapped);
	} catch (error) {
		return skip(`syntax error: ${error instanceof Error ? error.message : String(error)}`);
	}

	if (!params.some((param) => PARAMS_NAME.test(param.name))) {
		warnings.push(`warning: ${path}: no @param in the params.<name> form; the signature shows (params?)`);
	}
	const name = toCodemodeIdentifier(input.fileName);
	const words = [...new Set(reachWords(body))];
	const template: CodemodeTemplate = {
		...(input.namespace === undefined ? {} : { namespace: input.namespace }),
		name,
		rawName: input.fileName,
		summary: summaryOf(description),
		description,
		params,
		...(returns === undefined ? {} : { returns }),
		tags,
		signature: renderSignature(name, params, returns?.type),
		header,
		source: text,
		wrapped,
		origin: input.origin,
		path,
		words,
	};
	return { template, diagnostics, warnings };
}

/**
 * The words of `code` for reach analysis: each word, with dotted chains joined by `__`
 * (`tools.mcp.docs.search` gives `tools__mcp__docs__search`).
 */
export function reachWords(code: string): string[] {
	return (code.match(/\w+(?:\s*\.\s*\w+)*/g) ?? []).map((chain) => chain.replace(/\s*\.\s*/g, "__"));
}

/** `ns.name`, or `name` for a template in no namespace. */
export function templateDottedName(template: CodemodeTemplate): string {
	return template.namespace === undefined ? template.name : `${template.namespace}.${template.name}`;
}

/**
 * The lookup block of layer 2 (spec section 4). `callPath` is the call prefix without the template name:
 * `templates.mcp__tickets` for a namespace, `templates` for templates in no namespace.
 */
export function renderTemplateBlock(templates: readonly CodemodeTemplate[], callPath: string): string {
	const lines = [`Templates (call as ${callPath}.<name>(params)):`];
	for (const template of templates) {
		lines.push(`- ${template.signature}`, `  ${template.description}`);
		const params = template.params.map((param) => {
			const note =
				param.defaultValue !== undefined ? ` (default ${param.defaultValue})` : param.optional ? " (optional)" : "";
			return `${param.name}${note}${param.description ? `: ${param.description}` : ""}`;
		});
		if (params.length > 0) lines.push(`  ${params.join("   ")}`);
		for (const tag of template.tags) lines.push(...tag.split("\n").map((line) => `  ${line}`));
		lines.push(`  Source: await templateSource("${templateDottedName(template)}")`);
	}
	return lines.join("\n");
}
