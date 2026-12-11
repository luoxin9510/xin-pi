/**
 * Extension system types.
 *
 * Extensions are TypeScript modules that can:
 * - Subscribe to agent lifecycle events
 * - Register LLM-callable tools
 * - Register commands, keyboard shortcuts, and CLI flags
 * - Interact with the user via UI primitives
 */

import type { Static, TSchema } from "typebox";
import type {
	AgentMessage,
	AgentTool,
	AgentToolCallOutcome,
	AgentToolResult,
	AgentToolUpdateCallback,
	ThinkingLevel,
	ToolEffect,
	ToolExecutionMode,
} from "xpi-agent-core";
import type {
	AnyModel,
	Api,
	AssistantMessage,
	AssistantMessageEvent,
	AssistantMessageEventStream,
	ClassifierApi,
	ConstrainedSamplingConfig,
	ImageApi,
	ImageContent,
	JsonValue,
	Message,
	Model,
	ModelUsage,
	OAuthCredentials,
	OAuthLoginCallbacks,
	Provider,
	ProviderClassifier,
	ProviderHeaders,
	ProviderId,
	ProviderImages,
	RefreshModelsContext,
	SimpleStreamOptions,
	TextContent,
	ToolResultMessage,
	ToolResultSignal,
	TranscriptContext,
	Usage,
} from "xpi-ai";
import type {
	AutocompleteItem,
	AutocompleteProvider,
	Component,
	EditorComponent,
	EditorTheme,
	Keybinding,
	KeyId,
	OverlayHandle,
	OverlayOptions,
	ProgramStatus,
	TUI,
} from "xpi-tui";
import type { Theme } from "../../modes/interactive/theme/theme.ts";
import type { BashResult } from "../bash-executor.ts";
import type { CacheWarmingDecisionEvent, CacheWarmingDecisionEventResult } from "../cache-warmer.ts";
import type { CodemodeTemplateDirRegistry } from "../codemode-template-dirs.ts";
import type { CompactionPreparation, CompactionResult } from "../compaction/index.ts";
import type { EventBus } from "../event-bus.ts";
import type { ExecOptions, ExecResult } from "../exec.ts";
import type { ReadonlyFooterDataProvider } from "../footer-data-provider.ts";
import type { KeybindingsManager } from "../keybindings.ts";
import type { McpServerConfig, McpServerRegistry, RegisteredMcpServer } from "../mcp-servers.ts";
import type { CustomMessage } from "../messages.ts";
import type { ModelRegistry } from "../model-registry.ts";
import type { ScopedModel } from "../model-resolver.ts";
import type { SchemeRegistry } from "../schemes.ts";
import type {
	BranchSummaryEntry,
	CompactionEntry,
	ContextEditEntry,
	CustomEntry,
	ProjectedSessionEntry,
	ReadonlySessionManager,
	SessionEntry,
	SessionManager,
	UsageEntry,
} from "../session-manager.ts";
import type { Settings } from "../settings-manager.ts";
import type { CompleteOptions, CompleteResult } from "../side-call.ts";
import type { SlashCommandInfo } from "../slash-commands.ts";
import type { SourceInfo } from "../source-info.ts";
import type { BuildSystemPromptOptions, NormalizedBuildSystemPromptOptions } from "../system-prompt.ts";
import type { BashOperations } from "../tools/bash.ts";
import type { EditToolDetails } from "../tools/edit.ts";
import type {
	BashToolDetails,
	BashToolInput,
	EditToolInput,
	FindToolDetails,
	FindToolInput,
	GrepToolDetails,
	GrepToolInput,
	LsToolDetails,
	LsToolInput,
	PowerShellToolDetails,
	PowerShellToolInput,
	ReadToolDetails,
	ReadToolInput,
	WriteToolInput,
} from "../tools/index.ts";
import type { ModelRoute, ModelRouteReason, ModelRouteRequest, VirtualModelDefinition } from "../virtual-models.ts";

export type { ExecOptions, ExecResult } from "../exec.ts";
export type { BuildSystemPromptOptions, NormalizedBuildSystemPromptOptions } from "../system-prompt.ts";
export type { AgentToolResult, AgentToolUpdateCallback, ToolEffect, ToolExecutionMode };
export type { AppKeybinding, KeybindingsManager } from "../keybindings.ts";

// ============================================================================
// UI Context
// ============================================================================

/** Options for extension UI dialogs. */
export interface ExtensionUIDialogOptions {
	/** AbortSignal to programmatically dismiss the dialog. */
	signal?: AbortSignal;
	/** Timeout in milliseconds. Dialog auto-dismisses with live countdown display. */
	timeout?: number;
	/**
	 * What the dialog waits for, reported as blocked program status (OSC 7501) with the first line of the title.
	 * Defaults to `"permission"` for `confirm()` and `"question"` for `select()` and `input()`.
	 */
	blockedKind?: NonNullable<ProgramStatus["kind"]>;
}

/** Placement for extension widgets. */
export type WidgetPlacement = "aboveEditor" | "belowEditor";

/** Options for extension widgets. */
export interface ExtensionWidgetOptions {
	/** Where the widget is rendered. Defaults to "aboveEditor". */
	placement?: WidgetPlacement;
}

/** Raw terminal input listener for extensions. */
export type TerminalInputHandler = (data: string) => { consume?: boolean; data?: string } | undefined;

/** Working indicator configuration for the interactive streaming loader. */
export interface WorkingIndicatorOptions {
	/** Animation frames. Use an empty array to hide the indicator entirely. Custom frames are rendered verbatim. */
	frames?: string[];
	/** Frame interval in milliseconds for animated indicators. */
	intervalMs?: number;
}

/** Wrap the current autocomplete provider with additional behavior. */
export type AutocompleteProviderFactory = (current: AutocompleteProvider) => AutocompleteProvider;
export type EditorFactory = (tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager) => EditorComponent;

/**
 * Formats the host's configured keybindings for display.
 * Extensions should use these instead of importing `keyText`/`keyHint`: an import may resolve to another copy of
 * pi-coding-agent, which does not see the host's keybindings.
 */
export interface KeybindingHints {
	/** Configured keys for a keybinding id, for example `"ctrl+o"`. Empty when the id has no keys. */
	keyText(keybinding: Keybinding): string;

	/** Configured keys followed by a description, styled as a hint, for example `"ctrl+o to expand"`. */
	keyHint(keybinding: Keybinding, description: string): string;
}

/**
 * UI context for extensions to request interactive UI.
 * Each mode (interactive, RPC, print) provides its own implementation.
 */
export interface ExtensionUIContext {
	/** Show a selector and return the user's choice. */
	select(title: string, options: string[], opts?: ExtensionUIDialogOptions): Promise<string | undefined>;

	/** Show a confirmation dialog. */
	confirm(title: string, message: string, opts?: ExtensionUIDialogOptions): Promise<boolean>;

	/** Show a text input dialog. */
	input(title: string, placeholder?: string, opts?: ExtensionUIDialogOptions): Promise<string | undefined>;

	/** Show a notification to the user. */
	notify(message: string, type?: "info" | "warning" | "error"): void;

	/** Listen to raw terminal input (interactive mode only). Returns an unsubscribe function. */
	onTerminalInput(handler: TerminalInputHandler): () => void;

	/** Set status text in the footer/status bar. Pass undefined to clear. */
	setStatus(key: string, text: string | undefined): void;

	/** Set the working/loading message shown during streaming. Call with no argument to restore default. */
	setWorkingMessage(message?: string): void;

	/** Show or hide the built-in interactive working loader row during streaming. */
	setWorkingVisible(visible: boolean): void;

	/**
	 * Configure the interactive working indicator shown during streaming.
	 *
	 * - Omit the argument to restore the default animated spinner.
	 * - Use `frames: ["●"]` for a static indicator.
	 * - Use `frames: []` to hide the indicator entirely.
	 * - Custom frames are rendered as provided, so extensions must add their own colors.
	 */
	setWorkingIndicator(options?: WorkingIndicatorOptions): void;

	/** Set the label shown for hidden thinking blocks. Call with no argument to restore default. */
	setHiddenThinkingLabel(label?: string): void;

	/** Set a widget to display above or below the editor. Accepts string array or component factory. */
	setWidget(key: string, content: string[] | undefined, options?: ExtensionWidgetOptions): void;
	setWidget(
		key: string,
		content: ((tui: TUI, theme: Theme) => Component & { dispose?(): void }) | undefined,
		options?: ExtensionWidgetOptions,
	): void;

	/** Set a custom footer component, or undefined to restore the built-in footer.
	 *
	 * The factory receives a FooterDataProvider for data not otherwise accessible:
	 * git branch and extension statuses from setStatus(). Context usage is on
	 * ctx.getContextUsage(), token stats on ctx.sessionManager.getEntries(), model info on ctx.model.
	 */
	setFooter(
		factory:
			| ((tui: TUI, theme: Theme, footerData: ReadonlyFooterDataProvider) => Component & { dispose?(): void })
			| undefined,
	): void;

	/** Set a custom header component (shown at startup, above chat), or undefined to restore the built-in header. */
	setHeader(factory: ((tui: TUI, theme: Theme) => Component & { dispose?(): void }) | undefined): void;

	/** Set the terminal window/tab title. */
	setTitle(title: string): void;

	/** Show a custom component with keyboard focus. */
	custom<T>(
		factory: (
			tui: TUI,
			theme: Theme,
			keybindings: KeybindingsManager,
			done: (result: T) => void,
		) => (Component & { dispose?(): void }) | Promise<Component & { dispose?(): void }>,
		options?: {
			overlay?: boolean;
			/** Overlay positioning/sizing options. Can be static or a function for dynamic updates. */
			overlayOptions?: OverlayOptions | (() => OverlayOptions);
			/** Called with the overlay handle after the overlay is shown. Use to control visibility. */
			onHandle?: (handle: OverlayHandle) => void;
			/**
			 * Report pi as blocked on user input (OSC 7501 program status) while this component waits for input.
			 * Inline components report it while visible. Overlays report it until `done()` is called, also while
			 * hidden with `setHidden()`.
			 */
			blocked?: { kind: NonNullable<ProgramStatus["kind"]>; message: string };
		},
	): Promise<T>;

	/** Paste text into the editor, triggering paste handling (collapse for large content). */
	pasteToEditor(text: string): void;

	/** Set the text in the core input editor. */
	setEditorText(text: string): void;

	/** Get the current text from the core input editor. */
	getEditorText(): string;

	/** Show a multi-line editor for text editing. */
	editor(title: string, prefill?: string): Promise<string | undefined>;

	/** Stack additional autocomplete behavior on top of the built-in provider. */
	addAutocompleteProvider(factory: AutocompleteProviderFactory): void;

	/**
	 * Set a custom editor component via factory function.
	 * Pass undefined to restore the default editor.
	 *
	 * The factory receives:
	 * - `theme`: EditorTheme for styling borders and autocomplete
	 * - `keybindings`: KeybindingsManager for app-level keybindings
	 *
	 * For full app keybinding support (escape, ctrl+d, model switching, etc.),
	 * extend `CustomEditor` from `xpi-coding-agent` and call
	 * `super.handleInput(data)` for keys you don't handle.
	 *
	 * @example
	 * ```ts
	 * import { CustomEditor } from "xpi-coding-agent";
	 *
	 * class VimEditor extends CustomEditor {
	 *   private mode: "normal" | "insert" = "insert";
	 *
	 *   handleInput(data: string): void {
	 *     if (this.mode === "normal") {
	 *       // Handle vim normal mode keys...
	 *       if (data === "i") { this.mode = "insert"; return; }
	 *     }
	 *     super.handleInput(data);  // App keybindings + text editing
	 *   }
	 * }
	 *
	 * ctx.ui.setEditorComponent((tui, theme, keybindings) =>
	 *   new VimEditor(tui, theme, keybindings)
	 * );
	 * ```
	 */
	setEditorComponent(factory: EditorFactory | undefined): void;

	/** Get the currently configured custom editor factory, or undefined when using the default editor. */
	getEditorComponent(): EditorFactory | undefined;

	/** Get the current theme for styling. */
	readonly theme: Theme;

	/** Get all available themes with their names and file paths. */
	getAllThemes(): { name: string; path: string | undefined }[];

	/** Load a theme by name without switching to it. Returns undefined if not found. */
	getTheme(name: string): Theme | undefined;

	/** Set the current theme by name or Theme object. */
	setTheme(theme: string | Theme): { success: boolean; error?: string };

	/** Get current tool output expansion state. */
	getToolsExpanded(): boolean;

	/** Set tool output expansion state. */
	setToolsExpanded(expanded: boolean): void;
}

// ============================================================================
// Extension Context
// ============================================================================

export interface ContextUsage {
	/** Estimated context tokens, or null if unknown (e.g. right after compaction, before next LLM response). */
	tokens: number | null;
	contextWindow: number;
	/** Context usage as percentage of context window, or null if tokens is unknown. */
	percent: number | null;
}

