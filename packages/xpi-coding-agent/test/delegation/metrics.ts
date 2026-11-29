// The codemode-efficiency numbers of the delegation evaluation: counted from a session file, and compared between two
// result files. Kept apart from run.ts so that the selftest and the compare command need no model, no login and no run.

import { readFileSync } from "node:fs";

/**
 * Script globals that look tools up. The same pattern as `DISCOVERY_GLOBALS` in src/extensions/codemode/tool.ts (the
 * selftest checks that the two have not drifted apart); that module is not imported because it is not exported.
 */
export const DISCOVERY_GLOBALS_SOURCE = String.raw`\b(searchTools|describeNamespace|describeTool|ALL_TOOLS)\b`;
const DISCOVERY_GLOBALS = new RegExp(DISCOVERY_GLOBALS_SOURCE);

/** The direct tool that looks tools up. A turn that calls it counts as a lookup turn. */
const TOOL_SEARCH = "tool_search";

export interface SessionStats {
	/** Assistant turns that looked tools up and called no tool otherwise (no nested call, no other direct call). */
	lookupOnlyTurns: number;
	/** Assistant turns that looked tools up and also called tools (nested calls of the script, or other direct calls). */
	lookupMixedTurns: number;
	/** Nested calls of codemode scripts that ended with the status `error`. */
	toolErrors: number;
	/** codemode results that reported the script as failed as a whole. */
	scriptFailures: number;
	/** Calls by tool name: every direct call (`codemode` included) and every nested call of a script. */
	toolCalls: Record<string, number>;
}

export const noStats = (): SessionStats => ({
	lookupOnlyTurns: 0,
	lookupMixedTurns: 0,
	toolErrors: 0,
	scriptFailures: 0,
	toolCalls: {},
});

export function addStats(into: SessionStats, from: SessionStats): void {
	into.lookupOnlyTurns += from.lookupOnlyTurns;
	into.lookupMixedTurns += from.lookupMixedTurns;
	into.toolErrors += from.toolErrors;
	into.scriptFailures += from.scriptFailures;
	for (const [name, count] of Object.entries(from.toolCalls))
		into.toolCalls[name] = (into.toolCalls[name] ?? 0) + count;
}

/** The two failure kinds together. */
export const toolErrorsTotal = (stats: Pick<SessionStats, "toolErrors" | "scriptFailures">) =>
	stats.toolErrors + stats.scriptFailures;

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
 * Count from the text of one session file. A turn is one assistant message with its tool calls; the results of its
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
				stats.toolCalls[part.name] = (stats.toolCalls[part.name] ?? 0) + 1;
			}
			if (calls.length > 0) turns.push(calls);
		} else if (message.role === "toolResult" && message.toolCallId) results.set(message.toolCallId, message);
	}
	for (const calls of turns) {
		let lookup = false;
		let worked = false;
		for (const call of calls) {
			if (call.name === TOOL_SEARCH) lookup = true;
			else if (call.name !== "codemode") worked = true;
			if (call.name !== "codemode") continue;
			if (call.code !== undefined && DISCOVERY_GLOBALS.test(call.code)) lookup = true;
			const result = results.get(call.id);
			const nested = result?.details?.calls ?? [];
			if (nested.length > 0) worked = true;
			for (const nestedCall of nested) {
				if (!nestedCall.name) continue;
				stats.toolCalls[nestedCall.name] = (stats.toolCalls[nestedCall.name] ?? 0) + 1;
				if (nestedCall.status === "error") stats.toolErrors++;
			}
			if (result && (result.isError || textOf(result.content).startsWith("Script failed"))) stats.scriptFailures++;
		}
		if (lookup) {
			if (worked) stats.lookupMixedTurns++;
			else stats.lookupOnlyTurns++;
		}
	}
	return stats;
}

export const sessionStatsOfFile = (file: string): SessionStats => sessionStats(readFileSync(file, "utf8"));

// ---------------------------------------------------------------------------------------------- compare

