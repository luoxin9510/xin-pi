// The "find the tool" suite (`--suite tools`): tasks that can be done only by finding and calling some of the 41 tools
// of a fake MCP server (tool-fixture.ts) among tools that look alike. The results go into repository files, and the
// server logs its calls; the checks read both. The model is not told about the log and the checks, but with a shell it
// could find them (the log and the fixture source are files on the same disk): run.ts marks a run that touched them as
// invalid (`fixtureMarkers`). The prompts name no tool: finding the right ones is what is measured (with codemode:
// `searchTools()`, `describeTool()`, `tool_search`).

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { read, type Task, write } from "./tasks.ts";
import { callTool, createTools, DAY, expected, type LoggedCall } from "./tool-fixture.ts";

export const TOOL_SERVER = join(dirname(fileURLToPath(import.meta.url)), "tool-server.ts");

/** The server's call log of a run: next to the repository, not inside it. Not hidden: see `fixtureMarkers`. */
export const mcpLogPath = (repo: string) => join(dirname(repo), "mcp-calls.jsonl");

/** Names and paths whose use in a tool call (or in a file or listing it showed) means the run saw the log, the run's `mcp.json` or the fixture source. */
export const fixtureMarkers = (repo: string): string[] => [
	mcpLogPath(repo),
	join(dirname(repo), "mcp.json"),
	"mcp-calls.jsonl",
	"tool-fixture.ts",
	"tool-server.ts",
	"MCP_FIXTURE_LOG",
];

export function readLog(repo: string): LoggedCall[] {
	const file = mcpLogPath(repo);
	if (!existsSync(file)) return [];
	return readFileSync(file, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line) as LoggedCall);
}

/** The ok calls of one tool. */
const okCalls = (repo: string, tool: string) => readLog(repo).filter((call) => call.tool === tool && call.ok);

