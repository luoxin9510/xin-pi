// One memory file (spec 02 section 3): a small frontmatter of flat `key: value` lines, then a Markdown body. A hand
// written reader for exactly this subset, so a file the owner edits wrongly gets a precise error. Unknown keys are kept
// verbatim and written back, so a later spec adds a field without a migration.

import type { Layer } from "./paths.ts";

export const TYPES = ["user", "feedback", "project", "reference"] as const;
export const ORIGINS = ["told", "observed"] as const;
export type MemoryType = (typeof TYPES)[number];
export type Origin = (typeof ORIGINS)[number];

export interface Memory {
	name: string;
	description: string;
	type: MemoryType;
	origin: Origin;
	evidence?: string;
	check?: string;
	session?: string;
	created: string;
	updated: string;
	/** `YYYY-MM-DD`: the memory is due for review on this day (spec 04 section 1). Absent for a told user or feedback memory. */
	reviewAfter?: string;
	/** `YYYY-MM-DD` of the last confirmation (the owner, or the model after a check). */
	confirmed?: string;
	/** Paths the memory names that existed when it was saved (spec 04 section 2): relative to the project root, or absolute with `~`. */
	anchors?: string[];
	/** The reason for doubting the memory, one line. The frozen index shows it only when `suspectFrom` is owner or session. */
	suspect?: string;
	/** Where the flag came from (decision 53): the owner, a session that read no outside content, or a tainted one. */
	suspectFrom?: SuspectFrom;
	/** Unknown keys, in file order, with their raw value text. */
	extra: Array<[string, string]>;
	body: string;
}

/** A memory with the place it lives in. */
export interface Stored extends Memory {
	layer: Layer;
}

const FREE_TEXT = new Set(["description", "evidence", "check", "suspect"]);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export const SUSPECT_FROM = ["owner", "session", "tainted"] as const;
export type SuspectFrom = (typeof SUSPECT_FROM)[number];

export type ParseResult = { memory: Memory } | { error: string };

function unquote(raw: string, lineNo: number): string | { error: string } {
	if (!raw.startsWith('"')) return raw;
	try {
		const value = JSON.parse(raw);
		if (typeof value !== "string") return { error: `line ${lineNo}: not a string` };
		return value;
	} catch {
		return { error: `line ${lineNo}: unterminated or invalid quoted string` };
	}
}

/** `["a/b.ts"]`, or the older `[{"path": "a/b.ts"}]` (an eval fixture's form); undefined when it is neither. */
function parseAnchors(raw: string): string[] | undefined {
	try {
		const value: unknown = JSON.parse(raw);
		if (!Array.isArray(value)) return undefined;
		const out: string[] = [];
		for (const item of value) {
			const path = typeof item === "string" ? item : (item as { path?: unknown } | null)?.path;
			if (typeof path !== "string" || path === "" || path.includes("\n")) return undefined;
			out.push(path);
		}
		return out;
	} catch {
		return undefined;
	}
}

export function parseMemory(text: string): ParseResult {
	const lines = text.split("\n");
	if (lines[0]?.trim() !== "---") return { error: "line 1: the file must start with ---" };
	let end = -1;
	for (let i = 1; i < lines.length; i++) {
		if (lines[i]?.trim() === "---") {
			end = i;
			break;
		}
	}
	if (end === -1) return { error: "no closing --- after the frontmatter" };
	const values = new Map<string, string>();
	const extra: Array<[string, string]> = [];
	for (let i = 1; i < end; i++) {
		const line = lines[i] ?? "";
		if (line.trim() === "") continue;
		const colon = line.indexOf(":");
		if (colon === -1) return { error: `line ${i + 1}: no colon` };
		const key = line.slice(0, colon).trim();
		if (!KEY_RE.test(key)) return { error: `line ${i + 1}: bad key "${key.slice(0, 40)}"` };
		const raw = line.slice(colon + 1).trim();
		const known = [
			"name",
			"description",
			"type",
			"origin",
			"evidence",
			"check",
			"session",
			"created",
			"updated",
			"review_after",
			"confirmed",
			"anchors",
			"suspect",
			"suspect_from",
		];
		if (known.includes(key)) {
			if (values.has(key)) return { error: `line ${i + 1}: duplicate key ${key}` };
			// `anchors` is a JSON list, not a string: it is parsed below.
			const value = key === "anchors" ? raw : unquote(raw, i + 1);
			if (typeof value !== "string") return value;
			values.set(key, value);
		} else extra.push([key, raw]);
	}
	for (const key of ["name", "description", "type", "origin"]) {
		if (!values.get(key)) return { error: `missing ${key}` };
	}
	const type = values.get("type") as string;
	const origin = values.get("origin") as string;
	if (!(TYPES as readonly string[]).includes(type)) return { error: `type must be one of ${TYPES.join(", ")}` };
	if (!(ORIGINS as readonly string[]).includes(origin)) return { error: `origin must be told or observed` };
	const body = lines.slice(end + 1).join("\n");
	const memory: Memory = {
		name: values.get("name") as string,
		description: values.get("description") as string,
		type: type as MemoryType,
		origin: origin as Origin,
		created: values.get("created") ?? "",
		updated: values.get("updated") ?? "",
		extra,
		body,
	};
	for (const key of ["evidence", "check", "session", "suspect"] as const) {
		const value = values.get(key);
		if (value !== undefined) memory[key] = value;
	}
	// An unknown `suspect_from` value reads as absent: the mark then shows bare.
	const from = values.get("suspect_from");
	if (from !== undefined && (SUSPECT_FROM as readonly string[]).includes(from))
		memory.suspectFrom = from as SuspectFrom;
	for (const [key, field] of [
		["review_after", "reviewAfter"],
		["confirmed", "confirmed"],
	] as const) {
		const value = values.get(key);
		if (value === undefined) continue;
		if (!DATE_RE.test(value)) return { error: `${key} must be a date like 2026-11-30` };
		memory[field] = value;
	}
	const anchors = values.get("anchors");
	if (anchors !== undefined) {
		const list = parseAnchors(anchors);
		if (list === undefined) return { error: 'anchors must be a JSON list of paths, like ["src/a.ts"]' };
		if (list.length > 0) memory.anchors = list;
	}
	return { memory };
}

