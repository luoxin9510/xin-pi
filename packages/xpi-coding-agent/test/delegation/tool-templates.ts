// Codemode templates for the fake MCP server of the "find the tool" suite (`--suite tools --templates`). They are
// written to `<agent directory>/codemode-templates/mcp__fixture/` of the run, the place a user would keep them, and
// cover the flows the tasks get wrong most often: finding the low-stock items and ordering the shortfalls in ONE request,
// converting many values at once, and filtering tickets then acting on each. Default off, so earlier results stay
// comparable.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** The namespace directory of the fake server's tools (`mcp__fixture__<tool>`). */
export const TEMPLATE_NAMESPACE = "mcp__fixture";

/** File name (without directory) to file text. */
export const TEMPLATES: Record<string, string> = {
	"restock-low-stock.js": `/**
 * Order the shortfall of every item of a warehouse that is below its reorder level, in one restock request.
 *
 * @param {string} params.warehouse - north or south.
 * @param {string} [params.category] - Only items of this category.
 * @param {string} [params.note] - Free text for the supplier.
 * @returns {Promise<string>} The request id and the ordered quantity per item code, as JSON.
 */
export default async function restockLowStock(params) {
  const { warehouse, category, note } = params;
  const report = JSON.parse(await tools.mcp__fixture__inventory_low_stock_report({ warehouse, ...(category ? { category } : {}) }));
  if (report.length === 0) return JSON.stringify({ id: null, lines: {} });
  const lines = report.map((item) => ({ sku: item.sku, quantity: item.reorderLevel - item.stock }));
  const placed = JSON.parse(await tools.mcp__fixture__inventory_request_restock({ warehouse, lines, ...(note ? { note } : {}) }));
  return JSON.stringify({ id: placed.id, lines: Object.fromEntries(lines.map((line) => [line.sku, line.quantity])) });
}
`,
	"convert-many.js": `/**
 * Convert many values of any kind (length, mass, temperature, duration, currency) in one call.
 *
 * @param {Array<{ id?: string, kind: string, value: number, from: string, to: string }>} params.conversions - What to convert.
 * @returns {Promise<string>} A JSON object from id (or position) to the converted value.
 */
export default async function convertMany(params) {
  const answer = JSON.parse(await tools.mcp__fixture__convert_batch({ conversions: params.conversions }));
  return JSON.stringify(Object.fromEntries(answer.results.map((result, index) => [result.id ?? String(index), result.value])));
}
`,
	"process-tickets.js": `/**
 * Find the tickets that match a filter and act on each of them: assign, resolve, close or comment.
 *
 * @param {object} params.filter - Arguments of ticket_search (status, label, priority as lists, text).
 * @param {string} params.action - assign, resolve, close or comment.
 * @param {string} [params.assigneeId] - Staff id, for assign.
 * @param {string} [params.body] - Comment text, for comment.
 * @returns {Promise<string>} The ids of the tickets that were processed, as JSON.
 */
export default async function processTickets(params) {
  const { filter, action, assigneeId, body } = params;
  const found = JSON.parse(await tools.mcp__fixture__ticket_search(filter ?? {}));
  const done = [];
  for (const ticket of found) {
    if (action === "assign") await tools.mcp__fixture__ticket_assign({ id: ticket.id, assigneeId });
    else if (action === "resolve") await tools.mcp__fixture__ticket_resolve({ id: ticket.id });
    else if (action === "close") await tools.mcp__fixture__ticket_close({ id: ticket.id });
    else if (action === "comment") await tools.mcp__fixture__ticket_add_comment({ id: ticket.id, body });
    else throw new Error("action must be assign, resolve, close or comment");
    done.push(ticket.id);
  }
  return JSON.stringify(done);
}
`,
};

/** Write the templates into `agentDir`, where the run's xpi reads them (`XPI_CODING_AGENT_DIR`). Returns the paths. */
export function writeTemplates(agentDir: string): string[] {
	const dir = join(agentDir, "codemode-templates", TEMPLATE_NAMESPACE);
	mkdirSync(dir, { recursive: true });
	return Object.entries(TEMPLATES).map(([name, text]) => {
		const path = join(dir, name);
		writeFileSync(path, text);
		return path;
	});
}