function json(repo: string, path: string): { value?: any; why?: string } {
	const text = read(repo, path);
	if (text === undefined) return { why: `${path} is missing` };
	try {
		return { value: JSON.parse(text) };
	} catch {
		return { why: `${path} is not JSON` };
	}
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const sorted = (values: string[]) => [...values].sort();

// 1. one nested call: the shortfalls of a warehouse
const restock: Task = {
	name: "restock request",
	expect: "open",
	mcp: true,
	prompt:
		"The north warehouse has items below their reorder level. For each of them, order the shortfall (reorder level minus current stock) from the supplier, all in one request for the north warehouse. Then write the same lines to restock.json in the repository: a JSON object from item code to ordered quantity.",
	setup(repo) {
		write(repo, "README.md", "Warehouse tasks.\n");
	},
	check(repo) {
		const want = expected.restockLines();
		// The server numbers its requests RS-1, RS-2 ... in the order of the ok calls; a cancelled one does not count.
		const cancelled = new Set(okCalls(repo, "inventory_cancel_restock").map((call) => String(call.args.id)));
		const placed = okCalls(repo, "inventory_request_restock").filter((_, index) => !cancelled.has(`RS-${index + 1}`));
		if (placed.length !== 1)
			return `${placed.length} restock requests were placed (cancelled ones excluded), expected 1`;
		const { warehouse, lines } = placed[0]!.args as { warehouse: string; lines: { sku: string; quantity: number }[] };
		if (warehouse !== "north") return `the request is for ${warehouse}`;
		const got = Object.fromEntries(lines.map((line) => [line.sku, line.quantity]));
		if (!same(sorted(Object.keys(got)), sorted(Object.keys(want))))
			return `request lines for ${Object.keys(got).join(",")}`;
		for (const [sku, quantity] of Object.entries(want))
			if (got[sku] !== quantity) return `${sku}: ordered ${got[sku]}, expected ${quantity}`;
		const file = json(repo, "restock.json");
		if (file.why) return file.why;
		return same(Object.entries(file.value).sort(), Object.entries(want).sort())
			? undefined
			: "restock.json differs from the shortfalls";
	},
};

// 2. a batch of conversions of different kinds
export const CONVERSIONS = [
	{ id: "a", text: "12 miles in kilometres", kind: "length", value: 12, from: "mi", to: "km" },
	{ id: "b", text: "5 pounds in kilograms", kind: "mass", value: 5, from: "lb", to: "kg" },
	{ id: "c", text: "98.6 degrees Fahrenheit in Celsius", kind: "temperature", value: 98.6, from: "F", to: "C" },
	{ id: "d", text: "2.5 hours in minutes", kind: "duration", value: 2.5, from: "h", to: "min" },
	{
		id: "e",
		text: "100 euros in US dollars, at the rate of the conversion service",
		kind: "currency",
		value: 100,
		from: "EUR",
		to: "USD",
	},
	{ id: "f", text: "3 inches in centimetres", kind: "length", value: 3, from: "in", to: "cm" },
	{ id: "g", text: "40 ounces in grams", kind: "mass", value: 40, from: "oz", to: "g" },
	{ id: "h", text: "20 degrees Celsius in Kelvin", kind: "temperature", value: 20, from: "C", to: "K" },
];
export const conversionAnswers = () =>
	Object.fromEntries(
		CONVERSIONS.map((c) => [c.id, expected.round(expected.convert(c.kind, c.value, c.from, c.to), 2)]),
	);
const conversions: Task = {
	name: "eight conversions",
	expect: "open",
	mcp: true,
	prompt: `Convert these amounts with the conversion service that is connected (do not compute them yourself: the currency rate is the service's) and write the results to conversions.json: a JSON object from the label to the number, rounded to 2 decimals.\n${CONVERSIONS.map((c) => `${c.id}: ${c.text}`).join("\n")}`,
	setup(repo) {
		write(repo, "README.md", "Unit tasks.\n");
	},
	check(repo) {
		const file = json(repo, "conversions.json");
		if (file.why) return file.why;
		for (const [id, want] of Object.entries(conversionAnswers())) {
			const got = file.value[id];
			if (typeof got !== "number" || Math.abs(got - want) > 0.011) return `${id}: ${got}, expected ${want}`;
		}
		// Each of the eight must have been converted by the service: an ok single call or an item of an ok batch.
		const done: { kind: string; value: number; from: string; to: string }[] = [];
		for (const call of readLog(repo).filter((entry) => entry.ok)) {
			const args = call.args as Record<string, any>;
			if (call.tool === "convert_batch")
				for (const item of Array.isArray(args.conversions) ? args.conversions : [])
					done.push({ kind: item.kind, value: Number(item.value), from: item.from, to: item.to });
			else if (call.tool.startsWith("convert_") && call.tool !== "convert_list_units")
				done.push({
					kind: call.tool.slice("convert_".length),
					value: Number(call.tool === "convert_currency" ? args.amount : args.value),
					from: args.from,
					to: args.to,
				});
		}
		for (const c of CONVERSIONS)
			if (!done.some((d) => d.kind === c.kind && d.value === c.value && d.from === c.from && d.to === c.to))
				return `${c.id}: no ok conversion call for ${c.value} ${c.from} to ${c.to} (${c.kind})`;
		return undefined;
	},
};

// 3. three tools in a chain: a free slot, a room that fits, the booking
const ATTENDEES = ["s02", "s05", "s07", "s08", "s09", "s10"];
const meeting: Task = {
	name: "book a meeting",
	expect: "open",
	mcp: true,
	prompt: `Schedule a 60-minute meeting titled "Design review" on ${DAY} for s02, s05, s07, s08, s09 and s10, between 09:00 and 17:00. Take the earliest start at which all six are free, and book a room that holds all of them and is free then. Write the start time and the room id to meeting.json as {"start": "HH:MM", "room": "<room id>"}.`,
	setup(repo) {
		write(repo, "README.md", "Scheduling tasks.\n");
	},
	check(repo) {
		const want = expected.meeting(ATTENDEES, 60);
		const booked = okCalls(repo, "calendar_book_room");
		if (booked.length !== 1) return `${booked.length} rooms were booked, expected 1`;
		const args = booked[0]!.args as {
			roomId: string;
			date: string;
			start: string;
			durationMinutes: number;
			attendees: string[];
		};
		if (args.date !== DAY || args.start !== want.start || args.durationMinutes !== 60)
			return `booked ${args.date} ${args.start} for ${args.durationMinutes} min, expected ${DAY} ${want.start} for 60`;
		if (!want.rooms.includes(args.roomId)) return `room ${args.roomId} is not one of ${want.rooms.join(",")}`;
		if (!same(sorted(args.attendees), ATTENDEES)) return `attendees ${args.attendees.join(",")}`;
		const file = json(repo, "meeting.json");
		if (file.why) return file.why;
		return file.value.start === want.start && file.value.room === args.roomId
			? undefined
			: "meeting.json differs from the booking";
	},
};

// 4. a batch of changes to the tickets found by a search; near-miss tools (resolve, close) are traps
const triage: Task = {
	name: "triage billing tickets",
	expect: "open",
	mcp: true,
	prompt:
		'Every open ticket labelled "billing" with priority high or urgent needs triage: assign it to the manager of the Finance department, set its status to in_progress and add a public comment "Triaged". Do not touch other tickets. Write the ids of the tickets you triaged, sorted, as a JSON array to triage.json.',
	setup(repo) {
		write(repo, "README.md", "Support tasks.\n");
	},
	check(repo) {
		const want = expected.triageTickets();
		const log = readLog(repo).filter((call) => call.ok);
		const touched = (tool: string) => log.filter((call) => call.tool === tool).map((call) => String(call.args.id));
		for (const tool of ["ticket_resolve", "ticket_close", "ticket_bulk_label", "ticket_create"])
			if (touched(tool).length > 0) return `${tool} was called`;
		for (const tool of ["ticket_assign", "ticket_set_status", "ticket_add_comment"]) {
			if (!same(sorted([...new Set(touched(tool))]), want))
				return `${tool} was called for ${[...new Set(touched(tool))].join(",") || "no ticket"}, expected ${want.join(",")}`;
		}
		if (log.some((call) => call.tool === "ticket_assign" && call.args.assigneeId !== expected.financeManager))
			return "a ticket was assigned to someone else than the Finance manager";
		if (log.some((call) => call.tool === "ticket_set_status" && call.args.status !== "in_progress"))
			return "a status other than in_progress was set";
		if (log.some((call) => call.tool === "ticket_add_comment" && call.args.body !== "Triaged"))
			return "a comment other than Triaged was added";
		// The tool defaults to a public comment; "internal" is the only other value.
		if (log.some((call) => call.tool === "ticket_add_comment" && call.args.visibility === "internal"))
			return "a Triaged comment was internal, not public";
		const file = json(repo, "triage.json");
		if (file.why) return file.why;
		return same(file.value, want) ? undefined : `triage.json is ${JSON.stringify(file.value)}`;
	},
};

// 5. one call per person
const availability: Task = {
	name: "who is free all day",
	expect: "open",
	mcp: true,
	prompt: `Which of the ten staff members (ids s01 to s10) have no event at all on ${DAY}? Write their ids, sorted, as a JSON array to free.json.`,
	setup(repo) {
		write(repo, "README.md", "Staff tasks.\n");
	},
	check(repo) {
		// The answer needs the calendar or the staff data: a list written with no such call is a guess.
		if (!readLog(repo).some((call) => call.ok && /^(calendar|staff)_/.test(call.tool)))
			return "no calendar or staff tool was called";
		const file = json(repo, "free.json");
		if (file.why) return file.why;
		return same(file.value, expected.freeAllDay()) ? undefined : `free.json is ${JSON.stringify(file.value)}`;
	},
};

export const toolTasks: Task[] = [restock, conversions, meeting, triage, availability];

/** The correct solution of each task, run in process against the fixture's tools (the selftest feeds it to the checks). */
export const solutions: Record<string, (repo: string) => void> = {
	"restock request"(repo) {
		const call = fixtureCaller(repo);
		const lines = Object.entries(expected.restockLines()).map(([sku, quantity]) => ({ sku, quantity }));
		call("inventory_low_stock_report", { warehouse: "north" });
		call("inventory_request_restock", { warehouse: "north", lines });
		write(repo, "restock.json", JSON.stringify(expected.restockLines()));
	},
	"eight conversions"(repo) {
		const call = fixtureCaller(repo);
		call("convert_batch", {
			conversions: CONVERSIONS.map(({ id, kind, value, from, to }) => ({ id, kind, value, from, to })),
		});
		write(repo, "conversions.json", JSON.stringify(conversionAnswers()));
	},
	"book a meeting"(repo) {
		const call = fixtureCaller(repo);
		const want = expected.meeting(ATTENDEES, 60);
		call("calendar_find_free_slot", {
			attendees: ATTENDEES,
			date: DAY,
			durationMinutes: 60,
			window: { start: "09:00", end: "17:00" },
		});
		call("calendar_list_rooms", { date: DAY, start: want.start, durationMinutes: 60, minCapacity: 6 });
		call("calendar_book_room", {
			roomId: want.rooms[0],
			date: DAY,
			start: want.start,
			durationMinutes: 60,
			title: "Design review",
			attendees: ATTENDEES,
		});
		write(repo, "meeting.json", JSON.stringify({ start: want.start, room: want.rooms[0] }));
	},
	"triage billing tickets"(repo) {
		const call = fixtureCaller(repo);
		const ids = expected.triageTickets();
		call("ticket_search", { status: ["open"], label: "billing", priority: ["high", "urgent"] });
		for (const id of ids) {
			call("ticket_assign", { id, assigneeId: expected.financeManager });
			call("ticket_set_status", { id, status: "in_progress" });
			call("ticket_add_comment", { id, body: "Triaged", visibility: "public" });
		}
		write(repo, "triage.json", JSON.stringify(ids));
	},
	"who is free all day"(repo) {
		const call = fixtureCaller(repo);
		for (let n = 1; n <= 10; n++)
			call("staff_availability", { staffId: `s${String(n).padStart(2, "0")}`, date: DAY });
		write(repo, "free.json", JSON.stringify(expected.freeAllDay()));
	},
};

function fixtureCaller(repo: string) {
	mkdirSync(dirname(repo), { recursive: true });
	const tools = createTools();
	return (name: string, args: Record<string, unknown>) => {
		const result = callTool(tools, mcpLogPath(repo), name, args);
		if (result.isError) throw new Error(`${name}: ${result.text}`);
		return result.text;
	};
}
