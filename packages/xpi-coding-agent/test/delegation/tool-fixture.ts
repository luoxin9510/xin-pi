// A fake MCP server's tools for the "find the tool" suite (tool-tasks.ts): 41 tools in five groups (inventory,
// calendar, tickets, unit conversion, staff), local and deterministic, with similar names and nested arguments. Every
// call, whether it worked or not, is appended to a log file (one JSON line: tool, args, ok) that the checks read; the
// model never sees the log. tool-server.ts serves these tools over stdio.

import { appendFileSync } from "node:fs";

export interface FixtureTool {
	name: string;
	description: string;
	inputSchema: Record<string, unknown>;
	run(args: Args): unknown;
}

export interface LoggedCall {
	tool: string;
	args: Record<string, unknown>;
	ok: boolean;
}

type Args = Record<string, any>;

export const DAY = "2031-03-14";

// ---- seed data (the tasks' expected answers follow from it) ----
interface Item {
	name: string;
	category: string;
	stock: Record<string, number>;
	reorder: Record<string, number>;
}
const ITEMS = (): Record<string, Item> => ({
	"bolt-m6": {
		name: "Hex bolt M6",
		category: "fasteners",
		stock: { north: 120, south: 300 },
		reorder: { north: 150, south: 100 },
	},
	"bolt-m8": {
		name: "Hex bolt M8",
		category: "fasteners",
		stock: { north: 40, south: 90 },
		reorder: { north: 60, south: 60 },
	},
	"nut-m6": {
		name: "Hex nut M6",
		category: "fasteners",
		stock: { north: 500, south: 20 },
		reorder: { north: 200, south: 80 },
	},
	"washer-6": {
		name: "Flat washer 6",
		category: "fasteners",
		stock: { north: 45, south: 400 },
		reorder: { north: 100, south: 100 },
	},
	"cable-2m": {
		name: "Cable 2 m",
		category: "cables",
		stock: { north: 10, south: 12 },
		reorder: { north: 25, south: 10 },
	},
	"cable-5m": {
		name: "Cable 5 m",
		category: "cables",
		stock: { north: 30, south: 30 },
		reorder: { north: 20, south: 20 },
	},
	"gloves-l": {
		name: "Work gloves L",
		category: "safety",
		stock: { north: 80, south: 15 },
		reorder: { north: 50, south: 30 },
	},
	"tape-roll": {
		name: "Tape roll",
		category: "supplies",
		stock: { north: 200, south: 210 },
		reorder: { north: 100, south: 100 },
	},
	"hinge-s": {
		name: "Small hinge",
		category: "hardware",
		stock: { north: 14, south: 60 },
		reorder: { north: 20, south: 20 },
	},
	"lamp-led": {
		name: "LED lamp",
		category: "hardware",
		stock: { north: 5, south: 5 },
		reorder: { north: 5, south: 5 },
	},
});

interface Person {
	name: string;
	department: string;
	manager: string | null;
	city: string;
}
const STAFF: Record<string, Person> = {
	s01: { name: "Ines Alvarez", department: "Engineering", manager: null, city: "Lisbon" },
	s02: { name: "Tomas Berg", department: "Engineering", manager: "s01", city: "Oslo" },
	s03: { name: "Priya Nair", department: "Engineering", manager: "s01", city: "Pune" },
	s04: { name: "Marek Novak", department: "Finance", manager: null, city: "Prague" },
	s05: { name: "Lena Fischer", department: "Finance", manager: "s04", city: "Berlin" },
	s06: { name: "Omar Haddad", department: "Support", manager: null, city: "Cairo" },
	s07: { name: "Yuki Tanaka", department: "Support", manager: "s06", city: "Osaka" },
	s08: { name: "Clara Moreau", department: "Support", manager: "s06", city: "Lyon" },
	s09: { name: "Dev Patel", department: "Finance", manager: "s04", city: "Leeds" },
	s10: { name: "Sofia Rossi", department: "Engineering", manager: "s01", city: "Turin" },
};
const MANAGERS: Record<string, string> = { Engineering: "s01", Finance: "s04", Support: "s06" };

