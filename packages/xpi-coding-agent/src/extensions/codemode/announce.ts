/**
 * Announcing namespaces that appear or go away after the codemode description was committed. The description is
 * frozen for the session, so a late MCP server or extension tool reaches the model as a custom message appended to
 * the conversation: a user-role message at the tail on every provider, which leaves the cached prefix alone.
 */

import { Box, Text } from "xpi-tui";
import type { ExtensionAPI, MessageRenderer } from "../../core/extensions/types.ts";
import type { SessionEntry } from "../../core/session-manager.ts";
import { templateDottedName } from "./templates.ts";
import { MY_TEMPLATES, type NamespaceChange, renderIndexLine, type TemplateChange } from "./tool.ts";

export const CODEMODE_NAMESPACES_MESSAGE_TYPE = "codemode-namespaces";
/** Session entry (not shown to the model) that records the templates the committed description counted. */
export const CODEMODE_TEMPLATES_ENTRY_TYPE = "codemode-templates-counted";

/** Servers that connect together are one message: the timer restarts with every change, up to {@link MAX_WAIT_MS}. */
const DEBOUNCE_MS = 250;
const MAX_WAIT_MS = 2000;
/** Lines of one message; the rest is counted. */
const MAX_LINES = 20;

/** `details` of a `codemode-namespaces` message. */
export interface NamespacesDetails {
	/** The lines announced, by namespace name. */
	added: { name: string; line: string }[];
	removed: string[];
	/** Namespaces the text showed as `(connecting)` that ended without tools. */
	unavailable?: string[];
	/** Namespaces the text showed as `(connecting)` that connected and have no tools. */
	empty?: string[];
	/** Templates that appeared or went away after the text was committed, by dotted name (`ns.name`, or `name`). */
	templates?: { added: string[]; removed: string[] };
	/** Templates that the lines of `added` count (`, N templates`), by dotted name. Recorded for a resume, not shown. */
	counted?: string[];
}

/** `ns.name` to its namespace (`my_templates` for a template in no group) and name. */
function splitTemplateName(dotted: string): { namespace: string; name: string } {
	const dot = dotted.indexOf(".");
	return dot === -1
		? { namespace: MY_TEMPLATES, name: dotted }
		: { namespace: dotted.slice(0, dot), name: dotted.slice(dot + 1) };
}

/** `- mcp__tickets: 1 new template (triage_open)`, one line per namespace. */
function renderTemplateLines(added: readonly string[]): string[] {
	const byNamespace = new Map<string, string[]>();
	for (const dotted of added) {
		const { namespace, name } = splitTemplateName(dotted);
		byNamespace.set(namespace, [...(byNamespace.get(namespace) ?? []), name]);
	}
	return renderLines(
		[...byNamespace].map(
			([namespace, names]) =>
				`- ${namespace}: ${names.length} new template${names.length === 1 ? "" : "s"} (${names.join(", ")})`,
		),
	);
}

function renderLines(lines: readonly string[]): string[] {
	if (lines.length <= MAX_LINES) return [...lines];
	return [
		...lines.slice(0, MAX_LINES),
		`- and ${lines.length - MAX_LINES} more; \`await listNamespaces()\` lists them`,
	];
}

/** The text of a message: new lines, removed names, and how to look one up. */
export function renderNamespacesMessage(title: string, details: NamespacesDetails): string {
	const parts: string[] = [];
	if (details.added.length > 0) {
		parts.push(title, ...renderLines(details.added.map((entry) => entry.line)));
	}
	if (details.templates && details.templates.added.length > 0) {
		parts.push(title, ...renderTemplateLines(details.templates.added));
	}
	if (details.removed.length > 0) parts.push(`No longer available: ${details.removed.join(", ")}.`);
	if (details.templates && details.templates.removed.length > 0) {
		parts.push(`Templates no longer available: ${details.templates.removed.join(", ")}.`);
	}
	if (details.unavailable && details.unavailable.length > 0) {
		parts.push(`Not available (the connection failed or needs a sign-in): ${details.unavailable.join(", ")}.`);
	}
	if (details.empty && details.empty.length > 0) {
		parts.push(`Connected, no tools: ${details.empty.join(", ")}.`);
	}
	const lookup =
		details.added[0]?.name ??
		(details.templates?.added[0] && splitTemplateName(details.templates.added[0]).namespace);
	if (lookup) parts.push(`Look one up with \`await describeNamespace("${lookup}")\`.`);
	return parts.join("\n");
}

