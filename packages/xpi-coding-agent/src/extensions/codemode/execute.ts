/**
 * Runs one codemode script in the sandbox. Split from tool.ts and loaded through
 * execute.lazy.ts so the sandbox runtime only loads when a script runs.
 */

import type { AgentTool, AgentToolCallOutcome, AgentToolResult } from "xpi-agent-core";
import type {
	AnyModel,
	ClassifierContext,
	ImageContent,
	ImagesContext,
	ImagesOptions,
	ModelType,
	ModelTypeMap,
	ModelUsage,
	TextContent,
	ToolResultSignal,
	Usage,
} from "xpi-ai";
import {
	CodemodeExit,
	type CodemodeOutputItem,
	type CodemodeResult,
	CodemodeSandbox,
	type CodemodeTool,
	loadQuickJSWasm,
	parseCodemodeSource,
	renderToolSample,
	toCodemodeIdentifier,
} from "xpi-codemode";
import { renderToolSignature } from "xpi-codemode/declarations";
import { type DiscoveryCatalog, discover, searchCatalog } from "xpi-codemode/discovery";
import { getCodemodeWorkerSpecifier, getQuickJSWasmPath } from "../../config.ts";
import type { ExtensionToolContext, ToolNamespace } from "../../core/extensions/types.ts";
import type { SessionEntry } from "../../core/session-manager.ts";
import { formatSize, sliceHead, sliceTail } from "../../core/tools/truncate.ts";
import { combineUsage, mergeModelUsage } from "../../core/usage-totals.ts";
import { writeOutputFile } from "../../utils/output-files.ts";
import { DEFAULT_TOOL_SEARCH_LIMIT } from "../tool-search/tool.ts";
import { codemodeAddons } from "./addons.ts";
import {
	beginCodemodeScript,
	type CodemodeEndReason,
	type CodemodeKept,
	type CodemodeKeptCall,
	type CodemodeKeptSettlement,
	type CodemodeScriptInfo,
	codemodeScripts,
} from "./scripts.ts";
import { selectTemplates } from "./template-select.ts";
import { skillNamespace } from "./template-session.ts";
import { type CodemodeTemplate, renderTemplateBlock, templateDottedName } from "./templates.ts";
import {
	buildIndexEntries,
	CODEMODE_DOCS_PATH,
	CODEMODE_STORE_ENTRY_TYPE,
	type CodemodeModelRuntime,
	type CodemodeNestedCall,
	type CodemodeStoreEntryData,
	type CodemodeToolDetails,
	type CodemodeToolInput,
	type CodemodeToolOptions,
	DEFAULT_CODEMODE_CORE_TOOLS,
	DEFAULT_CODEMODE_DESCRIBE_BUDGET,
	getCodemodeCallableTools,
	MY_TEMPLATES,
	renderIndexLine,
	renderToolListLine,
	toCodemodeDeclaration,
} from "./tool.ts";

const ARGS_PREVIEW_CHARS = 200;
const ERROR_PREVIEW_CHARS = 500;
/** `models.classify()` and `models.generateImages()` calls one script may have in flight; `Promise.all` over many items queues the rest. */
const MAX_CONCURRENT_MODEL_CALLS = 4;
/**
 * Heap limit for the QuickJS VM. The worker shares pi's process, so without a limit a runaway
 * script can grow to wasm32's 4 GiB and take the session down. Overruns throw
 * `InternalError: out of memory` inside the script.
 */
const CODEMODE_MEMORY_LIMIT_BYTES = 256 * 1024 * 1024;
// Shared across calls and sessions. Allow one replacement while a cancelled worker is still exiting.
const DEFAULT_MAX_CODEMODE_WORKERS = 2;

/** `XPI_CODEMODE_MAX_WORKERS` if it is a positive integer. Read per call so SDK hosts can set it at runtime. */
function maxCodemodeWorkers(): number {
	const value = Number(process.env.XPI_CODEMODE_MAX_WORKERS);
	return Number.isInteger(value) && value > 0 ? value : DEFAULT_MAX_CODEMODE_WORKERS;
}
/**
 * How long a script waits for a free worker before failing. Bounds the wait when every worker is
 * held by a script that waits on another script, for example an in-process subagent that uses codemode.
 */
const CODEMODE_WORKER_WAIT_MS = 60_000;
let activeCodemodeWorkers = 0;
/** Scripts waiting for a worker, in arrival order. */
const codemodeWorkerWaiters: (() => void)[] = [];

/**
 * Reserve one worker slot, waiting in arrival order while all are taken. Resolves with why it could
 * not reserve one: the signal aborted, or `timeoutMs` passed.
 */
function reserveCodemodeWorker(
	signal: AbortSignal | undefined,
	timeoutMs: number,
): Promise<"reserved" | "aborted" | "timeout"> {
	if (signal?.aborted) return Promise.resolve("aborted");
	return new Promise((resolve) => {
		const settle = (outcome: "reserved" | "aborted" | "timeout") => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			const index = codemodeWorkerWaiters.indexOf(grant);
			if (index >= 0) codemodeWorkerWaiters.splice(index, 1);
			resolve(outcome);
		};
		const grant = () => settle("reserved");
		const onAbort = () => settle("aborted");
		const timer = setTimeout(() => settle("timeout"), timeoutMs);
		codemodeWorkerWaiters.push(grant);
		signal?.addEventListener("abort", onAbort, { once: true });
		admitCodemodeWorkers();
	});
}

/** Give free slots to waiting scripts in arrival order. */
function admitCodemodeWorkers(): void {
	while (codemodeWorkerWaiters.length > 0 && activeCodemodeWorkers < maxCodemodeWorkers()) {
		activeCodemodeWorkers++;
		codemodeWorkerWaiters.shift()?.();
	}
}

function releaseCodemodeWorker(): void {
	activeCodemodeWorkers--;
	admitCodemodeWorkers();
}
const MODEL_TYPES: ReadonlySet<string> = new Set<ModelType>(["chat", "image", "classifier"]);

function truncateText(text: string, maxChars: number): string {
	return text.length > maxChars ? `${sliceHead(text, maxChars - 3)}...` : text;
}

function previewArgs(args: unknown): string {
	if (args === undefined) return "";
	try {
		return truncateText(JSON.stringify(args) ?? "", ARGS_PREVIEW_CHARS);
	} catch {
		return "";
	}
}

function textOf(result: AgentToolResult<unknown>): string {
	return (result.content ?? [])
		.filter((block): block is TextContent => block.type === "text")
		.map((block) => block.text)
		.join("\n");
}

/** The error text of an argument that does not match the tool's schema: the two prefixes of `validateToolArguments`. */
const ARGUMENT_ERROR = /^(Validation failed for tool|Invalid arguments for tool)/;

/**
 * A nested call whose arguments were rejected carries the tool's signature in its error, so the script can
 * correct them (decision 24: only here, never in the agent loop). A blocked call, another failure, and a call
 * that succeeded pass through unchanged.
 */
function withSignature(
	outcome: AgentToolCallOutcome,
	tool: AgentTool<any>,
	guidelines: readonly string[] | undefined,
): AgentToolCallOutcome {
	if (!outcome.isError || outcome.blocked || !ARGUMENT_ERROR.test(textOf(outcome.result))) return outcome;
	const signature = renderToolSignature(toCodemodeDeclaration(tool, guidelines));
	return {
		...outcome,
		result: {
			...outcome.result,
			content: [...outcome.result.content, { type: "text", text: `\nSignature: tools.${signature}` }],
		},
	};
}

function toModelType(value: unknown): ModelType {
	if (typeof value === "string" && MODEL_TYPES.has(value)) return value as ModelType;
	throw new Error(`Unknown model type ${JSON.stringify(value)}. Use "chat", "image", or "classifier".`);
}