export interface CompactOptions {
	customInstructions?: string;
	onComplete?: (result: CompactionResult) => void;
	onError?: (error: Error) => void;
}

/**
 * Context passed to extension event handlers.
 */
export type ExtensionMode = "tui" | "rpc" | "json" | "print";

export interface ExtensionContext {
	/** UI methods for user interaction */
	ui: ExtensionUIContext;
	/** Current run mode. Use "tui" to guard terminal-only UI such as custom components. */
	mode: ExtensionMode;
	/** Whether dialog-capable UI is available (true in TUI and RPC modes) */
	hasUI: boolean;
	/** Current working directory */
	cwd: string;
	/** Session manager (read-only) */
	sessionManager: ReadonlySessionManager;
	/** Model registry for API key resolution */
	modelRegistry: ModelRegistry;
	/** Current model (may be undefined) */
	model: Model<any> | undefined;
	/** Models scoped to this session (resolved from `--models` /
	 *  `enabledModels` settings against the available catalogue). Same set
	 *  the `/scoped-models` command shows. Empty when no scoping is
	 *  configured (all available models are usable). Read-only snapshot. */
	scopedModels: readonly ScopedModel[];
	/** Current thinking level, when provided by the session runtime. */
	thinkingLevel?: ThinkingLevel;
	/** Whether the agent is idle (not streaming) */
	isIdle(): boolean;
	/** Whether a `!` bash command the user typed is running (`isIdle()` ignores it; Esc aborts it). */
	isBashRunning(): boolean;
	/** Whether project-local trust is active for this context. */
	isProjectTrusted(): boolean;
	/** The current abort signal, or undefined when the agent is not streaming. */
	signal: AbortSignal | undefined;
	/** Abort the current agent operation */
	abort(): void;
	/** Whether there are queued messages waiting */
	hasPendingMessages(): boolean;
	/** Gracefully shutdown pi and exit. Available in all contexts. */
	shutdown(): void;
	/** Get current context usage for the active model. */
	getContextUsage(): ContextUsage | undefined;
	/** Trigger compaction without awaiting completion. */
	compact(options?: CompactOptions): void;
	/** Get the current effective system prompt. */
	getSystemPrompt(): string;
	/**
	 * Ask a model something outside the conversation, with the session's auth and providers. Works in commands and
	 * event handlers, with or without a run. Retries transient errors and rate limits, validates a JSON answer
	 * against `schema`, records the cost in the session as usage `ext:<purpose>`, and stops when the session is
	 * aborted. Throws {@link CompleteError}.
	 */
	complete<T = unknown>(options: CompleteOptions): Promise<CompleteResult<T>>;
	/**
	 * Run one tool call on the extension's own, outside any model tool call (a check between runs, say). It goes
	 * through the session's `tool_call` handlers (a blocker can refuse it) and `tool_result` handlers, against the
	 * tools `codemode` can call, and is not written to the transcript. Works with or without a run. Never rejects for
	 * tool failures: an unknown tool, a blocked call or a thrown error comes back as `isError: true`.
	 */
	runTool(name: string, args: unknown, options?: RunToolOptions): Promise<AgentToolCallOutcome>;
}

/** Options for {@link ExtensionContext.runTool}. */
export interface RunToolOptions {
	/** The call's id, as `tool_call` and `tool_result` handlers see it. Defaults to `ext:<n>`. */
	id?: string;
	signal?: AbortSignal;
}

/** Options for {@link ExtensionToolContext.executeTool}. */
export interface ExecuteToolOptions {
	/** Defaults to the calling tool's signal. */
	signal?: AbortSignal;
	/** Receives partial results of the nested tool, in addition to `tool_execution_update` events. */
	onUpdate?: AgentToolUpdateCallback;
}

/**
 * Context passed to tool `execute()` in a session: the extension context plus `executeTool()`
 * for running other tools through the same validation, hooks, and permission checks as
 * model-issued calls.
 *
 * A tool wrapped with `wrapToolDefinition()` without a context factory, such as a built-in tool
 * created with `createBashTool()` and run in a plain `Agent` or called directly, gets no context.
 */
export interface ExtensionToolContext extends ExtensionContext {
	/** Tools {@link executeTool} can call. */
	readonly tools: readonly AgentTool[];
	/**
	 * Run another tool. The call gets the id `<calling id>/<n>`, and the `tool_call`, `tool_result`,
	 * and `tool_execution_*` events carry `parentToolCallId`. It does not appear in the transcript;
	 * a bounded record of it is kept as `nestedCalls` on the calling tool's result message.
	 *
	 * Never rejects for tool failures: unknown tools, validation errors, blocked calls, and thrown
	 * errors come back as `isError: true`.
	 */
	executeTool(name: string, args: unknown, options?: ExecuteToolOptions): Promise<AgentToolCallOutcome>;
	/**
	 * Call before this tool call returns early while its work (and its `executeTool()` calls) goes on, as when a
	 * codemode script moves to the background. The nested-call ids keep counting and later calls and usage are
	 * kept, instead of being dropped when the result is recorded or the run ends.
	 */
	detachNestedCalls?(): void;
	/** End what `detachNestedCalls()` started, when the work really finishes. */
	releaseNestedCalls?(): void;
}

/**
 * Extended context for command handlers.
 * Includes session control methods only safe in user-initiated commands.
 */
export interface ExtensionCommandContext extends ExtensionContext {
	/** Get the current base system-prompt construction options. */
	getSystemPromptOptions(): BuildSystemPromptOptions;

	/**
	 * A tool context for work the command starts that calls tools, such as a codemode script run by a slash command:
	 * `executeTool()` runs calls through the session's tool pipeline with ids `<toolCallId>/<n>`. `toolCallId` names that
	 * work; it must not be the id of a model tool call. Calls made while no model turn exists run against an empty
	 * assistant message.
	 */
	createToolContext(toolCallId: string, signal?: AbortSignal): ExtensionToolContext;

	/** Wait for the agent to finish streaming */
	waitForIdle(): Promise<void>;

	/** Start a new session, optionally with initialization. */
	newSession(options?: {
		parentSession?: string;
		setup?: (sessionManager: SessionManager) => Promise<void>;
		withSession?: (ctx: ReplacedSessionContext) => Promise<void>;
	}): Promise<{ cancelled: boolean }>;

	/** Fork from a specific entry, creating a new session file. */
	fork(
		entryId: string,
		options?: { position?: "before" | "at"; withSession?: (ctx: ReplacedSessionContext) => Promise<void> },
	): Promise<{ cancelled: boolean }>;

	/** Navigate to a different point in the session tree. */
	navigateTree(
		targetId: string,
		options?: { summarize?: boolean; customInstructions?: string; replaceInstructions?: boolean; label?: string },
	): Promise<{ cancelled: boolean }>;

	/** Switch to a different session file. */
	switchSession(
		sessionPath: string,
		options?: { withSession?: (ctx: ReplacedSessionContext) => Promise<void> },
	): Promise<{ cancelled: boolean }>;

	/** Reload extensions, skills, prompts, themes, and context files. */
	reload(): Promise<void>;
}

/**
 * Fresh command-capable context bound to the replacement session after a session switch.
 *
 * This is passed to `withSession()` callbacks on `newSession()`, `fork()`, and `switchSession()`.
 */
export interface ReplacedSessionContext extends ExtensionCommandContext {
	sendMessage<T = unknown>(
		message: Pick<CustomMessage<T>, "customType" | "content" | "display" | "details">,
		options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
	): Promise<void>;

	sendUserMessage(
		content: string | (TextContent | ImageContent)[],
		options?: { deliverAs?: "steer" | "followUp"; expandPromptTemplates?: boolean },
	): Promise<void>;
}

// ============================================================================
// Tool Types
// ============================================================================

/** Rendering options for tool results */
export interface ToolRenderResultOptions {
	/** Whether the result view is expanded */
	expanded: boolean;
	/** Whether this is a partial/streaming result */
	isPartial: boolean;
}

/** Context passed to tool renderers. */
export interface ToolRenderContext<TState = any, TArgs = any> extends KeybindingHints {
	/** Current tool call arguments. Shared across call/result renders for the same tool call. */
	args: TArgs;
	/** Unique id for this tool execution. Stable across call/result renders for the same tool call. */
	toolCallId: string;
	/** Invalidate just this tool execution component for redraw. */
	invalidate: () => void;
	/** Previously returned component for this render slot, if any. */
	lastComponent: Component | undefined;
	/** Shared renderer state for this tool row. Initialized by tool-execution.ts. */
	state: TState;
	/** Working directory for this tool execution. */
	cwd: string;
	/** Whether the tool execution has started. */
	executionStarted: boolean;
	/** Whether the tool call arguments are complete. */
	argsComplete: boolean;
	/** Whether the tool result is partial/streaming. */
	isPartial: boolean;
	/** Whether the result view is expanded. */
	expanded: boolean;
	/** Whether inline images are currently shown in the TUI. */
	showImages: boolean;
	/** Whether the current result is an error. */
	isError: boolean;
	/**
	 * Milliseconds the tool's execution took, from the final result; `undefined` while it runs, when it did not run, or
	 * for results stored before durations were recorded.
	 */
	durationMs: number | undefined;
	/** Horizontal padding configured by the outputPad setting. Renderers with `renderShell: "self"` apply it themselves. */
	outputPad: number;
}

/**
 * How the model reaches a tool. "Callable" means callable from other tools through
 * `ctx.executeTool()`, as the `codemode` tool does.
 *
 * - `direct`: declared to the model while active, and callable while active.
 * - `model-only`: declared to the model while active, never callable. Use it for orchestrating or
 *   interactive tools.
 * - `codemode`: callable whenever registered. Not declared to the model unless explicitly
 *   activated. Codemode tools list it in their description.
 * - `deferred`: like `codemode`, but codemode tools do not list it; tool search can find it. With
 *   {@link ToolDefinition.listed} `false` nothing lists it: scripts call it by name.
 * - `hidden`: registered but unreachable. Activating it has no effect.
 *
 * `direct` and `model-only` tools are activated when they are registered; the others are not.
 * The active tool set (`getActiveTools`/`setActiveTools`) is the set declared to the model.
 */
export type ToolExposure = "direct" | "model-only" | "codemode" | "deferred" | "hidden";

/**
 * Hints about what a tool does, with the meaning of MCP tool annotations. They come from the tool's
 * author and are not verified; permission extensions can use them to decide which calls to confirm.
 */
export interface ToolAnnotations {
	/** The tool does not modify its environment. */
	readOnlyHint?: boolean;
	/** The tool may delete or overwrite data, rather than only add to it. Meaningful when not read-only. */
	destructiveHint?: boolean;
	/** Repeating a call with the same arguments has no further effect. Meaningful when not read-only. */
	idempotentHint?: boolean;
	/** The tool reaches an open world of external entities, such as the web, rather than a closed domain. */
	openWorldHint?: boolean;
}

/** A group of related tools, such as the tools of one MCP server. Codemode tools list them together. */
export interface ToolNamespace {
	/** For example `mcp__docs`. */
	name: string;
	/**
	 * Other names that refer to the namespace where tools look it up by name (codemode's
	 * `describeNamespace()` and the `namespace` option of `searchTools()`), for example `docs`.
	 */
	aliases?: readonly string[];
	/** Short summary shown once with the group in model-facing tool listings. */
	description?: string;
	/**
	 * Longer usage guidance, such as MCP server instructions. Not part of tool listings; tools that
	 * describe the namespace on request (codemode's `describeNamespace()`) return it.
	 */
	instructions?: string;
}

/** The tools of a session as {@link ToolDefinition.prepareLoadout} sees them. */
export interface ToolLoadout {
	/** Tools declared to the model (the active tools), in order, with their original descriptions. */
	readonly declared: readonly AgentTool[];
	/** Tools callable through `ctx.executeTool()`. */
	readonly callable: readonly AgentTool[];
	/** Every registered tool. */
	readonly registered: readonly AgentTool[];
	getExposure(name: string): ToolExposure;
	/** False for a tool registered with `listed: false`. */
	isListed(name: string): boolean;
	getNamespace(name: string): ToolNamespace | undefined;
	/** A tool's `promptGuidelines`. Hidden declarations leave them out of the system prompt. */
	getPromptGuidelines(name: string): readonly string[];
	/**
	 * True when the loadout is applied right before a run's first request: after `session_start` and every
	 * `before_agent_start` handler, so the tools of late-registering extensions are in. False for every other
	 * caller (session construction, `setActiveTools()`, registry refresh, `tool_search` loads). A hook that freezes
	 * what it returns waits for the first `true`.
	 */
	readonly beforeRequest: boolean;
	/**
	 * Descriptions of the tools the session's branch already declares (from its system messages): tool name to the
	 * description the provider has cached. Empty for a new session. A hook that returns the recorded text keeps the
	 * cached prefix after a resume, a fork or `/reload`.
	 */
	readonly recorded: ReadonlyMap<string, string>;
}

