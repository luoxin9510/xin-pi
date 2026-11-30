// A test helper loaded with `-e` into the xpi of a long case (spec 01 section 8.2): for each provider request it appends a
// record of the request's shape to MEMORY_EVAL_REQLOG, so score.ts can check that the prompt prefix only grows
// (decision 25). It changes nothing: the hook returns undefined. Not product code.
//
// A record: { kind: "request", pid, n, compacting, systemHash, toolsHash, messages: [hash of each message],
// firstText: [first 40 characters of each message] }. `cache_control` markers are removed before hashing, wherever they
// sit, since the provider adapter moves them with the last user message. `compact-start` and `compact-end` marks say
// where a compaction ran, so its own summary request is left out of the prefix check.

import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import type { ExtensionAPI } from "../../src/index.ts";

/** A value without `cache_control` keys, at any depth. */
export function stripCacheControl(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(stripCacheControl);
	if (typeof value === "object" && value !== null) {
		const out: Record<string, unknown> = {};
		for (const [key, inner] of Object.entries(value))
			if (key !== "cache_control") out[key] = stripCacheControl(inner);
		return out;
	}
	return value;
}

const hash = (value: unknown) =>
	createHash("sha256")
		.update(JSON.stringify(stripCacheControl(value) ?? null))
		.digest("hex")
		.slice(0, 16);

function firstText(message: unknown): string {
	const content = (message as { content?: unknown })?.content;
	if (typeof content === "string") return content.slice(0, 40);
	if (Array.isArray(content)) {
		for (const part of content as { type?: string; text?: string; content?: unknown }[]) {
			if (typeof part.text === "string") return part.text.slice(0, 40);
			if (typeof part.content === "string") return part.content.slice(0, 40);
		}
	}
	return "";
}

/** The shape record of a provider payload (Anthropic messages: `system`, `tools`, `messages`). */
export function summarisePayload(payload: unknown): {
	systemHash: string;
	toolsHash: string;
	messages: string[];
	firstText: string[];
} {
	const body = (payload ?? {}) as { system?: unknown; tools?: unknown; messages?: unknown[] };
	const messages = Array.isArray(body.messages) ? body.messages : [];
	return {
		systemHash: hash(body.system),
		toolsHash: hash(body.tools),
		messages: messages.map(hash),
		firstText: messages.map(firstText),
	};
}

export default function (pi: ExtensionAPI) {
	const file = process.env.MEMORY_EVAL_REQLOG;
	if (!file) return;
	let n = 0;
	let compacting = false;
	const append = (record: Record<string, unknown>) =>
		appendFileSync(file, `${JSON.stringify({ pid: process.pid, ...record })}\n`);
	pi.on("session_before_compact", () => {
		compacting = true;
		append({ kind: "compact-start" });
		return undefined;
	});
	pi.on("session_compact", () => {
		compacting = false;
		append({ kind: "compact-end" });
	});
	// A compaction that was cancelled or failed never fires session_compact: a new turn or agent run is not a summary call.
	pi.on("agent_start", () => {
		compacting = false;
		return undefined;
	});
	pi.on("turn_start", () => {
		compacting = false;
		return undefined;
	});
	pi.on("before_provider_request", (event) => {
		n++;
		append({ kind: "request", n, compacting, ...summarisePayload(event.payload) });
		return undefined;
	});
}