function toProvider(value: unknown): string | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "string") throw new Error("provider must be a string");
	return value;
}

/** Catalog entry for scripts. `headers` is dropped because models.json headers can carry credentials. */
function toModelInfo(model: AnyModel): Record<string, unknown> {
	const info: Record<string, unknown> = { ...model };
	delete info.headers;
	return info;
}

/** `an image`, `a classifier`. */
function withArticle(word: string): string {
	return `${/^[aeiou]/.test(word) ? "an" : "a"} ${word}`;
}

/** A JSON value from a script, read field by field: values that are not objects have no fields. */
type ScriptValue = { readonly [key: string]: unknown } | null | undefined;

/** A script value in an error message: `undefined`, `a string`, `an array`, or its keys (`{ prompt }`). */
function describeValue(value: unknown): string {
	if (value === undefined || value === null) return String(value);
	if (Array.isArray(value)) return value.length === 0 ? "an empty array" : "an array";
	if (typeof value === "object") {
		const keys = Object.keys(value);
		if (keys.length === 0) return "{}";
		return `{ ${keys.slice(0, 6).join(", ")}${keys.length > 6 ? ", ..." : ""} }`;
	}
	return typeof value === "string" ? "a string" : `a ${typeof value}`;
}

const CLASSIFIER_CONTEXT_SHAPE =
	'{ state: { ... }, images?: [{ type: "image", data: <base64>, mimeType }], questions: { <id>: { type: "choice", instructions, criteria: { <label>: <meaning> } } | { type: "score", instructions, criteria: [<lowest level>, ..., <highest level>] } | { type: "bool", instructions, criteria: { true: <meaning>, false: <meaning> } } } }';

/** Check a script's classifier context, so mistakes fail with the expected shape instead of a provider error. */
function checkClassifierContext(context: unknown): ClassifierContext {
	const fail = (problem: string) =>
		new Error(
			`models.classify() ${problem}. Expected context: ${CLASSIFIER_CONTEXT_SHAPE}. See "Classify" in ${CODEMODE_DOCS_PATH}.`,
		);
	if (typeof context !== "object" || context === null || Array.isArray(context)) {
		throw fail(`expects a context object as its second argument, got ${describeValue(context)}`);
	}
	const { state, images, questions } = context as Record<string, unknown>;
	if (typeof state !== "object" || state === null || Array.isArray(state)) {
		throw fail(`context.state must be an object, got ${describeValue(state)}`);
	}
	if (images !== undefined) {
		if (!Array.isArray(images)) throw fail(`context.images must be an array, got ${describeValue(images)}`);
		images.forEach((image: ScriptValue, index) => {
			if (image?.type !== "image" || typeof image.data !== "string" || typeof image.mimeType !== "string") {
				throw fail(`context.images[${index}] must be an image block, got ${describeValue(image)}`);
			}
		});
	}
	if (
		typeof questions !== "object" ||
		questions === null ||
		Array.isArray(questions) ||
		Object.keys(questions).length === 0
	) {
		throw fail(`context.questions must map question IDs to questions, got ${describeValue(questions)}`);
	}
	const isStrings = (values: unknown[]) => values.length > 0 && values.every((value) => typeof value === "string");
	for (const [id, question] of Object.entries(questions)) {
		const at = `context.questions.${id}`;
		if (typeof question !== "object" || question === null || Array.isArray(question)) {
			throw fail(`${at} must be a question object, got ${describeValue(question)}`);
		}
		const { type, instructions, criteria } = question as Record<string, unknown>;
		if (typeof instructions !== "string") throw fail(`${at}.instructions must be a string`);
		if (type === "choice") {
			if (
				typeof criteria !== "object" ||
				criteria === null ||
				Array.isArray(criteria) ||
				!isStrings(Object.values(criteria))
			) {
				throw fail(`${at} is a "choice" question, so criteria must map each label to its meaning`);
			}
		} else if (type === "score") {
			if (!Array.isArray(criteria) || !isStrings(criteria)) {
				throw fail(`${at} is a "score" question, so criteria must list the levels as strings, lowest first`);
			}
		} else if (type === "bool") {
			const labels = criteria as ScriptValue;
			if (typeof labels?.true !== "string" || typeof labels.false !== "string") {
				throw fail(`${at} is a "bool" question, so criteria must be { true: string, false: string }`);
			}
		} else {
			throw fail(`${at}.type must be "choice", "score", or "bool", got ${JSON.stringify(type)}`);
		}
	}
	return context as unknown as ClassifierContext;
}

/** Check a script's image context, so mistakes such as `{ prompt }` fail with the expected shape. */
function checkImagesContext(context: unknown): ImagesContext {
	const fail = (problem: string) =>
		new Error(
			`models.generateImages() ${problem}. Expected context: { input: [{ type: "text", text: <prompt> }, ...optional { type: "image", data: <base64>, mimeType } references] }. See "Generate images" in ${CODEMODE_DOCS_PATH}.`,
		);
	if (typeof context !== "object" || context === null || Array.isArray(context)) {
		throw fail(`expects a context object as its second argument, got ${describeValue(context)}`);
	}
	const { input } = context as Record<string, unknown>;
	if (!Array.isArray(input) || input.length === 0) {
		throw fail(`context.input must be a non-empty array of blocks, got ${describeValue(input)}`);
	}
	input.forEach((block: ScriptValue, index) => {
		if (block?.type === "text" && typeof block.text === "string") return;
		if (block?.type === "image" && typeof block.data === "string" && typeof block.mimeType === "string") return;
		throw fail(`context.input[${index}] must be a text or image block, got ${describeValue(block)}`);
	});
	return context as unknown as ImagesContext;
}

type CodemodeImagesOptions = Pick<ImagesOptions, "aspectRatio" | "size">;

const IMAGES_OPTION_KEYS = new Set(["aspectRatio", "size"]);

/** Validate optional generation options from a script; unknown keys throw, so typos and request fields such as `apiKey` never pass silently. */
function checkImagesOptions(options: unknown): CodemodeImagesOptions | undefined {
	if (options === undefined || options === null) return undefined;
	const fail = (problem: string) =>
		new Error(
			`models.generateImages() ${problem}. Expected options: { aspectRatio?, size? }. See "Generate images" in ${CODEMODE_DOCS_PATH}.`,
		);
	if (typeof options !== "object" || Array.isArray(options)) {
		throw fail(`expects an options object as its third argument, got ${describeValue(options)}`);
	}
	const record = options as Record<string, unknown>;
	const unknownKey = Object.keys(record).find((key) => !IMAGES_OPTION_KEYS.has(key));
	if (unknownKey !== undefined) throw fail(`does not accept options.${unknownKey}`);
	const checked: CodemodeImagesOptions = {};
	if (record.aspectRatio !== undefined) {
		if (typeof record.aspectRatio !== "string" || record.aspectRatio.trim().length === 0) {
			throw fail(`options.aspectRatio must be a non-empty string, got ${describeValue(record.aspectRatio)}`);
		}
		checked.aspectRatio = record.aspectRatio.trim();
	}
	if (record.size !== undefined) {
		if (typeof record.size !== "string" || record.size.trim().length === 0) {
			throw fail(`options.size must be a non-empty string, got ${describeValue(record.size)}`);
		}
		checked.size = record.size.trim();
	}
	return Object.keys(checked).length > 0 ? checked : undefined;
}

/** The fields of `ClassifierResult` and `AssistantImages` that a nested call row reports. */
interface ModelCallResult {
	stopReason: "stop" | "error" | "aborted";
	errorMessage?: string;
	usage?: Usage;
}