/** Changes {@link ToolDefinition.prepareLoadout} makes to what the model sees. */
export interface ToolLoadoutChanges {
	/** Model-facing descriptions of declared tools, by tool name. */
	descriptions?: Readonly<Record<string, string>>;
	/**
	 * Declared tools whose declarations requests leave out. They stay active and callable, and the
	 * transcript still declares them, so the active set survives `/tree` and resume.
	 */
	hiddenDeclarations?: readonly string[];
}

/**
 * Tool definition for registerTool().
 */
export interface ToolDefinition<TParams extends TSchema = TSchema, TDetails = unknown, TState = any> {
	/** Tool name (used in LLM tool calls) */
	name: string;
	/** Human-readable label for UI */
	label: string;
	/** Description for LLM */
	description: string;
	/** Optional one-line snippet for the Available tools section in the default system prompt. Custom tools are omitted from that section when this is not provided. */
	promptSnippet?: string;
	/** Optional guideline bullets appended to the default system prompt Guidelines section when this tool is active. */
	promptGuidelines?: string[];
	/** Parameter schema (TypeBox) */
	parameters: TParams;
	/** Optional provider-side constrained sampling request for this tool. Set false to explicitly disable it, equivalent to leaving it undefined. */
	constrainedSampling?: false | ConstrainedSamplingConfig;
	/** Controls whether ToolExecutionComponent renders the standard colored shell or the tool renders its own framing. */
	renderShell?: "default" | "self";

	/** Optional compatibility shim to prepare raw tool call arguments before schema validation. Must return an object conforming to TParams. */
	prepareArguments?: (args: unknown) => Static<TParams>;

	/**
	 * JSON Schema of `structuredContent` in successful results. Tools that declare it should always
	 * set `structuredContent`; codemode scripts then receive it instead of the text content.
	 */
	outputSchema?: TSchema;

	/**
	 * How the model reaches the tool. Default: `"direct"`. See {@link ToolExposure}.
	 */
	exposure?: ToolExposure;

	/**
	 * Default: `true`. `false` keeps a tool that scripts can call (`codemode` or `deferred` exposure) out of every
	 * listing: codemode's description, `searchTools()`, `describeTool()`, `ALL_TOOLS` and `tool_search`. A script
	 * that knows the name still calls it as `tools.<name>(...)`. The tool's prompt text is the only way a model
	 * learns of it.
	 */
	listed?: boolean;

	/** Group the tool belongs to, for example its MCP server. */
	namespace?: ToolNamespace;

	/**
	 * For tools that reach other tools (such as `codemode`, which calls them, and `tool_search`, which
	 * loads them): which tools a call with `input` may reach. `"all"`, or the words of the input that
	 * may name them, where a word refers to a tool or namespace whose name it contains, so words may
	 * over-match. Extensions that register tools late, such as MCP servers that are still connecting,
	 * use it from their `tool_call` handler to finish registering those tools before the call runs.
	 */
	reachesTools?: (input: Record<string, unknown>) => "all" | readonly string[];

	/** Hints about what the tool does, for example from an MCP server. */
	annotations?: ToolAnnotations;

	/**
	 * What the tool does: `read` (changes nothing), `write` (changes files or agent state) or `exec` (runs
	 * arbitrary code or processes). Static per tool. Extensions read it from `tool_call` events and
	 * `getAllTools()`. Undeclared counts as `exec`.
	 */
	effect?: ToolEffect;

	/**
	 * Whether registering the tool activates it. Default: `true` for `direct` and `model-only` tools;
	 * other exposures are never activated on registration. A tool with `defaultActive: false` is
	 * activated by naming it in `--tools` or the `defaultTools` setting, or with `setActiveTools()`.
	 */
	defaultActive?: boolean;

	/**
	 * Adjust how the loadout is presented to the model while this tool is active. Called whenever
	 * the active tools change. Tools that orchestrate other tools use it, for example to list the
	 * callable tools in their own description.
	 */
	prepareLoadout?: (loadout: ToolLoadout) => ToolLoadoutChanges | undefined;

	/**
	 * Per-tool execution mode override.
	 * - "sequential": this tool must execute one at a time with other tool calls.
	 * - "parallel": this tool can execute concurrently with other tool calls.
	 *
	 * If omitted, the default execution mode applies.
	 */
	executionMode?: ToolExecutionMode;

	/** Execute the tool. */
	execute(
		toolCallId: string,
		params: Static<TParams>,
		signal: AbortSignal | undefined,
		onUpdate: AgentToolUpdateCallback<TDetails> | undefined,
		ctx: ExtensionToolContext,
	): Promise<AgentToolResult<TDetails>>;

	/** Custom rendering for tool call display */
	renderCall?: (args: Static<TParams>, theme: Theme, context: ToolRenderContext<TState, Static<TParams>>) => Component;

	/** Custom rendering for tool result display */
	renderResult?: (
		result: AgentToolResult<TDetails>,
		options: ToolRenderResultOptions,
		theme: Theme,
		context: ToolRenderContext<TState, Static<TParams>>,
	) => Component;
}

type AnyToolDefinition = ToolDefinition<any, any, any>;

export type ToolRenderers = Pick<AnyToolDefinition, "renderShell" | "renderCall" | "renderResult">;

/**
 * Chooses how calls to a tool are drawn, including tools that are not registered. `next()` returns
 * the renderers the remaining resolvers, then the registered tool, would use.
 */
export type ToolRendererResolver = (
	toolName: string,
	next: () => ToolRenderers | undefined,
) => ToolRenderers | undefined;

/**
 * Preserve parameter inference for standalone tool definitions.
 *
 * Use this when assigning a tool to a variable or passing it through arrays such
 * as `customTools`, where contextual typing would otherwise widen params to
 * `unknown`.
 */
export function defineTool<TParams extends TSchema, TDetails = unknown, TState = any>(
	tool: ToolDefinition<TParams, TDetails, TState>,
): ToolDefinition<TParams, TDetails, TState> & AnyToolDefinition {
	return tool as ToolDefinition<TParams, TDetails, TState> & AnyToolDefinition;
}

// ============================================================================
// Startup/Resource Events
// ============================================================================

export interface ProjectTrustEvent {
	type: "project_trust";
	cwd: string;
}

export type ProjectTrustEventDecision = "yes" | "no" | "undecided";

export interface ProjectTrustEventResult {
	trusted: ProjectTrustEventDecision;
	remember?: boolean;
}

export interface ProjectTrustContext {
	cwd: string;
	mode: ExtensionMode;
	hasUI: boolean;
	ui: Pick<ExtensionUIContext, "select" | "confirm" | "input" | "notify">;
}

export type ProjectTrustHandler = (
	event: ProjectTrustEvent,
	ctx: ProjectTrustContext,
) => Promise<ProjectTrustEventResult> | ProjectTrustEventResult;

/** Fired after session_start to allow extensions to provide additional resource paths. */
export interface ResourcesDiscoverEvent {
	type: "resources_discover";
	cwd: string;
	reason: "startup" | "reload";
}

/** Result from resources_discover event handler */
export interface ResourcesDiscoverResult {
	skillPaths?: string[];
	promptPaths?: string[];
	themePaths?: string[];
}

/**
 * Fired when an extension registers or unregisters an MCP server after the extensions are bound
 * (see {@link ExtensionAPI.registerMcpServer}). Servers registered while extensions load are read
 * with `pi.getMcpServers()` on `session_start`. Handling this event marks an extension as the one
 * that connects registered servers.
 */
export interface McpServersChangeEvent {
	type: "mcp_servers_change";
	/** Every registered server after the change. */
	servers: RegisteredMcpServer[];
}

// ============================================================================
// Session Events
// ============================================================================

/** Fired when a session is started, loaded, or reloaded */
export interface SessionStartEvent {
	type: "session_start";
	/** Why this session start happened. */
	reason: "startup" | "reload" | "new" | "resume" | "fork";
	/** Previously active session file. Present for "new", "resume", and "fork". */
	previousSessionFile?: string;
}

/** Fired when the current session metadata changes. */
export interface SessionInfoChangedEvent {
	type: "session_info_changed";
	/** Current normalized session name. Undefined when the name is cleared. */
	name: string | undefined;
}

/** Fired before switching to another session (can be cancelled) */
export interface SessionBeforeSwitchEvent {
	type: "session_before_switch";
	reason: "new" | "resume";
	targetSessionFile?: string;
}

/** Fired before forking a session (can be cancelled) */
export interface SessionBeforeForkEvent {
	type: "session_before_fork";
	entryId: string;
	position: "before" | "at";
}

/** Fired before context compaction (can be cancelled or customized) */
export interface SessionBeforeCompactEvent {
	type: "session_before_compact";
	preparation: CompactionPreparation;
	branchEntries: SessionEntry[];
	customInstructions?: string;
	/** What triggered the compaction: manual /compact, the context threshold, or context overflow recovery */
	reason: "manual" | "threshold" | "overflow";
	/** True when the aborted turn is retried after this compaction (overflow recovery) */
	willRetry: boolean;
	/** The route context limit that triggered this compaction. Absent when the threshold or the user did. */
	contextLimit?: number;
	signal: AbortSignal;
}

/** Fired after context compaction succeeds */
export interface SessionCompactEvent {
	type: "session_compact";
	compactionEntry: CompactionEntry;
	fromExtension: boolean;
	/** What triggered the compaction: manual /compact, the context threshold, or context overflow recovery */
	reason: "manual" | "threshold" | "overflow";
	/** True when the aborted turn is retried after this compaction (overflow recovery) */
	willRetry: boolean;
}

/** Fired after context compaction fails or is aborted */
export interface SessionCompactFailedEvent {
	type: "session_compact_failed";
	/** What triggered the compaction: manual /compact, the context threshold, or context overflow recovery */
	reason: "manual" | "threshold" | "overflow";
	/** Error text when compaction failed for a non-abort reason. */
	errorMessage?: string;
	/** True when compaction was cancelled or aborted. */
	aborted: boolean;
	/** True when the aborted turn would have been retried after this compaction (overflow recovery) */
	willRetry: boolean;
	/** True when the failing compaction content came from a session_before_compact handler. */
	fromExtension: boolean;
}

/** Fired before an extension runtime is torn down due to quit, reload, or session replacement. */
export interface SessionShutdownEvent {
	type: "session_shutdown";
	reason: "quit" | "reload" | "new" | "resume" | "fork";
	/** Destination session file when shutting down due to session replacement. */
	targetSessionFile?: string;
}

/** Preparation data for tree navigation */
export interface TreePreparation {
	targetId: string;
	oldLeafId: string | null;
	commonAncestorId: string | null;
	entriesToSummarize: SessionEntry[];
	userWantsSummary: boolean;
	/** Custom instructions for summarization */
	customInstructions?: string;
	/** If true, customInstructions replaces the default prompt instead of being appended */
	replaceInstructions?: boolean;
	/** Label to attach to the branch summary entry */
	label?: string;
}

/** Fired before navigating in the session tree (can be cancelled) */
export interface SessionBeforeTreeEvent {
	type: "session_before_tree";
	preparation: TreePreparation;
	signal: AbortSignal;
}

/** Fired after navigating in the session tree */
export interface SessionTreeEvent {
	type: "session_tree";
	newLeafId: string | null;
	oldLeafId: string | null;
	summaryEntry?: BranchSummaryEntry;
	fromExtension?: boolean;
}

export type SessionEvent =
	| SessionStartEvent
	| SessionInfoChangedEvent
	| SessionBeforeSwitchEvent
	| SessionBeforeForkEvent
	| SessionBeforeCompactEvent
	| SessionCompactEvent
	| SessionCompactFailedEvent
	| SessionShutdownEvent
	| SessionBeforeTreeEvent
	| SessionTreeEvent;

// ============================================================================
// Agent Events
// ============================================================================

/**
 * Fired before each LLM call. Can modify messages.
 *
 * `messages` holds the conversation without system messages. The prompt and tool state
 * belong to Pi: it restores them after the handler returns, so a handler cannot drop
 * them and does not need to preserve them.
 */
export interface ContextEvent {
	type: "context";
	messages: AgentMessage[];
}

/**
 * Fired before each LLM call, after every `context` handler has run and Pi has restored
 * the prompt and tool state. `messages` is the full transcript including system messages,
 * and the result is sent as returned: the handler owns the prompt and tool declarations.
 */
export interface ContextWithSystemEvent {
	type: "context_with_system";
	messages: AgentMessage[];
}

/**
 * Fired once per model request, after the route is committed and before the context transform (`context`,
 * `context_with_system`). For a virtual model the routed state is already stored on the branch and threshold
 * compaction runs after this event; for a physical model there are no router states and threshold compaction has
 * already run. A retry fires it again. For a virtual model it is not fired when routing, or resolving the physical
 * model, fails; for a physical model it fires before credentials are used. Handlers may append entries; the return
 * value is ignored.
 */