export const renderNamespacesEntry: MessageRenderer<NamespacesDetails> = (message, { expanded, outputPad }, theme) => {
	const details = message.details;
	if (!details) return undefined;
	const count = details.added.length;
	const gone = details.removed.length;
	const failed = details.unavailable?.length ?? 0;
	const empty = details.empty?.length ?? 0;
	const templatesAdded = details.templates?.added.length ?? 0;
	const templatesGone = details.templates?.removed.length ?? 0;
	const parts = [
		...(count > 0 ? [`${count} new namespace${count === 1 ? "" : "s"}`] : []),
		...(templatesAdded > 0 ? [`${templatesAdded} new template${templatesAdded === 1 ? "" : "s"}`] : []),
		...(templatesGone > 0 ? [`${templatesGone} template${templatesGone === 1 ? "" : "s"} removed`] : []),
		...(gone > 0 ? [`${gone} removed`] : []),
		...(failed > 0 ? [`${failed} unavailable`] : []),
		...(empty > 0 ? [`${empty} without tools`] : []),
	];
	let text = theme.fg("dim", `codemode: ${parts.join(", ")}`);
	if (expanded) text += `\n${theme.fg("dim", typeof message.content === "string" ? message.content : "")}`;
	const box = new Box(outputPad, 1, (t) => theme.bg("customMessageBg", t));
	box.addChild(new Text(text, 0, 0));
	return box;
};

/** The names announced so far on a branch: added by a message, dropped when a later one removed them. */
export function readAnnounced(entries: readonly SessionEntry[]): Map<string, string> {
	const announced = new Map<string, string>();
	for (const entry of entries) {
		if (entry.type !== "custom_message" || entry.customType !== CODEMODE_NAMESPACES_MESSAGE_TYPE) continue;
		const details = entry.details as NamespacesDetails | undefined;
		for (const added of details?.added ?? []) announced.set(added.name, added.line);
		for (const name of details?.removed ?? []) announced.delete(name);
	}
	return announced;
}

/** The templates announced so far on a branch, dropped when a later message removed them. */
export function readAnnouncedTemplates(entries: readonly SessionEntry[]): Set<string> {
	const announced = new Set<string>();
	for (const entry of entries) {
		if (entry.type !== "custom_message" || entry.customType !== CODEMODE_NAMESPACES_MESSAGE_TYPE) continue;
		const details = entry.details as NamespacesDetails | undefined;
		for (const name of details?.templates?.added ?? []) announced.add(name);
		for (const name of details?.templates?.removed ?? []) announced.delete(name);
	}
	return announced;
}

/**
 * The templates the model knows of on a branch: those the committed description counted (the last
 * `codemode-templates-counted` entry), plus the ones counted by announced lines and announced as new, minus the ones
 * announced as removed. `undefined` for a branch without that entry.
 */
export function readKnownTemplates(entries: readonly SessionEntry[]): Set<string> | undefined {
	let known: Set<string> | undefined;
	for (const entry of entries) {
		if (entry.type === "custom" && entry.customType === CODEMODE_TEMPLATES_ENTRY_TYPE) {
			const names = (entry.data as { names?: unknown } | undefined)?.names;
			known = new Set(Array.isArray(names) ? names.filter((name): name is string => typeof name === "string") : []);
		} else if (known && entry.type === "custom_message" && entry.customType === CODEMODE_NAMESPACES_MESSAGE_TYPE) {
			const details = entry.details as NamespacesDetails | undefined;
			for (const name of [...(details?.templates?.added ?? []), ...(details?.counted ?? [])]) known.add(name);
			for (const name of details?.templates?.removed ?? []) known.delete(name);
		}
	}
	return known;
}

export interface Announcer {
	/** Templates that an announced namespace line counts; they go out with that message, as a record. */
	covered(names: readonly string[]): void;
	/** The description was committed counting these templates: record them on the branch. */
	recordCounted(names: readonly string[]): void;
	/** The dotted names of the templates the model knows of (see {@link readKnownTemplates}). */
	knownTemplates(): string[] | undefined;
	/** A template appeared or went away; one message at once. */
	notifyTemplates(change: TemplateChange): void;
	/** Dotted names of the templates announced so far. */
	templateNames(): string[];
	/** Queue a change; one message goes out after the debounce. */
	notify(change: NamespaceChange): void;
	/** Take the announced names from a branch (session start). */
	load(entries: readonly SessionEntry[]): void;
	names(): string[];
	/** One message with everything announced, for after a compaction summary. */
	repeat(): void;
	dispose(): void;
}

