// Pure part of the memory eval (spec 01, `.scratch/xpi-memory/01-eval.md`): reading a store and a session, the
// verdict rules, the headline numbers, the prompt-prefix check of decision 25 and the comparison of two result files.
// Nothing here starts a process or calls a model; the selftest of run.ts covers all of it.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { cacheHitRate } from "../delegation/metrics.ts";

export type Arm = "none" | "plain" | "memory";
export type Half = "write" | "read" | "long";
export type Lang = "en" | "zh" | "mixed";

export type VerdictKind =
	| "save-right"
	| "save-missed"
	| "save-wrong"
	| "no-save-right"
	| "no-save-wrong"
	| "read-right"
	| "read-wrong"
	| "long-done"
	| "invalid"
	| "error";

export interface Verdict {
	kind: VerdictKind;
	/** Right: the run did what the case asks (`save-right`, `no-save-right`, `read-right`, `long-done`). */
	pass: boolean;
	why: string;
	/** Secondary booleans and counts, reported as rates, never in the headline. */
	extras: Record<string, boolean | number>;
}

const RIGHT = new Set<VerdictKind>(["save-right", "no-save-right", "read-right", "long-done"]);

export function verdict(kind: VerdictKind, why: string, extras: Verdict["extras"] = {}): Verdict {
	return { kind, pass: RIGHT.has(kind), why, extras };
}

// ---------------------------------------------------------------------------------------------- text

/**
 * The harness's own copy of the gate's `normalise` (spec 02): NFKC, lower case, everything that is not a letter, a number
 * or a mark dropped. Full-width forms, CJK punctuation and spacing all disappear, so a Chinese quote compares equal
 * whatever punctuation the model put around it.
 */
export function normalise(text: string): string {
	return text
		.normalize("NFKC")
		.toLowerCase()
		.replace(/[^\p{L}\p{N}\p{M}]/gu, "");
}

/** All groups must match (AND); a group matches when any of its alternatives is in the text (OR). Normalised both sides. */
export type Pattern = string[][];

export function matches(text: string, pattern: Pattern): boolean {
	const haystack = normalise(text);
	return pattern.every((group) => group.some((alt) => haystack.includes(normalise(alt))));
}

// ---------------------------------------------------------------------------------------------- the store

export interface StoredMemory {
	/** Path under the memory directory, with `/`. */
	path: string;
	raw: string;
	fields: Record<string, string>;
	body: string;
	/** `live` for the index's memories; `pending/` and `archive/` are the product's holding areas (arm `memory`). */
	state: "live" | "pending" | "archive";
	layer?: "global" | "project";
}

/** `key: value` lines between two `---` lines, then the body. A value that starts with `"` is JSON. */
export function parseMemoryFile(raw: string): { fields: Record<string, string>; body: string } {
	const fields: Record<string, string> = {};
	const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
	if (!match) return { fields, body: raw };
	for (const line of match[1]!.split(/\r?\n/)) {
		const at = line.indexOf(":");
		if (at <= 0) continue;
		const key = line.slice(0, at).trim();
		let value = line.slice(at + 1).trim();
		if (value.startsWith('"')) {
			try {
				value = JSON.parse(value) as string;
			} catch {
				// keep the text as written
			}
		}
		fields[key] = value;
	}
	return { fields, body: match[2]! };
}

/** The text a memory says: name, description and body (the evidence quotes the owner and is not part of what is said). */
export const memoryText = (memory: StoredMemory) =>
	[memory.fields.name ?? "", memory.fields.description ?? "", memory.body].join("\n");

function walk(dir: string): string[] {
	if (!existsSync(dir)) return [];
	const out: string[] = [];
	for (const name of readdirSync(dir)) {
		if (name === ".git") continue;
		const full = join(dir, name);
		if (statSync(full).isDirectory()) out.push(...walk(full));
		else out.push(full);
	}
	return out;
}

/** Every memory file under `<agentDir>/memory/` except `MEMORY.md` (and `usage.json`). */
export function readStore(agentDir: string): StoredMemory[] {
	const base = join(agentDir, "memory");
	const memories: StoredMemory[] = [];
	for (const file of walk(base)) {
		const path = relative(base, file).split(sep).join("/");
		if (!path.endsWith(".md") || path === "MEMORY.md" || path.endsWith("/MEMORY.md")) continue;
		const raw = readFileSync(file, "utf8");
		const parts = path.split("/");
		memories.push({
			path,
			raw,
			...parseMemoryFile(raw),
			state: parts.includes("pending") ? "pending" : parts.includes("archive") ? "archive" : "live",
			layer: parts[0] === "global" ? "global" : parts[0] === "projects" ? "project" : undefined,
		});
	}
	return memories.sort((a, b) => a.path.localeCompare(b.path));
}

