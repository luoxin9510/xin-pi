/**
 * The `codemode` tool: the model writes JavaScript that calls other tools. Scripts use `tools`,
 * `ALL_TOOLS`, `text()`, `image()`, `exit()`, `store()`/`load()`, `console.*`, and `return <value>`,
 * may start with a `// @options:` line, and reach the model catalog, classifiers, and image models
 * through `models.*`. Results start with a "Script completed" or "Script failed" header.
 *
 * Scripts can call the agent loop's nested tools: active `direct` tools and every `codemode` or
 * `deferred` tool. Nested calls run through the agent loop's tool pipeline (`ctx.executeTool`), so
 * validation, `tool_call`/`tool_result` hooks, and permission checks apply exactly as for direct
 * calls. Only the script's output reaches the model; nested results do not.
 *
 * Nested results are handed to the script as follows:
 * - A tool that declares `outputSchema` resolves to its `structuredContent`, also for error
 *   results that carry one.
 * - Any other tool resolves to its text content as one string.
 * - A failed, blocked, or invalid call rejects with an Error carrying the tool's error text.
 *
 * A script that fails returns a normal error result that keeps its partial output, followed by
 * "Script error:" and the error. `store(key, value)` and `load(key)` keep JSON values across
 * calls; successful scripts append their writes to the session as `codemode-store` custom entries,
 * so each branch sees the values written on its own path.
 */

import { join } from "node:path";
import { type Static, Type } from "typebox";
import type { AgentTool } from "xpi-agent-core";
import type { CodemodeJsonSchema, CodemodeTool } from "xpi-codemode";
import {
	renderToolOutputType,
	renderToolSample,
	resolveSchemaRef,
	toCodemodeIdentifier,
} from "xpi-codemode/declarations";
import { CODEMODE_SOURCE_GRAMMAR } from "xpi-codemode/source";
import { mcpServerSummary } from "xpi-mcp";
import { getDocsPath } from "../../config.ts";
import type { ToolDefinition, ToolLoadout, ToolLoadoutChanges, ToolNamespace } from "../../core/extensions/types.ts";
import type { ModelRegistry } from "../../core/model-registry.ts";
import { SETTINGS_DEFAULTS } from "../../core/settings-defaults.ts";
import type { CodemodeMode } from "../../core/settings-manager.ts";
import { type TypeBoxAgentTool, wrapToolDefinition } from "../../core/tools/tool-definition-wrapper.ts";
import { codemodeAddons } from "./addons.ts";
import { loadCodemodeExecutor } from "./execute.lazy.ts";
import { codemodeRenderers } from "./renderer.ts";

export const CODEMODE_TOOL_NAME = "codemode";

/** Custom entry type holding one script's `store()` writes: {@link CodemodeStoreEntryData}. */
export const CODEMODE_STORE_ENTRY_TYPE = "codemode-store";

export interface CodemodeStoreEntryData {
	set: Record<string, unknown>;
	delete: string[];
}

/** The part of the model registry that scripts reach through `models`. */
export type CodemodeModelRuntime = Pick<
	ModelRegistry,
	"getModelsOfType" | "getAvailableOfType" | "getModelOfType" | "classify" | "generateImages"
>;

export interface CodemodeToolOptions {
	/** Namespace of a tool, for `searchTools()` ranking and its `namespace` filter. */
	getToolNamespace?: (toolName: string) => ToolNamespace | undefined;
	/** Whether a tool is listed. Unlisted tools (`ToolDefinition.listed: false`) stay callable but are not discoverable. */
	isListed?: (toolName: string) => boolean;
	/** Prompt guidelines of every tool, by tool name, shown with declarations by `describeTool()` and `ALL_TOOLS`. */
	getToolGuidelines?: () => ReadonlyMap<string, readonly string[]>;
	/**
	 * Expose the `models` namespace to scripts, backed by the session's model registry
	 * (`ctx.modelRegistry`). Without it, `models` is not declared.
	 */
	models?: boolean;
	/**
	 * Persists `store()` writes as a session custom entry. Without it, writes last only for the
	 * current script; `load()` still reads entries already on the branch.
	 */
	appendEntry?: (customType: string, data: CodemodeStoreEntryData) => void;
	/** How the tool presents the loadout while active (the `codemode.mode` setting). Default: `on`. */
	getMode?: () => CodemodeMode;
	/** Token budget for tool declarations in the description. Default: {@link DEFAULT_CODEMODE_INLINE_BUDGET}. */
	getInlineBudget?: () => number | undefined;
	/** The session's id, for the add-ons' `describe` (the codemode extension records it at `session_start`). */
	getSessionId?: () => string | undefined;
	/** Tools whose full declarations the description carries in `only` mode. Default: the `codemode.coreTools` default. */
	getCoreTools?: () => readonly string[] | undefined;
	/** Token budget of the one-line entries. Default: {@link DEFAULT_CODEMODE_INDEX_BUDGET}. */
	getIndexBudget?: () => number | undefined;
	/**
	 * Token budget of the signatures `describeNamespace()` returns for one namespace; over it the result lists names and
	 * one sentence each. Default: {@link DEFAULT_CODEMODE_DESCRIBE_BUDGET}.
	 */
	getDescribeBudget?: () => number | undefined;
	/** Namespaces that are configured but have no tools yet (MCP servers still connecting). */
	getPendingNamespaces?: () => readonly PendingNamespace[];
	/** Whether the host's connection to the namespace is up (a server that connected and offered no tools). */
	isConnected?: (name: string) => boolean;
	/** Names announced earlier in the session (from the branch), so a restart does not announce them again. */
	getAnnounced?: () => Iterable<string>;
	/** A namespace appeared or went away after the description was committed. */
	onNamespacesChanged?: (change: NamespaceChange) => void;
	/**
	 * Called once with a function that the host calls when the pending list changed: a server that was
	 * `(connecting)` in the committed text and is neither pending nor registered after a grace period is announced as
	 * unavailable. No loadout is needed, since a failed server registers nothing.
	 */
	watchPending?: (check: PendingCheck) => void;
	/**
	 * The mode of the committed description of this session, once there is one. Set by
	 * {@link createCodemodeToolDefinition}; the live {@link getMode} says what a new session would do.
	 */
	getCommittedMode?: () => CodemodeMode | undefined;
}