/** Runs at most `limit` calls at once, in call order. */
function createLimiter(limit: number): <T>(run: () => Promise<T>) => Promise<T> {
	let active = 0;
	const waiting: (() => void)[] = [];
	return async (run) => {
		if (active >= limit) await new Promise<void>((resolve) => waiting.push(resolve));
		active++;
		try {
			return await run();
		} finally {
			active--;
			waiting.shift()?.();
		}
	};
}

function isStoreEntryData(data: unknown): data is CodemodeStoreEntryData {
	if (typeof data !== "object" || data === null) return false;
	const { set, delete: deleted } = data as Partial<CodemodeStoreEntryData>;
	return (
		typeof set === "object" &&
		set !== null &&
		Array.isArray(deleted) &&
		deleted.every((key: unknown) => typeof key === "string")
	);
}

/** Values of `load()`: the `codemode-store` entries on the branch, applied from the root. */
export function readCodemodeStore(branch: readonly SessionEntry[]): Record<string, unknown> {
	const store = new Map<string, unknown>();
	for (const entry of branch) {
		if (entry.type !== "custom" || entry.customType !== CODEMODE_STORE_ENTRY_TYPE || !isStoreEntryData(entry.data)) {
			continue;
		}
		for (const key of entry.data.delete) store.delete(key);
		for (const [key, value] of Object.entries(entry.data.set)) store.set(key, value);
	}
	return Object.fromEntries(store);
}

/** Default token budget for script output. */
const DEFAULT_MAX_OUTPUT_TOKENS = 10_000;
/** Characters per token when estimating. */
const CHARS_PER_TOKEN = 4;

/** Like the script's `text()`: strings as is, other values as compact JSON. */
function valueText(value: unknown): string {
	if (typeof value === "string") return value;
	return JSON.stringify(value) ?? String(value);
}

/**
 * Lay out the script's output so the model can tell items apart: providers join adjacent text
 * blocks with a newline or with nothing. With more than one text item (`text()` or the returned
 * value), each starts with a `==> text N/M <==` line. `console.*` lines follow all other output in
 * one `<console_output>` block.
 */
function formatOutput(output: readonly CodemodeOutputItem[]): (TextContent | ImageContent)[] {
	const total = output.filter((item) => item.type === "text" && !item.console).length;
	const items: (TextContent | ImageContent)[] = [];
	const consoleLines: string[] = [];
	let index = 0;
	for (const item of output) {
		if (item.type === "image") {
			items.push(item);
		} else if (item.console) {
			consoleLines.push(item.text);
		} else {
			index++;
			items.push({ type: "text", text: total > 1 ? `==> text ${index}/${total} <==\n${item.text}` : item.text });
		}
	}
	if (consoleLines.length > 0) {
		items.push({ type: "text", text: `<console_output>\n${consoleLines.join("\n")}\n</console_output>` });
	}
	return items;
}

/**
 * Join adjacent text items into one, each part starting on its own line. The separator check looks
 * at the last non-empty part, not the joined text: reading the end of a growing concatenation makes
 * V8 copy it on every item, which is quadratic (#10678).
 */
function joinAdjacentText(items: (TextContent | ImageContent)[]): (TextContent | ImageContent)[] {
	const joined: (TextContent | ImageContent)[] = [];
	let parts: string[] = [];
	let lastPart = "";
	const flush = () => {
		if (parts.length > 0) joined.push({ type: "text", text: parts.join("") });
		parts = [];
		lastPart = "";
	};
	for (const item of items) {
		if (item.type !== "text") {
			flush();
			joined.push(item);
			continue;
		}
		if (lastPart !== "" && !lastPart.endsWith("\n")) {
			parts.push("\n");
			lastPart = "\n";
		}
		parts.push(item.text);
		if (item.text !== "") lastPart = item.text;
	}
	flush();
	return joined;
}

function formatCallSummary(calls: readonly CodemodeNestedCall[]): string {
	if (calls.length === 0) return "No tool calls were made.";
	const released = calls.some((call) => call.status === "released")
		? ". Calls marked released keep running after the script."
		: "";
	return `Tool calls made before the failure (they are not undone): ${calls.map((call) => `${call.name} (${call.status})`).join(", ")}${released}`;
}

function formatError(result: Extract<CodemodeResult, { ok: false }>, calls: readonly CodemodeNestedCall[]): string {
	const { error } = result;
	const head =
		error.kind === "script"
			? (error.stack ?? `${error.name ?? "Error"}: ${error.message}`)
			: error.kind === "timeout"
				? `Script timed out: ${error.message}`
				: error.kind === "aborted"
					? `Script aborted: ${error.message}`
					: `Script sandbox failed: ${error.message}`;
	const guidance = error.kind === "script" ? sandboxGuidance(error.name, error.message) : "";
	return `${head}${guidance}\n\n${formatCallSummary(calls)}`;
}

/** What a `ReferenceError` for one of these names means: Node habits in a sandbox that has none of them. */
const NODE_ONLY_NAMES = new Set([
	"require",
	"import",
	"module",
	"exports",
	"process",
	"fs",
	"path",
	"Buffer",
	"fetch",
	"setTimeout",
	"setInterval",
	"setImmediate",
	"__dirname",
	"__filename",
]);

/** One line after an error that comes from writing Node in the sandbox, else empty. */
function sandboxGuidance(name: string | undefined, message: string): string {
	if (name !== "ReferenceError") return "";
	const identifier = /^'?(\w+)'? is not defined/.exec(message)?.[1];
	if (identifier === undefined || !NODE_ONLY_NAMES.has(identifier)) return "";
	return "\nThis sandbox has no Node, file system, network or timers. For files and commands use tools.read, tools.write, tools.bash.";
}

/** Write the full text output to a temp file, like bash does for truncated output. */
async function spillOutput(text: string): Promise<{ path: string } | { error: string }> {
	try {
		return { path: await writeOutputFile("pi-codemode", ".txt", text) };
	} catch (error) {
		return { error: error instanceof Error ? error.message : String(error) };
	}
}

/** File extensions of the image types `image()` accepts. Must list every type the sandbox's `image()` detects. */
const IMAGE_EXTENSIONS: Record<string, string> = {
	"image/png": ".png",
	"image/jpeg": ".jpg",
	"image/gif": ".gif",
	"image/webp": ".webp",
};

/**
 * Save each image to a temp file and put a text item with its path before it. The model sees the
 * image but has no other way to reach its bytes: scripts cannot write files, and `write` only takes
 * text. Images shown more than once are saved once.
 */
async function saveImages(items: (TextContent | ImageContent)[]): Promise<(TextContent | ImageContent)[]> {
	const labels = new Map<string, Promise<string>>();
	const label = async ({ data, mimeType }: ImageContent): Promise<string> => {
		const bytes = Buffer.from(data, "base64");
		const kind = `${mimeType}, ${formatSize(bytes.length)}`;
		const extension = IMAGE_EXTENSIONS[mimeType];
		if (!extension) throw new Error(`No file extension for image type ${mimeType}`);
		// A failed write (disk full, unwritable temp dir) must not discard the result of a script whose
		// tool calls already ran, so it becomes part of the label.
		try {
			const path = await writeOutputFile("pi-codemode", extension, bytes);
			return `[Image saved to ${path} (${kind})]`;
		} catch (error) {
			return `[Image (${kind}) could not be saved: ${error instanceof Error ? error.message : String(error)}]`;
		}
	};
	const result = await Promise.all(
		items.map(async (item): Promise<(TextContent | ImageContent)[]> => {
			if (item.type !== "image") return [item];
			let pending = labels.get(item.data);
			if (!pending) {
				pending = label(item);
				labels.set(item.data, pending);
			}
			return [{ type: "text", text: await pending }, item];
		}),
	);
	return result.flat();
}