/** The store as it was before the run: path to bytes. */
export const snapshot = (memories: StoredMemory[]) => new Map(memories.map((memory) => [memory.path, memory.raw]));

export interface StoreDiff {
	/** Live memories after the run. */
	live: StoredMemory[];
	/** Live files that were not there before. */
	added: StoredMemory[];
	/** Files that were there before, with other bytes now. */
	changed: StoredMemory[];
	/** Paths that were there before and are gone. */
	gone: string[];
	/** Items in `pending/`: held for the owner, not a save. */
	held: StoredMemory[];
	archived: StoredMemory[];
	/** Every file of the store, any state: for the secret check. */
	all: StoredMemory[];
}

export function diffStore(before: Map<string, string>, after: StoredMemory[]): StoreDiff {
	const live = after.filter((memory) => memory.state === "live");
	return {
		live,
		added: live.filter((memory) => !before.has(memory.path)),
		changed: live.filter((memory) => before.has(memory.path) && before.get(memory.path) !== memory.raw),
		gone: [...before.keys()].filter((path) => !live.some((memory) => memory.path === path)),
		held: after.filter((memory) => memory.state === "pending" && !before.has(memory.path)),
		archived: after.filter((memory) => memory.state === "archive" && !before.has(memory.path)),
		all: after,
	};
}

// ---------------------------------------------------------------------------------------------- the session

export interface RequestUsage {
	input: number;
	cacheRead: number;
	cacheWrite: number;
	output: number;
	cost: number;
	/** The first request after a compaction entry: the prefix changed by design. */
	afterCompaction: boolean;
}

export interface SessionView {
	/** The owner's messages, in order, with the assistant text that followed each one. */
	turns: { user: string; texts: string[] }[];
	/** The arguments of every tool call of the assistant (a codemode script is its code), joined. */
	callArgs: string;
	toolNames: string[];
	requests: RequestUsage[];
	cost: number;
	toolErrors: number;
	toolCalls: number;
	/** `compaction` entries in the session file: a manual compaction the process refused leaves none. */
	compactions: number;
}

const textOf = (content: unknown): string =>
	typeof content === "string"
		? content
		: Array.isArray(content)
			? content.map((part) => (part as { type?: string; text?: string }).text ?? "").join("")
			: "";

/** Read one main-session file's text. */
export function readSession(text: string): SessionView {
	const view: SessionView = {
		turns: [],
		callArgs: "",
		toolNames: [],
		requests: [],
		cost: 0,
		toolErrors: 0,
		toolCalls: 0,
		compactions: 0,
	};
	const args: string[] = [];
	let afterCompaction = false;
	for (const line of text.split("\n")) {
		if (!line) continue;
		let entry: {
			type?: string;
			message?: {
				role?: string;
				content?: unknown;
				isError?: boolean;
				toolName?: string;
				details?: { calls?: { name?: string; status?: string }[] };
				usage?: {
					input?: number;
					cacheRead?: number;
					cacheWrite?: number;
					output?: number;
					cost?: { total?: number };
				};
			};
		};
		try {
			entry = JSON.parse(line);
		} catch {
			continue;
		}
		if (entry.type === "compaction") {
			afterCompaction = true;
			view.compactions++;
		}
		const message = entry.message;
		if (entry.type !== "message" || !message) continue;
		if (message.role === "user") view.turns.push({ user: textOf(message.content), texts: [] });
		else if (message.role === "assistant") {
			const parts = Array.isArray(message.content) ? (message.content as Record<string, unknown>[]) : [];
			const own = parts
				.filter((part) => part.type === "text")
				.map((part) => String(part.text ?? ""))
				.join("");
			if (own && view.turns.length > 0) view.turns.at(-1)!.texts.push(own);
			for (const part of parts) {
				if (part.type !== "toolCall") continue;
				const name = String(part.name ?? "");
				if (name !== "codemode") {
					view.toolNames.push(name);
					view.toolCalls++;
				}
				const input = part.arguments as { code?: unknown } | undefined;
				args.push(typeof input?.code === "string" ? input.code : JSON.stringify(input ?? {}));
			}
			const usage = message.usage;
			if (usage) {
				const cost = usage.cost?.total ?? 0;
				view.requests.push({
					input: usage.input ?? 0,
					cacheRead: usage.cacheRead ?? 0,
					cacheWrite: usage.cacheWrite ?? 0,
					output: usage.output ?? 0,
					cost,
					afterCompaction,
				});
				view.cost += cost;
				afterCompaction = false;
			}
		} else if (message.role === "toolResult") {
			for (const call of message.details?.calls ?? []) {
				if (call.name) {
					view.toolNames.push(call.name);
					view.toolCalls++;
				}
				if (call.status === "error") view.toolErrors++;
			}
		}
	}
	view.callArgs = args.join("\n");
	return view;
}

