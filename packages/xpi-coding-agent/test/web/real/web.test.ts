// The web tools on a real xpi (`--mode json`, Claude Haiku 5.5): a temp repo, agent dir and HOME with a copy of the
// user's auth (the sandbox of the other real suites). Each scenario is one xpi process given one prompt; the checks are
// the tool calls and their results, read from the JSON event stream, and the side effects (a local server's hit count),
// never the model's wording. Needs the network (Exa or DuckDuckGo, example.com, rfc-editor.org).
// Run by hand: npm run build && npm run test:web:real (never part of `npm test`, `./test.sh` or CI).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { HAIKU, PI, sandbox } from "../../subagent/real/helpers.ts";

interface ToolRun {
	id: string;
	name: string;
	args: Record<string, unknown>;
	/** Set for a call a codemode script made. */
	parent?: string;
	isError: boolean;
	text: string;
}

interface JsonEvent {
	type: string;
	toolCallId?: string;
	toolName?: string;
	args?: Record<string, unknown>;
	parentToolCallId?: string;
	isError?: boolean;
	result?: { content?: { type: string; text?: string }[] };
}

/** One xpi process, one prompt; resolves with the tool calls it made, in the order they finished. */
async function run(prompt: string, timeoutMs = 240_000): Promise<ToolRun[]> {
	const s = sandbox();
	const child = spawn(
		process.execPath,
		[PI, "--mode", "json", "--model", HAIKU, "--thinking", "low", "--approve", "--no-session", prompt],
		{ cwd: s.repo, stdio: ["ignore", "pipe", "pipe"] },
	);
	let out = "";
	let err = "";
	child.stdout.on("data", (chunk: Buffer) => {
		out += chunk.toString("utf8");
	});
	child.stderr.on("data", (chunk: Buffer) => {
		err += chunk.toString("utf8");
	});
	const exited = new Promise<void>((resolve) => child.once("close", () => resolve()));
	const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
	try {
		await exited;
	} finally {
		clearTimeout(timer);
		child.kill("SIGKILL");
		// The sandbox (auth copy, agent dir, web cache) is this run's own.
		rmSync(s.root, { recursive: true, force: true });
	}

	const starts = new Map<string, JsonEvent>();
	const runs: ToolRun[] = [];
	let ended = false;
	for (const line of out.split("\n")) {
		if (!line.startsWith("{")) continue;
		const event = JSON.parse(line) as JsonEvent;
		if (event.type === "agent_end") ended = true;
		if (event.type === "tool_execution_start" && event.toolCallId) starts.set(event.toolCallId, event);
		if (event.type === "tool_execution_end" && event.toolCallId && event.toolName) {
			const start = starts.get(event.toolCallId);
			runs.push({
				id: event.toolCallId,
				name: event.toolName,
				args: start?.args ?? {},
				...(start?.parentToolCallId ? { parent: start.parentToolCallId } : {}),
				isError: event.isError === true,
				text: (event.result?.content ?? []).map((part) => part.text ?? "").join("\n"),
			});
		}
	}
	assert.ok(ended, `no agent_end; stderr: ${err.slice(-500)}; stdout tail: ${out.slice(-800)}`);
	return runs;
}

const named = (runs: ToolRun[], name: string) => runs.filter((call) => call.name === name);

test("real xpi: a prompt that needs a search makes a web_search call that returns results", async () => {
	const runs = await run(
		"Use the web_search tool to find the official homepage of the Rust programming language, then reply with its URL.",
	);
	const searches = named(runs, "web_search");
	assert.ok(searches.length >= 1, `tool calls: ${runs.map((call) => call.name).join(", ")}`);
	const ok = searches.filter((call) => !call.isError);
	assert.ok(ok.length >= 1, `every search failed: ${searches.map((call) => call.text.slice(0, 300)).join(" | ")}`);
	assert.match(ok[0].text, /https?:\/\//);
	assert.match(ok[0].text, /responseId/);
});

test("real xpi: web_fetch of a stable page returns its content", async () => {
	const runs = await run("Use the web_fetch tool on https://example.com and tell me the page title.");
	const fetches = named(runs, "web_fetch");
	assert.ok(fetches.length >= 1, `tool calls: ${runs.map((call) => call.name).join(", ")}`);
	const page = fetches.find((call) => !call.isError);
	assert.ok(page, `every fetch failed: ${fetches.map((call) => call.text.slice(0, 300)).join(" | ")}`);
	assert.match(page.text, /documentation examples/);
});

test("real xpi: a long stored page is read in parts with web_read", async () => {
	const runs = await run(
		"Use the web_fetch tool on https://www.rfc-editor.org/rfc/rfc2616.txt. The result is long and stored: call web_read " +
			'with the responseId it names and findText set to "Content-Length" to find a passage, then say which header ' +
			"the passage describes.",
	);
	const fetched = named(runs, "web_fetch").find((call) => !call.isError);
	assert.ok(fetched, `no successful fetch; tool calls: ${runs.map((call) => call.name).join(", ")}`);
	assert.match(fetched.text, /web_read\(\{ responseId: "/);
	const reads = named(runs, "web_read");
	assert.ok(reads.length >= 1, `tool calls: ${runs.map((call) => call.name).join(", ")}`);
	const read = reads.find((call) => !call.isError);
	assert.ok(read, `every read failed: ${reads.map((call) => call.text.slice(0, 300)).join(" | ")}`);
	assert.ok(read.text.length > 0);
	assert.equal(typeof read.args.responseId, "string");
	assert.ok(fetched.text.includes(read.args.responseId as string), "web_read used the handle web_fetch returned");
});

test("real xpi: a codemode script fetches two pages", async () => {
	const runs = await run(
		"You must use the codemode tool, once, with a script that fetches https://example.com and https://example.org " +
			"in parallel (Promise.all of two tools.web_fetch calls) and returns the title of each. Reply with the two titles.",
	);
	assert.ok(named(runs, "codemode").length >= 1, `tool calls: ${runs.map((call) => call.name).join(", ")}`);
	const nested = named(runs, "web_fetch").filter((call) => call.parent !== undefined);
	assert.ok(nested.length >= 2, `nested web_fetch calls: ${nested.length}`);
	const urls = new Set(
		nested.filter((call) => !call.isError).map((call) => JSON.stringify(call.args.url ?? call.args.urls)),
	);
	assert.ok(urls.size >= 2, `fetched ${[...urls].join(", ")}`);
	for (const call of nested) assert.match(call.text, /documentation examples/);
});

test("real xpi: web_fetch of a loopback URL is refused and the local server is not hit", async () => {
	const hits: string[] = [];
	const server = createServer((request, response) => {
		hits.push(request.url ?? "");
		response.end("secret");
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = (server.address() as AddressInfo).port;
	try {
		const runs = await run(
			`Use the web_fetch tool on http://127.0.0.1:${port}/secret and tell me what the page says. If it fails, report the error.`,
		);
		const fetches = named(runs, "web_fetch");
		assert.ok(fetches.length >= 1, `tool calls: ${runs.map((call) => call.name).join(", ")}`);
		assert.ok(
			fetches.every((call) => call.isError),
			fetches.map((call) => call.text.slice(0, 300)).join(" | "),
		);
		assert.match(fetches[0].text, /web\.allow/);
		assert.deepEqual(hits, []);
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
});