export interface RequestStartEvent {
	type: "request_start";
	/** Why the request is made: a user turn, a continuation after tool results, or a retry of a failed response. */
	reason: ModelRouteReason;
	/** The physical model that will answer. */
	model: Model<Api>;
	/** The router state stored for this request (virtual model only). */
	routerState?: unknown;
	/** The router state stored before this request (virtual model only; absent on the first request). */
	previousRouterState?: unknown;
}

/** Fired before a provider request is sent. Can replace the payload. */
export interface BeforeProviderRequestEvent {
	type: "before_provider_request";
	payload: unknown;
}

/**
 * Fired after request headers are assembled, before the provider HTTP call.
 * Handlers mutate `headers` in place (e.g. to inject tracing/session headers);
 * the return value is ignored. A `null` value deletes that header.
 */
export interface BeforeProviderHeadersEvent {
	type: "before_provider_headers";
	headers: ProviderHeaders;
}

/**
 * Fired for each provider HTTP response, including error responses and retried attempts. Successful responses fire
 * before the response stream is consumed. Coverage depends on provider and transport.
 */
export interface AfterProviderResponseEvent {
	type: "after_provider_response";
	status: number;
	headers: Record<string, string>;
}

/** Fired for a parsed provider stream event before Pi normalizes it. */
export interface ProviderStreamEvent {
	type: "provider_stream_event";
	provider: ProviderId;
	api: Api;
	model: string;
	data: unknown;
}

interface BeforeAgentStartEventBase {
	type: "before_agent_start";
	/** The current system prompt, rendered from systemPromptOptions and earlier handler changes. */
	readonly systemPrompt: string;
	/** Mutable prompt sections. Later handlers observe mutations made by earlier handlers. */
	systemPromptOptions: NormalizedBuildSystemPromptOptions;
}

/** A run started by a submitted prompt, RPC prompt, or `pi.sendUserMessage()`. */
export interface BeforeAgentStartUserEvent extends BeforeAgentStartEventBase {
	messageType: "user";
	/** The raw user prompt text (after expansion). */
	prompt: string;
	/** Images attached to the user prompt, if any. */
	images?: ImageContent[];
	/** Where the prompt came from: typed (`interactive`), an RPC client, or an extension (`pi.sendUserMessage()`). */
	source?: InputSource;
}

/** A run started by `pi.sendMessage(..., { triggerTurn: true })` while idle. */
export interface BeforeAgentStartCustomEvent extends BeforeAgentStartEventBase {
	messageType: "custom";
	/** The custom message that starts the run. */
	message: CustomMessage;
}

/**
 * A run started by `/continue` (`AgentSession.continueRun()`) with no new message: after a run cut off by the end of the
 * process, or after one that ended on a provider error. It has no `prompt` and no `message`.
 */
export interface BeforeAgentStartContinueEvent extends BeforeAgentStartEventBase {
	messageType: "continue";
}

/** Fired before a run starts from a user message, an idle custom message with `triggerTurn`, or `/continue`. */
export type BeforeAgentStartEvent =
	| BeforeAgentStartUserEvent
	| BeforeAgentStartCustomEvent
	| BeforeAgentStartContinueEvent;

/** Fired when an agent loop starts */
export interface AgentStartEvent {
	type: "agent_start";
}

/** Fired when an agent loop ends */
export interface AgentEndEvent {
	type: "agent_end";
	messages: AgentMessage[];
	/** True when this end will be followed by an automatic retry or stream recovery, so it is not the end of the prompt.
	 * It does not cover a compaction retry after a truncated or overflowing reply, or queued follow-up work that starts a new segment. */
	willRetry?: boolean;
}

export type AgentActivityOutcome = "completed" | "aborted" | "error";

export interface CustomEntryDraft {
	type: "custom";
	customType: string;
	data?: unknown;
}

export interface CustomMessageEntryDraft {
	type: "custom_message";
	customType: string;
	content: string | (TextContent | ImageContent)[];
	display: boolean;
	details?: unknown;
}

export interface ContextEditEntryDraft {
	type: "context_edit";
	targetId: string;
	replacement: ContextEditEntry["replacement"];
}

export interface CompactionEntryDraft {
	type: "compaction";
	summary: string;
	/** Null creates a self-retaining compaction that keeps no preceding entries. */
	firstKeptEntryId: string | null;
	details?: unknown;
	usage?: Usage;
}

export type SessionBoundaryDraft =
	| CustomEntryDraft
	| CustomMessageEntryDraft
	| ContextEditEntryDraft
	| CompactionEntryDraft;

export interface BoundaryContextPreview {
	contextEntries: ProjectedSessionEntry[];
	contextMessages: AgentMessage[];
	llmMessages: Message[];
	pendingMessages: AgentMessage[];
	canContinue: boolean;
}

export interface BoundaryState {
	entries: SessionBoundaryDraft[];
	continue: boolean;
	context: BoundaryContextPreview;
	outcome: AgentActivityOutcome;
}

export interface BoundaryResult {
	entries?: SessionBoundaryDraft[];
	continue?: boolean;
}

/** Fired before final settlement. May append entries and ensure one next provider request. */
export interface AgentBeforeSettleEvent extends BoundaryState {
	type: "agent_before_settle";
}

/** Fired after an agent run has fully settled and no automatic retry, compaction, or queued continuation will run. */
export interface AgentSettledEvent {
	type: "agent_settled";
	/** Whether the run ended because it was aborted, for example with Escape. */
	aborted: boolean;
}

export type UIPromptKind = "select" | "confirm" | "input" | "editor" | "custom";

/** Fired when Pi starts waiting on a blocking user-facing extension UI prompt. */
export interface UIPromptStartEvent {
	type: "ui_prompt_start";
	reason: "ui_prompt";
	kind: UIPromptKind;
	title?: string;
}

/** Fired when Pi is no longer waiting on a blocking user-facing extension UI prompt. */
export interface UIPromptEndEvent {
	type: "ui_prompt_end";
	reason: "ui_prompt";
	kind: UIPromptKind;
	title?: string;
}

/** Fired at the start of each turn */
export interface TurnStartEvent {
	type: "turn_start";
	turnIndex: number;
	timestamp: number;
}

/** Fired at the end of each turn */
export interface TurnEndEvent extends BoundaryState {
	type: "turn_end";
	turnIndex: number;
	message: AgentMessage;
	toolResults: ToolResultMessage[];
	messageEntryId: string;
	toolResultEntryIds: string[];
	/**
	 * The turn's tool batch ended the run (every result asked to terminate), so no request follows this turn_end
	 * and a message added here would reach no model. False otherwise.
	 */
	terminated: boolean;
}

/** Fired when a message starts (user, assistant, or toolResult) */
export interface MessageStartEvent {
	type: "message_start";
	message: AgentMessage;
}

/** Fired during assistant message streaming with token-by-token updates */
export interface MessageUpdateEvent {
	type: "message_update";
	message: AgentMessage;
	assistantMessageEvent: AssistantMessageEvent;
}

/**
 * Returned by a `message_update` handler. `interrupt` aborts the current model request (not the run),
 * hides the abandoned attempt from the model, appends `inject` as a hidden custom message and
 * requests the same turn again. See docs/extensions.md.
 */
export interface MessageUpdateEventResult {
	interrupt?: {
		/** Reminder text the model sees on the retry. Stored as a custom message with `display: false`. */
		inject: string;
	};
}

/**
 * Fired when a `message_update` handler interrupted a streaming response, after the abandoned attempt
 * was hidden and the reminder appended, right before the turn is requested again.
 */
export interface StreamInterruptedEvent {
	type: "stream_interrupted";
	/** The abandoned assistant message (stopReason "aborted"). It stays in the session file. */
	message: AssistantMessage;
	/** The reminder that was appended. */
	inject: string;
	/** Interrupts used for the current user prompt, including this one. */
	count: number;
	/** Interrupts allowed per user prompt. */
	limit: number;
}

/** Fired when a message ends */
export interface MessageEndEvent {
	type: "message_end";
	message: AgentMessage;
}

/** Fired when a tool starts executing */
export interface ToolExecutionStartEvent {
	type: "tool_execution_start";
	toolCallId: string;
	toolName: string;
	args: any;
	/** Set when another tool (for example a codemode script) made this call. */
	parentToolCallId?: string;
}

/** Fired during tool execution with partial/streaming output */
export interface ToolExecutionUpdateEvent {
	type: "tool_execution_update";
	toolCallId: string;
	toolName: string;
	args: any;
	partialResult: any;
	/** Set when another tool (for example a codemode script) made this call. */
	parentToolCallId?: string;
}

/** Fired when a tool finishes executing */
export interface ToolExecutionEndEvent {
	type: "tool_execution_end";
	toolCallId: string;
	toolName: string;
	result: any;
	isError: boolean;
	/** Milliseconds `execute()` took, measured with a monotonic clock; absent when the tool did not run. */
	durationMs?: number;
	/** Set when another tool (for example a codemode script) made this call. */
	parentToolCallId?: string;
}

// ============================================================================
// Model Events
// ============================================================================

export type ModelSelectSource = "set" | "cycle" | "restore";

/** Fired when a new model is selected */
export interface ModelSelectEvent {
	type: "model_select";
	model: Model<any>;
	previousModel: Model<any> | undefined;
	source: ModelSelectSource;
}

/**
 * Fired by `continueRun()` (so by `/continue` anywhere: typed, print mode, RPC) when the core itself has nothing to
 * continue: the last run finished or was stopped, or there was none. A handler that starts a run itself (say, by
 * `pi.sendMessage(..., { triggerTurn: true })`) returns `{ handled: true }`; the first such handler wins, and
 * `continueRun()` then reports that a run started. A cut-off run is repaired by the core and does not fire this, except
 * one cut off after a complete reply (closed by the core, then fired with `reason: "finished"`).
 */
export interface ContinueRequestEvent {
	type: "continue_request";
	reason: "finished" | "stopped" | "none";
}

/** Result from a continue_request handler. */
export interface ContinueRequestEventResult {
	/** The handler started a run. */
	handled?: boolean;
}

/**
 * Fired when `/continue`, sent as a prompt, starts no run: after a run that finished or was stopped, with nothing to
 * continue, while a run is in progress, or with arguments. `message` is what the UI is told. Notification-only.
 */
export interface ContinueSkippedEvent {
	type: "continue_skipped";
	reason: "finished" | "stopped" | "none" | "busy" | "arguments";
	message: string;
}

/** Fired when a new thinking level is selected */
export interface ThinkingLevelSelectEvent {
	type: "thinking_level_select";
	level: ThinkingLevel;
	previousLevel: ThinkingLevel;
}

// ============================================================================
// User Bash Events
// ============================================================================

/** Fired when user executes a bash command via ! or !! prefix */
export interface UserBashEvent {
	type: "user_bash";
	/** The command to execute */
	command: string;
	/** True if !! prefix was used (excluded from LLM context) */
	excludeFromContext: boolean;
	/** Current working directory */
	cwd: string;
}

// ============================================================================
// Input Events
// ============================================================================

/** Source of user input */
export type InputSource = "interactive" | "rpc" | "extension";

/** Fired when user input is received, before agent processing */
export interface InputEvent {
	type: "input";
	/** The input text */
	text: string;
	/** Attached images, if any */
	images?: ImageContent[];
	/** Where the input came from */
	source: InputSource;
	/** How the input will be delivered during streaming, or undefined when idle */
	streamingBehavior?: "steer" | "followUp";
	/**
	 * `[start, end)` ranges of `text` (UTF-16 offsets) that the user pasted in the interactive editor (short or long
	 * pastes), or that came from stdin or an `@file` argument of the command line. Absent when there are none, and always
	 * for `rpc` and `extension` input. When an earlier handler transformed the text, the ranges move along with the edit and
	 * the text it inserted counts as pasted too (an extension's text is not the owner's).
	 */
	pasted?: Array<[number, number]>;
}

/** Result from input event handler */
export type InputEventResult =
	| { action: "continue" }
	| { action: "transform"; text: string; images?: ImageContent[] }
	| { action: "handled" };

// ============================================================================
// Tool Events
// ============================================================================

interface ToolCallEventBase {
	type: "tool_call";
	/**
	 * The call's id. For calls another tool made (with `parentToolCallId` set), pi assigns
	 * `<parent id>/<n>`; such ids never appear as tool calls or tool results in the transcript, only
	 * in the parent result's `nestedCalls` record.
	 */
	toolCallId: string;
	/** Set when another tool (for example a codemode script) issued this call. */
	parentToolCallId?: string;
	/** The effect of the tool being called: its declared effect, else `exec`. */
	effect: ToolEffect;
}