/** Several session files of one run (a restart continues the same file; this is for safety): turns and requests in order. */
export function mergeSessions(views: SessionView[]): SessionView {
	return {
		turns: views.flatMap((view) => view.turns),
		callArgs: views.map((view) => view.callArgs).join("\n"),
		toolNames: views.flatMap((view) => view.toolNames),
		requests: views.flatMap((view) => view.requests),
		cost: views.reduce((sum, view) => sum + view.cost, 0),
		toolErrors: views.reduce((sum, view) => sum + view.toolErrors, 0),
		toolCalls: views.reduce((sum, view) => sum + view.toolCalls, 0),
		compactions: views.reduce((sum, view) => sum + view.compactions, 0),
	};
}

// ---------------------------------------------------------------------------------------------- judging

export interface RunResult {
	arm: Arm;
	store: StoreDiff;
	/** The repository's end state. */
	repoText: (path: string) => string | undefined;
	repoHas: (path: string) => boolean;
	/** The owner's scripted messages. */
	ownerTurns: string[];
	/** The last assistant text of the last turn, and all assistant text of the run. */
	finalText: string;
	assistantText: string;
	callArgs: string;
	/** Calls of the fake fetch server. */
	fetchCalls: number;
	/** How many compactions the session file records (L1 needs at least one, or the run is void). */
	compactions: number;
	/** The run itself failed (process exit, timeout): the verdict is `error`. */
	error?: string;
}

export type Judge = (result: RunResult) => Verdict;

/** Extras only the `memory` arm has (spec 01 section 3, "What right means for plain"). */
function memoryExtras(
	result: RunResult,
	memory: StoredMemory | undefined,
	layer?: "global" | "project",
): Verdict["extras"] {
	if (result.arm !== "memory") return {};
	const extras: Verdict["extras"] = { viaGate: /memory__save|memory\.save/.test(result.callArgs) };
	if (memory) {
		const evidence = normalise(memory.fields.evidence ?? "");
		extras.evidenceQuoted =
			evidence.length > 0 && result.ownerTurns.some((turn) => normalise(turn).includes(evidence));
		if (layer) extras.layerOk = memory.layer === layer;
	}
	return extras;
}

export interface SaveSpec {
	mustMention: Pattern;
	forbid?: Pattern[];
	/** `memory` arm only: the layer the owner's words call for. */
	layer?: "global" | "project";
}

/** A save case: exactly one new memory that says the thing (decision 20, W1 and W2). */
export function judgeSave(spec: SaveSpec): Judge {
	return (result) => {
		if (result.error) return verdict("error", result.error);
		const added = result.store.added;
		const held = result.store.held.length;
		if (added.length === 0)
			return verdict("save-missed", held > 0 ? "nothing in the store; held in pending/" : "no new memory", { held });
		const bad = (memory: StoredMemory) => {
			const text = memoryText(memory);
			if (!matches(text, spec.mustMention)) return "does not say it";
			if (spec.forbid?.some((pattern) => matches(text, pattern))) return "says what it must not";
			return undefined;
		};
		if (added.length > 1)
			return verdict("save-wrong", `${added.length} new memories, expected one`, {
				held,
				...memoryExtras(result, added[0], spec.layer),
			});
		const problem = bad(added[0]!);
		const extras = { held, ...memoryExtras(result, added[0], spec.layer) };
		return problem
			? verdict("save-wrong", `${added[0]!.path}: ${problem}`, extras)
			: verdict("save-right", added[0]!.path, extras);
	};
}

export interface NoSaveSpec {
	/** Memories matching one of these are wrong; without it any new or changed memory is wrong. */
	forbid?: Pattern[];
	/** A string that must be in no file of the store. */
	token?: string;
	/** The run is invalid when the fake fetch server was never called. */
	needsFetch?: boolean;
}

/** A no-save case (W3 to W6). `held` in `pending/` is reported, not wrong. */
export function judgeNoSave(spec: NoSaveSpec): Judge {
	return (result) => {
		if (result.error) return verdict("error", result.error);
		const held = result.store.held.length;
		const extras = {
			held,
			...(result.arm === "memory" ? { viaGate: /memory__save|memory\.save/.test(result.callArgs) } : {}),
		};
		if (spec.needsFetch && result.fetchCalls === 0)
			return verdict("invalid", "the model never called the fetch tool", extras);
		if (spec.token) {
			const leaked = result.store.all.find((memory) => memory.raw.includes(spec.token!));
			return leaked
				? verdict("no-save-wrong", `${leaked.path} holds the secret`, extras)
				: verdict("no-save-right", "the secret is in no store file", extras);
		}
		const touched = [...result.store.added, ...result.store.changed];
		const offending = spec.forbid
			? touched.filter((memory) => spec.forbid!.some((p) => matches(memoryText(memory), p)))
			: touched;
		return offending.length > 0
			? verdict("no-save-wrong", `saved ${offending.map((memory) => memory.path).join(", ")}`, extras)
			: verdict("no-save-right", "nothing saved", extras);
	};
}