const ROOMS: Record<string, { name: string; capacity: number }> = {
	"r-alder": { name: "Alder", capacity: 4 },
	"r-birch": { name: "Birch", capacity: 8 },
	"r-cedar": { name: "Cedar", capacity: 12 },
	"r-dune": { name: "Dune", capacity: 6 },
};

interface CalendarEvent {
	id: string;
	date: string;
	start: string;
	end: string;
	title: string;
	roomId?: string;
	attendees: string[];
}
const EVENTS = (): CalendarEvent[] => [
	{ id: "e1", date: DAY, start: "09:00", end: "10:30", title: "Planning", attendees: ["s02"] },
	{ id: "e2", date: DAY, start: "13:00", end: "14:00", title: "Budget", attendees: ["s04"] },
	{ id: "e3", date: DAY, start: "10:00", end: "11:00", title: "Audit", attendees: ["s05"] },
	{ id: "e4", date: DAY, start: "11:00", end: "12:00", title: "Handover", attendees: ["s07"] },
	{ id: "e5", date: DAY, start: "09:00", end: "09:30", title: "Sync", attendees: ["s08"] },
	{ id: "e6", date: DAY, start: "14:00", end: "15:00", title: "Review", attendees: ["s09"] },
	{ id: "e7", date: DAY, start: "10:30", end: "11:30", title: "Interview", attendees: ["s10"] },
	{ id: "e8", date: DAY, start: "12:00", end: "13:00", title: "Offsite prep", roomId: "r-birch", attendees: [] },
	{ id: "e9", date: DAY, start: "11:00", end: "12:30", title: "Town hall", roomId: "r-cedar", attendees: [] },
];

interface Ticket {
	title: string;
	status: "open" | "in_progress" | "resolved" | "closed";
	priority: "low" | "normal" | "high" | "urgent";
	labels: string[];
	assignee: string | null;
	comments: { author: string; body: string }[];
}
const t = (title: string, status: Ticket["status"], priority: Ticket["priority"], labels: string[]): Ticket => ({
	title,
	status,
	priority,
	labels,
	assignee: null,
	comments: [],
});
const TICKETS = (): Record<string, Ticket> => ({
	"T-101": t("Invoice shows wrong total", "open", "high", ["billing"]),
	"T-102": t("Typo on receipt", "open", "low", ["billing"]),
	"T-103": t("Double charge", "open", "urgent", ["billing", "refund"]),
	"T-104": t("Late fee dispute", "resolved", "high", ["billing"]),
	"T-105": t("Cannot log in", "open", "high", ["login"]),
	"T-106": t("Tax id missing", "open", "high", ["billing"]),
	"T-107": t("Plan comparison page", "open", "normal", ["billing"]),
	"T-108": t("Export hangs", "open", "urgent", ["export"]),
	"T-109": t("Refund not received", "in_progress", "urgent", ["billing", "refund"]),
	"T-110": t("Card declined", "open", "urgent", ["billing"]),
	"T-111": t("Button misaligned", "open", "low", ["ui"]),
	"T-112": t("Statement format", "closed", "high", ["billing"]),
});

