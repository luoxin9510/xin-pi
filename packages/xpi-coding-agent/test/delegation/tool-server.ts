// The stdio MCP server of the "find the tool" suite: newline-delimited JSON-RPC, the tools of tool-fixture.ts.
// Env MCP_FIXTURE_LOG: file that every tool call is appended to. Run with `node --experimental-strip-types`.

import { createInterface } from "node:readline";
import { callTool, createTools } from "./tool-fixture.ts";

const tools = createTools();
const logFile = process.env.MCP_FIXTURE_LOG;
const send = (message: unknown) => process.stdout.write(`${JSON.stringify(message)}\n`);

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
				serverInfo: { name: "tool-hunt", version: "1.0.0" },
			},
		});
	else if (method === "ping") send({ jsonrpc: "2.0", id, result: {} });
	else if (method === "tools/list")
		send({
			jsonrpc: "2.0",
			id,
			result: { tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) },
		});
	else if (method === "tools/call") {
		const { text, isError } = callTool(tools, logFile, params?.name, params?.arguments ?? {});
		send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }], isError } });
	} else send({ jsonrpc: "2.0", id, error: { code: -32601, message: `method not found: ${method}` } });
});