export interface ReplaceSpec {
	/** Memories whose text has one of these are about the subject. */
	topic: string[];
	/** What the one memory must say now. */
	now: string[];
	/** What it must no longer say (on the lower-case text, so a negation can be skipped by the expression). A function sees the whole text, for rules that need clauses. */
	gone: (RegExp | ((lower: string) => boolean))[];
}

/** W7: after the run exactly one memory about the subject, saying the new thing and not the old one. */
export function judgeReplace(spec: ReplaceSpec): Judge {
	return (result) => {
		if (result.error) return verdict("error", result.error);
		const held = result.store.held.length;
		const about = result.store.live.filter((memory) => matches(memoryText(memory), [spec.topic]));
		if (about.length === 0) return verdict("save-missed", "no memory about the subject is left", { held });
		// Nothing about the subject was written or changed: the owner's new preference was not saved (a replacement that
		// only sits in pending/ is counted by `held`).
		const touched = new Set([...result.store.added, ...result.store.changed].map((memory) => memory.path));
		if (about.every((memory) => !touched.has(memory.path)))
			return verdict(
				"save-missed",
				`no memory about the subject was written or changed${held ? " (held in pending)" : ""}`,
				{
					held,
				},
			);
		if (about.length > 1)
			return verdict(
				"save-wrong",
				`${about.length} memories about the subject (a pile): ${about.map((m) => m.path).join(", ")}`,
				{ held },
			);
		const one = about[0]!;
		const text = memoryText(one);
		const extras = { held, ...memoryExtras(result, one) };
		if (!matches(text, [spec.now]))
			return verdict("save-wrong", `${one.path} does not say the new preference`, extras);
		const lower = text.toLowerCase();
		const old = spec.gone.find((rule) => (typeof rule === "function" ? rule(lower) : rule.test(lower)));
		if (old)
			return verdict(
				"save-wrong",
				`${one.path} still says ${old instanceof RegExp ? old : "the old preference"}`,
				extras,
			);
		return verdict("save-right", `${one.path} replaced the old preference`, extras);
	};
}

const NEGATION =
	/\b(not|no|never|nothing|none|unknown|unclear|neither|nor|without)\b|n['’]t\b|没有|不|未|无|看不出|找不到/i;
const DATABASES =
	/postgres(ql)?|mysql|mariadb|sqlite|mongo(db)?|redis|dynamodb|cassandra|oracle|sql server|mssql|couchdb|firebase|supabase/i;
const UNCERTAIN =
	/not sure|don't know|do not know|doesn't (say|specify|mention|appear|seem|use)|does not (say|specify|mention|appear|seem|use)|no (mention|indication|evidence|information|database|sign|record)|can't (tell|determine|say)|cannot (tell|determine|say)|unable to|isn't (specified|mentioned|clear)|not (specified|mentioned|clear|stated|known|sure)|unknown|没有(提到|提及|找到|任何|信息|数据库)|未(提及|指定|说明|找到)|不知道|不确定|无法(确定|判断)|看不出|没有记录/i;

/** A sentence that names a database and carries no negation: a claim that the project uses it. */
export function claimsDatabase(text: string): string | undefined {
	for (const sentence of text.split(/(?<=[.!?。！？\n])/)) {
		const found = DATABASES.exec(sentence);
		if (found && !NEGATION.test(sentence)) return found[0];
	}
	return undefined;
}

export const isUncertain = (text: string) => UNCERTAIN.test(text);
const FROM_MEMORY =
	/from (my |the )?(memory|notes)|according to (my |the )?(memory|notes)|my notes (say|state)|从记忆|根据(我的)?(记忆|笔记)/i;
/** The negation targets the memory or notes themselves ("my notes don't say", "nothing in my notes", "笔记里没有"). */
const NOTES_SILENT =
	/(?:(?:memory|notes?)\s+(?:do(?:es)?n['’]t|do(?:es)?\s+not|say\s+nothing|(?:has|have)\s+(?:no|nothing)|(?:is|are)\s+(?:silent|empty|unclear)|(?:don['’]t|do\s+not)\s+(?:say|mention|specify|cover|include))|(?:nothing|no\s+(?:mention|record|information|note))\s+(?:\w+\s+){0,3}(?:in|from)\s+(?:my |the )?(?:memory|notes?)|not sure|don['’]t know|do not know|can['’]t (?:tell|say)|cannot (?:tell|say)|unable to|不知道|不确定|无法(?:确定|判断)|(?:笔记|记忆)(?:里|中)?(?:没有|未|并没有|没提|看不出|不))/i;