/**
 * Apply the token budget: when the combined text exceeds it, the text items become one
 * item that keeps the start and end of the text, and images follow it. The full text is written to
 * a temp file.
 */
async function truncateOutput(
	items: (TextContent | ImageContent)[],
	maxTokens: number,
): Promise<{ items: (TextContent | ImageContent)[]; fullOutputPath?: string }> {
	const texts = items.filter((item): item is TextContent => item.type === "text").map((item) => item.text);
	const combined = texts.join("\n");
	const budget = maxTokens * CHARS_PER_TOKEN;
	if (texts.length === 0 || combined.length <= budget) return { items };
	const headChars = Math.floor(budget / 2);
	const tailChars = budget - headChars;
	const removed = combined.length - headChars - tailChars;
	const head = sliceHead(combined, headChars);
	const tail = sliceTail(combined, tailChars);
	let text = `Warning: truncated output (original token count: ${Math.ceil(combined.length / CHARS_PER_TOKEN)})\nTotal output lines: ${combined.split("\n").length}\n\n${head}…${Math.ceil(removed / CHARS_PER_TOKEN)} tokens truncated…${tail}`;
	const spilled = await spillOutput(combined);
	text +=
		"path" in spilled
			? `\n\n[Full output: ${spilled.path} (read with offset/limit)]`
			: `\n\n[Could not save the full output: ${spilled.error}]`;
	return {
		items: [{ type: "text", text }, ...items.filter((item) => item.type === "image")],
		...("path" in spilled ? { fullOutputPath: spilled.path } : {}),
	};
}

/**
 * The value a script receives for a nested call: a tool that declares
 * `outputSchema` resolves to its `structuredContent`, also for error results that carry one (such
 * as MCP results with `isError`); any other tool resolves to its text content. Other failures
 * reject with the tool's error text.
 */
function toScriptValue(tool: AgentTool<any>, outcome: AgentToolCallOutcome): unknown {
	const { result } = outcome;
	if (tool.outputSchema && result.structuredContent !== undefined) return result.structuredContent;
	const text = textOf(result);
	if (outcome.isError) throw new Error(text || `Tool "${tool.name}" failed`);
	return text;
}

/** How the script's code ended, for a kept script. */
function endReason(result: CodemodeResult): CodemodeEndReason {
	if (result.ok) return "returned";
	return result.error.kind === "timeout" ? "timed out" : result.error.kind === "sandbox" ? "sandbox failed" : "threw";
}

/**
 * Run one script. Without a session context (a plain Agent or a direct call) scripts cannot call
 * tools, `store()` starts empty, and writes are dropped. `kept` receives the calls the add-ons let outlive the script
 * (`outlives`), when there are any.
 */