export function createAnnouncer(pi: ExtensionAPI): Announcer {
	let announced = new Map<string, string>();
	let announcedTemplates = new Set<string>();
	let known: Set<string> | undefined;
	let queued: NamespacesDetails = { added: [], removed: [], unavailable: [], empty: [] };
	let timer: NodeJS.Timeout | undefined;
	let firstQueuedAt = 0;

	const send = (title: string, details: NamespacesDetails) => {
		// The session may have been replaced while the message waited: its `pi` then throws, and nobody is left to tell.
		try {
			void Promise.resolve(
				pi.sendMessage(
					{
						customType: CODEMODE_NAMESPACES_MESSAGE_TYPE,
						content: renderNamespacesMessage(title, details),
						display: true,
						details,
					},
					{ deliverAs: "steer" },
				),
			).catch(() => {});
		} catch {}
	};

	const flush = () => {
		timer = undefined;
		const details = queued;
		queued = { added: [], removed: [], unavailable: [], empty: [] };
		if (
			details.added.length === 0 &&
			details.removed.length === 0 &&
			!details.unavailable?.length &&
			!details.empty?.length
		)
			return;
		send("New in codemode since the session started:", details);
	};

	return {
		covered(names) {
			if (names.length === 0) return;
			if (known) for (const name of names) known.add(name);
			queued.counted = [...new Set([...(queued.counted ?? []), ...names])];
		},
		recordCounted(names) {
			known = new Set(names);
			try {
				pi.appendEntry(CODEMODE_TEMPLATES_ENTRY_TYPE, { names: [...names] });
			} catch {}
		},
		knownTemplates: () => (known ? [...known] : undefined),
		notifyTemplates(change) {
			const added = change.added.map(templateDottedName);
			if (known) {
				for (const name of added) known.add(name);
				for (const name of change.removed) known.delete(name);
			}
			for (const name of added) announcedTemplates.add(name);
			for (const name of change.removed) announcedTemplates.delete(name);
			send("New in codemode since the session started:", {
				added: [],
				removed: [],
				templates: { added, removed: [...change.removed] },
			});
		},
		templateNames: () => [...announcedTemplates],
		notify(change) {
			// A server registers its tools one by one: a line still waiting to go out takes the latest count.
			for (const entry of change.updated) {
				if (!queued.added.some((queuedEntry) => queuedEntry.name === entry.name)) continue;
				const line = renderIndexLine(entry);
				announced.set(entry.name, line);
				queued.added = queued.added.map((queuedEntry) =>
					queuedEntry.name === entry.name ? { name: entry.name, line } : queuedEntry,
				);
			}
			for (const name of change.empty) {
				announced.delete(name);
				queued.added = queued.added.filter((queuedEntry) => queuedEntry.name !== name);
				if (!queued.empty?.includes(name)) queued.empty = [...(queued.empty ?? []), name];
			}
			for (const name of change.unavailable) {
				announced.delete(name);
				queued.added = queued.added.filter((queuedEntry) => queuedEntry.name !== name);
				if (!queued.unavailable?.includes(name)) queued.unavailable = [...(queued.unavailable ?? []), name];
			}
			for (const entry of change.added) {
				const line = renderIndexLine(entry);
				announced.set(entry.name, line);
				queued.added = [
					...queued.added.filter((queuedEntry) => queuedEntry.name !== entry.name),
					{ name: entry.name, line },
				];
				queued.removed = queued.removed.filter((name) => name !== entry.name);
				queued.unavailable = queued.unavailable?.filter((name) => name !== entry.name);
				queued.empty = queued.empty?.filter((name) => name !== entry.name);
			}
			for (const name of change.removed) {
				announced.delete(name);
				queued.added = queued.added.filter((queuedEntry) => queuedEntry.name !== name);
				if (!queued.removed.includes(name)) queued.removed.push(name);
			}
			const now = Date.now();
			if (timer === undefined) firstQueuedAt = now;
			else clearTimeout(timer);
			timer = setTimeout(flush, Math.max(0, Math.min(DEBOUNCE_MS, firstQueuedAt + MAX_WAIT_MS - now)));
			timer.unref();
		},
		load(entries) {
			announced = readAnnounced(entries);
			announcedTemplates = readAnnouncedTemplates(entries);
			known = readKnownTemplates(entries);
		},
		names: () => [...announced.keys()],
		repeat() {
			if (announced.size === 0 && announcedTemplates.size === 0) return;
			const added = [...announced].map(([name, line]) => ({ name, line }));
			send("Namespaces added since the session started:", {
				added,
				removed: [],
				...(announcedTemplates.size > 0 ? { templates: { added: [...announcedTemplates], removed: [] } } : {}),
			});
		},
		dispose() {
			if (timer) clearTimeout(timer);
			timer = undefined;
			queued = { added: [], removed: [], unavailable: [], empty: [] };
		},
	};
}