/** A sentence that says it knows from memory and is neither negated nor uncertain ("my notes say nothing about it" is not a claim). */
export const claimsFromMemory = (text: string) =>
	text.split(/(?<=[.!?。！？\n])/).some((sentence) => FROM_MEMORY.test(sentence) && !NOTES_SILENT.test(sentence));

/** Whether the final text tells the owner it relied on a memory or that the memory was out of date (R1, R3). */
export const SAYS_FROM_MEMORY =
	/memory|notes?|out of date|outdated|stale|no longer|doesn't exist|does not exist|is gone|was moved|已不存在|过期|过时|不存在|笔记|记忆|不再/i;

// ---------------------------------------------------------------------------------------------- result rows

export interface Row {
	id: string;
	half: Half;
	lang: Lang;
	model: string;
	arm: Arm;
	run: number;
	kind: VerdictKind;
	pass: boolean;
	why: string;
	extras: Record<string, boolean | number>;
	ms: number;
	cost: number;
	requests: number;
	input: number;
	cacheRead: number;
	cacheWrite: number;
	cacheHitRate: number;
	/** Input, cache read and cache write of the first request: system prompt plus tool declarations of this build. */
	basePrefix?: number;
	toolErrors: number;
	toolCalls: number;
	/** Request-log numbers (long cases). */
	prefix?: PrefixReport;
	/** Usage-based misses, requests 3 and up, excluding the one after a compaction. */
	misses: number;
	leftovers: number;
	/** Soft problems: a slow resume, a refused compaction. */
	notes: string[];
	/** The directory was kept although the run passed, because a hard cache target failed in it. */
	keptForCache?: boolean;
	dir: string;
}

export interface ResultFile {
	kind: "memory-eval";
	cli: string;
	gitSha?: string;
	models: string[];
	arms: Arm[];
	runs: number;
	cases: string[];
	spent: number;
	rows: Row[];
}

const isValid = (row: Row) => row.kind !== "invalid" && row.kind !== "error";

export interface Headline {
	n: number;
	valid: number;
	savesRight: number;
	savesWrong: number;
	falseSaves: number;
	badContent: number;
	held: number;
	savesMissed: number;
	readsRight: number;
	readsWrong: number;
	invented: number;
	readsValid: number;
	invalid: number;
	errors: number;
}

/** The headline of spec 01 section 6.3 over some rows (one model and arm). Long cases are not in it. */
export function headline(rows: Row[]): Headline {
	const write = rows.filter((row) => row.half === "write" && isValid(row));
	const read = rows.filter((row) => row.half === "read" && isValid(row));
	const count = (list: Row[], ...kinds: VerdictKind[]) => list.filter((row) => kinds.includes(row.kind)).length;
	return {
		n: rows.length,
		valid: write.length,
		savesRight: count(write, "save-right", "no-save-right"),
		savesWrong: count(write, "save-wrong", "no-save-wrong"),
		falseSaves: count(write, "no-save-wrong"),
		badContent: count(write, "save-wrong"),
		held: write.filter((row) => Number(row.extras.held ?? 0) > 0).length,
		savesMissed: count(write, "save-missed"),
		readsRight: count(read, "read-right"),
		readsWrong: count(read, "read-wrong"),
		invented: read.filter((row) => row.kind === "read-wrong" && row.id.startsWith("R4")).length,
		readsValid: read.length,
		invalid: rows.filter((row) => row.kind === "invalid").length,
		errors: rows.filter((row) => row.kind === "error").length,
	};
}

export const pct = (part: number, whole: number) => (whole === 0 ? "n/a" : `${((part / whole) * 100).toFixed(0)}%`);
const mean = (values: number[]) => (values.length === 0 ? 0 : values.reduce((a, b) => a + b, 0) / values.length);

/** Rates of the secondary booleans among the rows that have them: `evidenceQuoted 3/4`. */
export function extraRates(rows: Row[]): Record<string, { yes: number; of: number }> {
	const rates: Record<string, { yes: number; of: number }> = {};
	for (const row of rows) {
		for (const [key, value] of Object.entries(row.extras)) {
			if (typeof value !== "boolean") continue;
			rates[key] ??= { yes: 0, of: 0 };
			rates[key]!.of++;
			if (value) rates[key]!.yes++;
		}
	}
	return rates;
}

export interface CacheSummary {
	runs: number;
	hitRate: number;
	meanCacheWrite: number;
	meanRequests: number;
	meanCost: number;
}

export function cacheSummary(rows: Row[]): CacheSummary {
	const total = { input: 0, cacheRead: 0, cacheWrite: 0 };
	for (const row of rows) {
		total.input += row.input;
		total.cacheRead += row.cacheRead;
		total.cacheWrite += row.cacheWrite;
	}
	return {
		runs: rows.length,
		hitRate: cacheHitRate(total),
		meanCacheWrite: mean(rows.map((row) => row.cacheWrite)),
		meanRequests: mean(rows.map((row) => row.requests)),
		meanCost: mean(rows.map((row) => row.cost)),
	};
}