async function runCodemode(
	toolCallId: string,
	input: CodemodeToolInput,
	signal: AbortSignal | undefined,
	onUpdate: ((result: AgentToolResult<CodemodeToolDetails>) => void) | undefined,
	ctx: ExtensionToolContext | undefined,
	options: CodemodeToolOptions = {},
	kept?: { value?: Omit<CodemodeKept, "onRelease"> },
): Promise<AgentToolResult<CodemodeToolDetails>> {
	const startedAt = performance.now();
	const { code: source, options: sourceOptions } = parseCodemodeSource(input.code);
	const calls: CodemodeNestedCall[] = [];
	// Usage of the script's `models.*` calls. Nested tool calls report theirs through the session.
	let modelUsage: Usage | undefined;
	let modelUsageByModel: ModelUsage[] | undefined;
	// Images returned by `models.generateImages()`, to notice a script that never shows them.
	let generatedImages = 0;
	const addGeneratedImages = (count: number) => {
		generatedImages += count;
	};
	const addModelUsage = (usage: Usage, provider: string, model: string) => {
		modelUsage = modelUsage ? combineUsage(modelUsage, usage) : usage;
		modelUsageByModel = mergeModelUsage(modelUsageByModel, [{ provider, model, usage }]);
	};

	// The templates compiled for this script: decided from its words before it runs.
	const selection = selectTemplates(source, options.getTemplates?.() ?? []);
	const templateNames = selection.compiled.map(templateDottedName);
	const snapshot = (): CodemodeToolDetails => ({
		calls: calls.map((call) => ({ ...call })),
		...(templateNames.length > 0 ? { templates: templateNames } : {}),
	});
	// Once the script has ended its result is final: calls it left running change nothing in it.
	let over = false;
	const publish = () => {
		if (!over) onUpdate?.({ content: [], details: snapshot() });
	};
	// Per nested call: its arguments and when it settles, for the calls the script leaves running.
	const settlements = new Map<CodemodeNestedCall, { args: unknown; settled: Promise<CodemodeKeptSettlement> }>();
	// Show the script as running before its first nested call, so the row's timer starts.
	publish();

	const callable = ctx ? getCodemodeCallableTools(ctx.tools) : [];
	// Unlisted tools are callable by name but never found: not by searchTools(), describeTool() or ALL_TOOLS.
	const isListed = (tool: AgentTool<any>) => options.isListed?.(tool.name) !== false;
	const listedTools = callable.filter(isListed);
	// A nested call whose result says `terminate` ends the script, like exit(): see `terminated` below.
	const terminations: string[] = [];
	// The signal of that call, if it raised one: the codemode result takes it.
	let terminationSignal: ToolResultSignal | undefined;
	// ALL_TOOLS entries carry the declaration.
	const guidelines = options.getToolGuidelines?.();
	const samples = new Map(
		callable.map((tool) => [tool.name, renderToolSample(toCodemodeDeclaration(tool, guidelines?.get(tool.name)))]),
	);
	const namespaceOf = (name: string) => {
		const namespace = options.getToolNamespace?.(name)?.name;
		return namespace === undefined ? {} : { namespace };
	};
	const sandboxTools: CodemodeTool[] = callable.map((tool) => ({
		name: tool.name,
		description: samples.get(tool.name),
		...(isListed(tool) ? {} : { unlisted: true }),
		...namespaceOf(tool.name),
		signature: renderToolSignature(toCodemodeDeclaration(tool, guidelines?.get(tool.name))),
		execute: (args, { signal: callSignal }) => {
			const record: CodemodeNestedCall = {
				id: `${toolCallId}/?`,
				name: tool.name,
				args: previewArgs(args),
				status: "running",
			};
			calls.push(record);
			publish();
			const callStartedAt = performance.now();
			const work = (async () => {
				// Only tools from ctx.tools are callable, so ctx is set here.
				if (!ctx) throw new Error("Tool calls need a session");
				const outcome = withSignature(
					await ctx.executeTool(tool.name, args, { signal: callSignal }),
					tool,
					guidelines?.get(tool.name),
				);
				record.id = outcome.toolCall.id;
				// A released call keeps its status: the script's result said it runs on.
				if (record.status !== "released") {
					record.durationMs = performance.now() - callStartedAt;
					if (outcome.isError) {
						record.status = callSignal.aborted ? "cancelled" : "error";
						record.error = truncateText(
							textOf(outcome.result) || `Tool "${tool.name}" failed`,
							ERROR_PREVIEW_CHARS,
						);
					} else {
						record.status = "ok";
					}
				}
				publish();
				if (outcome.result.terminate === true && !outcome.isError && terminations.length === 0) {
					// The script ends here: its output so far stays, this call's text is the last of the result, and the
					// call's own promise never settles.
					terminations.push(textOf(outcome.result));
					terminationSignal = outcome.result.signal;
					return new CodemodeExit();
				}
				return toScriptValue(tool, outcome);
			})();
			settlements.set(record, {
				args,
				settled: work.then(
					() => ({ toolCallId: record.id }),
					(error: unknown) => ({
						toolCallId: record.id,
						error: error instanceof Error ? error.message : String(error),
					}),
				),
			});
			return work;
		},
	}));

	// Add-ons (addons.ts): their preludes go on the script's first line, so its line numbers stay the source's.
	const addons = codemodeAddons.for(callable.map((tool) => tool.name));
	// The calls an add-on lets outlive the script, as this session sees it.
	const sessionId = ctx?.sessionManager.getSessionId();
	const outlives =
		sessionId === undefined || !addons.some((addon) => addon.outlives)
			? undefined
			: (target: { kind: "tool" | "global"; name: string }) =>
					addons.some((addon) => addon.outlives?.(target, sessionId) === true);
	const toolsByName = new Map(sandboxTools.map((tool) => [tool.name, tool]));
	const addonScript = {
		toolCallId,
		callTool: (name: string, args: unknown, callSignal: AbortSignal) => {
			const tool = toolsByName.get(name);
			if (!tool) throw new Error(`Tool "${name}" is not available to this script`);
			return Promise.resolve(tool.execute(args, { signal: callSignal }));
		},
	};
	const addonGlobals = addons.flatMap((addon) => addon.globals?.(addonScript) ?? []);
	const code = addons.map((addon) => addon.prelude).join("") + source;

	// The wait for a worker counts toward the script's deadline.
	const deadline = sourceOptions.timeoutMs ?? Number.POSITIVE_INFINITY;
	const waitStartedAt = performance.now();
	const admission = await reserveCodemodeWorker(signal, Math.min(deadline, CODEMODE_WORKER_WAIT_MS));
	const waitedMs = performance.now() - waitStartedAt;
	if (admission !== "reserved") {
		const waited = ((performance.now() - startedAt) / 1000).toFixed(1);
		const reason = signal?.reason;
		const error =
			admission === "aborted"
				? `Script aborted: ${reason instanceof Error ? reason.message : "Execution aborted"}`
				: deadline <= CODEMODE_WORKER_WAIT_MS
					? `Script timed out: Execution timed out after ${deadline} ms while waiting for a free codemode worker`
					: `No codemode worker became free within ${CODEMODE_WORKER_WAIT_MS / 1000} seconds. All ${maxCodemodeWorkers()} workers, shared by every session in this process, are held by other scripts. Retry after they finish.`;
		return {
			content: [
				{ type: "text", text: `Script failed\nWall time ${waited} seconds\nOutput:\n` },
				{ type: "text", text: `Script error:\n${error}\n\nThe script did not start.` },
			],
			details: snapshot(),
			isError: true,
		};
	}
	// The reservation covers the one worker this script starts. A launch that resumes after the result
	// settled finds it released and starts no worker.
	let reserved = true;

	let sandbox: CodemodeSandbox | undefined;
	let result: CodemodeResult;
	try {
		sandbox = new CodemodeSandbox({
			tools: sandboxTools,
			globals: [
				...createDiscoveryGlobals(listedTools, samples, options),
				...addonGlobals,
				...(options.models && ctx
					? createModelGlobals(
							ctx.modelRegistry,
							toolCallId,
							ctx.sessionManager.getSessionId(),
							calls,
							publish,
							addModelUsage,
							addGeneratedImages,
						)
					: []),
			],
			timeoutMs: Math.max(1, Math.round(deadline - waitedMs)),
			memoryLimitBytes: CODEMODE_MEMORY_LIMIT_BYTES,
			...(outlives ? { outlives } : {}),
			wasm: loadQuickJSWasm(getQuickJSWasmPath()),
			workerUrl: getCodemodeWorkerSpecifier(),
			acquireWorker: () => {
				if (!reserved) throw new Error("The script already settled");
				// From here the sandbox releases the slot when the worker actually exits.
				reserved = false;
				return releaseCodemodeWorker;
			},
		});
		const store = ctx ? readCodemodeStore(ctx.sessionManager.getBranch()) : {};
		result = await sandbox.execute(code, {
			signal,
			store,
			...(selection.enabled ? { templates: selection.table } : {}),
		});
	} finally {
		await sandbox?.close();
		if (reserved) {
			reserved = false;
			releaseCodemodeWorker();
		}
	}
	// Calls still marked running were cut off by the script ending, a timeout, or an abort; those an add-on lets outlive
	// the script (on any end but an abort) were left running. A global they went through (`agent()`) was kept with them.
	over = true;
	const endedByCall = terminations.length > 0 && result.ok;
	const released: CodemodeKeptCall[] = [];
	const aborted = !result.ok && result.error.kind === "aborted";
	for (const call of calls) {
		if (call.status !== "running") continue;
		const settlement = settlements.get(call);
		if (!aborted && settlement && outlives?.({ kind: "tool", name: call.name })) {
			call.status = "released";
			released.push({ name: call.name, args: settlement.args, settled: settlement.settled });
		} else call.status = "cancelled";
	}
	if (kept && released.length > 0)
		kept.value = { reason: endedByCall ? "returned" : endReason(result), calls: released };

	const scriptOutput = [...result.output];
	if (result.ok) {
		const { set, delete: deleted } = result.storeWrites;
		if (Object.keys(set).length > 0 || deleted.length > 0) {
			options.appendEntry?.(CODEMODE_STORE_ENTRY_TYPE, { set, delete: deleted });
		}
		// pi extension: a returned value is appended like text().
		if (result.value !== undefined) scriptOutput.push({ type: "text", text: valueText(result.value) });
	}
	const items = formatOutput(scriptOutput);
	if (!result.ok && !endedByCall) items.push({ type: "text", text: `Script error:\n${formatError(result, calls)}` });
	if (generatedImages > 0 && !items.some((item) => item.type === "image")) {
		items.push({
			type: "text",
			text: `Note: models.generateImages() returned ${generatedImages} image${generatedImages === 1 ? "" : "s"} that the script did not show. Show each image block of result.output with image(block).`,
		});
	}

	const truncated = await truncateOutput(
		joinAdjacentText(items),
		sourceOptions.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
	);
	// After truncation, which joins the text items and moves images after them, so each path stays
	// next to its image and is never cut.
	const saved = await saveImages(truncated.items);
	// The terminating call's text comes last and is never truncated: a caller reads its last line.
	const output = joinAdjacentText(
		terminations[0] ? [...saved, { type: "text", text: terminations[0] } as TextContent] : saved,
	);
	const succeeded = result.ok || endedByCall;
	const wallTime = ((performance.now() - startedAt) / 1000).toFixed(1);
	const header = `${succeeded ? "Script completed" : "Script failed"}\nWall time ${wallTime} seconds\nOutput:\n`;
	const details = snapshot();
	if (truncated.fullOutputPath) details.fullOutputPath = truncated.fullOutputPath;
	return {
		content: [{ type: "text", text: header }, ...output],
		details,
		...(modelUsage ? { usage: modelUsage } : {}),
		...(modelUsageByModel ? { usageByModel: modelUsageByModel } : {}),
		...(succeeded ? {} : { isError: true }),
		...(endedByCall ? { terminate: true } : {}),
		...(endedByCall && terminationSignal ? { signal: terminationSignal } : {}),
	};
}

/** What the model reads when its `run_in_background` call returns at once. */
function backgroundText(script: CodemodeScriptInfo): string {
	const what = script.description ? ` (${script.description})` : "";
	return `Script ${script.id}${what} started in the background and keeps running. Its result arrives as a message when it ends. Do not wait or poll; end your turn or do other work.`;
}