/** The fields of a result row that the comparison reads. */
export interface ResultRow {
	task: string;
	arm: string;
	pass: boolean;
	ms: number;
	cost: number;
	requests: number;
	cacheHitRate: number;
	lookupOnlyTurns: number;
	lookupMixedTurns: number;
	toolErrors: number;
	scriptFailures: number;
	peakContext: number;
	toolCalls: Record<string, number>;
	main: Record<string, { input: number; cacheRead: number; cacheWrite: number; output: number }>;
}

export interface ResultFile {
	suite?: string;
	gitSha?: string;
	cli?: string;
	settings?: unknown;
	codemode?: boolean;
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
	["cacheHitRate", "cache hit"],
	["calls", "tool calls"],
	["peakContext", "peak ctx"],
] as const;
export type Metric = (typeof COMPARED)[number][0];

const mean = (values: number[]) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0);

/** Mean of every compared metric over some rows (runs of a cell, or all rows of a task). */
export function meanMetrics(rows: ResultRow[]): Record<Metric, number> {
	const of = (pick: (row: ResultRow) => number) => mean(rows.map(pick));
	return {
		pass: of((row) => (row.pass ? 1 : 0)),
		cost: of((row) => row.cost),
		seconds: of((row) => row.ms / 1000),
		requests: of((row) => row.requests ?? 0),
		lookupOnlyTurns: of((row) => row.lookupOnlyTurns ?? 0),
		lookupMixedTurns: of((row) => row.lookupMixedTurns ?? 0),
		toolErrors: of((row) => row.toolErrors ?? 0),
		scriptFailures: of((row) => row.scriptFailures ?? 0),
		errorsTotal: of((row) => (row.toolErrors ?? 0) + (row.scriptFailures ?? 0)),
		cacheHitRate: of((row) => row.cacheHitRate ?? 0),
		calls: of((row) => Object.values(row.toolCalls ?? {}).reduce((a, b) => a + b, 0)),
		peakContext: of((row) => row.peakContext ?? 0),
	};
}

export interface Comparison {
	/** Task and arm, or `total` for all rows. */
	label: string;
	a: Record<Metric, number>;
	b: Record<Metric, number>;
	/** b minus a. */
	delta: Record<Metric, number>;
	/** The change in percent of a; undefined when a is 0. */
	percent: Record<Metric, number | undefined>;
}

export function compareResults(a: ResultFile, b: ResultFile): Comparison[] {
	const keys = new Set<string>();
	for (const row of [...a.rows, ...b.rows]) keys.add(`${row.task} / ${row.arm}`);
	const cells = [...keys].map((key) => ({
		label: key,
		a: a.rows.filter((row) => `${row.task} / ${row.arm}` === key),
		b: b.rows.filter((row) => `${row.task} / ${row.arm}` === key),
	}));
	cells.push({ label: "total", a: a.rows, b: b.rows });
	return cells.map((cell) => {
		const ma = meanMetrics(cell.a);
		const mb = meanMetrics(cell.b);
		const metrics = COMPARED.map(([metric]) => metric);
		const delta = {} as Record<Metric, number>;
		const percent = {} as Record<Metric, number | undefined>;
		for (const metric of metrics) {
			delta[metric] = mb[metric] - ma[metric];
			percent[metric] = ma[metric] === 0 ? undefined : (delta[metric] / ma[metric]) * 100;
		}
		return { label: cell.label, a: ma, b: mb, delta, percent };
	});
}

const num = (value: number) =>
	Math.abs(value) >= 100 ? value.toFixed(0) : Math.abs(value) >= 1 ? value.toFixed(2) : value.toFixed(4);

/** The comparison as text: per task and arm a line per metric; `total` first. */
export function formatComparison(comparisons: Comparison[]): string {
	const lines: string[] = [];
	const ordered = [
		...comparisons.filter((c) => c.label === "total"),
		...comparisons.filter((c) => c.label !== "total"),
	];
	for (const comparison of ordered) {
		lines.push(`\n${comparison.label}`);
		const table = [["metric", "a", "b", "delta", "delta %"]];
		for (const [metric, title] of COMPARED) {
			const percent = comparison.percent[metric];
			table.push([
				title,
				num(comparison.a[metric]),
				num(comparison.b[metric]),
				`${comparison.delta[metric] >= 0 ? "+" : ""}${num(comparison.delta[metric])}`,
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