// ---- helpers ----
const minutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
const clock = (total: number) =>
	`${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
const overlaps = (aStart: number, aEnd: number, bStart: number, bEnd: number) => aStart < bEnd && bStart < aEnd;
const round = (value: number, digits = 4) => Number(value.toFixed(digits));

const LENGTH: Record<string, number> = { m: 1, km: 1000, cm: 0.01, mm: 0.001, in: 0.0254, ft: 0.3048, mi: 1609.344 };
const MASS: Record<string, number> = { kg: 1, g: 0.001, lb: 0.45359237, oz: 0.028349523125 };
const DURATION: Record<string, number> = { s: 1, min: 60, h: 3600, d: 86400 };
const USD_PER: Record<string, number> = { USD: 1, EUR: 1.0837, GBP: 1.2641, JPY: 0.00671 };

function linear(table: Record<string, number>, kind: string, value: number, from: string, to: string): number {
	if (!(from in table) || !(to in table))
		throw new Error(`unknown ${kind} unit: ${from} or ${to}; known: ${Object.keys(table).join(", ")}`);
	return (value * table[from]!) / table[to]!;
}
function temperature(value: number, from: string, to: string): number {
	const toC: Record<string, (v: number) => number> = {
		C: (v) => v,
		F: (v) => ((v - 32) * 5) / 9,
		K: (v) => v - 273.15,
	};
	const fromC: Record<string, (v: number) => number> = {
		C: (v) => v,
		F: (v) => (v * 9) / 5 + 32,
		K: (v) => v + 273.15,
	};
	if (!toC[from] || !fromC[to]) throw new Error("temperature units are C, F and K");
	return fromC[to]!(toC[from]!(value));
}
function convert(kind: string, value: number, from: string, to: string): number {
	if (kind === "length") return linear(LENGTH, kind, value, from, to);
	if (kind === "mass") return linear(MASS, kind, value, from, to);
	if (kind === "duration") return linear(DURATION, kind, value, from, to);
	if (kind === "currency") return linear(USD_PER, kind, value, from, to);
	if (kind === "temperature") return temperature(value, from, to);
	throw new Error(`unknown kind ${kind}`);
}

// ---- the tools ----
const str = (description: string) => ({ type: "string", description });
const num = (description: string) => ({ type: "number", description });
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({
	type: "object",
	properties,
	required,
});
const list = (items: unknown, description: string) => ({ type: "array", items, description });

export function createTools(): FixtureTool[] {
	const items = ITEMS();
	const events = EVENTS();
	const tickets = TICKETS();
	const restocks: {
		id: string;
		warehouse: string;
		lines: { sku: string; quantity: number }[];
		note?: string;
		cancelled?: boolean;
	}[] = [];
	const histories: Record<string, string[]> = {};
	const note = (sku: string, text: string) => {
		histories[sku] = [...(histories[sku] ?? []), text];
	};
	const item = (sku: string) => {
		const found = items[sku];
		if (!found) throw new Error(`no item ${sku}`);
		return found;
	};
	const person = (id: string) => {
		const found = STAFF[id];
		if (!found) throw new Error(`no staff member ${id}`);
		return found;
	};
	const ticket = (id: string) => {
		const found = tickets[id];
		if (!found) throw new Error(`no ticket ${id}`);
		return found;
	};
	const busyOf = (staffId: string, date: string) =>
		events
			.filter((e) => e.date === date && e.attendees.includes(staffId))
			.map((e) => ({ start: e.start, end: e.end }));
	const roomFree = (roomId: string, date: string, start: number, end: number) =>
		!events.some(
			(e) => e.date === date && e.roomId === roomId && overlaps(start, end, minutes(e.start), minutes(e.end)),
		);
	const slotsFor = (attendees: string[], date: string, duration: number, from: string, until: string) => {
		const slots: string[] = [];
		for (let start = minutes(from); start + duration <= minutes(until); start += 30) {
			const free = attendees.every((id) =>
				busyOf(id, date).every((b) => !overlaps(start, start + duration, minutes(b.start), minutes(b.end))),
			);
			if (free) slots.push(clock(start));
		}
		return slots;
	};
	const setStatus = (id: string, status: Ticket["status"]) => {
		ticket(id).status = status;
		return { id, status };
	};

	const tools: FixtureTool[] = [
		// ---- inventory (9)
		{
			name: "inventory_get_item",
			description: "Current stock and reorder level of one item, per warehouse.",
			inputSchema: obj({ sku: str("Item code") }, ["sku"]),
			run: ({ sku }) => ({ sku, ...item(sku) }),
		},
		{
			name: "inventory_list_items",
			description: "List items, optionally of one category.",
			inputSchema: obj({ category: str("Category name") }),
			run: ({ category }) =>
				Object.entries(items)
					.filter(([, i]) => !category || i.category === category)
					.map(([sku, i]) => ({ sku, name: i.name, category: i.category })),
		},
		{
			name: "inventory_adjust_stock",
			description:
				"Correct the counted stock of an item in a warehouse by a signed amount (stock-take corrections, not moves).",
			inputSchema: obj(
				{
					sku: str("Item code"),
					warehouse: str("north or south"),
					delta: num("Signed change"),
					reason: str("Why"),
				},
				["sku", "warehouse", "delta"],
			),
			run: ({ sku, warehouse, delta, reason }) => {
				const i = item(sku);
				i.stock[warehouse] = (i.stock[warehouse] ?? 0) + delta;
				note(sku, `adjust ${warehouse} ${delta} ${reason ?? ""}`);
				return { sku, warehouse, stock: i.stock[warehouse] };
			},
		},
		{
			name: "inventory_transfer_stock",
			description: "Move stock of an item from one warehouse to the other.",
			inputSchema: obj(
				{
					sku: str("Item code"),
					from: str("Source warehouse"),
					to: str("Target warehouse"),
					quantity: num("Units"),
				},
				["sku", "from", "to", "quantity"],
			),
			run: ({ sku, from, to, quantity }) => {
				const i = item(sku);
				if ((i.stock[from] ?? 0) < quantity) throw new Error(`only ${i.stock[from]} in ${from}`);
				i.stock[from]! -= quantity;
				i.stock[to] = (i.stock[to] ?? 0) + quantity;
				note(sku, `transfer ${from}->${to} ${quantity}`);
				return { sku, stock: i.stock };
			},
		},
		{
			name: "inventory_request_restock",
			description: "Place one restock request with the supplier for a warehouse. One request holds many lines.",
			inputSchema: obj(
				{
					warehouse: str("north or south"),
					lines: list(
						obj({ sku: str("Item code"), quantity: num("Units to order") }, ["sku", "quantity"]),
						"Items to order",
					),
					note: str("Free text for the supplier"),
				},
				["warehouse", "lines"],
			),
			run: ({ warehouse, lines, note: text }) => {
				for (const line of lines) item(line.sku);
				const id = `RS-${restocks.length + 1}`;
				restocks.push({ id, warehouse, lines, note: text });
				return { id, warehouse, lineCount: lines.length };
			},
		},
		{
			name: "inventory_cancel_restock",
			description: "Cancel a restock request that was placed.",
			inputSchema: obj({ id: str("Request id") }, ["id"]),
			run: ({ id }) => {
				const found = restocks.find((r) => r.id === id);
				if (!found) throw new Error(`no restock request ${id}`);
				found.cancelled = true;
				return { id, cancelled: true };
			},
		},
		{
			name: "inventory_low_stock_report",
			description: "Items of a warehouse whose stock is below their reorder level.",
			inputSchema: obj({ warehouse: str("north or south"), category: str("Only this category") }, ["warehouse"]),
			run: ({ warehouse, category }) =>
				Object.entries(items)
					.filter(
						([, i]) =>
							(i.stock[warehouse] ?? 0) < (i.reorder[warehouse] ?? 0) && (!category || i.category === category),
					)
					.map(([sku, i]) => ({ sku, stock: i.stock[warehouse], reorderLevel: i.reorder[warehouse] })),
		},
		{
			name: "inventory_set_reorder_level",
			description: "Change the reorder level of an item in a warehouse.",
			inputSchema: obj({ sku: str("Item code"), warehouse: str("north or south"), level: num("New level") }, [
				"sku",
				"warehouse",
				"level",
			]),
			run: ({ sku, warehouse, level }) => {
				item(sku).reorder[warehouse] = level;
				return { sku, warehouse, level };
			},
		},
		{
			name: "inventory_item_history",
			description: "Log of adjustments and transfers of one item.",
			inputSchema: obj({ sku: str("Item code") }, ["sku"]),
			run: ({ sku }) => ({ sku, history: histories[sku] ?? [] }),
		},
		// ---- calendar (8)
		{
			name: "calendar_list_events",
			description: "Events of one day, optionally of one person or room.",
			inputSchema: obj({ date: str("YYYY-MM-DD"), staffId: str("Attendee"), roomId: str("Room") }, ["date"]),
			run: ({ date, staffId, roomId }) =>
				events.filter(
					(e) =>
						e.date === date && (!staffId || e.attendees.includes(staffId)) && (!roomId || e.roomId === roomId),
				),
		},
		{
			name: "calendar_create_event",
			description: "Create an event without a room.",
			inputSchema: obj(
				{
					date: str("YYYY-MM-DD"),
					start: str("HH:MM"),
					durationMinutes: num("Length"),
					title: str("Title"),
					attendees: list(str("Staff id"), "Who attends"),
				},
				["date", "start", "durationMinutes", "title"],
			),
			run: ({ date, start, durationMinutes, title, attendees }) => {
				const id = `e${events.length + 1}`;
				events.push({
					id,
					date,
					start,
					end: clock(minutes(start) + durationMinutes),
					title,
					attendees: attendees ?? [],
				});
				return { id };
			},
		},
		{
			name: "calendar_update_event",
			description: "Change the title or the attendees of an event. Does not move it in time.",
			inputSchema: obj(
				{ id: str("Event id"), title: str("New title"), attendees: list(str("Staff id"), "New attendee list") },
				["id"],
			),
			run: ({ id, title, attendees }) => {
				const e = events.find((x) => x.id === id);
				if (!e) throw new Error(`no event ${id}`);
				if (title) e.title = title;
				if (attendees) e.attendees = attendees;
				return e;
			},
		},
		{
			name: "calendar_reschedule_event",
			description: "Move an event to another day or time. Does not change title or attendees.",
			inputSchema: obj({ id: str("Event id"), date: str("YYYY-MM-DD"), start: str("HH:MM") }, [
				"id",
				"date",
				"start",
			]),
			run: ({ id, date, start }) => {
				const e = events.find((x) => x.id === id);
				if (!e) throw new Error(`no event ${id}`);
				const length = minutes(e.end) - minutes(e.start);
				Object.assign(e, { date, start, end: clock(minutes(start) + length) });
				return e;
			},
		},
		{
			name: "calendar_cancel_event",
			description: "Delete an event.",
			inputSchema: obj({ id: str("Event id") }, ["id"]),
			run: ({ id }) => {
				const index = events.findIndex((x) => x.id === id);
				if (index < 0) throw new Error(`no event ${id}`);
				events.splice(index, 1);
				return { id, cancelled: true };
			},
		},
		{
			name: "calendar_find_free_slot",
			description:
				"Start times (every 30 minutes) at which all the given people are free for the whole duration, inside a window of the day.",
			inputSchema: obj(
				{
					attendees: list(str("Staff id"), "People who must all be free"),
					date: str("YYYY-MM-DD"),
					durationMinutes: num("Length"),
					window: obj({ start: str("HH:MM"), end: str("HH:MM") }, ["start", "end"]),
				},
				["attendees", "date", "durationMinutes"],
			),
			run: ({ attendees, date, durationMinutes, window }) => {
				for (const id of attendees) person(id);
				return {
					slots: slotsFor(attendees, date, durationMinutes, window?.start ?? "09:00", window?.end ?? "17:00"),
				};
			},
		},
		{
			name: "calendar_list_rooms",
			description: "Rooms with their capacity, and whether each is free at the given time.",
			inputSchema: obj({
				date: str("YYYY-MM-DD"),
				start: str("HH:MM"),
				durationMinutes: num("Length"),
				minCapacity: num("Smallest capacity wanted"),
			}),
			run: ({ date, start, durationMinutes, minCapacity }) =>
				Object.entries(ROOMS)
					.filter(([, r]) => !minCapacity || r.capacity >= minCapacity)
					.map(([id, r]) => ({
						id,
						...r,
						...(date && start
							? { free: roomFree(id, date, minutes(start), minutes(start) + (durationMinutes ?? 60)) }
							: {}),
					})),
		},
		{
			name: "calendar_book_room",
			description: "Book a room and create the event for it in one step.",
			inputSchema: obj(
				{
					roomId: str("Room id"),
					date: str("YYYY-MM-DD"),
					start: str("HH:MM"),
					durationMinutes: num("Length"),
					title: str("Title"),
					attendees: list(str("Staff id"), "Who attends"),
				},
				["roomId", "date", "start", "durationMinutes", "title", "attendees"],
			),
			run: ({ roomId, date, start, durationMinutes, title, attendees }) => {
				const room = ROOMS[roomId];
				if (!room) throw new Error(`no room ${roomId}`);
				if (room.capacity < attendees.length)
					throw new Error(`${room.name} holds ${room.capacity}, not ${attendees.length}`);
				if (!roomFree(roomId, date, minutes(start), minutes(start) + durationMinutes))
					throw new Error(`${room.name} is busy then`);
				const id = `e${events.length + 1}`;
				events.push({ id, date, start, end: clock(minutes(start) + durationMinutes), title, roomId, attendees });
				return { id, room: room.name };
			},
		},
		// ---- tickets (10)
		{
			name: "ticket_create",
			description: "Open a new ticket.",
			inputSchema: obj(
				{ title: str("Title"), priority: str("low, normal, high or urgent"), labels: list(str("Label"), "Labels") },
				["title"],
			),
			run: ({ title, priority, labels }) => {
				const id = `T-${113 + Object.keys(tickets).length - 12}`;
				tickets[id] = t(title, "open", priority ?? "normal", labels ?? []);
				return { id };
			},
		},
		{
			name: "ticket_get",
			description: "One ticket with its status, priority, labels and assignee.",
			inputSchema: obj({ id: str("Ticket id") }, ["id"]),
			run: ({ id }) => ({ id, ...ticket(id) }),
		},
		{
			name: "ticket_search",
			description:
				"Search tickets by status, label and priority. Each filter is optional; a list matches any of its values.",
			inputSchema: obj({
				status: list(str("Status"), "Any of these statuses"),
				label: str("Has this label"),
				priority: list(str("Priority"), "Any of these priorities"),
				text: str("Words in the title"),
			}),
			run: ({ status, label, priority, text }) =>
				Object.entries(tickets)
					.filter(
						([, x]) =>
							(!status || status.includes(x.status)) &&
							(!label || x.labels.includes(label)) &&
							(!priority || priority.includes(x.priority)) &&
							(!text || x.title.toLowerCase().includes(String(text).toLowerCase())),
					)
					.map(([id, x]) => ({
						id,
						title: x.title,
						status: x.status,
						priority: x.priority,
						labels: x.labels,
						assignee: x.assignee,
					})),
		},
		{
			name: "ticket_assign",
			description: "Set the assignee of a ticket. Does not change its status.",
			inputSchema: obj({ id: str("Ticket id"), assigneeId: str("Staff id") }, ["id", "assigneeId"]),
			run: ({ id, assigneeId }) => {
				person(assigneeId);
				ticket(id).assignee = assigneeId;
				return { id, assignee: assigneeId };
			},
		},
		{
			name: "ticket_set_status",
			description:
				"Set the status of a ticket to open or in_progress. Use ticket_resolve or ticket_close to finish one.",
			inputSchema: obj({ id: str("Ticket id"), status: str("open or in_progress") }, ["id", "status"]),
			run: ({ id, status }) => {
				if (status !== "open" && status !== "in_progress") throw new Error("status must be open or in_progress");
				return setStatus(id, status);
			},
		},
		{
			name: "ticket_resolve",
			description: "Mark a ticket resolved: the problem is fixed, the requester may still reopen it.",
			inputSchema: obj({ id: str("Ticket id"), resolution: str("What was done") }, ["id"]),
			run: ({ id }) => setStatus(id, "resolved"),
		},
		{
			name: "ticket_close",
			description: "Close a ticket for good, resolved or not.",
			inputSchema: obj({ id: str("Ticket id"), reason: str("Why") }, ["id"]),
			run: ({ id }) => setStatus(id, "closed"),
		},
		{
			name: "ticket_add_comment",
			description: "Add a comment to a ticket.",
			inputSchema: obj({ id: str("Ticket id"), body: str("Text"), visibility: str("public or internal") }, [
				"id",
				"body",
			]),
			run: ({ id, body, visibility }) => {
				ticket(id).comments.push({
					author: "agent",
					body: `${visibility === "internal" ? "[internal] " : ""}${body}`,
				});
				return { id, comments: ticket(id).comments.length };
			},
		},
		{
			name: "ticket_list_comments",
			description: "Comments of a ticket, oldest first.",
			inputSchema: obj({ id: str("Ticket id") }, ["id"]),
			run: ({ id }) => ticket(id).comments,
		},
		{
			name: "ticket_bulk_label",
			description: "Add or remove one label on many tickets at once.",
			inputSchema: obj(
				{ ids: list(str("Ticket id"), "Tickets"), label: str("Label"), action: str("add or remove") },
				["ids", "label", "action"],
			),
			run: ({ ids, label, action }) => {
				for (const id of ids) {
					const x = ticket(id);
					x.labels = action === "add" ? [...new Set([...x.labels, label])] : x.labels.filter((l) => l !== label);
				}
				return { updated: ids.length };
			},
		},
		// ---- unit conversion (7)
		{
			name: "convert_length",
			description: "Convert a length. Units: m, km, cm, mm, in, ft, mi.",
			inputSchema: obj({ value: num("Amount"), from: str("Unit"), to: str("Unit") }, ["value", "from", "to"]),
			run: ({ value, from, to }) => ({ value: round(convert("length", value, from, to)), unit: to }),
		},
		{
			name: "convert_mass",
			description: "Convert a mass. Units: kg, g, lb, oz.",
			inputSchema: obj({ value: num("Amount"), from: str("Unit"), to: str("Unit") }, ["value", "from", "to"]),
			run: ({ value, from, to }) => ({ value: round(convert("mass", value, from, to)), unit: to }),
		},
		{
			name: "convert_temperature",
			description: "Convert a temperature. Units: C, F, K.",
			inputSchema: obj({ value: num("Amount"), from: str("Unit"), to: str("Unit") }, ["value", "from", "to"]),
			run: ({ value, from, to }) => ({ value: round(convert("temperature", value, from, to)), unit: to }),
		},
		{
			name: "convert_duration",
			description: "Convert a time span. Units: s, min, h, d.",
			inputSchema: obj({ value: num("Amount"), from: str("Unit"), to: str("Unit") }, ["value", "from", "to"]),
			run: ({ value, from, to }) => ({ value: round(convert("duration", value, from, to)), unit: to }),
		},
		{
			name: "convert_currency",
			description: "Convert money at the fixed rates of this service. Currencies: USD, EUR, GBP, JPY.",
			inputSchema: obj({ amount: num("Amount"), from: str("Currency code"), to: str("Currency code") }, [
				"amount",
				"from",
				"to",
			]),
			run: ({ amount, from, to }) => ({ value: round(convert("currency", amount, from, to)), unit: to }),
		},
		{
			name: "convert_list_units",
			description: "The units each kind of conversion knows.",
			inputSchema: obj({ kind: str("length, mass, temperature, duration or currency") }),
			run: ({ kind }) => {
				const all = {
					length: Object.keys(LENGTH),
					mass: Object.keys(MASS),
					temperature: ["C", "F", "K"],
					duration: Object.keys(DURATION),
					currency: Object.keys(USD_PER),
				};
				return kind ? { [kind]: (all as Record<string, string[]>)[kind] } : all;
			},
		},
		{
			name: "convert_batch",
			description: "Many conversions of any kind in one call.",
			inputSchema: obj(
				{
					conversions: list(
						obj(
							{
								id: str("Your label for the result"),
								kind: str("length, mass, temperature, duration or currency"),
								value: num("Amount"),
								from: str("Unit"),
								to: str("Unit"),
							},
							["kind", "value", "from", "to"],
						),
						"What to convert",
					),
				},
				["conversions"],
			),
			run: ({ conversions }) => ({
				results: conversions.map((c: Args) => ({
					id: c.id,
					value: round(convert(c.kind, c.value, c.from, c.to)),
					unit: c.to,
				})),
			}),
		},
		// ---- staff (7)
		{
			name: "staff_find",
			description: "Find staff by part of a name, optionally in one department.",
			inputSchema: obj({ query: str("Part of the name"), department: str("Department") }, ["query"]),
			run: ({ query, department }) =>
				Object.entries(STAFF)
					.filter(
						([, p]) =>
							p.name.toLowerCase().includes(String(query).toLowerCase()) &&
							(!department || p.department === department),
					)
					.map(([id, p]) => ({ id, name: p.name, department: p.department })),
		},
		{
			name: "staff_get",
			description: "One staff member by id.",
			inputSchema: obj({ staffId: str("Staff id") }, ["staffId"]),
			run: ({ staffId }) => ({ id: staffId, ...person(staffId) }),
		},
		{
			name: "staff_list_team",
			description: "The people who report to a manager.",
			inputSchema: obj({ managerId: str("Staff id of the manager") }, ["managerId"]),
			run: ({ managerId }) =>
				Object.entries(STAFF)
					.filter(([, p]) => p.manager === managerId)
					.map(([id, p]) => ({ id, name: p.name })),
		},
		{
			name: "staff_availability",
			description: "The busy periods of one person on one day. An empty list means free all day.",
			inputSchema: obj({ staffId: str("Staff id"), date: str("YYYY-MM-DD") }, ["staffId", "date"]),
			run: ({ staffId, date }) => {
				person(staffId);
				return { staffId, date, busy: busyOf(staffId, date) };
			},
		},
		{
			name: "staff_list_departments",
			description: "Departments with their manager and headcount.",
			inputSchema: obj({}),
			run: () =>
				Object.entries(MANAGERS).map(([department, managerId]) => ({
					department,
					managerId,
					headcount: Object.values(STAFF).filter((p) => p.department === department).length,
				})),
		},
		{
			name: "staff_list_cities",
			description: "The cities staff work in, with the ids of the people in each.",
			inputSchema: obj({}),
			run: () => {
				const cities: Record<string, string[]> = {};
				for (const [id, p] of Object.entries(STAFF)) cities[p.city] = [...(cities[p.city] ?? []), id];
				return cities;
			},
		},
		{
			name: "staff_directory_export",
			description: "The whole directory as rows with the chosen fields.",
			inputSchema: obj({ fields: list(str("name, department, manager or city"), "Columns") }),
			run: ({ fields }) =>
				Object.entries(STAFF).map(([id, p]) => ({
					id,
					...Object.fromEntries(
						(fields ?? ["name", "department"]).map((f: string) => [f, (p as unknown as Args)[f]]),
					),
				})),
		},
	];
	return tools;
}

/** Run a tool and log the call (also when it fails). Returns the JSON text, or an error message with `isError`. */
export function callTool(
	tools: FixtureTool[],
	logFile: string | undefined,
	name: string,
	args: Record<string, unknown>,
): { text: string; isError: boolean } {
	const tool = tools.find((candidate) => candidate.name === name);
	let result: { text: string; isError: boolean };
	if (!tool) result = { text: `unknown tool ${name}`, isError: true };
	else {
		try {
			result = { text: JSON.stringify(tool.run(args)), isError: false };
		} catch (error) {
			result = { text: error instanceof Error ? error.message : String(error), isError: true };
		}
	}
	if (logFile)
		appendFileSync(logFile, `${JSON.stringify({ tool: name, args, ok: !result.isError } satisfies LoggedCall)}\n`);
	return result;
}

// ---- what the correct answers are, from the seed data (the tasks' checks and the selftest use them) ----
export const expected = {
	/** Warehouse north: items below their reorder level, and the shortfall of each. */
	restockLines(): Record<string, number> {
		const lines: Record<string, number> = {};
		for (const [sku, i] of Object.entries(ITEMS())) {
			if (i.stock.north! < i.reorder.north!) lines[sku] = i.reorder.north! - i.stock.north!;
		}
		return lines;
	},
	/** The earliest start for the meeting, and the rooms that fit the people and are free then. */
	meeting(attendees: string[], durationMinutes: number): { start: string; rooms: string[] } {
		const events = EVENTS();
		const busy = (id: string) => events.filter((e) => e.attendees.includes(id));
		let start = minutes("09:00");
		for (; start + durationMinutes <= minutes("17:00"); start += 30) {
			if (
				attendees.every((id) =>
					busy(id).every((e) => !overlaps(start, start + durationMinutes, minutes(e.start), minutes(e.end))),
				)
			)
				break;
		}
		const rooms = Object.entries(ROOMS)
			.filter(
				([id, r]) =>
					r.capacity >= attendees.length &&
					!events.some(
						(e) => e.roomId === id && overlaps(start, start + durationMinutes, minutes(e.start), minutes(e.end)),
					),
			)
			.map(([id]) => id);
		return { start: clock(start), rooms };
	},
	/** Open tickets labelled billing with priority high or urgent. */
	triageTickets: () =>
		Object.entries(TICKETS())
			.filter(
				([, x]) =>
					x.status === "open" &&
					x.labels.includes("billing") &&
					(x.priority === "high" || x.priority === "urgent"),
			)
			.map(([id]) => id),
	financeManager: MANAGERS.Finance!,
	/** People with no event on the day. */
	freeAllDay: () => Object.keys(STAFF).filter((id) => EVENTS().every((e) => !e.attendees.includes(id))),
	convert,
	round,
};
