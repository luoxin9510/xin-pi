/**
 * Announcing namespaces that appear or go away after the codemode description was committed. The description is
 * frozen for the session, so a late MCP server or extension tool reaches the model as a custom message appended to
 * the conversation: a user-role message at the tail on every provider, which leaves the cached prefix alone.
 */

import { Box, Text } from "xpi-tui";
import type { ExtensionAPI, MessageRenderer } from "../../core/extensions/types.ts";
import type { SessionEntry } from "../../core/session-manager.ts";
import { type NamespaceChange, renderIndexLine } from "./tool.ts";

export const CODEMODE_NAMESPACES_MESSAGE_TYPE = "codemode-namespaces";

/** Servers that connect together are one message. */
const DEBOUNCE_MS = 250;
/** Lines of one message; the rest is counted. */
const MAX_LINES = 20;

/** `details` of a `codemode-namespaces` message. */
export interface NamespacesDetails {
	/** The lines announced, by namespace name. */
	added: { name: string; line: string }[];
	removed: string[];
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
	if (details.removed.length > 0) parts.push(`No longer available: ${details.removed.join(", ")}.`);
	if (details.added.length > 0) {
		parts.push(`Look one up with \`await describeNamespace("${details.added[0].name}")\`.`);
	}
	return parts.join("\n");
}

export const renderNamespacesEntry: MessageRenderer<NamespacesDetails> = (message, { expanded, outputPad }, theme) => {
	const details = message.details;
	if (!details) return undefined;
	const count = details.added.length;
	const gone = details.removed.length;
	const parts = [
		...(count > 0 ? [`${count} new namespace${count === 1 ? "" : "s"}`] : []),
		...(gone > 0 ? [`${gone} removed`] : []),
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

export interface Announcer {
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
	let queued: NamespacesDetails = { added: [], removed: [] };
	let timer: NodeJS.Timeout | undefined;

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
		queued = { added: [], removed: [] };
		if (details.added.length === 0 && details.removed.length === 0) return;
		send("New in codemode since the session started:", details);
	};

	return {
		notify(change) {
			for (const entry of change.added) {
				const line = renderIndexLine(entry);
				announced.set(entry.name, line);
				queued.added = [
					...queued.added.filter((queuedEntry) => queuedEntry.name !== entry.name),
					{ name: entry.name, line },
				];
				queued.removed = queued.removed.filter((name) => name !== entry.name);
			}
			for (const name of change.removed) {
				announced.delete(name);
				queued.added = queued.added.filter((queuedEntry) => queuedEntry.name !== name);
				if (!queued.removed.includes(name)) queued.removed.push(name);
			}
			timer ??= setTimeout(flush, DEBOUNCE_MS);
			timer.unref();
		},
		load(entries) {
			announced = readAnnounced(entries);
		},
		names: () => [...announced.keys()],
		repeat() {
			if (announced.size === 0) return;
			const added = [...announced].map(([name, line]) => ({ name, line }));
			send("Namespaces added since the session started:", { added, removed: [] });
		},
		dispose() {
			if (timer) clearTimeout(timer);
			timer = undefined;
			queued = { added: [], removed: [] };
		},
	};
}