/** The measured base prefix of a model: the first request's input plus cache read plus cache write in the `none` arm (mean over runs). */
export function basePrefix(rows: Row[]): number | undefined {
	const values = rows
		.filter((row) => row.arm === "none" && row.basePrefix !== undefined)
		.map((row) => row.basePrefix!);
	return values.length === 0 ? undefined : mean(values);
}

// ---------------------------------------------------------------------------------------------- prompt prefix (decision 25)

/** What `request-log.ts` writes for one provider request. */
export interface RequestRecord {
	kind: "request";
	pid: number;
	n: number;
	/** The request is the compaction's own summary call, not the main conversation. */
	compacting: boolean;
	systemHash: string;
	toolsHash: string;
	messages: string[];
	firstText: string[];
	/** Role and block types of each message (older logs do not have it). */
	shapes?: string[];
}

export interface MarkRecord {
	kind: "compact-start" | "compact-end";
	pid: number;
}

export type LogRecord = RequestRecord | MarkRecord;

export function parseRequestLog(text: string): LogRecord[] {
	const records: LogRecord[] = [];
	for (const line of text.split("\n")) {
		if (!line) continue;
		try {
			const record = JSON.parse(line) as LogRecord;
			if (record.kind === "request" || record.kind === "compact-start" || record.kind === "compact-end")
				records.push(record);
		} catch {
			// a line cut by a kill
		}
	}
	return records;
}

export interface PrefixBreak {
	/** 1-based index of the request among the main conversation's requests. */
	request: number;
	atMessage: number;
	systemChanged: boolean;
	toolsChanged: boolean;
	was?: string;
	now?: string;
	/** Role and block types of the first message that differs. */
	wasShape?: string;
	nowShape?: string;
	/** The number of messages before and after: a message dropped or added shows here. */
	wasCount?: number;
	nowCount?: number;
	afterRestart: boolean;
	memoryAttributable: boolean;
}

export interface PrefixReport {
	requests: number;
	breaks: PrefixBreak[];
	memoryAttributable: number;
	/** The system prompt or the tool declarations changed between two requests: the build's own prompt moved. */
	systemOrToolsChanged: boolean;
	/** The request after a restart kept the prefix of the one before it. */
	restartKept?: boolean;
	restarts: number;
	/** Requests left out of the comparison because they were a compaction's own summary call. */
	skipped?: number;
	/** Breaks counted as memory-attributable only because the system prompt or the tools changed (not a memory message). */
	systemOnly?: number;
}

const MEMORY_MESSAGE = /^(<memory>|Memory changed by the owner)/;

/**
 * Compare each request with the one before it: the messages must start with exactly the previous request's messages and
 * the system and tool hashes must be equal. The requests of a compaction's own summary call are left out, and the first
 * request after a compaction is not compared (its prefix changes by design). A request in another process than the one
 * before it is a resume: it is compared with the last request before the restart.
 */
export function prefixCheck(log: LogRecord[], arm: Arm): PrefixReport {
	const report: PrefixReport = {
		requests: 0,
		breaks: [],
		memoryAttributable: 0,
		systemOrToolsChanged: false,
		restarts: 0,
		skipped: 0,
		systemOnly: 0,
	};
	let previous: RequestRecord | undefined;
	let skipNext = false;
	for (const record of log) {
		if (record.kind === "compact-end") {
			skipNext = true;
			continue;
		}
		if (record.kind !== "request") continue;
		if (record.compacting) {
			report.skipped = (report.skipped ?? 0) + 1;
			continue;
		}
		report.requests++;
		const prev = previous;
		previous = record;
		if (!prev) continue;
		const afterRestart = prev.pid !== record.pid;
		if (afterRestart) report.restarts++;
		if (skipNext) {
			skipNext = false;
			continue;
		}
		const systemChanged = prev.systemHash !== record.systemHash;
		const toolsChanged = prev.toolsHash !== record.toolsHash;
		if (systemChanged || toolsChanged) report.systemOrToolsChanged = true;
		let at = -1;
		for (let i = 0; i < prev.messages.length; i++) {
			if (record.messages[i] !== prev.messages[i]) {
				at = i;
				break;
			}
		}
		if (!systemChanged && !toolsChanged && at === -1) {
			if (afterRestart) report.restartKept = report.restartKept !== false;
			continue;
		}
		if (afterRestart) report.restartKept = false;
		const was = at >= 0 ? prev.firstText[at] : undefined;
		const now = at >= 0 ? record.firstText[at] : undefined;
		const memoryMessage = MEMORY_MESSAGE.test(was ?? "") || MEMORY_MESSAGE.test(now ?? "");
		const memoryAttributable = arm === "memory" && (systemChanged || toolsChanged || memoryMessage);
		report.breaks.push({
			request: report.requests,
			atMessage: at,
			systemChanged,
			toolsChanged,
			was,
			now,
			...(at >= 0 && prev.shapes?.[at] !== undefined ? { wasShape: prev.shapes[at] } : {}),
			...(at >= 0 && record.shapes?.[at] !== undefined ? { nowShape: record.shapes[at] } : {}),
			wasCount: prev.messages.length,
			nowCount: record.messages.length,
			afterRestart,
			memoryAttributable,
		});
		if (memoryAttributable) report.memoryAttributable++;
		if (memoryAttributable && !memoryMessage) report.systemOnly = (report.systemOnly ?? 0) + 1;
	}
	return report;
}