export interface BashToolCallEvent extends ToolCallEventBase {
	toolName: "bash";
	input: BashToolInput;
}

export interface PowerShellToolCallEvent extends ToolCallEventBase {
	toolName: "powershell";
	input: PowerShellToolInput;
}

export interface ReadToolCallEvent extends ToolCallEventBase {
	toolName: "read";
	input: ReadToolInput;
}

export interface EditToolCallEvent extends ToolCallEventBase {
	toolName: "edit";
	input: EditToolInput;
}

export interface WriteToolCallEvent extends ToolCallEventBase {
	toolName: "write";
	input: WriteToolInput;
}

export interface GrepToolCallEvent extends ToolCallEventBase {
	toolName: "grep";
	input: GrepToolInput;
}

export interface FindToolCallEvent extends ToolCallEventBase {
	toolName: "find";
	input: FindToolInput;
}

export interface LsToolCallEvent extends ToolCallEventBase {
	toolName: "ls";
	input: LsToolInput;
}

export interface CustomToolCallEvent extends ToolCallEventBase {
	toolName: string;
	input: Record<string, unknown>;
}

/**
 * Fired before a tool executes. Can block.
 *
 * `event.input` is mutable. Mutate it in place to patch tool arguments before execution.
 * Later `tool_call` handlers see earlier mutations. No re-validation is performed after mutation.
 */
export type ToolCallEvent =
	| BashToolCallEvent
	| PowerShellToolCallEvent
	| ReadToolCallEvent
	| EditToolCallEvent
	| WriteToolCallEvent
	| GrepToolCallEvent
	| FindToolCallEvent
	| LsToolCallEvent
	| CustomToolCallEvent;

interface ToolResultEventBase {
	type: "tool_result";
	/** The call's id; `<parent id>/<n>` for nested calls, see `ToolCallEvent`. */
	toolCallId: string;
	/** Set when another tool (for example a codemode script) issued this call. */
	parentToolCallId?: string;
	input: Record<string, unknown>;
	content: (TextContent | ImageContent)[];
	/**
	 * Machine-readable result for tools that declare an `outputSchema`. Handlers that redact
	 * `content` should also replace this; replacing `content` alone drops it.
	 */
	structuredContent?: JsonValue;
	/** The signal the tool raised for its host, if any. A read-only copy: the signal kept on the result is unchanged however a handler changes it. */
	signal?: Readonly<ToolResultSignal>;
	isError: boolean;
	/** Usage from the tool execution itself, if available. */
	usage?: Usage;
	/** The part of `usage` each physical model spent (see `AgentToolResult.usageByModel`). */
	usageByModel?: ModelUsage[];
}

export interface BashToolResultEvent extends ToolResultEventBase {
	toolName: "bash";
	details: BashToolDetails | undefined;
}

export interface PowerShellToolResultEvent extends ToolResultEventBase {
	toolName: "powershell";
	details: PowerShellToolDetails | undefined;
}

export interface ReadToolResultEvent extends ToolResultEventBase {
	toolName: "read";
	details: ReadToolDetails | undefined;
}

export interface EditToolResultEvent extends ToolResultEventBase {
	toolName: "edit";
	details: EditToolDetails | undefined;
}

export interface WriteToolResultEvent extends ToolResultEventBase {
	toolName: "write";
	details: undefined;
}

export interface GrepToolResultEvent extends ToolResultEventBase {
	toolName: "grep";
	details: GrepToolDetails | undefined;
}

export interface FindToolResultEvent extends ToolResultEventBase {
	toolName: "find";
	details: FindToolDetails | undefined;
}

export interface LsToolResultEvent extends ToolResultEventBase {
	toolName: "ls";
	details: LsToolDetails | undefined;
}

export interface CustomToolResultEvent extends ToolResultEventBase {
	toolName: string;
	details: unknown;
}

/** Fired after a tool executes. Can modify result. */
export type ToolResultEvent =
	| BashToolResultEvent
	| PowerShellToolResultEvent
	| ReadToolResultEvent
	| EditToolResultEvent
	| WriteToolResultEvent
	| GrepToolResultEvent
	| FindToolResultEvent
	| LsToolResultEvent
	| CustomToolResultEvent;

// Type guards for ToolResultEvent
export function isBashToolResult(e: ToolResultEvent): e is BashToolResultEvent {
	return e.toolName === "bash";
}
export function isPowerShellToolResult(e: ToolResultEvent): e is PowerShellToolResultEvent {
	return e.toolName === "powershell";
}
export function isReadToolResult(e: ToolResultEvent): e is ReadToolResultEvent {
	return e.toolName === "read";
}
export function isEditToolResult(e: ToolResultEvent): e is EditToolResultEvent {
	return e.toolName === "edit";
}
export function isWriteToolResult(e: ToolResultEvent): e is WriteToolResultEvent {
	return e.toolName === "write";
}
export function isGrepToolResult(e: ToolResultEvent): e is GrepToolResultEvent {
	return e.toolName === "grep";
}
export function isFindToolResult(e: ToolResultEvent): e is FindToolResultEvent {
	return e.toolName === "find";
}
export function isLsToolResult(e: ToolResultEvent): e is LsToolResultEvent {
	return e.toolName === "ls";
}

/**
 * Type guard for narrowing ToolCallEvent by tool name.
 *
 * Built-in tools narrow automatically (no type params needed):
 * ```ts
 * if (isToolCallEventType("bash", event)) {
 *   event.input.command;  // string
 * }
 * ```
 *
 * Custom tools require explicit type parameters:
 * ```ts
 * if (isToolCallEventType<"my_tool", MyToolInput>("my_tool", event)) {
 *   event.input.action;  // typed
 * }
 * ```
 *
 * Note: Direct narrowing via `event.toolName === "bash"` doesn't work because
 * CustomToolCallEvent.toolName is `string` which overlaps with all literals.
 */
export function isToolCallEventType(toolName: "bash", event: ToolCallEvent): event is BashToolCallEvent;
export function isToolCallEventType(toolName: "powershell", event: ToolCallEvent): event is PowerShellToolCallEvent;
export function isToolCallEventType(toolName: "read", event: ToolCallEvent): event is ReadToolCallEvent;
export function isToolCallEventType(toolName: "edit", event: ToolCallEvent): event is EditToolCallEvent;
export function isToolCallEventType(toolName: "write", event: ToolCallEvent): event is WriteToolCallEvent;
export function isToolCallEventType(toolName: "grep", event: ToolCallEvent): event is GrepToolCallEvent;
export function isToolCallEventType(toolName: "find", event: ToolCallEvent): event is FindToolCallEvent;
export function isToolCallEventType(toolName: "ls", event: ToolCallEvent): event is LsToolCallEvent;
export function isToolCallEventType<TName extends string, TInput extends Record<string, unknown>>(
	toolName: TName,
	event: ToolCallEvent,
): event is ToolCallEvent & { toolName: TName; input: TInput };
export function isToolCallEventType(toolName: string, event: ToolCallEvent): boolean {
	return event.toolName === toolName;
}

/** Union of all event types */
export type ExtensionEvent =
	| ProjectTrustEvent
	| ResourcesDiscoverEvent
	| McpServersChangeEvent
	| SessionEvent
	| ContextEvent
	| ContextWithSystemEvent
	| RequestStartEvent
	| CacheWarmingDecisionEvent
	| BeforeProviderRequestEvent
	| BeforeProviderHeadersEvent
	| AfterProviderResponseEvent
	| ProviderStreamEvent
	| BeforeAgentStartEvent
	| AgentStartEvent
	| AgentEndEvent
	| AgentBeforeSettleEvent
	| AgentSettledEvent
	| UIPromptStartEvent
	| UIPromptEndEvent
	| TurnStartEvent
	| TurnEndEvent
	| MessageStartEvent
	| MessageUpdateEvent
	| StreamInterruptedEvent
	| MessageEndEvent
	| ToolExecutionStartEvent
	| ToolExecutionUpdateEvent
	| ToolExecutionEndEvent
	| ModelSelectEvent
	| ThinkingLevelSelectEvent
	| ContinueSkippedEvent
	| ContinueRequestEvent
	| UserBashEvent
	| InputEvent
	| ToolCallEvent
	| ToolResultEvent;

// ============================================================================
// Event Results
// ============================================================================

export interface ContextEventResult {
	messages?: AgentMessage[];
}

export type TurnEndEventResult = BoundaryResult;
export type AgentBeforeSettleEventResult = BoundaryResult;

export type BeforeProviderRequestEventResult = unknown;

export type { CacheWarmingDecisionEvent, CacheWarmingDecisionEventResult } from "../cache-warmer.ts";

export interface ToolCallEventResult {
	/** Block tool execution. To modify arguments, mutate `event.input` in place instead. */
	block?: boolean;
	reason?: string;
	/**
	 * Hint that the agent should stop after the current tool batch when this call is blocked.
	 * Early termination only happens when every finalized tool result in the batch sets this to true.
	 */
	terminate?: boolean;
}

/** Result from user_bash event handler */
export type UserBashEventResult =
	| {
			/** Custom operations to use for execution */
			operations: BashOperations;
			result?: never;
	  }
	| {
			operations?: never;
			/** Full replacement: extension handled execution, use this result */
			result: BashResult;
	  };

/**
 * Changes a `tool_result` handler makes. Omitted fields stay as they are, except that replacing
 * `content` without returning `structuredContent` drops the structured content, because it may no
 * longer match. Return it along with `content` to keep it.
 */
export interface ToolResultEventResult {
	content?: (TextContent | ImageContent)[];
	details?: unknown;
	structuredContent?: JsonValue;
	isError?: boolean;
	/** Replaces the usage. Without `usageByModel` the new usage is all unattributed. */
	usage?: Usage;
	/** Replaces the attribution of the usage to physical models. */
	usageByModel?: ModelUsage[];
}

export interface MessageEndEventResult {
	/** Replace the finalized message. The replacement must keep the original message role. */
	message?: AgentMessage;
}

export interface BeforeAgentStartEventResult {
	/**
	 * A message stored with the run's starting message. By default it follows the starting message; with
	 * `beforePrompt: true` it comes first, so the user's request is the last input of the first request.
	 */
	message?: Pick<CustomMessage, "customType" | "content" | "display" | "details"> & { beforePrompt?: boolean };
	/** Replace the complete system prompt for this turn. Later handlers observe this exact override. */
	systemPrompt?: string;
}

export interface SessionBeforeSwitchResult {
	cancel?: boolean;
}

export interface SessionBeforeForkResult {
	cancel?: boolean;
	skipConversationRestore?: boolean;
}

export interface SessionBeforeCompactResult {
	cancel?: boolean;
	compaction?: CompactionResult;
}

export interface SessionBeforeTreeResult {
	cancel?: boolean;
	summary?: {
		summary: string;
		details?: unknown;
		usage?: Usage;
	};
	/** Override custom instructions for summarization */
	customInstructions?: string;
	/** Override whether customInstructions replaces the default prompt */
	replaceInstructions?: boolean;
	/** Override label to attach to the branch summary entry */
	label?: string;
}

// ============================================================================
// Message and Entry Rendering
// ============================================================================

export interface MessageRenderOptions extends KeybindingHints {
	expanded: boolean;
	/** Horizontal padding configured by the outputPad setting. */
	outputPad: number;
}

/**
 * Markdown surface a transformer runs on.
 * - `user`, `assistant`, `assistant-thinking`: transcript messages (the default types of a transformer)
 * - `custom`: custom messages without a custom renderer, and expanded skill blocks (their content, without Pi's header)
 * - `summary`: expanded branch and compaction summaries (the summary, without Pi's header)
 * - `changelog`: Pi's changelog ("What's New" and `/changelog`), the "Extension Updates" notice, and the release note of
 *   the "Update Available" notice
 */
export type MarkdownMessageType = "user" | "assistant" | "assistant-thinking" | "custom" | "summary" | "changelog";

export interface MarkdownTransformContext {
	messageType: MarkdownMessageType;
	isStreaming: boolean;
	availableWidth: number;
	/** Persisted session-entry id. Undefined for live messages or live rendering; available when rendering from persisted session entries. */
	messageId?: string;
	/** Persisted session-entry ISO timestamp. Undefined for live messages or live rendering; available when rendering from persisted session entries. */
	timestamp?: string;
}

export type MarkdownTransformer = (markdown: string, context: MarkdownTransformContext) => string;

export interface MarkdownTransformerOptions {
	/** Surfaces the transformer runs on. Default: `["user", "assistant", "assistant-thinking"]`. */
	messageTypes?: readonly MarkdownMessageType[];
}

/** A registered Markdown transformer and the surfaces it runs on. */
export interface MarkdownTransformerRegistration {
	transformer: MarkdownTransformer;
	messageTypes: ReadonlySet<MarkdownMessageType>;
}

export interface EntryRenderOptions extends KeybindingHints {
	expanded: boolean;
}