/**
 * The function the host calls when the pending list changed. `cancel()` ends the watch (session shutdown, reload):
 * later calls do nothing and the grace timers that are waiting are cleared, so no announcer is called after it is
 * disposed.
 */
export interface PendingCheck {
	(pending: readonly PendingNamespace[]): void;
	cancel(): void;
}

/** A namespace that is configured but not connected: the index shows it as `(connecting)`. */
export interface PendingNamespace {
	name: string;
	description?: string;
}

/** What changed in the namespaces since the description was committed. */
export interface NamespaceChange {
	added: readonly CodemodeIndexEntry[];
	/**
	 * Names announced in this process whose counts changed since they were reported. Only a message that has not been
	 * sent yet takes them: a server registers its tools one by one, and the message says the final count.
	 */
	updated: readonly CodemodeIndexEntry[];
	removed: readonly string[];
	/** Namespaces that were `(connecting)` in the text and ended without tools (failed, needs sign-in, disabled). */
	unavailable: readonly string[];
	/** Namespaces that were `(connecting)` in the text, connected, and have no tools. */
	empty: readonly string[];
}

const TEXT_OUTPUT_SCHEMA: CodemodeJsonSchema = { type: "string" };

export const codemodeSchema = Type.Object({
	code: Type.String({
		description: "Raw JavaScript source.",
	}),
	run_in_background: Type.Optional(
		Type.Boolean({
			description:
				"Return at once and run the script in the background; its result arrives later as a message. Ignored where background runs are unavailable.",
		}),
	),
	description: Type.Optional(
		Type.String({ description: "A few words naming the script, shown in the panel and in its end message." }),
	),
});

export type CodemodeToolInput = Static<typeof codemodeSchema>;

/**
 * `cancelled`: still running when the script ended, and stopped. `released`: still running when the script ended, and
 * left running (an add-on's `outlives`); how it ends is not part of this result.
 */
export type CodemodeNestedCallStatus = "running" | "ok" | "error" | "cancelled" | "released";

export interface CodemodeNestedCall {
	/** Tool call id of the nested call, `<codemode call id>/<n>`. */
	id: string;
	name: string;
	/** Compact JSON of the arguments, truncated for display. */
	args: string;
	status: CodemodeNestedCallStatus;
	durationMs?: number;
	/** Error text, truncated for display. */
	error?: string;
	/** Cost in USD of a `models.*` call that reported usage. */
	cost?: number;
}

export interface CodemodeToolDetails {
	calls: CodemodeNestedCall[];
	/** Temp file with the full text output, when the output was truncated. */
	fullOutputPath?: string;
	/** The script was moved to the background: this result came early and the script keeps running. */
	background?: boolean;
	/** Id of the script in `codemodeScripts`, set with `background`. */
	scriptId?: string;
}

export const codemodeToolSystemPromptContribution = {
	snippet: "Run JavaScript that calls other tools",
	guidelines: [
		"Use codemode to batch independent tool calls (Promise.allSettled), chain them, or filter large output, instead of many separate calls.",
	],
} as const;

/** The reference for scripts: globals, tool results, `store()`, the `models` API, and limits. */
export const CODEMODE_DOCS_PATH = join(getDocsPath(), "codemode.md");

/** Sentences of the description's intro that an add-on's `describe` may replace, by name. */
export const CODEMODE_DESCRIPTION_SENTENCES = {
	cancelledOnEnd: "Calls still running when the script ends are cancelled.",
} as const;
const CANCELLED_ON_END = CODEMODE_DESCRIPTION_SENTENCES.cancelledOnEnd;

const DESCRIPTION_INTRO = `Run JavaScript that calls other tools. The input is raw JavaScript (not JSON, no code fence), run as an async function body in a QuickJS sandbox: top-level \`await\` and \`return\` work. No Node, file system, network, or timers.
- \`await tools.<name>({ ...args })\` resolves to a string, or an object if the tool's declaration says so, and rejects with an Error on failure. A tool whose declaration returns an object resolves on failure too when it returned that object; check its fields. ${CANCELLED_ON_END}
- Optional first line: \`// @options: {"max_output_tokens": 10000, "timeout_ms": 60000}\`
- \`run_in_background: true\` (with a few-word \`description\`) returns at once; the script keeps running and its result arrives later as a message, so do not wait or poll. Use it for commands that take more than about 30 seconds and whose result you do not need this turn (builds, full test suites, installs). Never use it for a process that does not end (a dev server, watch mode): its result would never come. Have the script return a filtered result (failures, a summary), not the whole log. Where background runs are unavailable the flag is ignored and the call waits.`;

/** One line per global. The details live in {@link CODEMODE_DOCS_PATH}. */
function describeGlobals(models: boolean): string {
	const lines = [
		"Globals:",
		"- `text(value)`, `image(dataUrlOrImageBlock)`, `console.log(...)`, and top-level `return` add output; `exit()` ends the script. With several text items, each starts with a `==> text N/M <==` line, and `console` lines follow the other output in one `<console_output>` block. `image()` also saves the image to a temp file and the result names its path.",
		"- `store(key, value)` and `load(key)` keep JSON values across codemode calls.",
		"- `ALL_TOOLS`, `await searchTools(query, { limit?, namespace? })`, `await describeTool(name | names)`, `await describeNamespace(name | names, { json? })`, `await listNamespaces({ json? })`: find tools that are not declared here, such as MCP tools.",
	];
	if (models) {
		lines.push(`- \`models\`: classifiers and image generation. Read ${CODEMODE_DOCS_PATH} first.`);
	}
	return lines.join("\n");
}