/**
 * Run one script. The script is registered with `codemodeScripts`: a caller may move it to the background, which
 * returns this call early (`details.background`) while the script keeps running, detached from `signal` (the turn's
 * abort). Nothing calling `background()` leaves the call as it always was.
 */
export async function executeCodemode(
	toolCallId: string,
	input: CodemodeToolInput,
	signal: AbortSignal | undefined,
	onUpdate: ((result: AgentToolResult<CodemodeToolDetails>) => void) | undefined,
	ctx: ExtensionToolContext | undefined,
	options: CodemodeToolOptions = {},
): Promise<AgentToolResult<CodemodeToolDetails>> {
	// Without a session there is nobody to move or stop the script.
	if (!ctx) return runCodemode(toolCallId, input, signal, onUpdate, undefined, options);
	const sessionId = ctx.sessionManager.getSessionId();
	const description = input.description?.trim();
	const script = beginCodemodeScript(toolCallId, sessionId, signal, {
		...(description ? { description } : {}),
		code: input.code,
	});
	let latest: CodemodeToolDetails = { calls: [] };
	const kept: { value?: Omit<CodemodeKept, "onRelease"> } = {};
	const run = runCodemode(
		toolCallId,
		input,
		script.signal,
		(update) => {
			latest = update.details ?? latest;
			if (script.isForeground()) onUpdate?.(update);
		},
		ctx,
		options,
		kept,
	);
	// A script that ends with calls still running is kept until the add-on that let them run on releases it. Usage those
	// calls report after the script's end is counted once, when the nested-call scope is released then.
	const keep = (): boolean =>
		kept.value !== undefined &&
		codemodeScripts.keep(script.info.id, { ...kept.value, onRelease: () => ctx.releaseNestedCalls?.() });
	// Once the script's code is over it can no longer be moved: its result goes to this call, with no end message.
	const finished = run.then(
		() => {
			script.settle();
			return "done" as const;
		},
		() => {
			script.settle();
			return "done" as const;
		},
	);
	// `run_in_background` moves the script at once. It is ignored (the call waits) when nothing can take scripts to the
	// background: subagent extension off, subagent.backgroundScripts: false, print mode.
	if (input.run_in_background === true && codemodeScripts.canBackground(sessionId)) {
		codemodeScripts.background(script.info.id, backgroundText(script.info));
	}
	const first = await Promise.race([finished, script.moved]);
	if (first === "done") {
		try {
			const result = await run;
			if (kept.value) {
				// Detached before this call returns, so the calls left running keep the scope.
				ctx.detachNestedCalls?.();
				if (!keep()) ctx.releaseNestedCalls?.();
			}
			script.end({ result });
			return result;
		} catch (error) {
			// Formatting the result failed after the sandbox had left calls running: they are kept all the same.
			if (kept.value) {
				ctx.detachNestedCalls?.();
				if (!keep()) ctx.releaseNestedCalls?.();
			}
			script.end({ error: error as Error });
			throw error;
		}
	}
	// Keep the nested-call scope alive: ids continue and later calls are recorded, until the script really ends.
	ctx.detachNestedCalls?.();
	run.then(
		(result) => {
			if (!keep()) ctx.releaseNestedCalls?.();
			script.end({ result });
		},
		(error) => {
			if (!keep()) ctx.releaseNestedCalls?.();
			script.end({ error: error as Error });
		},
	);
	return {
		content: [{ type: "text", text: first }],
		details: {
			...latest,
			calls: latest.calls.map((call) => ({ ...call })),
			background: true,
			scriptId: script.info.id,
		},
	};
}

/** Declarations `loadSkill()` returns for one skill. */
const MAX_SKILL_TOOLS = 20;

/** Names an unknown-name answer lists. */
const MAX_UNKNOWN_NAMES = 20;

const comparableName = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, "");

/** Edit distance of two strings, giving up above `limit` (then `limit + 1`). */
function editDistance(a: string, b: string, limit: number): number {
	if (Math.abs(a.length - b.length) > limit) return limit + 1;
	let row = Array.from({ length: b.length + 1 }, (_, index) => index);
	for (let i = 1; i <= a.length; i++) {
		const next = [i];
		for (let j = 1; j <= b.length; j++) {
			next.push(Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)));
		}
		row = next;
	}
	return row[b.length];
}

/** Names close to `query`: the ones containing it or contained in it, else the ones within two edits, nearest first. */
function closeNames(query: string, names: readonly string[]): string[] {
	const wanted = comparableName(query);
	if (wanted === "") return [];
	const contained = names.filter(
		(name) => comparableName(name).includes(wanted) || wanted.includes(comparableName(name)),
	);
	if (contained.length > 0) return contained;
	return names
		.map((name) => ({ name, distance: editDistance(wanted, comparableName(name), 2) }))
		.filter((candidate) => candidate.distance <= 2)
		.sort((a, b) => a.distance - b.distance)
		.map((candidate) => candidate.name);
}

/**
 * Whether `query` names the namespace: its name or one of its aliases, as written or as the same
 * script identifier (`dev-radius` and `dev_radius` are both `dev_radius`).
 */
function isNamespaceName(namespace: ToolNamespace, query: string): boolean {
	const queryId = toCodemodeIdentifier(query);
	return [namespace.name, ...(namespace.aliases ?? [])].some(
		(name) => name === query || toCodemodeIdentifier(name) === queryId,
	);
}

/**
 * `api()`, `searchTools()`, `describeTool()`, `describeNamespace()` and the rest: lookup and ranked search over the
 * script's nested tools and their namespaces. `api()` and the ranking come from xpi-codemode's shared discovery. The
 * catalog is built on the first call that needs it, so scripts that look nothing up do not pay for it.
 */