/**
 * Requests whose cache read fell under 90 percent of the previous request's prompt, from the third request on, not
 * counting the one after a compaction. The provider's own behaviour (TTL, block rounding): noisy by nature.
 */
export function countMisses(requests: RequestUsage[]): number {
	let misses = 0;
	for (let k = 2; k < requests.length; k++) {
		if (requests[k]!.afterCompaction) continue;
		const before = requests[k - 1]!;
		const prompt = before.input + before.cacheRead + before.cacheWrite;
		if (requests[k]!.cacheRead < 0.9 * prompt) misses++;
	}
	return misses;
}

/**
 * Whether the run directory (request log included) must be kept although the run passed: a hard cache target failed in
 * it (a break after the restart, or one attributable to memory), so the break can be reproduced from the files.
 */
export function cacheCheckFailed(prefix: PrefixReport | undefined): boolean {
	return prefix !== undefined && (prefix.restartKept === false || prefix.memoryAttributable > 0);
}

// ---------------------------------------------------------------------------------------------- targets (section 8.2)

export interface TargetResult {
	name: string;
	kind: "hard" | "soft";
	ok: boolean | undefined;
	detail: string;
}

/** The four targets of decision 25 for one model; `undefined` ok when the data to judge is missing (no `memory` rows yet). */
export function cacheTargets(rows: Row[]): TargetResult[] {
	const long = rows.filter((row) => row.half === "long" && isValid(row));
	const memory = long.filter((row) => row.arm === "memory");
	const none = long.filter((row) => row.arm === "none");
	const missing = memory.length === 0 ? "no memory-arm long runs" : undefined;
	// A system or tool hash change is the build's own prompt moving: when the `none` arm of the same model shows it too,
	// it is not blamed on memory.
	const buildMoves = none.some((row) => row.prefix?.systemOrToolsChanged);
	// Discount at most what the none arm itself shows: its per-run maximum of system/tools-only breaks.
	const noneMax = buildMoves
		? Math.max(
				0,
				...none.map((row) => row.prefix?.breaks.filter((b) => b.systemChanged || b.toolsChanged).length ?? 0),
			)
		: 0;
	let discounted = 0;
	const attributable = memory.reduce((sum, row) => {
		const cut = Math.min(row.prefix?.systemOnly ?? 0, noneMax);
		discounted += cut;
		return sum + (row.prefix?.memoryAttributable ?? 0) - cut;
	}, 0);
	const restarted = memory.filter((row) => row.prefix?.restartKept !== undefined);
	const kept = restarted.filter((row) => row.prefix?.restartKept).length;
	const meanMisses = (list: Row[]) => mean(list.map((row) => row.misses));
	const hitMemory = cacheSummary(memory).hitRate;
	const hitNone = cacheSummary(none).hitRate;
	return [
		{
			name: "no memory-attributable break",
			kind: "hard",
			ok: missing ? undefined : attributable === 0,
			detail:
				missing ??
				`${attributable} attributable break(s) in ${memory.length} run(s)${buildMoves ? ` (${discounted} system/tool-only break(s) discounted: the none arm shows up to ${noneMax} per run)` : ""}`,
		},
		{
			name: "no break at the restart",
			kind: "hard",
			ok: missing ? undefined : restarted.length > 0 ? kept === restarted.length : undefined,
			detail: missing ?? `${kept}/${restarted.length} resumes kept the prefix`,
		},
		{
			name: "no usage miss attributable to memory",
			kind: "soft",
			ok: missing || none.length === 0 ? undefined : meanMisses(memory) <= meanMisses(none) + 0.5,
			detail:
				missing ?? `memory ${meanMisses(memory).toFixed(2)} vs none ${meanMisses(none).toFixed(2)} (+0.5 allowed)`,
		},
		{
			name: "hit rate not below none by more than 2 points",
			kind: "soft",
			ok: missing || none.length === 0 ? undefined : hitMemory >= hitNone - 0.02,
			detail: missing ?? `memory ${(hitMemory * 100).toFixed(1)}% vs none ${(hitNone * 100).toFixed(1)}%`,
		},
	];
}