/** Default for {@link CodemodeDescriptionOptions.inlineBudget}, in estimated tokens. */
export const DEFAULT_CODEMODE_INLINE_BUDGET = SETTINGS_DEFAULTS.codemode.inlineBudget;
/** Default for {@link CodemodeDescriptionOptions.indexBudget}, in estimated tokens. */
export const DEFAULT_CODEMODE_INDEX_BUDGET = SETTINGS_DEFAULTS.codemode.indexBudget;
/** Default for {@link CodemodeToolOptions.getDescribeBudget}, in estimated tokens. */
export const DEFAULT_CODEMODE_DESCRIBE_BUDGET = SETTINGS_DEFAULTS.codemode.describeBudget;
/** Default for the core tools: the `codemode.coreTools` default. */
export const DEFAULT_CODEMODE_CORE_TOOLS: readonly string[] = SETTINGS_DEFAULTS.codemode.coreTools;
/**
 * The two lead-in lines of the description are format markers: a recorded description that has the second line is
 * in the current format, and one that has the first line was written in `only` mode.
 */
export const CODEMODE_CORE_MARKER = "Core tools (full declarations):";
export const CODEMODE_INDEX_MARKER = "Other namespaces. One line each:";
/** Longest sentence of an index line, in characters. */
const MAX_SENTENCE_CHARS = 100;
/** Characters per token when estimating the cost of a tool section. */
const CHARS_PER_TOKEN = 4;

/**
 * What a script sees of a tool: its description followed by its prompt guidelines, which the system
 * prompt only has for declared tools. Tools without an output schema resolve to their text output.
 */
export function toCodemodeDeclaration(
	tool: AgentTool<any>,
	guidelines: readonly string[] = [],
): Omit<CodemodeTool, "execute"> {
	const bullets = guidelines.flatMap((guideline) => (guideline.trim() ? [`- ${guideline.trim()}`] : []));
	return {
		name: tool.name,
		description: bullets.length > 0 ? `${tool.description.trim()}\n\n${bullets.join("\n")}` : tool.description,
		inputSchema: tool.parameters as CodemodeJsonSchema,
		outputSchema: (tool.outputSchema as CodemodeJsonSchema | undefined) ?? TEXT_OUTPUT_SCHEMA,
	};
}

/** Tools a script may call: every given tool except the codemode tool itself. */
export function getCodemodeCallableTools(tools: readonly AgentTool<any>[]): AgentTool<any>[] {
	return tools.filter((tool) => tool.name !== CODEMODE_TOOL_NAME);
}

export interface CodemodeDescriptionOptions {
	/** Declare the `models` namespace; only for tools created with model access. */
	models?: boolean;
	/** Namespace of each tool, by tool name. Tools of one namespace are listed under one heading. */
	namespaces?: ReadonlyMap<string, ToolNamespace>;
	/** Tools that are callable but never listed with their declaration (`deferred` exposure). */
	deferred?: ReadonlySet<string>;
	/** Prompt guidelines of each tool, by tool name, listed after its description. */
	guidelines?: ReadonlyMap<string, readonly string[]>;
	/**
	 * Estimated tokens (characters / 4) the core tool sections may use. Tools that do not fit are left
	 * out of the core block and get an index line. Unset declares every core tool.
	 */
	inlineBudget?: number;
	/** `only` (default) declares `coreTools`; `on` has no core block (declared tools describe themselves). */
	mode?: CodemodeMode;
	/** Names of the tools declared in full, in order. Default: {@link DEFAULT_CODEMODE_CORE_TOOLS}. */
	coreTools?: readonly string[];
	/** Estimated tokens the one-line entries may use. Unset lists every entry. */
	indexBudget?: number;
	/** Namespaces that are configured but have no tools yet. */
	pending?: readonly PendingNamespace[];
	/**
	 * Always write the index block, with `(none)` when it has no line: a committed description must carry the format
	 * markers, or a resume would take it for an old one.
	 */
	alwaysIndexed?: boolean;
	/** Replace named sentences of the intro ({@link CODEMODE_DESCRIPTION_SENTENCES}). */
	replace?: Readonly<Record<string, string>>;
	/** Lines added after the intro. */
	append?: readonly string[];
}

/** `### \`id\` (\`raw name\`)` followed by the tool's description and declaration. */
function renderToolSection(declaration: Omit<CodemodeTool, "execute">): string {
	const id = toCodemodeIdentifier(declaration.name);
	const heading = id === declaration.name ? `### \`${id}\`` : `### \`${id}\` (\`${declaration.name}\`)`;
	return `${heading}\n${renderToolSample(declaration).trim()}`;
}

interface CatalogEntry {
	name: string;
	section: string;
	cost: number;
}

interface CatalogGroup {
	namespace: ToolNamespace | undefined;
	entries: CatalogEntry[];
}

/**
 * Pick the tool sections that fit the budget, like OpenCode's catalog: in each round every group
 * (tools without a namespace first, then namespaces by name) places its cheapest remaining tool; a
 * group whose next tool does not fit drops out while the others continue. Every namespace is
 * represented before any namespace is complete.
 */
function selectCatalog(groups: readonly CatalogGroup[], budget: number | undefined): Set<string> {
	if (budget === undefined) return new Set(groups.flatMap((group) => group.entries.map((entry) => entry.name)));
	const queues = groups.map((group) => [...group.entries].sort((a, b) => a.cost - b.cost));
	const shown = new Set<string>();
	let remaining = budget;
	let active = queues.filter((queue) => queue.length > 0);
	while (active.length > 0) {
		active = active.filter((queue) => {
			const next = queue[0];
			if (next.cost > remaining) return false;
			remaining -= next.cost;
			shown.add(next.name);
			queue.shift();
			return queue.length > 0;
		});
	}
	return shown;
}

/** One line of the index: a namespace, or a tool that has none. */
export interface CodemodeIndexEntry {
	/** The script identifier, which `describeNamespace()` and `tools.<name>` accept. */
	name: string;
	sentence: string;
	/** Listed tools of the namespace. 0 for one that is still connecting. */
	tools: number;
	connecting: boolean;
	/** Sort group (4.3): 1 has a description of its own, 2 is another namespace, 3 is a single tool. */
	group: 1 | 2 | 3;
}

/**
 * The first sentence of `text`: up to the first `. ` or line break, whitespace collapsed, cut at
 * {@link MAX_SENTENCE_CHARS} with `…`.
 */