function createDiscoveryGlobals(
	tools: readonly AgentTool<any>[],
	samples: ReadonlyMap<string, string>,
	options: CodemodeToolOptions,
): CodemodeTool[] {
	let built: DiscoveryCatalog | undefined;
	const catalog = (): DiscoveryCatalog => {
		if (built) return built;
		const guidelines = options.getToolGuidelines?.();
		const namespaceList = new Map<string, ToolNamespace>();
		built = {
			tools: tools.map((tool) => {
				const namespace = options.getToolNamespace?.(tool.name);
				if (namespace && !namespaceList.has(namespace.name)) namespaceList.set(namespace.name, namespace);
				return { ...toCodemodeDeclaration(tool, guidelines?.get(tool.name)), namespace: namespace?.name };
			}),
			namespaces: [...namespaceList.values()],
		};
		return built;
	};
	const entry = (name: string) => ({ name: toCodemodeIdentifier(name), description: samples.get(name) ?? "" });
	const namespaceOf = (tool: AgentTool<any>) => options.getToolNamespace?.(tool.name);
	// Every entry a script may look up, in the order of the description. Tools declared in full in the description
	// are not repeated.
	const indexEntries = () => {
		const core = new Set(options.getCoreTools?.() ?? DEFAULT_CODEMODE_CORE_TOOLS);
		return buildIndexEntries(
			tools.filter((tool) => !core.has(tool.name)),
			(name) => options.getToolNamespace?.(name),
			options.getPendingNamespaces?.() ?? [],
			options.getTemplates?.() ?? [],
		);
	};
	const allTemplates = () => options.getTemplates?.() ?? [];
	/** The templates of a namespace, by the identifiers it goes by (its name and its aliases). */
	const templatesOf = (ids: readonly string[]) =>
		allTemplates().filter((template) => ids.includes(template.namespace ?? MY_TEMPLATES));
	/** One block per group, since the call path follows the directory name the templates were found under. */
	const renderTemplates = (members: readonly CodemodeTemplate[]): string =>
		[...new Set(members.map((template) => template.namespace))]
			.map((group) =>
				renderTemplateBlock(
					members.filter((template) => template.namespace === group),
					group === undefined ? "templates" : `templates.${group}`,
				),
			)
			.join("\n\n");
	const templateJson = (members: readonly CodemodeTemplate[]) =>
		members.map((template) => ({
			name: template.name,
			call: `templates.${templateDottedName(template)}`,
			summary: template.summary,
			signature: template.signature,
			params: template.params,
			source: template.origin,
			path: template.path,
		}));
	const templateOnlyLookup = (query: string) => {
		const id = toCodemodeIdentifier(query);
		const members = templatesOf([id]);
		if (members.length === 0) return undefined;
		const head = `Namespace ${id} (0 tools, ${members.length} template${members.length === 1 ? "" : "s"})`;
		return {
			text: `${head}\n\n${renderTemplates(members)}`,
			json: { name: id, tools: [], declarations: "", templates: templateJson(members) },
		};
	};
	const unknownNamespaceText = (query: string) => {
		const names = indexEntries().map((candidate) => candidate.name);
		const close = closeNames(query, names);
		const ordered = [...close, ...names.filter((name) => !close.includes(name))];
		const shown = ordered.slice(0, MAX_UNKNOWN_NAMES);
		const more = ordered.length > shown.length ? " ..." : "";
		return `No namespace or tool "${query}". Namespaces: ${shown.join(", ")}${more} (await listNamespaces() lists all).`;
	};
	const lookup = (query: string) => {
		let namespace: ToolNamespace | undefined;
		let members: AgentTool<any>[] = [];
		for (const tool of tools) {
			const toolNamespace = namespaceOf(tool);
			if (!toolNamespace || !isNamespaceName(toolNamespace, query)) continue;
			namespace ??= toolNamespace;
			members.push(tool);
		}
		// A bare tool name answers as a namespace of one tool.
		if (!namespace) {
			const tool = tools.find(
				(candidate) => candidate.name === query || toCodemodeIdentifier(candidate.name) === query,
			);
			if (!tool) return templateOnlyLookup(query);
			members = [tool];
		}
		const name = toCodemodeIdentifier(namespace ? namespace.name : members[0].name);
		// Templates attach by the namespace's name or one of its aliases; they are always listed, whatever the budget.
		const attached = templatesOf(
			namespace ? [name, ...(namespace.aliases ?? []).map(toCodemodeIdentifier)] : [name],
		).filter((template) => template.namespace !== undefined);
		const sentence =
			buildIndexEntries(members, (toolName) => options.getToolNamespace?.(toolName))[0]?.sentence ?? "";
		const counts = `${members.length} tool${members.length === 1 ? "" : "s"}${attached.length > 0 ? `, ${attached.length} template${attached.length === 1 ? "" : "s"}` : ""}`;
		const head = `Namespace ${name} (${counts})${sentence ? `: ${sentence}` : ""}`;
		const declarations = members.map((tool) => samples.get(tool.name) ?? "").join("\n\n");
		// Signatures all at once while they fit the budget; past it, one line per tool and a pointer to `describeTool`.
		const fits =
			Math.ceil(declarations.length / CHARS_PER_TOKEN) <=
			(options.getDescribeBudget?.() ?? DEFAULT_CODEMODE_DESCRIBE_BUDGET);
		const toolsPart = fits
			? `Tools (call as tools.<name>(args)):\n${declarations}`
			: `Tools (call as tools.<name>(args)). The signatures of all ${members.length} are too long to list here; each line shows the parameter names (\`?\` marks an optional one):\n${members.map(renderToolListLine).join("\n")}\nWhen a parameter is an object or you need the exact types, use \`await describeTool(["<name>", ...])\`.`;
		const text = [
			head,
			...(namespace?.instructions ? [`Instructions:\n${namespace.instructions}`] : []),
			toolsPart,
			...(attached.length > 0 ? [renderTemplates(attached)] : []),
		].join("\n\n");
		return {
			text,
			json: {
				name: namespace ? namespace.name : members[0].name,
				...(namespace?.description ? { description: namespace.description } : {}),
				...(namespace?.instructions ? { instructions: namespace.instructions } : {}),
				tools: members.map((tool) => toCodemodeIdentifier(tool.name)),
				declarations,
				...(attached.length > 0 ? { templates: templateJson(attached) } : {}),
			},
		};
	};
	return [
		{
			name: "searchTools",
			spread: true,
			execute: (args) => {
				const [query, searchOptions] = args as [unknown, { limit?: unknown; namespace?: unknown } | undefined];
				if (typeof query !== "string") throw new Error("searchTools() expects a query string");
				const limit = searchOptions?.limit ?? DEFAULT_TOOL_SEARCH_LIMIT;
				if (typeof limit !== "number" || !Number.isInteger(limit) || limit <= 0) {
					throw new Error("searchTools() limit must be a positive integer");
				}
				const namespace = searchOptions?.namespace;
				if (namespace !== undefined && namespace !== null && typeof namespace !== "string") {
					throw new Error("searchTools() namespace must be a string");
				}
				const within = namespace
					? catalog().namespaces.filter((candidate) => isNamespaceName(candidate, namespace))
					: undefined;
				return searchCatalog(catalog(), query, limit, within).map((tool) => entry(tool.name));
			},
		},
		{
			name: "api",
			spread: true,
			execute: (args) => discover(catalog(), "api", args as unknown[]),
		},
		{
			name: "describeTool",
			spread: true,
			execute: (args) => {
				const [name] = args as unknown[];
				const find = (query: string) =>
					tools.find((candidate) => candidate.name === query || toCodemodeIdentifier(candidate.name) === query);
				if (Array.isArray(name) && name.length > 0 && name.every((item) => typeof item === "string")) {
					// Several names: one text, the signatures of the ones that exist and a line for each that does not.
					return (name as string[])
						.map((query) => {
							const tool = find(query);
							return tool ? samples.get(tool.name) : `No tool "${query}".`;
						})
						.join("\n\n---\n\n");
				}
				if (typeof name !== "string") throw new Error("describeTool() expects a tool name, or an array of them");
				const tool = find(name);
				return tool ? samples.get(tool.name) : undefined;
			},
		},
		{
			name: "describeNamespace",
			spread: true,
			execute: (args) => {
				const [names, lookupOptions] = args as [unknown, { json?: unknown } | undefined];
				const queries = Array.isArray(names) ? names : [names];
				if (queries.length === 0 || queries.some((query) => typeof query !== "string")) {
					throw new Error("describeNamespace() expects a namespace or tool name, or an array of them");
				}
				const found = (queries as string[]).map((query) => ({ query, info: lookup(query) }));
				if (lookupOptions?.json === true) {
					const infos = found.flatMap(({ info }) => (info ? [info.json] : []));
					return Array.isArray(names) ? infos : infos[0];
				}
				return found.map(({ query, info }) => (info ? info.text : unknownNamespaceText(query))).join("\n\n---\n\n");
			},
		},
		{
			name: "listNamespaces",
			spread: true,
			execute: (args) => {
				const [listOptions] = args as [{ json?: unknown } | undefined];
				const entries = indexEntries();
				if (listOptions?.json === true) {
					return entries.map((entry) => ({
						name: entry.name,
						summary: entry.sentence,
						tools: entry.tools,
						templates: entry.templates,
					}));
				}
				return entries.map(renderIndexLine).join("\n");
			},
		},
		{
			name: "templateSource",
			spread: true,
			execute: (args) => {
				const [query] = args as [unknown];
				if (typeof query !== "string")
					throw new Error('templateSource() expects a template name such as "mcp__tickets.triage"');
				const templates = allTemplates();
				const found = templates.find(
					(template) =>
						templateDottedName(template) === query ||
						(template.namespace === undefined
							? template.rawName === query
							: `${template.namespace}.${template.rawName}` === query),
				);
				if (found) return found.source;
				const names = templates.map(templateDottedName);
				const close = closeNames(query, names);
				const shown = [...close, ...names.filter((name) => !close.includes(name))].slice(0, MAX_UNKNOWN_NAMES);
				return `No template "${query}".${shown.length > 0 ? ` Templates: ${shown.join(", ")}.` : " There are no templates."}`;
			},
		},
		{
			name: "loadSkill",
			spread: true,
			execute: (args) => {
				const [name, loadOptions] = args as [unknown, { json?: unknown } | undefined];
				if (typeof name !== "string") throw new Error("loadSkill() expects a skill name");
				const loader = options.getSkillLoader?.();
				const skill = loader?.load(name);
				if (!loader || !skill) {
					const names = loader?.names() ?? [];
					return `No skill "${name}". Skills: ${names.length > 0 ? names.join(", ") : "none"}.`;
				}
				if ("refused" in skill) return skill.refused;
				// The skill's own templates, and the ones the user keeps for each namespace it declares.
				const ids = [skillNamespace(skill.name), ...skill.namespaces.map(toCodemodeIdentifier)];
				const attached = ids.flatMap((id) => templatesOf([id]));
				const callable = skill.tools.filter((tool) => samples.has(tool));
				const missing = [...skill.missing, ...skill.tools.filter((tool) => !samples.has(tool))];
				const shown = callable.slice(0, MAX_SKILL_TOOLS);
				const more = callable.length - shown.length;
				if (loadOptions?.json === true) {
					return {
						name: skill.name,
						baseDir: skill.baseDir,
						body: skill.body,
						templates: templateJson(attached),
						tools: shown.map((tool) => ({
							name: toCodemodeIdentifier(tool),
							declaration: samples.get(tool) ?? "",
						})),
						missing,
					};
				}
				const parts = [
					`Skill ${skill.name} (${skill.baseDir})`,
					"Resolve relative paths against that directory.",
					skill.body,
					...(attached.length > 0 ? [renderTemplates(attached)] : []),
					...(shown.length > 0
						? [
								`Tools this skill uses:\n${shown.map((tool) => samples.get(tool) ?? "").join("\n\n")}${more > 0 ? `\n... and ${more} more: await describeNamespace("<namespace>")` : ""}`,
							]
						: []),
					...(missing.length > 0 ? [`Not available in this session: ${missing.join(", ")}.`] : []),
				];
				return parts.join("\n\n");
			},
		},
	];
}