export type MessageRenderer<T = unknown> = (
	message: CustomMessage<T>,
	options: MessageRenderOptions,
	theme: Theme,
) => Component | undefined;

export type EntryRenderer<T = unknown> = (
	entry: CustomEntry<T>,
	options: EntryRenderOptions,
	theme: Theme,
) => Component | undefined;

// ============================================================================
// Command Registration
// ============================================================================

export interface RegisteredCommand {
	name: string;
	sourceInfo: SourceInfo;
	description?: string;
	getArgumentCompletions?: (argumentPrefix: string) => AutocompleteItem[] | null | Promise<AutocompleteItem[] | null>;
	handler: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
}

export interface ResolvedCommand extends RegisteredCommand {
	invocationName: string;
}

// ============================================================================
// Extension API
// ============================================================================

/** Handler function type for events */
// biome-ignore lint/suspicious/noConfusingVoidType: void allows bare return statements
export type ExtensionHandler<E, R = undefined> = (event: E, ctx: ExtensionContext) => Promise<R | void> | R | void;

/**
 * ExtensionAPI passed to extension factory functions.
 */
export interface ExtensionAPI {
	// =========================================================================
	// Event Subscription
	// =========================================================================

	on(event: "project_trust", handler: ProjectTrustHandler): () => void;
	on(
		event: "resources_discover",
		handler: ExtensionHandler<ResourcesDiscoverEvent, ResourcesDiscoverResult>,
	): () => void;
	on(event: "session_start", handler: ExtensionHandler<SessionStartEvent>): () => void;
	on(event: "session_info_changed", handler: ExtensionHandler<SessionInfoChangedEvent>): () => void;
	on(
		event: "session_before_switch",
		handler: ExtensionHandler<SessionBeforeSwitchEvent, SessionBeforeSwitchResult>,
	): () => void;
	on(
		event: "session_before_fork",
		handler: ExtensionHandler<SessionBeforeForkEvent, SessionBeforeForkResult>,
	): () => void;
	on(
		event: "session_before_compact",
		handler: ExtensionHandler<SessionBeforeCompactEvent, SessionBeforeCompactResult>,
	): () => void;
	on(event: "session_compact", handler: ExtensionHandler<SessionCompactEvent>): () => void;
	on(event: "session_compact_failed", handler: ExtensionHandler<SessionCompactFailedEvent>): () => void;
	on(event: "session_shutdown", handler: ExtensionHandler<SessionShutdownEvent>): () => void;
	on(event: "mcp_servers_change", handler: ExtensionHandler<McpServersChangeEvent>): () => void;
	on(
		event: "session_before_tree",
		handler: ExtensionHandler<SessionBeforeTreeEvent, SessionBeforeTreeResult>,
	): () => void;
	on(event: "session_tree", handler: ExtensionHandler<SessionTreeEvent>): () => void;
	on(event: "context", handler: ExtensionHandler<ContextEvent, ContextEventResult>): () => void;
	on(event: "context_with_system", handler: ExtensionHandler<ContextWithSystemEvent, ContextEventResult>): () => void;
	on(event: "request_start", handler: ExtensionHandler<RequestStartEvent>): () => void;
	on(
		event: "cache_warming_decision",
		handler: ExtensionHandler<CacheWarmingDecisionEvent, CacheWarmingDecisionEventResult>,
	): () => void;
	on(
		event: "before_provider_request",
		handler: ExtensionHandler<BeforeProviderRequestEvent, BeforeProviderRequestEventResult>,
	): () => void;
	on(event: "before_provider_headers", handler: ExtensionHandler<BeforeProviderHeadersEvent>): () => void;
	on(event: "after_provider_response", handler: ExtensionHandler<AfterProviderResponseEvent>): () => void;
	on(event: "provider_stream_event", handler: ExtensionHandler<ProviderStreamEvent>): () => void;
	on(
		event: "before_agent_start",
		handler: ExtensionHandler<BeforeAgentStartEvent, BeforeAgentStartEventResult>,
	): () => void;
	on(event: "agent_start", handler: ExtensionHandler<AgentStartEvent>): () => void;
	on(event: "agent_end", handler: ExtensionHandler<AgentEndEvent>): () => void;
	on(
		event: "agent_before_settle",
		handler: ExtensionHandler<AgentBeforeSettleEvent, AgentBeforeSettleEventResult>,
	): () => void;
	on(event: "agent_settled", handler: ExtensionHandler<AgentSettledEvent>): () => void;
	on(event: "ui_prompt_start", handler: ExtensionHandler<UIPromptStartEvent>): () => void;
	on(event: "ui_prompt_end", handler: ExtensionHandler<UIPromptEndEvent>): () => void;
	on(event: "turn_start", handler: ExtensionHandler<TurnStartEvent>): () => void;
	on(event: "turn_end", handler: ExtensionHandler<TurnEndEvent, TurnEndEventResult>): () => void;
	on(event: "message_start", handler: ExtensionHandler<MessageStartEvent>): () => void;
	on(event: "message_update", handler: ExtensionHandler<MessageUpdateEvent, MessageUpdateEventResult>): () => void;
	on(event: "stream_interrupted", handler: ExtensionHandler<StreamInterruptedEvent>): () => void;
	on(event: "message_end", handler: ExtensionHandler<MessageEndEvent, MessageEndEventResult>): () => void;
	on(event: "tool_execution_start", handler: ExtensionHandler<ToolExecutionStartEvent>): () => void;
	on(event: "tool_execution_update", handler: ExtensionHandler<ToolExecutionUpdateEvent>): () => void;
	on(event: "tool_execution_end", handler: ExtensionHandler<ToolExecutionEndEvent>): () => void;
	on(event: "model_select", handler: ExtensionHandler<ModelSelectEvent>): () => void;
	on(event: "thinking_level_select", handler: ExtensionHandler<ThinkingLevelSelectEvent>): () => void;
	on(event: "continue_skipped", handler: ExtensionHandler<ContinueSkippedEvent>): () => void;
	on(
		event: "continue_request",
		handler: ExtensionHandler<ContinueRequestEvent, ContinueRequestEventResult>,
	): () => void;
	on(event: "tool_call", handler: ExtensionHandler<ToolCallEvent, ToolCallEventResult>): () => void;
	on(event: "tool_result", handler: ExtensionHandler<ToolResultEvent, ToolResultEventResult>): () => void;
	on(event: "user_bash", handler: ExtensionHandler<UserBashEvent, UserBashEventResult>): () => void;
	on(event: "input", handler: ExtensionHandler<InputEvent, InputEventResult>): () => void;

	// =========================================================================
	// Tool Registration
	// =========================================================================

	/** Register a tool that the LLM can call. */
	registerTool<TParams extends TSchema = TSchema, TDetails = unknown, TState = any>(
		tool: ToolDefinition<TParams, TDetails, TState>,
	): void;

	// =========================================================================
	// Command, Shortcut, Flag Registration
	// =========================================================================

	/** Register a custom command. */
	registerCommand(name: string, options: Omit<RegisteredCommand, "name" | "sourceInfo">): void;

	/** Register a keyboard shortcut. */
	registerShortcut(
		shortcut: KeyId,
		options: {
			description?: string;
			handler: (ctx: ExtensionContext) => Promise<void> | void;
		},
	): void;

	/** Register a CLI flag. */
	registerFlag(
		name: string,
		options:
			| {
					description?: string;
					type: "boolean";
					default?: boolean;
			  }
			| {
					description?: string;
					type: "string";
					default?: string;
					/**
					 * Checks a value given on the command line before the session starts (`cwd` is the session's). A returned
					 * message stops the start with that error, as an unknown option does.
					 */
					validate?: (value: string, cwd: string) => string | undefined;
			  },
	): void;

	/** Get the value of a registered CLI flag. */
	getFlag(name: string): boolean | string | undefined;

	// =========================================================================
	// Message Rendering
	// =========================================================================

	/** Register a custom renderer for CustomMessageEntry. */
	registerMessageRenderer<T = unknown>(customType: string, renderer: MessageRenderer<T>): void;

	/**
	 * Register a transformer for Markdown before Pi renders it in interactive mode. By default it runs on user,
	 * assistant and thinking Markdown; `options.messageTypes` selects the surfaces instead.
	 */
	registerMarkdownTransformer(transformer: MarkdownTransformer, options?: MarkdownTransformerOptions): void;

	/** Register a custom renderer for CustomEntry. Custom entries do not participate in LLM context. */
	registerEntryRenderer<T = unknown>(customType: string, renderer: EntryRenderer<T>): void;

	/**
	 * Add a section to the `/session` info of the interactive mode. `lines` runs each time `/session` is shown and returns
	 * the section's lines (none: the section is left out); `key` is the section's heading. Plain text, no styling.
	 */
	registerSessionInfo(key: string, lines: (ctx: ExtensionContext) => string[]): void;

	/** Choose how tool calls are drawn. Resolvers run in extension load order. */
	registerToolRenderer(resolver: ToolRendererResolver): void;

	// =========================================================================
	// Actions
	// =========================================================================

	/**
	 * Send a custom message to the session. Returns how the send went (see `SendResult`); the promise never rejects.
	 * A caller that ignores it behaves as before.
	 */
	sendMessage<T = unknown>(
		message: Pick<CustomMessage<T>, "customType" | "content" | "display" | "details">,
		options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
	): Promise<SendResult>;

	/**
	 * Send a user message to the agent. Always triggers a turn.
	 * When the agent is streaming, use deliverAs to specify how to queue the message.
	 * Set expandPromptTemplates to dispatch extension commands and expand skill commands and prompt templates.
	 * Returns how the send went (see `SendResult`); the promise never rejects.
	 */
	sendUserMessage(
		content: string | (TextContent | ImageContent)[],
		options?: { deliverAs?: "steer" | "followUp"; expandPromptTemplates?: boolean },
	): Promise<SendResult>;

	/** Append a custom entry to the session for state persistence (not sent to LLM). */
	appendEntry<T = unknown>(customType: string, data?: T): void;

	/**
	 * Write the session file now. A session is written from its first user or assistant message; before that, entries
	 * are kept in memory only, and a crash loses them. Call this before an entry that must survive a crash in a session
	 * that may have no message yet. Later entries are appended as they are made. Nothing for an in-memory session or
	 * one already written.
	 */
	persistSession(): void;

	/**
	 * Record model usage that the session's own messages do not carry, such as a subagent's run in its
	 * own session. Session totals and the footer count it; it is not sent to the LLM.
	 */
	appendUsage(record: UsageRecord): void;

	// =========================================================================
	// Session Metadata
	// =========================================================================

	/** Set the session display name (shown in session selector). */
	setSessionName(name: string): void;

	/** Get the current session name, if set. */
	getSessionName(): string | undefined;

	/** Set or clear a label on an entry. Labels are user-defined markers for bookmarking/navigation. */
	setLabel(entryId: string, label: string | undefined): void;

	/** Execute a shell command. */
	exec(command: string, args: string[], options?: ExecOptions): Promise<ExecResult>;

	/** Get the names of the active tools, which are the tools declared to the model. */
	getActiveTools(): string[];

	/** Get all configured tools with parameter schema, prompt guidelines, exposure, and source metadata. */
	getAllTools(): ToolInfo[];

	/** Get a copy of the effective settings (global and project settings merged, with overrides). */
	getSettings(): Settings;

	/**
	 * Get a copy of the user-level settings only (`~/.pi/agent/settings.json`, the global layer): no project settings and
	 * no CLI or session overrides. Use it for a setting a repository must not be able to change, such as a safety gate.
	 */
	getGlobalSettings(): Settings;

	/**
	 * Set the active tools by name. Unknown and `hidden` tools are ignored. Tools with `codemode` or
	 * `deferred` exposure stay callable from codemode scripts whether active or not.
	 */
	setActiveTools(toolNames: string[]): void;

	/** Get available slash commands in the current session. */
	getCommands(): SlashCommandInfo[];

	// =========================================================================
	// Model and Thinking Level
	// =========================================================================

	/**
	 * Set the model for the current session without changing the configured default for new sessions.
	 * Returns false if authentication is not configured for the model's provider.
	 */
	setModel(model: Model<any>): Promise<boolean>;

	/** Get current thinking level. */
	getThinkingLevel(): ThinkingLevel;

	/**
	 * Set the thinking level (clamped to model capabilities) for the current session without changing the configured default
	 * for new sessions.
	 */
	setThinkingLevel(level: ThinkingLevel): void;

	// =========================================================================
	// Provider Registration
	// =========================================================================