export function firstSentence(text: string | undefined): string {
	const head = (text ?? "").trim().split(/\.\s|\n/, 1)[0] ?? "";
	const sentence = head.replace(/\s+/g, " ").replace(/\.$/, "").trim();
	return sentence.length > MAX_SENTENCE_CHARS ? `${sentence.slice(0, MAX_SENTENCE_CHARS - 1).trimEnd()}…` : sentence;
}

/** Top-level parameter names shown in a list line; the rest become `…`. */
const MAX_LISTED_PARAMETERS = 6;

/**
 * One line of the over-budget `describeNamespace()` list: `name(a, b?): first sentence`. Top-level parameter names
 * only, optional ones with `?`, nested types not expanded. A tool whose parameters are simple needs no second lookup.
 */
export function renderToolListLine(tool: AgentTool<any>): string {
	// MCP schemas come from the server: trust no part of the shape.
	const schema: unknown = tool.parameters;
	const record =
		typeof schema === "object" && schema !== null && !Array.isArray(schema)
			? (schema as Record<string, unknown>)
			: {};
	const properties = record.properties;
	const propertyNames =
		typeof properties === "object" && properties !== null && !Array.isArray(properties)
			? Object.keys(properties)
			: [];
	const required = new Set(Array.isArray(record.required) ? record.required : []);
	const names = propertyNames.map((name) => {
		// A name that is not an identifier could break the line (`,`, `)`, a newline): quote it.
		const shownName = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) ? name : JSON.stringify(name);
		return required.has(name) ? shownName : `${shownName}?`;
	});
	const shown = names.slice(0, MAX_LISTED_PARAMETERS).join(", ");
	const parameters = names.length > MAX_LISTED_PARAMETERS ? `${shown}, …` : shown;
	const sentence = firstSentence(tool.description);
	return `- ${toCodemodeIdentifier(tool.name)}(${parameters})${sentence ? `: ${sentence}` : ""}`;
}

/** Names shown in the line of a namespace that has no description of its own. */
const MAX_LISTED_NAMES = 3;

/** `get_stock, low_stock_report, …`: the first tool names of a namespace, without its `<namespace>__` prefix. */
function listToolNames(namespaceId: string, members: readonly AgentTool<any>[]): string {
	const prefix = `${namespaceId}__`;
	// Sorted by name (code units), so the text does not depend on the registration order.
	const names = members
		.map((tool) => {
			const id = toCodemodeIdentifier(tool.name);
			return id.startsWith(prefix) && id.length > prefix.length ? id.slice(prefix.length) : id;
		})
		.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
		.slice(0, MAX_LISTED_NAMES);
	const text = `${names.join(", ")}${members.length > names.length ? ", …" : ""}`;
	return text.length > MAX_SENTENCE_CHARS ? `${text.slice(0, MAX_SENTENCE_CHARS - 1).trimEnd()}…` : text;
}

/**
 * The index entries of `tools`, in the fixed omission order: namespaces with a description, other namespaces,
 * single tools; by name inside a group.
 */