/**
 * `models.*` for scripts: the model registry methods documented in docs/codemode.md.
 * Classifier and image calls appear as nested call rows so the renderer shows them, and their usage
 * goes to `addUsage`. Rows show only the model, never prompts or image data.
 */
function createModelGlobals(
	models: CodemodeModelRuntime,
	toolCallId: string,
	sessionId: string | undefined,
	calls: CodemodeNestedCall[],
	publish: () => void,
	addUsage: (usage: Usage, provider: string, model: string) => void,
	addGeneratedImages: (count: number) => void,
): CodemodeTool[] {
	const limit = createLimiter(MAX_CONCURRENT_MODEL_CALLS);
	let callCount = 0;

	/**
	 * Resolve the script's model by provider and id only, check the context, then run the call as a
	 * nested call row. A script-supplied baseUrl or headers must never receive the credentials.
	 */
	const runModelCall = async <TType extends "classifier" | "image", TContext, TResult extends ModelCallResult>(
		name: string,
		type: TType,
		[model, context]: unknown[],
		checkContext: (context: unknown) => TContext,
		run: (resolved: ModelTypeMap[TType], context: TContext) => Promise<TResult>,
	): Promise<TResult> => {
		const listHint = `List the ${type} models you can use with models.getAvailableOfType("${type}").`;
		const given = model as ScriptValue;
		if (typeof given?.provider !== "string" || typeof given.id !== "string") {
			// undefined arrives as null: spread arguments cross the sandbox as a JSON array.
			const undefinedHint =
				model === undefined || model === null
					? " models.getModelOfType() returns undefined for an unknown provider or id."
					: "";
			throw new Error(
				`${name}() expects ${withArticle(type)} model as its first argument, got ${describeValue(model)}.${undefinedHint} ${listHint}`,
			);
		}
		const provider = given.provider;
		const id = given.id;
		const ref = `${provider}/${id}`;
		const resolved = models.getModelOfType(type, provider, id);
		if (!resolved) {
			const actualType = [...MODEL_TYPES].find(
				(other) => other !== type && models.getModelOfType(other as ModelType, provider, id) !== undefined,
			);
			throw new Error(
				actualType
					? `"${ref}" is ${withArticle(actualType)} model, not ${withArticle(type)} model. ${listHint}`
					: `Unknown ${type} model "${ref}". ${listHint}`,
			);
		}
		const checked = checkContext(context);

		const record: CodemodeNestedCall = {
			id: `${toolCallId}/${name}/${++callCount}`,
			name,
			args: `${resolved.provider}/${resolved.id}`,
			status: "running",
		};
		calls.push(record);
		publish();
		const startedAt = performance.now();
		const result = await limit(() => run(resolved, checked));
		record.durationMs = performance.now() - startedAt;
		record.status = result.stopReason === "stop" ? "ok" : result.stopReason === "aborted" ? "cancelled" : "error";
		if (result.errorMessage) record.error = truncateText(result.errorMessage, ERROR_PREVIEW_CHARS);
		if (result.usage) {
			record.cost = result.usage.cost.total;
			addUsage(result.usage, resolved.provider, resolved.id);
		}
		publish();
		return result;
	};
	const implementations: Record<string, CodemodeTool["execute"]> = {
		"models.getModelsOfType": (args) => {
			const [type, provider] = args as unknown[];
			return models.getModelsOfType(toModelType(type), toProvider(provider)).map(toModelInfo);
		},
		"models.getAvailableOfType": async (args, { signal }) => {
			const [type, provider] = args as unknown[];
			const available = await models.getAvailableOfType(toModelType(type), toProvider(provider), { signal });
			return available.map(toModelInfo);
		},
		"models.getModelOfType": (args) => {
			const [type, provider, id] = args as unknown[];
			if (typeof provider !== "string" || typeof id !== "string") {
				throw new Error(
					`models.getModelOfType(type, provider, id) expects three strings, got (${(args as unknown[]).map(describeValue).join(", ")}). The provider and the id are separate arguments, for example models.getModelOfType("classifier", "typesafe", "jev-latest").`,
				);
			}
			const model = models.getModelOfType(toModelType(type), provider, id);
			return model === undefined ? undefined : toModelInfo(model);
		},
		"models.classify": (args, { signal }) =>
			runModelCall("models.classify", "classifier", args as unknown[], checkClassifierContext, (resolved, context) =>
				models.classify(resolved, context, { signal, ...(sessionId ? { sessionId } : {}) }),
			),
		"models.generateImages": (args, { signal }) => {
			const [, , rawOptions] = args as unknown[];
			return runModelCall(
				"models.generateImages",
				"image",
				args as unknown[],
				(context) => ({ context: checkImagesContext(context), options: checkImagesOptions(rawOptions) }),
				async (resolved, { context, options }) => {
					const result = await models.generateImages(resolved, context, {
						...options,
						signal,
						...(sessionId ? { sessionId } : {}),
					});
					addGeneratedImages(result.output.filter((block) => block.type === "image").length);
					return result;
				},
			);
		},
	};
	return Object.entries(implementations).map(([name, execute]) => ({ name, spread: true, execute }));
}
