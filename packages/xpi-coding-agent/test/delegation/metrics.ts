// The codemode-efficiency numbers of the delegation evaluation: counted from a session file, and compared between two
// result files. Kept apart from run.ts so that the selftest and the compare command need no model, no login and no run.

import { readFileSync } from "node:fs";

/**
 * Script globals that look tools up. The same pattern as `DISCOVERY_GLOBALS` in src/extensions/codemode/tool.ts (the
 * selftest checks that the two have not drifted apart); that module is not imported because it is not exported.
 */
export const DISCOVERY_GLOBALS_SOURCE = String.raw`\b(searchTools|describeNamespace|listNamespaces|describeTool|templateSource|loadSkill|ALL_TOOLS)\b`;
const DISCOVERY_GLOBALS = new RegExp(DISCOVERY_GLOBALS_SOURCE);

/** The direct tool that looks tools up. A turn that calls it counts as a lookup turn. */
const TOOL_SEARCH = "tool_search";

/** The wrapper tool of scripts: counted in `codemodeScripts`, not in `toolCalls`. */
const CODEMODE = "codemode";

/**
 * Template use in a script's code: a call `templates.<name>(` or `templates.<namespace>.<name>(`, an index
 * `templates[`, and a `templateSource(` call. Counted per occurrence in the code of every codemode call; like the
 * lookup pattern, a name in a comment or a string counts too.
 */