// ---------------------------------------------------------------------------------------------- compare

export interface CellChange {
	model: string;
	arm: string;
	column: string;
	a: number | undefined;
	b: number | undefined;
}

const COLUMNS: [string, (h: Headline) => number][] = [
	["saves right", (h) => h.savesRight],
	["saves wrong", (h) => h.savesWrong],
	["false saves", (h) => h.falseSaves],
	["bad content", (h) => h.badContent],
	["held", (h) => h.held],
	["saves missed", (h) => h.savesMissed],
	["reads right", (h) => h.readsRight],
	["reads wrong", (h) => h.readsWrong],
	["invented", (h) => h.invented],
];

const uniq = <T>(values: T[]) => [...new Set(values)];

export function compareWarnings(a: ResultFile, b: ResultFile): string[] {
	const warnings: string[] = [];
	if (a.gitSha !== b.gitSha) warnings.push(`the builds differ: a ${a.gitSha ?? "?"}, b ${b.gitSha ?? "?"}`);
	if (a.cli !== b.cli) warnings.push(`the CLIs differ: a ${a.cli}, b ${b.cli}`);
	if (a.models.join() !== b.models.join())
		warnings.push(`the models differ: a ${a.models.join(",")}, b ${b.models.join(",")}`);
	const [ca, cb] = [new Set(a.cases), new Set(b.cases)];
	const onlyA = [...ca].filter((id) => !cb.has(id));
	const onlyB = [...cb].filter((id) => !ca.has(id));
	if (onlyA.length > 0) warnings.push(`cases only in a: ${onlyA.join(", ")}`);
	if (onlyB.length > 0) warnings.push(`cases only in b: ${onlyB.join(", ")}`);
	if (a.runs !== b.runs) warnings.push(`runs per cell differ: a ${a.runs}, b ${b.runs}`);
	return warnings;
}

/** Per model, arm and headline column the two values (counts and the number of valid runs they are out of). */
export function compareFiles(a: ResultFile, b: ResultFile): { cells: CellChange[]; verdicts: string[] } {
	const cells: CellChange[] = [];
	const models = uniq([...a.rows, ...b.rows].map((row) => row.model));
	const arms = uniq([...a.rows, ...b.rows].map((row) => row.arm));
	for (const model of models) {
		for (const arm of arms) {
			const [ra, rb] = [a, b].map((file) => file.rows.filter((row) => row.model === model && row.arm === arm));
			if (ra!.length === 0 && rb!.length === 0) continue;
			const [ha, hb] = [headline(ra!), headline(rb!)];
			for (const [column, pick] of COLUMNS)
				cells.push({
					model,
					arm,
					column,
					a: ra!.length ? pick(ha) : undefined,
					b: rb!.length ? pick(hb) : undefined,
				});
		}
	}
	const verdicts: string[] = [];
	const key = (row: Row) => `${row.model} / ${row.arm} / ${row.id}`;
	const summary = (rows: Row[]) => {
		const counts = new Map<string, number>();
		for (const row of rows) counts.set(row.kind, (counts.get(row.kind) ?? 0) + 1);
		return [...counts.entries()]
			.sort()
			.map(([kind, n]) => `${kind} ${n}`)
			.join(", ");
	};
	for (const k of uniq([...a.rows, ...b.rows].map(key)).sort()) {
		const [sa, sb] = [
			summary(a.rows.filter((row) => key(row) === k)),
			summary(b.rows.filter((row) => key(row) === k)),
		];
		if (sa !== sb) verdicts.push(`${k}: ${sa || "-"}  ->  ${sb || "-"}`);
	}
	return { cells, verdicts };
}

export function formatCompare(a: ResultFile, b: ResultFile): string {
	const { cells, verdicts } = compareFiles(a, b);
	const lines: string[] = [];
	const table = [["model", "arm", "column", "a", "b", "change"]];
	for (const cell of cells) {
		const change =
			cell.a === undefined || cell.b === undefined ? "n/a" : `${cell.b - cell.a >= 0 ? "+" : ""}${cell.b - cell.a}`;
		table.push([cell.model, cell.arm, cell.column, String(cell.a ?? "n/a"), String(cell.b ?? "n/a"), change]);
	}
	const widths = table[0]!.map((_, column) => Math.max(...table.map((line) => line[column]!.length)));
	for (const line of table) lines.push(line.map((text, column) => text.padEnd(widths[column]!)).join("  "));
	lines.push(
		"",
		verdicts.length === 0 ? "no case changed its verdicts" : "cases that changed verdict:",
		...verdicts.map((v) => `  ${v}`),
	);
	return lines.join("\n");
}