const needsQuote = (key: string, value: string): boolean =>
	FREE_TEXT.has(key) || /[\n"]|^\s|\s$|^[[{>|&*!%@`#-]/.test(value) || value === "";

const field = (key: string, value: string): string =>
	`${key}: ${needsQuote(key, value) ? JSON.stringify(value) : value}`;

export function renderMemory(memory: Memory): string {
	const lines = [
		"---",
		field("name", memory.name),
		field("description", memory.description),
		field("type", memory.type),
		field("origin", memory.origin),
	];
	if (memory.evidence !== undefined) lines.push(field("evidence", memory.evidence));
	if (memory.check !== undefined) lines.push(field("check", memory.check));
	if (memory.session !== undefined) lines.push(field("session", memory.session));
	lines.push(field("created", memory.created), field("updated", memory.updated));
	if (memory.reviewAfter !== undefined) lines.push(`review_after: ${memory.reviewAfter}`);
	if (memory.confirmed !== undefined) lines.push(`confirmed: ${memory.confirmed}`);
	if (memory.anchors !== undefined && memory.anchors.length > 0)
		lines.push(`anchors: ${JSON.stringify(memory.anchors)}`);
	if (memory.suspect !== undefined) lines.push(field("suspect", memory.suspect));
	if (memory.suspect !== undefined && memory.suspectFrom !== undefined)
		lines.push(`suspect_from: ${memory.suspectFrom}`);
	for (const [key, raw] of memory.extra) lines.push(`${key}: ${raw}`);
	lines.push("---");
	const body = memory.body.endsWith("\n") ? memory.body : `${memory.body}\n`;
	return `${lines.join("\n")}\n${body}`;
}

/** The value of an unknown key (raw text), or undefined. */
export function extraValue(memory: Memory, key: string): string | undefined {
	return memory.extra.find(([k]) => k === key)?.[1];
}

/** A raw extra value that holds a JSON string, decoded; the raw text otherwise. */
export function extraText(memory: Memory, key: string): string | undefined {
	const raw = extraValue(memory, key);
	if (raw === undefined) return undefined;
	if (raw.startsWith('"')) {
		try {
			const value = JSON.parse(raw);
			if (typeof value === "string") return value;
		} catch {}
	}
	return raw;
}

export function setExtra(memory: Memory, key: string, raw: string | undefined): void {
	memory.extra = memory.extra.filter(([k]) => k !== key);
	if (raw !== undefined) memory.extra.push([key, raw]);
}

/** One line of a layer's derived `MEMORY.md`: no age and no marks, so it changes only when the memory does. */
export function indexLine(memory: Pick<Memory, "name" | "type" | "origin" | "updated" | "description">): string {
	return `- [${memory.name}](${memory.name}.md) ${memory.type}, ${memory.origin}, ${memory.updated}: ${memory.description}`;
}

const byCreated = (a: Memory, b: Memory) =>
	a.created === b.created ? (a.name < b.name ? -1 : 1) : a.created < b.created ? -1 : 1;

/** The derived `MEMORY.md` of a layer. */
export function renderIndex(memories: readonly Memory[]): string {
	if (memories.length === 0) return "";
	return `${[...memories].sort(byCreated).map(indexLine).join("\n")}\n`;
}

export const sortMemories = <T extends Memory>(memories: readonly T[]): T[] => [...memories].sort(byCreated);