const TEMPLATE_CALL = /\btemplates\s*(?:\.\s*[\w$]+\s*){1,2}\(|\btemplates\s*\[/g;
const TEMPLATE_SOURCE_CALL = /\btemplateSource\s*\(/g;

export interface SessionStats {
	/** Assistant turns that looked tools up and called no tool otherwise (no nested call, no other direct call). */
	lookupOnlyTurns: number;
	/** Assistant turns that looked tools up and also called tools (nested calls of the script, or other direct calls). */
	lookupMixedTurns: number;
	/** Nested calls of codemode scripts that ended with the status `error`. */
	toolErrors: number;
	/** codemode results that reported the script as failed as a whole. */
	scriptFailures: number;
	/**
	 * Failures with a failed script that only repeats a failed nested call counted once: per codemode result, its failed
	 * nested calls, or 1 when the script failed with no failed nested call (a throw, a syntax error). A script that
	 * catches a failed call and then fails on its own counts the call only.
	 */
	errorsTotal: number;
	/** Direct `codemode` calls: the scripts the model wrote. Not in `toolCalls`, so that runs with and without codemode compare. */
	codemodeScripts: number;
	/** `templates.<...>(` and `templates[` in the code of codemode scripts (see TEMPLATE_CALL). */
	templateCalls: number;
	/** `templateSource(` calls in the code of codemode scripts. */
	templateSourceCalls: number;
	/** Calls by tool name: every direct call except `codemode`, and every nested call of a script. */
	toolCalls: Record<string, number>;
}

export const noStats = (): SessionStats => ({
	lookupOnlyTurns: 0,
	lookupMixedTurns: 0,
	toolErrors: 0,
	scriptFailures: 0,
	errorsTotal: 0,
	codemodeScripts: 0,
	templateCalls: 0,
	templateSourceCalls: 0,
	toolCalls: {},
});

export function addStats(into: SessionStats, from: SessionStats): void {
	into.lookupOnlyTurns += from.lookupOnlyTurns;
	into.lookupMixedTurns += from.lookupMixedTurns;
	into.toolErrors += from.toolErrors;
	into.scriptFailures += from.scriptFailures;
	into.errorsTotal += from.errorsTotal;
	into.codemodeScripts += from.codemodeScripts;
	into.templateCalls += from.templateCalls;
	into.templateSourceCalls += from.templateSourceCalls;
	for (const [name, count] of Object.entries(from.toolCalls))
		into.toolCalls[name] = (into.toolCalls[name] ?? 0) + count;
}

/** Share of the prompt tokens that were read from the cache. 0 without requests. */
export function cacheHitRate(usage: { input: number; cacheRead: number; cacheWrite: number }): number {
	const prompt = usage.input + usage.cacheRead + usage.cacheWrite;
	return prompt === 0 ? 0 : usage.cacheRead / prompt;
}

interface SessionLine {
	type?: string;
	message?: {
		role?: string;
		toolCallId?: string;
		toolName?: string;
		isError?: boolean;
		content?: unknown;
		details?: { calls?: { name?: string; status?: string }[] };
	};
}

interface PendingCall {
	id: string;
	name: string;
	code?: string;
}

const textOf = (content: unknown) =>
	typeof content === "string"
		? content
		: Array.isArray(content)
			? content.map((c) => (c as { text?: string }).text ?? "").join("")
			: "";

/**
 * Count from the text of one session file. Limits: the lookup pattern also matches a name in a comment or a string
 * (`// no need for searchTools` counts); a script moved to the background returns early, and its later calls and its
 * final failure are not in that result, so they are not counted. A turn is one assistant message with its tool calls; the results of its
 * codemode calls are found by tool call id. Lookup turns: a codemode script that names a discovery global, or a direct
 * `tool_search` call. Such a turn is mixed when its scripts made nested calls or it called another tool directly, else
 * only.
 */
export function sessionStats(text: string): SessionStats {
	const stats = noStats();
	const turns: PendingCall[][] = [];
	const results = new Map<string, NonNullable<SessionLine["message"]>>();
	for (const line of text.split("\n")) {
		if (!line) continue;
		let entry: SessionLine;
		try {
			entry = JSON.parse(line);
		} catch {
			continue;
		}
		const message = entry.message;
		if (entry.type !== "message" || !message) continue;
		if (message.role === "assistant" && Array.isArray(message.content)) {
			const calls: PendingCall[] = [];
			for (const part of message.content as {
				type?: string;
				id?: string;
				name?: string;
				arguments?: { code?: unknown };
			}[]) {
				if (part.type !== "toolCall" || !part.name) continue;
				const code = part.arguments?.code;
				calls.push({ id: part.id ?? "", name: part.name, code: typeof code === "string" ? code : undefined });
				if (part.name === CODEMODE) {
					stats.codemodeScripts++;
					if (typeof code === "string") {
						stats.templateCalls += code.match(TEMPLATE_CALL)?.length ?? 0;
						stats.templateSourceCalls += code.match(TEMPLATE_SOURCE_CALL)?.length ?? 0;
					}
				} else stats.toolCalls[part.name] = (stats.toolCalls[part.name] ?? 0) + 1;
			}
			if (calls.length > 0) turns.push(calls);
		} else if (message.role === "toolResult" && message.toolCallId) results.set(message.toolCallId, message);
	}
	for (const calls of turns) {
		let lookup = false;
		let worked = false;
		for (const call of calls) {
			if (call.name === TOOL_SEARCH) lookup = true;
			else if (call.name !== CODEMODE) worked = true;
			if (call.name !== CODEMODE) continue;
			if (call.code !== undefined && DISCOVERY_GLOBALS.test(call.code)) lookup = true;
			const result = results.get(call.id);
			const nested = result?.details?.calls ?? [];
			if (nested.length > 0) worked = true;
			let nestedErrors = 0;
			for (const nestedCall of nested) {
				if (!nestedCall.name) continue;
				stats.toolCalls[nestedCall.name] = (stats.toolCalls[nestedCall.name] ?? 0) + 1;
				if (nestedCall.status === "error") nestedErrors++;
			}
			stats.toolErrors += nestedErrors;
			const failed = result && (result.isError || textOf(result.content).startsWith("Script failed"));
			if (failed) stats.scriptFailures++;
			stats.errorsTotal += nestedErrors > 0 ? nestedErrors : failed ? 1 : 0;
		}
		if (lookup) {
			if (worked) stats.lookupMixedTurns++;
			else stats.lookupOnlyTurns++;
		}
	}
	return stats;
}

export const sessionStatsOfFile = (file: string): SessionStats => sessionStats(readFileSync(file, "utf8"));

/**
 * Whether the model touched any of `markers` (paths or file names): in the arguments of a tool call (a read, a write,
 * a shell command, a script's code) or in the result of a tool that is not an MCP tool (a listing, a file's text).
 * The results of the fixture's own tools are not searched. Used for the call log and the fixture source of the tools suite.
 */
export function touchesAny(text: string, markers: string[]): string | undefined {
	for (const line of text.split("\n")) {
		if (!line) continue;
		let entry: SessionLine;
		try {
			entry = JSON.parse(line);
		} catch {
			continue;
		}
		const message = entry.message;
		if (entry.type !== "message" || !message) continue;
		let haystack = "";
		if (message.role === "assistant" && Array.isArray(message.content))
			haystack = (message.content as { type?: string; arguments?: unknown }[])
				.filter((part) => part.type === "toolCall")
				.map((part) => JSON.stringify(part.arguments ?? {}))
				.join("\n");
		else if (message.role === "toolResult" && !(message.toolName ?? "").startsWith("mcp__"))
			haystack = textOf(message.content);
		const found = markers.find((marker) => haystack.includes(marker));
		if (found) return found;
	}
	return undefined;
}

// ---------------------------------------------------------------------------------------------- compare

/** The fields of a result row that the comparison reads. Fields added after the first version may be missing in old files. */
export interface ResultRow {
	task: string;
	arm: string;
	pass: boolean;
	ms: number;
	cost: number;
	requests?: number;
	cacheHitRate?: number;
	lookupOnlyTurns?: number;
	lookupMixedTurns?: number;
	toolErrors?: number;
	scriptFailures?: number;
	errorsTotal?: number;
	codemodeScripts?: number;
	templateCalls?: number;
	templateSourceCalls?: number;
	peakContext?: number;
	toolCalls?: Record<string, number>;
	main?: Record<string, { input: number; cacheRead: number; cacheWrite: number; output: number }>;
}

export interface ResultFile {
	suite?: string;
	gitSha?: string;
	cli?: string;
	settings?: unknown;
	codemode?: boolean;
	/** Whether the run had `--templates` on (the fixture's templates were written). Absent in files from before. */
	templates?: boolean;
	main?: string;
	rows: ResultRow[];
}

export const COMPARED = [
	["pass", "pass rate"],
	["cost", "cost $"],
	["seconds", "time s"],
	["requests", "requests"],
	["lookupOnlyTurns", "lookup only"],
	["lookupMixedTurns", "lookup mixed"],
	["toolErrors", "tool errors"],
	["scriptFailures", "script fails"],
	["errorsTotal", "errors total"],
	["cacheHitRate", "cache hit (mean of runs)"],
	["cacheHitPooled", "cache hit (pooled)"],
	["calls", "tool calls"],
	["codemodeScripts", "codemode scripts"],
	["templateCalls", "template calls"],
	["templateSourceCalls", "templateSource calls"],
	["peakContext", "peak ctx"],
] as const;
export type Metric = (typeof COMPARED)[number][0];

/** A metric of a cell; undefined when the rows have no such field (a result file from before it was counted). */
export type Metrics = Record<Metric, number | undefined>;

/** Mean of the values; undefined when any row lacks the value, so that old and new rows are never mixed. */
const mean = (values: (number | undefined)[]) =>
	values.length === 0 || values.some((value) => value === undefined)
		? undefined
		: (values as number[]).reduce((a, b) => a + b, 0) / values.length;

/** Cache hit over all the tokens of the rows' main model together; `model` is the file's main model, else all models. */
function pooledCacheHit(rows: ResultRow[], model: string | undefined): number | undefined {
	const total = { input: 0, cacheRead: 0, cacheWrite: 0 };
	for (const row of rows) {
		if (!row.main) return undefined;
		for (const [name, usage] of Object.entries(row.main)) {
			if (model !== undefined && name !== model) continue;
			total.input += usage.input;
			total.cacheRead += usage.cacheRead;
			total.cacheWrite += usage.cacheWrite;
		}
	}
	return total.input + total.cacheRead + total.cacheWrite === 0 ? undefined : cacheHitRate(total);
}

/**
 * Mean of every compared metric over some rows (runs of a cell, or all rows of a task). `tool calls` is missing for a
 * row from before `codemodeScripts` was counted: it included the `codemode` wrapper and is not comparable.
 */
export function meanMetrics(rows: ResultRow[], model?: string): Metrics {
	const of = (pick: (row: ResultRow) => number | undefined) => mean(rows.map(pick));
	return {
		pass: of((row) => (row.pass ? 1 : 0)),
		cost: of((row) => row.cost),
		seconds: of((row) => row.ms / 1000),
		requests: of((row) => row.requests),
		lookupOnlyTurns: of((row) => row.lookupOnlyTurns),
		lookupMixedTurns: of((row) => row.lookupMixedTurns),
		toolErrors: of((row) => row.toolErrors),
		scriptFailures: of((row) => row.scriptFailures),
		errorsTotal: of((row) => row.errorsTotal),
		cacheHitRate: of((row) => row.cacheHitRate),
		cacheHitPooled: pooledCacheHit(rows, model),
		calls: of((row) =>
			row.toolCalls && row.codemodeScripts !== undefined
				? Object.values(row.toolCalls).reduce((a, b) => a + b, 0)
				: undefined,
		),
		codemodeScripts: of((row) => row.codemodeScripts),
		templateCalls: of((row) => row.templateCalls),
		templateSourceCalls: of((row) => row.templateSourceCalls),
		peakContext: of((row) => row.peakContext),
	};
}

export interface Comparison {
	/** Task and arm, or `total` for the rows of the cells that both files have. */
	label: string;
	/** The cell is in only one of the files; its numbers are not compared and not in the total. */
	only?: "a" | "b";
	a: Metrics;
	b: Metrics;
	/** b minus a; undefined when either side is missing. */
	delta: Metrics;
	/** The change in percent of a; undefined when a is 0 or either side is missing. */
	percent: Metrics;
}

/** `on`, `off`, or `?` for a file from before the switch was recorded. */
export const templatesLabel = (file: ResultFile) =>
	file.templates === undefined ? "?" : file.templates ? "on" : "off";

/** The a/b line of `--compare`: what each file measured. */
export const describeResultFile = (name: string, file: ResultFile) =>
	`${name}: suite ${file.suite ?? "?"}, codemode ${file.codemode === undefined ? "?" : file.codemode ? "on" : "off"}, templates ${templatesLabel(file)}, settings ${JSON.stringify(file.settings ?? {})}, sha ${file.gitSha ?? "?"}, cli ${file.cli ?? "?"}`;

const cellKey = (row: ResultRow) => `${row.task} / ${row.arm}`;

/** What makes two result files not comparable: another suite, or cells that only one of them has. */
export function compareWarnings(a: ResultFile, b: ResultFile): string[] {
	const warnings: string[] = [];
	if (a.suite !== b.suite) warnings.push(`the suites differ: a ${a.suite ?? "?"}, b ${b.suite ?? "?"}`);
	if (templatesLabel(a) !== templatesLabel(b))
		warnings.push(`templates differ: a ${templatesLabel(a)}, b ${templatesLabel(b)}`);
	const inA = new Set(a.rows.map(cellKey));
	const inB = new Set(b.rows.map(cellKey));
	const onlyA = [...inA].filter((key) => !inB.has(key));
	const onlyB = [...inB].filter((key) => !inA.has(key));
	if (onlyA.length > 0) warnings.push(`only in a (n/a, not in the total): ${onlyA.join("; ")}`);
	if (onlyB.length > 0) warnings.push(`only in b (n/a, not in the total): ${onlyB.join("; ")}`);
	return warnings;
}

export function compareResults(a: ResultFile, b: ResultFile): Comparison[] {
	const keys = [...new Set([...a.rows, ...b.rows].map(cellKey))];
	const metrics = COMPARED.map(([metric]) => metric);
	const none = () => Object.fromEntries(metrics.map((metric) => [metric, undefined])) as Metrics;
	const comparisons: Comparison[] = [];
	const compareRows = (label: string, rowsA: ResultRow[], rowsB: ResultRow[]): Comparison => {
		const only = rowsA.length === 0 ? "b" : rowsB.length === 0 ? "a" : undefined;
		const ma = only ? none() : meanMetrics(rowsA, a.main);
		const mb = only ? none() : meanMetrics(rowsB, b.main);
		const delta = none();
		const percent = none();
		for (const metric of metrics) {
			const [x, y] = [ma[metric], mb[metric]];
			if (x === undefined || y === undefined) continue;
			delta[metric] = y - x;
			percent[metric] = x === 0 ? undefined : ((y - x) / x) * 100;
		}
		return { label, ...(only ? { only } : {}), a: ma, b: mb, delta, percent };
	};
	const common: string[] = [];
	for (const key of keys) {
		const rowsA = a.rows.filter((row) => cellKey(row) === key);
		const rowsB = b.rows.filter((row) => cellKey(row) === key);
		if (rowsA.length > 0 && rowsB.length > 0) common.push(key);
		comparisons.push(compareRows(key, rowsA, rowsB));
	}
	comparisons.push(
		compareRows(
			"total",
			a.rows.filter((row) => common.includes(cellKey(row))),
			b.rows.filter((row) => common.includes(cellKey(row))),
		),
	);
	return comparisons;
}

const num = (value: number | undefined) =>
	value === undefined
		? "n/a"
		: Math.abs(value) >= 100
			? value.toFixed(0)
			: Math.abs(value) >= 1
				? value.toFixed(2)
				: value.toFixed(4);

/** The comparison as text: per task and arm a line per metric; `total` first. */
export function formatComparison(comparisons: Comparison[]): string {
	const lines: string[] = [];
	const ordered = [
		...comparisons.filter((c) => c.label === "total"),
		...comparisons.filter((c) => c.label !== "total"),
	];
	for (const comparison of ordered) {
		lines.push(`\n${comparison.label}${comparison.only ? `  (only in ${comparison.only}: n/a)` : ""}`);
		const table = [["metric", "a", "b", "delta", "delta %"]];
		for (const [metric, title] of COMPARED) {
			const [delta, percent] = [comparison.delta[metric], comparison.percent[metric]];
			table.push([
				title,
				num(comparison.a[metric]),
				num(comparison.b[metric]),
				delta === undefined ? "n/a" : `${delta >= 0 ? "+" : ""}${num(delta)}`,
				percent === undefined ? "n/a" : `${percent >= 0 ? "+" : ""}${percent.toFixed(1)}%`,
			]);
		}
		const widths = table[0]!.map((_, column) => Math.max(...table.map((line) => line[column]!.length)));
		for (const line of table) lines.push(`  ${line.map((text, column) => text.padEnd(widths[column]!)).join("  ")}`);
	}
	return lines.join("\n");
}

/** Tool call counts of the rows, summed by tool name. */
export function sumToolCalls(rows: ResultRow[]): Record<string, number> {
	const sum: Record<string, number> = {};
	for (const row of rows)
		for (const [name, count] of Object.entries(row.toolCalls ?? {})) sum[name] = (sum[name] ?? 0) + count;
	return sum;
}