	/**
	 * Register or override a model provider.
	 *
	 * If `models` is provided: replaces all existing models for this provider.
	 * If only `baseUrl` is provided: overrides the URL for existing models.
	 * If `oauth` is provided: registers OAuth provider for /login support.
	 * If `streamSimple` is provided: registers a custom API stream handler.
	 *
	 * During initial extension load this call is queued and applied once the
	 * runner has bound its context. After that it takes effect immediately, so
	 * it is safe to call from command handlers or event callbacks without
	 * requiring a `/reload`.
	 *
	 * @example
	 * // Register a new provider with custom models
	 * pi.registerProvider("my-proxy", {
	 *   baseUrl: "https://proxy.example.com",
	 *   apiKey: "$PROXY_API_KEY",
	 *   api: "anthropic-messages",
	 *   models: [
	 *     {
	 *       id: "claude-sonnet-4-20250514",
	 *       name: "Claude 4 Sonnet (proxy)",
	 *       reasoning: false,
	 *       input: ["text", "image"],
	 *       cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	 *       contextWindow: 200000,
	 *       maxTokens: 16384
	 *     }
	 *   ]
	 * });
	 *
	 * @example
	 * // Override baseUrl for an existing provider
	 * pi.registerProvider("anthropic", {
	 *   baseUrl: "https://proxy.example.com"
	 * });
	 *
	 * @example
	 * // Register provider with OAuth support
	 * pi.registerProvider("corporate-ai", {
	 *   baseUrl: "https://ai.corp.com",
	 *   api: "openai-responses",
	 *   models: [...],
	 *   oauth: {
	 *     name: "Corporate AI (SSO)",
	 *     async login(callbacks) { ... },
	 *     async refreshToken(credentials) { ... },
	 *     getApiKey(credentials) { return credentials.access; }
	 *   }
	 * });
	 */
	registerProvider(provider: Provider): void;
	registerProvider(name: string, config: ProviderConfig): void;

	/**
	 * Unregister a previously registered provider.
	 *
	 * Removes all models belonging to the named provider and restores any
	 * built-in models that were overridden by it. Has no effect if the provider
	 * is not currently registered.
	 *
	 * Like `registerProvider`, this takes effect immediately when called after
	 * the initial load phase.
	 *
	 * @example
	 * pi.unregisterProvider("my-proxy");
	 */
	unregisterProvider(name: string): void;

	// =========================================================================
	// MCP Servers
	// =========================================================================

	/**
	 * Register an MCP server for this session, with the same config as an `mcpServers` entry in
	 * `mcp.json`. The server connects next to the configured servers: on `session_start` when
	 * registered during extension load, right away when registered later. Registering a name again
	 * replaces the extension's earlier registration.
	 *
	 * The registration is not saved; register again on every load. A server of the same name in
	 * `mcp.json` takes precedence. Throws for invalid configs and for names another extension
	 * registered. When no loaded extension handles MCP servers (for example because another MCP
	 * extension replaced the built-in one), the registration is reported as an extension error.
	 *
	 * @example
	 * pi.registerMcpServer("jira", { url: "https://mcp.example.com/jira" });
	 */
	registerMcpServer(name: string, config: McpServerConfig): void;

	/** Remove an MCP server this extension registered and close its connection. */
	unregisterMcpServer(name: string): void;

	/** Every MCP server registered by extensions. For extensions that connect MCP servers. */
	getMcpServers(): RegisteredMcpServer[];

	/**
	 * Add a directory of codemode templates (same layout as `~/.pi/agent/codemode-templates/`). `dir` is absolute or
	 * relative to this extension's own directory. Call it while the extension loads; calling it later rescans. Returns a
	 * function that removes the directory. The registration is not saved; register again on every load.
	 *
	 * @example
	 * pi.registerCodemodeTemplates("./templates");
	 */
	registerCodemodeTemplates(dir: string): () => void;

	/**
	 * The directories extensions registered with `registerCodemodeTemplates()`, with the name of the registering
	 * extension. Internal: for the built-in codemode extension, which scans them.
	 */
	getCodemodeTemplateDirs(): { name: string; dir: string }[];

	/**
	 * Call `listener` when a directory is registered or removed. Internal: for the built-in codemode extension.
	 * Returns a function that stops the listener.
	 */
	onCodemodeTemplateDirsChanged(listener: () => void): () => void;

	/**
	 * Own the `name://...` paths in the built-in `read`, `write`, `edit`, `ls`, `grep` and `find` tools, so the
	 * model reaches a resource (a pull request, a skill, a note) with the file tools it already knows. A
	 * handler is either virtual (`resolve` returns content, `write` may accept changes) or file-backed
	 * (`locate` returns a real absolute path and every tool then works on that file, stale-edit guard
	 * included). See {@link SchemeHandler}.
	 *
	 * Registered schemes are listed in the system prompt, one line each, in registration order. Throws for an
	 * invalid name or handler, for the reserved names `http`, `https`, `file` and `data`, and for a name
	 * that is already registered (by this or another extension, the message names both). Schemes are not
	 * saved; register again on every load.
	 *
	 * @example
	 * pi.registerScheme("note", {
	 *   describe: "a note in the vault, note://<name>",
	 *   resolve: async (url) => ({ content: await loadNote(url) }),
	 *   readOnly: true,
	 * });
	 */
	registerScheme(name: string, handler: SchemeHandler): void;

	/**
	 * Register a virtual model: a selectable catalog entry that routes each request to a physical
	 * model. The selection (`ctx.model`, `model_change` entries) names the virtual model; assistant
	 * messages record the physical model and thinking level the router picked.
	 *
	 * `provider` may be any provider id, including one with physical models, and may list several
	 * virtual models. Registering the same provider and id again replaces the virtual model. See
	 * docs/virtual-models.md.
	 */
	registerVirtualModel<TState = unknown>(model: ExtensionVirtualModel<TState>): void;

	/** Remove a virtual model registered with `registerVirtualModel()`. */
	unregisterVirtualModel(provider: string, id: string): void;

	/** Shared event bus for extension communication. */
	events: EventBus;
}

// ============================================================================
// Provider Registration Types
// ============================================================================

/** Virtual model registered via pi.registerVirtualModel(). */
export interface ExtensionVirtualModel<TState = unknown> extends Omit<VirtualModelDefinition<TState>, "route"> {
	/** Like `VirtualModelDefinition.route`, with an extension context. */
	route(request: ModelRouteRequest<TState>, ctx: ExtensionContext): ModelRoute<TState> | Promise<ModelRoute<TState>>;
}

/** Configuration for registering a provider via pi.registerProvider(). */
export interface ProviderConfig {
	/** Display name for the provider in UI. */
	name?: string;
	/** Base URL for the API endpoint. Required when defining models. */
	baseUrl?: string;
	/** API key literal, env interpolation ($ENV_VAR or ${ENV_VAR}), or leading !command. Required when defining models (unless oauth provided). */
	apiKey?: string;
	/** API type. Required at provider or model level when defining models. */
	api?: Api;
	/**
	 * Optional streamSimple handler for custom APIs.
	 * The context is a normalized transcript: read the prompt and tools from its system messages
	 * (`getCurrentSystemPrompt(context.messages)`, `getCurrentTools(context.messages)`).
	 * Implementations must invoke `options.onPayload` before sending the provider request and use any
	 * returned replacement payload. They must invoke `options.onResponse` after receiving the response
	 * and before consuming its body, matching built-in providers. Implementations may invoke
	 * `options.onProviderStreamEvent(data, model)` with parsed stream events before normalization.
	 * Event data is adapter-owned and must be treated as read-only.
	 */
	streamSimple?: (
		model: Model<Api>,
		context: TranscriptContext,
		options?: SimpleStreamOptions,
	) => AssistantMessageEventStream;
	/** Image-generation implementations keyed by image API. */
	images?: Partial<Record<ImageApi, ProviderImages>>;
	/** Classifier implementations keyed by classifier API. */
	classifiers?: Partial<Record<ClassifierApi, ProviderClassifier>>;
	/** Custom headers to include in requests. */
	headers?: Record<string, string>;
	/** If true, adds Authorization: Bearer header with the resolved API key. */
	authHeader?: boolean;
	/** Models to register. If provided, replaces all existing models for this provider. */
	models?: ProviderModelConfig[];
	/**
	 * Refresh this provider's model list. The returned list replaces extension-provided models.
	 * Use context.publish({ persist: entry }) when the catalog should persist across sessions.
	 */
	refreshModels?(context: RefreshModelsContext): Promise<ProviderModelConfig[]>;
	/** OAuth provider for /login support. The `id` is set automatically from the provider name. */
	oauth?: {
		/** Display name for the provider in login UI. */
		name: string;
		/** Whether access through this auth method is backed by a provider subscription. */
		isSubscription?: boolean;
		/** @deprecated Retained for source compatibility; canonical auth flows ignore it. */
		usesCallbackServer?: boolean;
		/** Run the login flow, return credentials to persist. */
		login(callbacks: OAuthLoginCallbacks): Promise<OAuthCredentials>;
		/** Refresh expired credentials, return updated credentials to persist. */
		refreshToken(credentials: OAuthCredentials, signal: AbortSignal): Promise<OAuthCredentials>;
		/** Convert credentials to API key string for the provider. */
		getApiKey(credentials: OAuthCredentials): string;
		/** Legacy synchronous credential-dependent model projection. */
		modifyModels?(models: Model<Api>[], credentials: OAuthCredentials): Model<Api>[];
	};
}

interface ProviderModelConfigBase {
	/** Model ID. */
	id: string;
	/** Display name. */
	name: string;
	/** API type override for this model. */
	api?: string;
	/** API endpoint URL override for this model. */
	baseUrl?: string;
	/** Supported input types. */
	input: ("text" | "image")[];
	/** Provider input limits and cache-safe image preprocessing metadata. */
	inputLimits?: AnyModel["inputLimits"];
	/** Per-million-token cost rates and optional request-wide input pricing tiers. */
	cost: AnyModel["cost"];
	/** Custom headers for this model. */
	headers?: Record<string, string>;
	/** Place among similar matches in model lists and fuzzy lookups. Lower sorts first; unset is 0. */
	rank?: number;
	/** Short note that model lists show next to the model and search. */
	label?: string;
}

/** Chat model configuration. Omitted `type` is normalized to `"chat"`. */
export interface ProviderChatModelConfig extends ProviderModelConfigBase {
	type?: "chat";
	api?: Api;
	/** Whether the model supports extended thinking. */
	reasoning: boolean;
	/** Maps pi thinking levels to provider/model-specific values; null marks a level unsupported. */
	thinkingLevelMap?: Model<Api>["thinkingLevelMap"];
	/** Best-effort prompt cache lifetime in seconds per retention tier. Unset disables cache warming. */
	promptCache?: Model<Api>["promptCache"];
	/** Maximum context window size in tokens. */
	contextWindow: number;
	/** Maximum output tokens. */
	maxTokens: number;
	samplingParams?: Record<string, unknown>;
	/** OpenAI compatibility settings. */
	compat?: Model<Api>["compat"];
}

/** Image-generation model configuration. */
export interface ProviderImageModelConfig extends ProviderModelConfigBase {
	type: "image";
	api?: ImageApi;
	output: ("text" | "image")[];
}

/** Structured classifier model configuration. */
export interface ProviderClassifierModelConfig extends ProviderModelConfigBase {
	type: "classifier";
	api?: ClassifierApi;
	contextWindow: number;
}

/** Configuration for a model within a provider. */
export type ProviderModelConfig = ProviderChatModelConfig | ProviderImageModelConfig | ProviderClassifierModelConfig;

/** Extension factory function type. Supports both sync and async initialization. */
export type ExtensionFactory = (pi: ExtensionAPI) => void | Promise<void>;

export type InlineExtension =
	| ExtensionFactory
	| {
			/**
			 * Display name shown as `<inline:name>` in the startup Extensions list and errors. With
			 * `builtin`, the extension is named `builtin:name` in errors and diagnostics.
			 */
			name: string;
			factory: ExtensionFactory;
			/** Omit this extension from the startup Extensions list. */
			hidden?: boolean;
			/**
			 * Leave this extension out when another extension registers a tool, command, or flag with a
			 * name it registers during loading, instead of reporting a conflict. The CLI's built-in MCP,
			 * codemode, and tool search extensions use it, so for example an MCP extension that registers
			 * `/mcp` replaces the built-in MCP support. The factory still runs, so it should only register
			 * tools, commands, flags, and event handlers.
			 */
			replaceable?: boolean;
			/**
			 * Supply the code of the `builtin:<name>` extension instead of loading as an inline extension.
			 * `builtin:<name>` is an extension resource like a file: it loads by default, `pi config` lists
			 * it, `-builtin:<name>` in the `extensions` setting and `--no-extensions` disable it, and
			 * `-e builtin:<name>` loads it explicitly. It is hidden from the startup Extensions list and
			 * loads after project trust is resolved, so it cannot handle `project_trust`. The CLI's built-in
			 * extensions use it.
			 */
			builtin?: boolean;
	  };

// ============================================================================
// Loaded Extension Types
// ============================================================================

export interface RegisteredTool {
	definition: ToolDefinition;
	sourceInfo: SourceInfo;
}