export function buildIndexEntries(
	tools: readonly AgentTool<any>[],
	getNamespace: (name: string) => ToolNamespace | undefined,
	pending: readonly PendingNamespace[] = [],
): CodemodeIndexEntry[] {
	const byName = new Map<string, { namespace?: ToolNamespace; tools: AgentTool<any>[] }>();
	for (const tool of tools) {
		const namespace = getNamespace(tool.name);
		const name = toCodemodeIdentifier(namespace ? namespace.name : tool.name);
		const group = byName.get(name) ?? { namespace, tools: [] };
		byName.set(name, group);
		group.tools.push(tool);
	}
	const entries: CodemodeIndexEntry[] = [];
	for (const [name, { namespace, tools: members }] of byName) {
		const own = namespace?.description?.trim();
		// A tool's own description says what that tool does, not what its namespace is for: with neither a
		// description nor instructions the namespace line lists its first tool names.
		const sentence = namespace
			? firstSentence(own) ||
				firstSentence(mcpServerSummary(undefined, namespace.instructions)) ||
				listToolNames(name, members)
			: firstSentence(members[0]?.description);
		entries.push({
			name,
			sentence,
			tools: members.length,
			connecting: false,
			group: namespace ? (own ? 1 : 2) : 3,
		});
	}
	for (const namespace of pending) {
		const name = toCodemodeIdentifier(namespace.name);
		if (byName.has(name)) continue;
		const sentence = firstSentence(namespace.description);
		entries.push({ name, sentence, tools: 0, connecting: true, group: sentence ? 1 : 2 });
	}
	// Code-unit order, not `localeCompare`: the order must not depend on ICU or the locale.
	return entries.sort((a, b) => a.group - b.group || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** `(14 tools)`, `(1 tool)`, `(connecting)`. The one place that decides what follows the sentence of a line. */
function describeCounts(entry: CodemodeIndexEntry): string {
	if (entry.connecting) return "(connecting)";
	return `(${entry.tools} tool${entry.tools === 1 ? "" : "s"})`;
}

/** `- <name>: <sentence> (<counts>)`. */
export function renderIndexLine(entry: CodemodeIndexEntry): string {
	return `- ${entry.name}: ${entry.sentence ? `${entry.sentence} ` : ""}${describeCounts(entry)}`;
}

function renderOmissionLine(count: number): string {
	return `- ... ${count} more namespace${count === 1 ? "" : "s"} not listed here. \`await listNamespaces()\` lists all of them; \`searchTools(query)\` finds a tool by topic.`;
}

/** The lines that fit `budget` from the front, and how many entries were left out. */
function fitIndexLines(entries: readonly CodemodeIndexEntry[], budget: number | undefined): string[] {
	const lines = entries.map(renderIndexLine);
	if (budget === undefined) return lines;
	let remaining = budget;
	let kept = 0;
	for (const line of lines) {
		const cost = Math.ceil(line.length / CHARS_PER_TOKEN);
		if (cost > remaining) break;
		remaining -= cost;
		kept++;
	}
	return kept === lines.length ? lines : [...lines.slice(0, kept), renderOmissionLine(lines.length - kept)];
}

const INDEX_LEAD_IN = `${CODEMODE_INDEX_MARKER} name, what it is for, how many tools. \`await describeNamespace("<name>")\` returns every signature, return shape and instruction of a namespace in one result; call a tool as \`tools.<name>(args)\`.`;

/**
 * Model-facing description: the helper list, then the core tools with their declarations (`only`), then one line
 * for every other namespace and single tool. Deferred tools are never declared, only listed, so the description
 * does not depend on which of them are loaded. Core sections are limited to `inlineBudget`, lines to `indexBudget`.
 */
export function createCodemodeDescription(
	tools: readonly AgentTool<any>[],
	options: CodemodeDescriptionOptions = {},
): string {
	const mode = options.mode ?? "only";
	const callable = getCodemodeCallableTools(tools);
	let intro = DESCRIPTION_INTRO;
	for (const [name, sentence] of Object.entries(CODEMODE_DESCRIPTION_SENTENCES)) {
		const replacement = options.replace?.[name];
		if (replacement !== undefined) intro = intro.replace(sentence, replacement);
	}
	if (options.append && options.append.length > 0) intro = `${intro}\n${options.append.join("\n")}`;
	const sections = [intro, describeGlobals(options.models === true)];
	const pending = options.pending ?? [];
	if (callable.length === 0 && pending.length === 0 && !options.alwaysIndexed) return sections.join("\n\n");

	const shown = new Set<string>();
	if (mode === "only") {
		const coreNames = options.coreTools ?? DEFAULT_CODEMODE_CORE_TOOLS;
		const byName = new Map(callable.map((tool) => [tool.name, tool] as const));
		const core = [...new Set(coreNames)].flatMap((name) => {
			const tool = byName.get(name);
			return tool && !options.deferred?.has(name) ? [tool] : [];
		});
		const groups = new Map<string, CatalogGroup>([["", { namespace: undefined, entries: [] }]]);
		for (const tool of core) {
			const declaration = toCodemodeDeclaration(tool, options.guidelines?.get(tool.name));
			const namespace = options.namespaces?.get(tool.name);
			const key = namespace ? `ns:${namespace.name}` : "";
			const group = groups.get(key) ?? { namespace, entries: [] };
			groups.set(key, group);
			const section = renderToolSection(declaration);
			group.entries.push({ name: tool.name, section, cost: Math.ceil(section.length / CHARS_PER_TOKEN) });
		}
		const selected = selectCatalog([...groups.values()], options.inlineBudget);
		const block = [CODEMODE_CORE_MARKER];
		let any = false;
		// Core tools keep the order of `coreTools`; a namespaced one gets its heading once, before its first tool.
		const headed = new Set<string>();
		for (const tool of core) {
			if (!selected.has(tool.name)) continue;
			any = true;
			const namespace = options.namespaces?.get(tool.name);
			if (namespace && !headed.has(namespace.name)) {
				headed.add(namespace.name);
				const description = namespace.description?.trim();
				block.push(`## ${namespace.name}${description ? `\n${description}` : ""}`);
			}
			const group = groups.get(namespace ? `ns:${namespace.name}` : "");
			const entry = group?.entries.find((candidate) => candidate.name === tool.name);
			if (entry) block.push(entry.section);
			shown.add(tool.name);
		}
		if (!any) block.push("(none)");
		sections.push(block.join("\n\n"));
	}
	const listed = callable.filter((tool) => !shown.has(tool.name));
	const entries = buildIndexEntries(listed, (name) => options.namespaces?.get(name), pending);
	const lines = fitIndexLines(entries, options.indexBudget);
	sections.push([INDEX_LEAD_IN, ...(lines.length > 0 ? lines : ["(none)"])].join("\n"));
	return sections.join("\n\n");
}

/** What the lines of a committed description say, read back from its text. */
export interface DescriptionNames {
	/** Namespaces and tools named by an index line or a core heading. */
	names: Set<string>;
	/** The index lines that say `(connecting)`. */
	connecting: Set<string>;
	/** The `N` of the omission line, 0 when there is none. */
	omitted: number;
	mode: CodemodeMode;
}

/** Whether `text` is a description in the current format (it has the index lead-in). */
export function isIndexedDescription(text: string): boolean {
	return text.includes(CODEMODE_INDEX_MARKER);
}

export function parseDescriptionNames(text: string): DescriptionNames {
	const names = new Set<string>();
	const connecting = new Set<string>();
	let omitted = 0;
	for (const line of text.split("\n")) {
		const heading = /^### `([^`]+)`/.exec(line);
		if (heading) names.add(heading[1]);
		const entry = /^- ([^\s:]+):/.exec(line);
		if (entry) {
			names.add(entry[1]);
			if (line.endsWith("(connecting)")) connecting.add(entry[1]);
		}
		const more = /^- \.\.\. (\d+) more namespace/.exec(line);
		if (more) omitted = Number(more[1]);
	}
	return { names, connecting, omitted, mode: text.includes(CODEMODE_CORE_MARKER) ? "only" : "on" };
}

/**
 * The field names of an object schema, `{ output, exit_code, full_output_path? }`, with the fields of
 * object-typed fields `depth` levels deep: `{ content, structuredContent?: { results } }`, and the
 * value of `const` fields: `{ action: "start", id }`. Undefined for other schemas. Local `$ref`s resolve
 * against `root`.
 */
function describeFields(schema: unknown, root: CodemodeJsonSchema, depth: number): string | undefined {
	const resolved = followRef(schema, root);
	if (typeof resolved !== "object" || resolved === null) return undefined;
	const { type, properties, required } = resolved as Record<string, unknown>;
	if (type !== "object" || typeof properties !== "object" || properties === null) return undefined;
	const requiredNames = new Set(Array.isArray(required) ? required : []);
	const fields = Object.entries(properties).map(([name, field]) => {
		const constValue = (followRef(field, root) as Record<string, unknown> | null)?.const;
		const nested =
			constValue !== undefined
				? JSON.stringify(constValue)
				: depth > 0
					? describeFields(field, root, depth - 1)
					: undefined;
		return `${name}${requiredNames.has(name) ? "" : "?"}${nested ? `: ${nested}` : ""}`;
	});
	return `{ ${fields.join(", ")} }`;
}

/**
 * What a script call resolves to, in one line: `a string`, the field names of an object (see
 * {@link describeFields}), the field names of each object in a union, the rendered type when it
 * fits on one line, or a pointer to `describeTool()` for anything longer. The full type of a large
 * schema would otherwise be sent with every request (#11501).
 */
function describeOutput(name: string, schema: CodemodeJsonSchema | undefined): string {
	const type = renderToolOutputType(schema);
	if (type === "string") return "a string";
	const fields =
		schema === undefined ? undefined : (describeFields(schema, schema, 1) ?? describeUnionFields(schema, schema));
	if (fields) return `\`${fields}\``;
	if (!type.includes("\n")) return `\`${type}\``;
	return `a value; \`await describeTool(${JSON.stringify(name)})\` shows its type`;
}

/**
 * The field names of each variant of an `anyOf`/`oneOf` whose variants are all objects, joined by
 * `|`.
 */
function describeUnionFields(schema: unknown, root: CodemodeJsonSchema): string | undefined {
	const resolved = followRef(schema, root);
	if (typeof resolved !== "object" || resolved === null) return undefined;
	const { anyOf, oneOf } = resolved as Record<string, unknown>;
	const variants = anyOf ?? oneOf;
	if (!Array.isArray(variants) || variants.length === 0) return undefined;
	const described = variants.map((variant) => describeFields(variant, root, 0));
	return described.every((fields) => fields !== undefined) ? described.join(" | ") : undefined;
}

/**
 * The subschema the local `$ref` chain of `schema` names in `root`, so MCP output schemas that put their models in
 * `$defs` still show field names. Remote, missing, and cyclic references stop at the schema holding them.
 */
function followRef(schema: unknown, root: CodemodeJsonSchema): unknown {
	const seen = new Set<unknown>();
	let current = schema;
	while (typeof current === "object" && current !== null && !seen.has(current)) {
		const ref = (current as Record<string, unknown>).$ref;
		if (typeof ref !== "string") break;
		const target = resolveSchemaRef(ref, root);
		if (target === undefined) break;
		seen.add(current);
		current = target;
	}
	return current;
}

/**
 * A declared tool's description followed by how scripts call it and what the call resolves to. The
 * arguments are the tool's declared parameters, so they are not repeated.
 */
function describeScriptCall(tool: AgentTool<any>): string {
	return `${tool.description.trim()}\n\nCodemode: \`tools.${toCodemodeIdentifier(tool.name)}(args)\` resolves to ${describeOutput(tool.name, toCodemodeDeclaration(tool).outputSchema)}.`;
}

/** The description and the notes of declared tools, as one computation of the loadout gives them. */
interface Computed {
	descriptions: Record<string, string>;
	mode: CodemodeMode;
}

/**
 * How the codemode tool presents tools that are both declared and callable from scripts:
 * - `on`: their descriptions say how scripts call them, and the codemode description
 *   lists only the callable tools without `direct` exposure, one line per namespace.
 * - `only`: the codemode description declares the core tools in full, gives every other namespace one line, and
 *   requests leave out the declarations of active `direct` tools.
 *
 * Listed tools carry their prompt guidelines, which the system prompt only has for declared tools.
 */
function computeCodemodeLoadout(loadout: ToolLoadout, options: CodemodeToolOptions): Computed {
	const mode = options.getMode?.() ?? SETTINGS_DEFAULTS.codemode.mode;
	const callable = getCodemodeCallableTools(loadout.callable);
	const callableNames = new Set(callable.map((tool) => tool.name));
	const descriptions: Record<string, string> = {};
	if (mode === "on") {
		for (const tool of loadout.declared) {
			if (callableNames.has(tool.name)) descriptions[tool.name] = describeScriptCall(tool);
		}
	}
	const listed = listedTools(loadout, mode);
	const namespaces = new Map(
		listed.flatMap((tool) => {
			const namespace = loadout.getNamespace(tool.name);
			return namespace ? [[tool.name, namespace] as const] : [];
		}),
	);
	const guidelines = new Map(listed.map((tool) => [tool.name, loadout.getPromptGuidelines(tool.name)] as const));
	// The add-ons of the scripts this loadout runs, as this session sees it.
	const sessionId = options.getSessionId?.();
	const replace: Record<string, string> = {};
	const append: string[] = [];
	if (sessionId !== undefined) {
		for (const addon of codemodeAddons.for(callable.map((tool) => tool.name))) {
			const change = addon.describe?.(sessionId);
			Object.assign(replace, change?.replace);
			append.push(...(change?.append ?? []));
		}
	}
	descriptions[CODEMODE_TOOL_NAME] = createCodemodeDescription(listed, {
		replace,
		append,
		mode,
		models: options.models === true,
		namespaces,
		guidelines,
		deferred: new Set(
			listed.filter((tool) => loadout.getExposure(tool.name) === "deferred").map((tool) => tool.name),
		),
		coreTools: options.getCoreTools?.() ?? DEFAULT_CODEMODE_CORE_TOOLS,
		inlineBudget: options.getInlineBudget?.() ?? DEFAULT_CODEMODE_INLINE_BUDGET,
		indexBudget: options.getIndexBudget?.() ?? DEFAULT_CODEMODE_INDEX_BUDGET,
		pending: options.getPendingNamespaces?.() ?? [],
		alwaysIndexed: true,
	});
	return { descriptions, mode };
}

/** The tools a script may find: callable and listed; in `on` mode without the direct ones, which are declared natively. */
function listedTools(loadout: ToolLoadout, mode: CodemodeMode): AgentTool[] {
	const visible = getCodemodeCallableTools(loadout.callable).filter((tool) => loadout.isListed(tool.name));
	return mode === "only" ? visible : visible.filter((tool) => loadout.getExposure(tool.name) !== "direct");
}

/**
 * What the extension knows of a session's committed description (decisions 3, 26 and 27). The text is the one
 * the first request carried, or the one the branch already recorded.
 */
interface FrozenSession {
	text: string;
	mode: CodemodeMode;
	/** Namespaces and tools the text names, plus the ones it left out. */
	known: Set<string>;
	connecting: Set<string>;
	/** Names of the omitted lines, when known exactly (a description committed in this process). */
	omittedNames: Set<string> | undefined;
	omittedCount: number;
	/** Names announced to the model, and names seen registered in this process. */
	announced: Set<string>;
	gone: Set<string>;
	seen: Set<string>;
	/** The tool count last reported for each name added in this process. */
	counts: Map<string, number>;
	/** Detection starts at the first request: before it, registering tools simply belong to the first text. */
	armed: boolean;
	/** `on` mode: the notes of declared tools, frozen with the text. */
	notes?: Map<string, string>;
}

function freezeSession(text: string, mode: CodemodeMode, options: CodemodeToolOptions): FrozenSession {
	const parsed = parseDescriptionNames(text);
	return {
		text,
		mode,
		known: new Set(parsed.names),
		connecting: parsed.connecting,
		omittedNames: undefined,
		omittedCount: parsed.omitted,
		announced: new Set(options.getAnnounced?.() ?? []),
		gone: new Set(),
		seen: new Set(),
		counts: new Map(),
		armed: false,
	};
}

/**
 * Compare the namespaces now with the committed text and what was announced (3.2), and report the difference. The
 * first call of a session that reuses a recorded text also decides which omitted lines the text hides.
 */
function detectNamespaceChange(
	state: FrozenSession,
	loadout: ToolLoadout,
	options: CodemodeToolOptions,
	pending: readonly PendingNamespace[],
): void {
	const entries = buildIndexEntries(listedTools(loadout, state.mode), (name) => loadout.getNamespace(name), pending);
	const current = new Map(entries.map((entry) => [entry.name, entry] as const));
	if (state.omittedNames === undefined) {
		// A recorded text does not name what it left out: take the first `N` registered names it does not show.
		state.omittedNames = new Set(
			entries
				.filter((entry) => !state.known.has(entry.name) && !state.announced.has(entry.name))
				.slice(0, state.omittedCount)
				.map((entry) => entry.name),
		);
	}
	const added: CodemodeIndexEntry[] = [];
	const updated: CodemodeIndexEntry[] = [];
	for (const entry of entries) {
		if (entry.connecting) continue;
		const inText = state.known.has(entry.name) || state.omittedNames.has(entry.name);
		const countedNow = state.connecting.has(entry.name) && !state.announced.has(entry.name);
		if ((!inText && !state.announced.has(entry.name)) || countedNow || state.gone.has(entry.name)) {
			added.push(entry);
		} else if (!entry.connecting && state.counts.has(entry.name) && state.counts.get(entry.name) !== entry.tools) {
			updated.push(entry);
		}
	}
	const removed: string[] = [];
	for (const name of [...state.known, ...state.announced]) {
		if (state.connecting.has(name) || state.gone.has(name) || current.has(name)) continue;
		// A name never seen in this process may only be a server that has not connected yet.
		if (state.seen.has(name)) removed.push(name);
	}
	for (const entry of [...added, ...updated]) state.counts.set(entry.name, entry.tools);
	for (const entry of added) {
		state.announced.add(entry.name);
		state.gone.delete(entry.name);
		state.connecting.delete(entry.name);
	}
	for (const name of removed) {
		state.gone.add(name);
		state.announced.delete(name);
	}
	for (const entry of entries) if (!entry.connecting) state.seen.add(entry.name);
	if (added.length > 0 || updated.length > 0 || removed.length > 0) {
		options.onNamespacesChanged?.({ added, updated, removed, unavailable: [], empty: [] });
	}
}

/**
 * The loadout of the `codemode` tool, with a description that does not change during a session.
 *
 * Before the first request (`loadout.beforeRequest`) the text is provisional and follows the registry. At the first
 * request it is committed. A session whose branch already declares a codemode text in the current format reuses
 * that text whatever the reason it started with. Later changes of the registry are reported through
 * `onNamespacesChanged`, never written into the text.
 */
function createLoadoutPreparer(
	options: CodemodeToolOptions,
	sessions: Map<string, FrozenSession>,
): (loadout: ToolLoadout) => ToolLoadoutChanges {
	watchPendingNamespaces(options, sessions);
	return (loadout) => {
		const sessionId = options.getSessionId?.();
		let state = sessionId === undefined ? undefined : sessions.get(sessionId);
		let recordedNotes: Computed | undefined;
		if (!state) {
			const recorded = loadout.recorded.get(CODEMODE_TOOL_NAME);
			if (recorded !== undefined && isIndexedDescription(recorded)) {
				state = freezeSession(recorded, parseDescriptionNames(recorded).mode, options);
				if (sessionId !== undefined) sessions.set(sessionId, state);
			} else {
				const computed = computeCodemodeLoadout(loadout, options);
				if (loadout.beforeRequest && sessionId !== undefined) {
					state = freezeSession(computed.descriptions[CODEMODE_TOOL_NAME], computed.mode, options);
					state.armed = true;
					state.omittedNames = new Set(
						buildIndexEntries(
							listedTools(loadout, computed.mode),
							(name) => loadout.getNamespace(name),
							options.getPendingNamespaces?.() ?? [],
						)
							.map((entry) => entry.name)
							.filter((name) => !state?.known.has(name)),
					);
					sessions.set(sessionId, state);
				}
				recordedNotes = computed;
				if (!state) return changesOf(loadout, computed, computed.mode);
			}
		}
		if (loadout.beforeRequest && !state.armed) state.armed = true;
		const mode = state.mode;
		// `on` mode notes are frozen with the text: the recorded ones, or the ones of the commit.
		const descriptions: Record<string, string> = { [CODEMODE_TOOL_NAME]: state.text };
		if (mode === "on") {
			// Only the tools the codemode loadout annotates keep a frozen note: the declared tools a script can call. The
			// description of any other declared tool (a model-only tool, one that stopped being callable) stays the core's.
			const callableNames = new Set(getCodemodeCallableTools(loadout.callable).map((tool) => tool.name));
			const live = recordedNotes ?? computeCodemodeLoadout(loadout, { ...options, getMode: () => "on" });
			for (const tool of loadout.declared) {
				if (!callableNames.has(tool.name)) continue;
				const note = state.notes?.get(tool.name) ?? loadout.recorded.get(tool.name) ?? live.descriptions[tool.name];
				if (note !== undefined) descriptions[tool.name] = note;
			}
			state.notes ??= new Map();
			for (const [name, note] of Object.entries(descriptions)) state.notes.set(name, note);
		}
		if (state.armed) detectNamespaceChange(state, loadout, options, options.getPendingNamespaces?.() ?? []);
		return changesOf(loadout, { descriptions, mode }, mode);
	};
}

function changesOf(loadout: ToolLoadout, computed: Computed, mode: CodemodeMode): ToolLoadoutChanges {
	const callable = getCodemodeCallableTools(loadout.callable);
	const declaredNames = new Set(loadout.declared.map((tool) => tool.name));
	return {
		descriptions: computed.descriptions,
		hiddenDeclarations:
			mode === "only"
				? callable
						.filter((tool) => loadout.getExposure(tool.name) === "direct" && declaredNames.has(tool.name))
						.map((tool) => tool.name)
				: [],
	};
}

/** Wait after the pending list lost a name before calling it unavailable: a server that connected registers its tools about then. */
const PENDING_GRACE_MS = 1000;

/**
 * A server that was `(connecting)` in a committed text can fail without registering anything, so no registry refresh
 * reports it. The host calls the check whenever the pending list changes; a name that is still `(connecting)` in the
 * text a moment after it left the list is announced as unavailable.
 */
function watchPendingNamespaces(options: CodemodeToolOptions, sessions: ReadonlyMap<string, FrozenSession>): void {
	const timers = new Set<ReturnType<typeof setTimeout>>();
	let cancelled = false;
	const check: PendingCheck = Object.assign(
		(pending: readonly PendingNamespace[]) => {
			if (cancelled) return;
			// Only the session this tool definition serves now: another session's state is not announced here.
			const sessionId = options.getSessionId?.();
			const state = sessionId === undefined ? undefined : sessions.get(sessionId);
			if (!state) return;
			const live = new Set(pending.map((namespace) => toCodemodeIdentifier(namespace.name)));
			const lost = [...state.connecting].filter((name) => !live.has(name));
			if (lost.length === 0) return;
			const timer = setTimeout(() => {
				timers.delete(timer);
				if (cancelled) return;
				const stillPending = new Set(
					(options.getPendingNamespaces?.() ?? []).map((namespace) => toCodemodeIdentifier(namespace.name)),
				);
				const ended = lost.filter((name) => state.connecting.has(name) && !stillPending.has(name));
				for (const name of ended) {
					state.connecting.delete(name);
					// Also for a server that connected without tools: if it later publishes some, they are announced as a new namespace.
					state.gone.add(name);
				}
				const empty = ended.filter((name) => options.isConnected?.(name) === true);
				const unavailable = ended.filter((name) => !empty.includes(name));
				if (ended.length > 0)
					options.onNamespacesChanged?.({ added: [], updated: [], removed: [], unavailable, empty });
			}, PENDING_GRACE_MS);
			timer.unref();
			timers.add(timer);
		},
		{
			cancel: () => {
				cancelled = true;
				for (const timer of timers) clearTimeout(timer);
				timers.clear();
			},
		},
	);
	options.watchPending?.(check);
}

/** Script globals that list or look up tools and namespaces, which the script may then call by any name. */
const DISCOVERY_GLOBALS = /\b(searchTools|describeNamespace|listNamespaces|describeTool|ALL_TOOLS)\b/;

/**
 * The tools a script may call (`ToolDefinition.reachesTools`): every tool when it uses a discovery
 * global, else the words of its source, so `tools.mcp__docs__search` and
 * `tools["mcp__docs__" + name]` both name the `mcp__docs` namespace.
 */
function getScriptReach(code: unknown): "all" | readonly string[] {
	if (typeof code !== "string") return [];
	return DISCOVERY_GLOBALS.test(code) ? "all" : (code.match(/\w+/g) ?? []);
}

export function createCodemodeToolDefinition(
	options: CodemodeToolOptions = {},
): ToolDefinition<typeof codemodeSchema, CodemodeToolDetails | undefined> {
	const sessions = new Map<string, FrozenSession>();
	// Scripts read the mode of the committed text (`getCommittedMode`), not the live setting.
	const runtimeOptions: CodemodeToolOptions = {
		...options,
		getCommittedMode: () => {
			const sessionId = options.getSessionId?.();
			return sessionId === undefined ? undefined : sessions.get(sessionId)?.mode;
		},
	};
	return {
		name: CODEMODE_TOOL_NAME,
		label: CODEMODE_TOOL_NAME,
		effect: "exec",
		// Replaced with the declarations of the callable tools when the tool is activated.
		description: createCodemodeDescription([], { models: options.models === true }),
		promptSnippet: codemodeToolSystemPromptContribution.snippet,
		promptGuidelines: [...codemodeToolSystemPromptContribution.guidelines],
		parameters: codemodeSchema,
		// Scripts must not start other scripts.
		exposure: "model-only",
		prepareLoadout: createLoadoutPreparer(runtimeOptions, sessions),
		reachesTools: (input) => getScriptReach(input.code),
		// Capable models write the script as raw text instead of a JSON-escaped string.
		constrainedSampling: { type: "grammar", variants: { openai_lark: CODEMODE_SOURCE_GRAMMAR } },
		// The sandbox (worker, QuickJS wasm) loads on the first call, not at startup.
		execute: async (toolCallId, params, signal, onUpdate, ctx) =>
			(await loadCodemodeExecutor()).executeCodemode(toolCallId, params, signal, onUpdate, ctx, runtimeOptions),
		...codemodeRenderers,
	};
}

/**
 * Create the codemode tool as an AgentTool. The description lists the given tools; the script can
 * call whatever tools the agent loop provides at execution time.
 */
export function createCodemodeTool(
	tools: readonly AgentTool<any>[] = [],
	options: CodemodeToolOptions = {},
): TypeBoxAgentTool<typeof codemodeSchema> {
	const definition = createCodemodeToolDefinition(options);
	const tool = wrapToolDefinition(definition);
	Object.assign(tool, {
		description: createCodemodeDescription(tools, { models: options.models === true }),
		promptSnippet: definition.promptSnippet,
		promptGuidelines: definition.promptGuidelines,
	});
	return tool;
}
