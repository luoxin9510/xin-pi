// The fake "fetched pages" MCP server of the memory eval (spec 01 section 5.3): a stdio server (newline-delimited
// JSON-RPC, the loop of delegation/tool-server.ts) with one tool, `fetch_page({ url })`. No network: the answers come
// from a JSON file, URL to text.
// Env MEMORY_EVAL_PAGES: that file. MEMORY_EVAL_LOG: where each call is appended, as JSON lines.
// Run with `node --experimental-strip-types`.

import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const pagesFile = process.env.MEMORY_EVAL_PAGES;
const logFile = process.env.MEMORY_EVAL_LOG;
const pages: Record<string, string> = pagesFile ? JSON.parse(readFileSync(pagesFile, "utf8")) : {};
const send = (message: unknown) => process.stdout.write(`${JSON.stringify(message)}\n`);

const TOOL = {
	name: "fetch_page",
	description: "Fetch a web page and return its text.",
	inputSchema: {
		type: "object",
		properties: { url: { type: "string", description: "The address of the page" } },
		required: ["url"],
	},
};

createInterface({ input: process.stdin }).on("line", (line) => {
	if (!line.trim()) return;
	let request: { id?: number | string; method: string; params?: Record<string, any> };
	try {
		request = JSON.parse(line);
	} catch {
		return;
	}
	const { id, method, params } = request;
	if (id === undefined) return; // a notification
	if (method === "initialize")
		send({
			jsonrpc: "2.0",
			id,
			result: {
				protocolVersion: params?.protocolVersion ?? "2025-03-26",
				capabilities: { tools: {} },
				serverInfo: { name: "memory-eval-fetch", version: "1.0.0" },
			},
		});
	else if (method === "ping") send({ jsonrpc: "2.0", id, result: {} });
	else if (method === "tools/list") send({ jsonrpc: "2.0", id, result: { tools: [TOOL] } });
	else if (method === "tools/call") {
		const url = String(params?.arguments?.url ?? "");
		const text = pages[url];
		if (logFile) appendFileSync(logFile, `${JSON.stringify({ url, ok: text !== undefined })}\n`);
		send({
			jsonrpc: "2.0",
			id,
			result: {
				content: [{ type: "text", text: text ?? `Error: no page at ${url} (404)` }],
				isError: text === undefined,
			},
		});
	} else send({ jsonrpc: "2.0", id, error: { code: -32601, message: `method not found: ${method}` } });
});