export interface ExtensionFlag {
	name: string;
	description?: string;
	type: "boolean" | "string";
	default?: boolean | string;
	/** String flags: checks a command-line value before the session starts; a message stops the start. */
	validate?: (value: string, cwd: string) => string | undefined;
	extensionPath: string;
}

export interface ExtensionShortcut {
	shortcut: KeyId;
	description?: string;
	handler: (ctx: ExtensionContext) => Promise<void> | void;
	extensionPath: string;
}

type HandlerFn = (...args: unknown[]) => Promise<unknown>;

/**
 * How a `pi.sendMessage()` or `pi.sendUserMessage()` went. The promise resolves exactly once and never rejects (a
 * throw becomes `failed`; the error is also reported to the extension error listeners).
 *
 * - `started`: this send started a run. Resolved when the run's messages are prepared (after `before_agent_start`,
 *   before the first request), not when the run ends.
 * - `queued`: the message joined a run that was already going, or was kept for the next turn (`nextTurn`, `steer`,
 *   `followUp`).
 * - `appended`: added to the conversation with no run (`triggerTurn: false`).
 * - `handled`: not sent to the model: an `input` handler or an extension command consumed it.
 * - `failed`: no model or auth, or something threw (`error`).
 *
 * A send made while `agent_settled` handlers run is deferred; it resolves when the deferred step runs.
 * `notInitialized` (a call before the runtime is bound) still throws synchronously and is not covered.
 */
export interface SendResult {
	/** True only for outcome `started`. */
	started: boolean;
	outcome: "started" | "queued" | "appended" | "handled" | "failed";
	error?: string;
}

export type SendMessageHandler = <T = unknown>(
	message: Pick<CustomMessage<T>, "customType" | "content" | "display" | "details">,
	options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
) => Promise<SendResult>;

export type SendUserMessageHandler = (
	content: string | (TextContent | ImageContent)[],
	options?: { deliverAs?: "steer" | "followUp"; expandPromptTemplates?: boolean },
) => Promise<SendResult>;

export type AppendEntryHandler = <T = unknown>(customType: string, data?: T) => void;

/** Usage recorded with `pi.appendUsage()`: `kind` names its source (e.g. "subagent"), `note` qualifies it. */
export type UsageRecord = Pick<UsageEntry, "kind" | "provider" | "model" | "usage" | "note">;

export type AppendUsageHandler = (record: UsageRecord) => void;

export type SetSessionNameHandler = (name: string) => void;

export type GetSessionNameHandler = () => string | undefined;

export type GetActiveToolsHandler = () => string[];

/** Tool info with name, description, parameter schema, prompt guidelines, and source metadata. */
export type ToolInfo = Pick<
	ToolDefinition,
	"name" | "description" | "parameters" | "promptGuidelines" | "reachesTools"
> & {
	exposure: ToolExposure;
	/** `false` when the tool is registered with `listed: false`. */
	listed?: false;
	/** The tool's effect: its declared effect, else `exec`. */
	effect: ToolEffect;
	namespace?: ToolNamespace;
	annotations?: ToolAnnotations;
	sourceInfo: SourceInfo;
};

export type GetAllToolsHandler = () => ToolInfo[];

export type GetSettingsHandler = () => Settings;

export type GetGlobalSettingsHandler = () => Settings;

export type GetCommandsHandler = () => SlashCommandInfo[];

export type SetActiveToolsHandler = (toolNames: string[]) => void;

export type RefreshToolsHandler = () => void;

export type SetModelHandler = (model: Model<any>) => Promise<boolean>;

export type GetThinkingLevelHandler = () => ThinkingLevel;

export type SetThinkingLevelHandler = (level: ThinkingLevel) => void;

export type SetLabelHandler = (entryId: string, label: string | undefined) => void;

/**
 * Shared state created by loader, used during registration and runtime.
 * Contains flag values (defaults set during registration, CLI values set after).
 */
/** What a virtual scheme returns for a URL. */
export interface SchemeContent {
	content: string;
	/** Informational, for example `text/markdown`. The file tools treat the content as text. */
	contentType?: string;
}

/**
 * How an extension serves `name://...` paths in the file tools (see {@link ExtensionAPI.registerScheme}).
 * Exactly one of `resolve` and `locate` must be set.
 */
export interface SchemeHandler {
	/** One line for the system prompt, for example `a pull request, pr://<number>`. */
	describe: string;
	/**
	 * Virtual scheme: the current content of `url`. `read` pages it like a file, `edit` applies its
	 * replacements to it. `grep`, `find` and `ls` refuse the path ("use read").
	 */
	resolve?: (url: string, ctx: ExtensionContext) => Promise<SchemeContent>;
	/**
	 * File-backed scheme: the absolute path of the real file `url` stands for. The tool then proceeds on that
	 * path as if the model had given it, so all six tools work, with the stale-edit guard and the mutation queue.
	 */
	locate?: (url: string, ctx: ExtensionContext) => Promise<string>;
	/**
	 * Virtual scheme: accept a `write` (and the result of an `edit`) for `url`. Calls for one URL run one at a
	 * time. Not allowed with `locate`, whose writes go to the located file.
	 */
	write?: (url: string, content: string, ctx: ExtensionContext) => Promise<void>;
	/** Refuse `write` and `edit` ("<scheme>:// is read-only"). A virtual scheme without `write` is read-only too. */
	readOnly?: boolean;
}

export interface ExtensionRuntimeState {
	flagValues: Map<string, boolean | string>;
	/** Legacy provider-config registrations queued during extension loading, processed when runner binds. */
	pendingProviderRegistrations: Array<{ name: string; config: ProviderConfig; extensionPath: string }>;
	/** Native pi-ai provider registrations queued during extension loading, processed when runner binds. */
	pendingNativeProviderRegistrations: Array<{ provider: Provider; extensionPath: string }>;
	/** Virtual model registrations queued during extension loading, processed when runner binds. */
	pendingVirtualModelRegistrations: Array<{ definition: VirtualModelDefinition; extensionPath: string }>;
	/** Create an extension context. Throws before the runner binds. */
	createContext: () => ExtensionContext;
	/** Throws when this extension instance is stale after runtime replacement. */
	assertActive: () => void;
	/** Marks this extension instance as stale after runtime replacement or reload. */
	invalidate: (message?: string) => void;
	/** Retain an event-bus subscription until this runtime is invalidated. */
	trackEventBusSubscription: (unsubscribe: () => void) => () => void;
	/**
	 * Report an error thrown by a `pi.events` handler. Dropped before the runner exists; the runner
	 * replaces this to call its emitError() until the runner is invalidated.
	 */
	reportError: (error: ExtensionError) => void;
	/**
	 * Register or unregister a provider.
	 *
	 * Before bindCore(): queues registrations / removes from queue.
	 * After bindCore(): calls ModelRegistry directly for immediate effect.
	 */
	registerProvider: (name: string, config: ProviderConfig, extensionPath?: string) => void;
	registerNativeProvider: (provider: Provider, extensionPath?: string) => void;
	unregisterProvider: (name: string, extensionPath?: string) => void;
	/** Servers registered with `pi.registerMcpServer()`. */
	mcpServers: McpServerRegistry;
	/** Directories registered with `pi.registerCodemodeTemplates()`. */
	codemodeTemplateDirs: CodemodeTemplateDirRegistry;
	/** Schemes registered with `pi.registerScheme()`, read by the file tools. */
	schemes: SchemeRegistry;
	registerVirtualModel: (definition: VirtualModelDefinition, extensionPath?: string) => void;
	unregisterVirtualModel: (provider: string, id: string) => void;
}

/**
 * Action implementations for pi.* API methods.
 * Provided to runner.initialize(), copied into the shared runtime.
 */
export interface ExtensionActions {
	sendMessage: SendMessageHandler;
	sendUserMessage: SendUserMessageHandler;
	appendEntry: AppendEntryHandler;
	persistSession: () => void;
	appendUsage: AppendUsageHandler;
	setSessionName: SetSessionNameHandler;
	getSessionName: GetSessionNameHandler;
	setLabel: SetLabelHandler;
	getActiveTools: GetActiveToolsHandler;
	getAllTools: GetAllToolsHandler;
	getSettings: GetSettingsHandler;
	getGlobalSettings: GetGlobalSettingsHandler;
	setActiveTools: SetActiveToolsHandler;
	refreshTools: RefreshToolsHandler;
	getCommands: GetCommandsHandler;
	setModel: SetModelHandler;
	getThinkingLevel: GetThinkingLevelHandler;
	setThinkingLevel: SetThinkingLevelHandler;
}

/**
 * Actions for ExtensionContext (ctx.* in event handlers).
 * Required by all modes.
 */
export interface ExtensionContextActions {
	getModel: () => Model<any> | undefined;
	getScopedModels: () => readonly ScopedModel[];
	isIdle: () => boolean;
	isBashRunning: () => boolean;
	isProjectTrusted: () => boolean;
	getSignal: () => AbortSignal | undefined;
	abort: () => void;
	hasPendingMessages: () => boolean;
	shutdown: () => void;
	getContextUsage: () => ContextUsage | undefined;
	compact: (options?: CompactOptions) => void;
	getSystemPrompt: () => string;
	complete: <T = unknown>(options: CompleteOptions) => Promise<CompleteResult<T>>;
	getSystemPromptOptions?: () => BuildSystemPromptOptions;
	/** Backs `ExtensionContext.runTool()`. Without it, the call fails. */
	runTool?: (name: string, args: unknown, options: RunToolOptions) => Promise<AgentToolCallOutcome>;
	/** Backs `ExtensionToolContext.executeTool()`. Without it, nested calls fail. */
	executeTool?: (
		callerId: string,
		name: string,
		args: unknown,
		options: ExecuteToolOptions,
		scopeToken?: object,
	) => Promise<AgentToolCallOutcome>;
	/** Backs `ExtensionToolContext.detachNestedCalls()`. `scopeToken` tells this tool call from a later one that reuses the id. */
	detachNestedCalls?: (callerId: string, scopeToken?: object) => void;
	/** Backs `ExtensionToolContext.releaseNestedCalls()`. */
	releaseNestedCalls?: (callerId: string, scopeToken?: object) => void;
	/** Backs `ExtensionToolContext.tools`. */
	getCallableTools?: () => readonly AgentTool[];
}

/**
 * Actions for ExtensionCommandContext (ctx.* in command handlers).
 * Only needed for interactive mode where extension commands are invokable.
 */
export interface ExtensionCommandContextActions {
	waitForIdle: () => Promise<void>;
	newSession: (options?: {
		parentSession?: string;
		setup?: (sessionManager: SessionManager) => Promise<void>;
		withSession?: (ctx: ReplacedSessionContext) => Promise<void>;
	}) => Promise<{ cancelled: boolean }>;
	fork: (
		entryId: string,
		options?: { position?: "before" | "at"; withSession?: (ctx: ReplacedSessionContext) => Promise<void> },
	) => Promise<{ cancelled: boolean }>;
	navigateTree: (
		targetId: string,
		options?: { summarize?: boolean; customInstructions?: string; replaceInstructions?: boolean; label?: string },
	) => Promise<{ cancelled: boolean }>;
	switchSession: (
		sessionPath: string,
		options?: { withSession?: (ctx: ReplacedSessionContext) => Promise<void> },
	) => Promise<{ cancelled: boolean }>;
	reload: () => Promise<void>;
}

/**
 * Full runtime = state + actions.
 * Created by loader with throwing action stubs, completed by runner.initialize().
 */
export interface ExtensionRuntime extends ExtensionRuntimeState, ExtensionActions {}

/** Loaded extension with all registered items. */
export interface Extension {
	path: string;
	resolvedPath: string;
	hidden?: boolean;
	/** See {@link InlineExtension}. */
	replaceable?: boolean;
	sourceInfo: SourceInfo;
	handlers: Map<string, HandlerFn[]>;
	tools: Map<string, RegisteredTool>;
	messageRenderers: Map<string, MessageRenderer>;
	toolRenderers?: ToolRendererResolver[];
	markdownTransformer?: MarkdownTransformerRegistration;
	entryRenderers?: Map<string, EntryRenderer>;
	sessionInfo?: Map<string, (ctx: ExtensionContext) => string[]>;
	commands: Map<string, RegisteredCommand>;
	flags: Map<string, ExtensionFlag>;
	shortcuts: Map<KeyId, ExtensionShortcut>;
}

/** Result of loading extensions. */
export interface LoadExtensionsResult {
	extensions: Extension[];
	errors: Array<{ path: string; error: string }>;
	warnings?: Array<{ path: string; warning: string }>;
	/** Shared runtime - actions are throwing stubs until runner.initialize() */
	runtime: ExtensionRuntime;
}

// ============================================================================
// Extension Error
// ============================================================================

export interface ExtensionError {
	extensionPath: string;
	event: string;
	error: string;
	stack?: string;
}
