// Pasted spans on every submit path of the interactive mode, with the private methods run on plain stand-ins.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getKeybindings, setKeybindings, type TUI, TuiMainScreen } from "xpi-tui";
import { VirtualTerminal } from "../../xpi-tui/test/virtual-terminal.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { CustomEditor } from "../src/modes/interactive/components/custom-editor.ts";
import { editInExternalEditor } from "../src/modes/interactive/external-editor.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { getEditorTheme, initTheme } from "../src/modes/interactive/theme/theme.ts";
import { readClipboardFilePaths, readClipboardText } from "../src/utils/clipboard.ts";

vi.mock("../src/utils/clipboard.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/utils/clipboard.ts")>()),
	readClipboardFilePaths: vi.fn(async () => null),
	readClipboardText: vi.fn(async () => "clip text"),
}));
vi.mock("../src/utils/clipboard-image.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/utils/clipboard-image.ts")>()),
	readClipboardImage: vi.fn(async () => undefined),
}));
vi.mock("../src/modes/interactive/external-editor.ts", () => ({
	editInExternalEditor: vi.fn(async () => ({ status: "complete", content: "" })),
}));

type Spans = Array<[number, number]>;
type Queued = { text: string; mode: "steer" | "followUp"; pastedSpans?: Spans };

type Ctx = {
	defaultEditor: { onSubmit?: (text: string, options?: { pastedSpans?: Spans }) => Promise<void> | void };
	editor: {
		addToHistory?: (text: string) => void;
		setText: (text: string) => void;
		getExpandedSubmission?: () => { text: string; pastedSpans: Spans };
		getExpandedText?: () => string;
		getText: () => string;
		onSubmit?: (text: string, options?: { pastedSpans?: Spans }) => void;
	};
	session: {
		isCompacting: boolean;
		isStreaming: boolean;
		isBashRunning: boolean;
		prompt: ReturnType<typeof vi.fn>;
		steer: ReturnType<typeof vi.fn>;
		followUp: ReturnType<typeof vi.fn>;
		clearQueue: ReturnType<typeof vi.fn>;
		getSkillCommandRefusal: (text: string) => string | undefined;
	};
	flushPendingBashComponents: () => void;
	onInputCallback?: (submission: { text: string; pastedSpans?: Spans }) => void;
	pendingUserInputs: Array<{ text: string; pastedSpans?: Spans }>;
	compactionQueuedMessages: Queued[];
	isExtensionCommand: (text: string) => boolean;
	promptWhileStreaming: (text: string, behavior: "steer" | "followUp", pastedSpans: Spans) => Promise<void>;
	queueCompactionMessage: (text: string, mode: "steer" | "followUp", pastedSpans?: Spans) => void;
	updatePendingMessagesDisplay: () => void;
	showStatus: (message: string) => void;
	showError: (message: string) => void;
	ui: { requestRender: () => void };
};

const proto = InteractiveMode.prototype as unknown as {
	setupEditorSubmitHandler(this: Ctx): void;
	handleFollowUp(this: Ctx): Promise<void>;
	queueCompactionMessage(this: Ctx, text: string, mode: "steer" | "followUp", pastedSpans?: Spans): void;
	flushCompactionQueue(this: Ctx, options?: { willRetry?: boolean }): Promise<void>;
	promptWhileStreaming(this: Ctx, text: string, behavior: "steer" | "followUp", pastedSpans: Spans): Promise<void>;
};

function context(overrides: Partial<Ctx> = {}): Ctx {
	const ctx: Ctx = {
		defaultEditor: {},
		editor: {
			addToHistory: vi.fn(),
			setText: vi.fn(),
			getText: () => "",
		},
		session: {
			isCompacting: false,
			isStreaming: false,
			isBashRunning: false,
			prompt: vi.fn(async () => {}),
			steer: vi.fn(async () => "queued"),
			followUp: vi.fn(async () => "queued"),
			clearQueue: vi.fn(() => ({ steering: [], followUp: [] })),
			getSkillCommandRefusal: () => undefined,
		},
		flushPendingBashComponents: vi.fn(),
		pendingUserInputs: [],
		compactionQueuedMessages: [],
		isExtensionCommand: (text) => text.startsWith("/ext"),
		promptWhileStreaming(text, behavior, pastedSpans) {
			return proto.promptWhileStreaming.call(this, text, behavior, pastedSpans);
		},
		queueCompactionMessage(text, mode, pastedSpans) {
			return proto.queueCompactionMessage.call(this, text, mode, pastedSpans);
		},
		updatePendingMessagesDisplay: vi.fn(),
		showStatus: vi.fn(),
		showError: vi.fn(),
		ui: { requestRender: vi.fn() },
		...overrides,
	};
	return ctx;
}

describe("interactive submit paths carry pasted spans", () => {
	it("normal submit: the spans follow the handler's trim and reach the input callback queue", async () => {
		const ctx = context();
		proto.setupEditorSubmitHandler.call(ctx);
		// "  ab CD  ": CD pasted at [5, 7); after the trim "ab CD" it is [3, 5)
		await ctx.defaultEditor.onSubmit?.("  ab CD  ", { pastedSpans: [[5, 7]] });
		expect(ctx.pendingUserInputs).toEqual([{ text: "ab CD", pastedSpans: [[3, 5]] }]);

		const received: unknown[] = [];
		ctx.onInputCallback = (submission) => received.push(submission);
		await ctx.defaultEditor.onSubmit?.("typed only");
		expect(received).toEqual([{ text: "typed only" }]);
	});

	it("normal submit: a span trimmed away entirely is dropped", async () => {
		const ctx = context();
		proto.setupEditorSubmitHandler.call(ctx);
		await ctx.defaultEditor.onSubmit?.("  x", { pastedSpans: [[0, 2]] });
		expect(ctx.pendingUserInputs).toEqual([{ text: "x" }]);
	});

	it("steer while streaming goes to prompt() with the spans", async () => {
		const ctx = context();
		ctx.session.isStreaming = true;
		proto.setupEditorSubmitHandler.call(ctx);
		await ctx.defaultEditor.onSubmit?.("steer PASTE", { pastedSpans: [[6, 11]] });
		expect(ctx.session.prompt).toHaveBeenCalledWith("steer PASTE", {
			streamingBehavior: "steer",
			pastedSpans: [[6, 11]],
		});
		await ctx.defaultEditor.onSubmit?.("plain");
		expect(ctx.session.prompt).toHaveBeenLastCalledWith("plain", { streamingBehavior: "steer" });
	});

	it("queued during compaction keeps the spans and replays them: prompt, steer and follow-up", async () => {
		const ctx = context();
		ctx.session.isCompacting = true;
		proto.setupEditorSubmitHandler.call(ctx);
		await ctx.defaultEditor.onSubmit?.("first PASTE", { pastedSpans: [[6, 11]] });
		await ctx.defaultEditor.onSubmit?.("second");
		expect(ctx.compactionQueuedMessages).toEqual([
			{ text: "first PASTE", mode: "steer", pastedSpans: [[6, 11]] },
			{ text: "second", mode: "steer" },
		]);
		ctx.compactionQueuedMessages.push({ text: "later PASTE", mode: "followUp", pastedSpans: [[6, 11]] });
		ctx.compactionQueuedMessages.push({ text: "steer PASTE", mode: "steer", pastedSpans: [[6, 11]] });

		ctx.session.isCompacting = false;
		await proto.flushCompactionQueue.call(ctx);
		expect(ctx.session.prompt).toHaveBeenCalledWith("first PASTE", {
			streamingBehavior: "steer",
			pastedSpans: [[6, 11]],
		});
		expect(ctx.session.steer).toHaveBeenCalledWith("second", undefined, {});
		expect(ctx.session.followUp).toHaveBeenCalledWith("later PASTE", undefined, { pastedSpans: [[6, 11]] });
		expect(ctx.session.steer).toHaveBeenCalledWith("steer PASTE", undefined, { pastedSpans: [[6, 11]] });
	});

	it("queued during compaction with a retry pending replays the spans through steer and followUp", async () => {
		const ctx = context();
		ctx.compactionQueuedMessages.push(
			{ text: "a PASTE", mode: "followUp", pastedSpans: [[2, 7]] },
			{ text: "b PASTE", mode: "steer", pastedSpans: [[2, 7]] },
		);
		await proto.flushCompactionQueue.call(ctx, { willRetry: true });
		expect(ctx.session.followUp).toHaveBeenCalledWith("a PASTE", undefined, { pastedSpans: [[2, 7]] });
		expect(ctx.session.steer).toHaveBeenCalledWith("b PASTE", undefined, { pastedSpans: [[2, 7]] });
	});

	it("Alt+Enter follow-up while streaming sends the editor's expanded spans, trimmed with the text", async () => {
		const ctx = context();
		ctx.session.isStreaming = true;
		ctx.editor.getExpandedSubmission = () => ({ text: "  go PASTE ", pastedSpans: [[5, 10]] });
		await proto.handleFollowUp.call(ctx);
		expect(ctx.session.prompt).toHaveBeenCalledWith("go PASTE", {
			streamingBehavior: "followUp",
			pastedSpans: [[3, 8]],
		});
	});

	it("Alt+Enter follow-up while compacting queues the spans", async () => {
		const ctx = context();
		ctx.session.isCompacting = true;
		ctx.editor.getExpandedSubmission = () => ({ text: "go PASTE", pastedSpans: [[3, 8]] });
		await proto.handleFollowUp.call(ctx);
		expect(ctx.compactionQueuedMessages).toEqual([{ text: "go PASTE", mode: "followUp", pastedSpans: [[3, 8]] }]);
	});

	it("Alt+Enter when idle submits through onSubmit with the spans", async () => {
		const ctx = context();
		ctx.editor.getExpandedSubmission = () => ({ text: "go PASTE", pastedSpans: [[3, 8]] });
		ctx.editor.onSubmit = vi.fn();
		await proto.handleFollowUp.call(ctx);
		expect(ctx.editor.onSubmit).toHaveBeenCalledWith("go PASTE", { pastedSpans: [[3, 8]] });
		const typed = context();
		typed.editor.getExpandedSubmission = () => ({ text: "go", pastedSpans: [] });
		typed.editor.onSubmit = vi.fn();
		await proto.handleFollowUp.call(typed);
		expect(typed.editor.onSubmit).toHaveBeenCalledWith("go");
	});

	it("Alt+Enter with a custom editor that has no getExpandedSubmission counts the text as typed", async () => {
		const ctx = context();
		ctx.session.isStreaming = true;
		ctx.editor.getExpandedText = () => " custom ";
		await proto.handleFollowUp.call(ctx);
		expect(ctx.session.prompt).toHaveBeenCalledWith("custom", { streamingBehavior: "followUp" });
	});

	it("a custom editor's onSubmit(text, options) reaches the same handler", async () => {
		// setCustomEditorComponent wires `newEditor.onSubmit = defaultEditor.onSubmit`: the same function, same arguments.
		const ctx = context();
		proto.setupEditorSubmitHandler.call(ctx);
		const custom: { onSubmit?: Ctx["defaultEditor"]["onSubmit"] } = { onSubmit: ctx.defaultEditor.onSubmit };
		await custom.onSubmit?.("see PASTE", { pastedSpans: [[4, 9]] });
		expect(ctx.pendingUserInputs).toEqual([{ text: "see PASTE", pastedSpans: [[4, 9]] }]);
	});
});

describe("the real editor and the submit handler together", () => {
	let previousKeybindings: ReturnType<typeof getKeybindings>;
	let keybindings: KeybindingsManager;
	let ui: TUI;
	beforeAll(() => initTheme("dark"));
	beforeEach(() => {
		previousKeybindings = getKeybindings();
		keybindings = new KeybindingsManager();
		setKeybindings(keybindings);
		ui = new TuiMainScreen(new VirtualTerminal());
	});
	afterEach(() => setKeybindings(previousKeybindings));

	const type = (editor: CustomEditor, text: string) => {
		for (const char of text) editor.handleInput(char);
	};

	it("Enter: a short and a long paste reach the queued submission as spans of the expanded text", async () => {
		const ctx = context();
		proto.setupEditorSubmitHandler.call(ctx);
		const editor = new CustomEditor(ui, getEditorTheme(), keybindings);
		editor.onSubmit = ctx.defaultEditor.onSubmit;
		const long = Array.from({ length: 12 }, (_, i) => `L${i}`).join("\n");
		type(editor, "a ");
		editor.handleInput("\x1b[200~short\x1b[201~");
		type(editor, " b ");
		editor.handleInput(`\x1b[200~${long}\x1b[201~`);
		editor.handleInput("\r");
		await Promise.resolve();
		const [entry] = ctx.pendingUserInputs;
		expect(entry?.text).toBe(`a short b ${long}`);
		expect((entry?.pastedSpans ?? []).map(([a, b]) => entry?.text.slice(a, b))).toEqual(["short", long]);
	});

	it("Alt+Enter while streaming: the spans come from the editor's expanded submission", async () => {
		const ctx = context();
		ctx.session.isStreaming = true;
		const editor = new CustomEditor(ui, getEditorTheme(), keybindings);
		ctx.editor = editor as unknown as Ctx["editor"];
		type(editor, "q ");
		editor.handleInput("\x1b[200~pasted bit\x1b[201~");
		await proto.handleFollowUp.call(ctx);
		const [, options] = ctx.session.prompt.mock.calls[0] as [string, { pastedSpans: Spans }];
		expect(ctx.session.prompt.mock.calls[0]?.[0]).toBe("q pasted bit");
		expect(options.pastedSpans).toEqual([[2, 12]]);
	});
});

describe("text that came back to the editor counts as pasted", () => {
	let previousKeybindings: ReturnType<typeof getKeybindings>;
	let keybindings: KeybindingsManager;
	let ui: TUI;
	beforeAll(() => initTheme("dark"));
	beforeEach(() => {
		previousKeybindings = getKeybindings();
		keybindings = new KeybindingsManager();
		setKeybindings(keybindings);
		ui = new TuiMainScreen(new VirtualTerminal());
	});
	afterEach(() => {
		setKeybindings(previousKeybindings);
		vi.mocked(readClipboardFilePaths).mockReset().mockResolvedValue(null);
		vi.mocked(readClipboardText).mockReset().mockResolvedValue("clip text");
	});

	const priv = InteractiveMode.prototype as unknown as Record<string, (...args: never[]) => unknown>;
	const helpers = () => ({
		clearAllQueues: priv.clearAllQueues,
		updatePendingMessagesDisplay: vi.fn(),
		showError: vi.fn(),
		showStatus: vi.fn(),
		ui: { requestRender: vi.fn(), stop: vi.fn(), start: vi.fn() },
	});
	const newEditor = () => new CustomEditor(ui, getEditorTheme(), keybindings);
	const type = (editor: CustomEditor, text: string) => {
		for (const char of text) editor.handleInput(char);
	};
	const spansOf = (editor: CustomEditor): string[] => {
		const { text, pastedSpans } = editor.getExpandedSubmission();
		return pastedSpans.map(([a, b]) => text.slice(a, b));
	};

	it("Ctrl+V of clipboard text records a span, and so does a clipboard file path", async () => {
		const editor = newEditor();
		const ctx = { ...helpers(), editor, isBashMode: false };
		type(editor, "see ");
		await (priv.handleClipboardPaste as (this: unknown) => Promise<void>).call(ctx);
		expect(editor.getText()).toBe("see clip text");
		expect(spansOf(editor)).toEqual(["clip text"]);

		vi.mocked(readClipboardFilePaths).mockResolvedValue(["/tmp/a.txt"]);
		type(editor, "!");
		await (priv.handleClipboardPaste as (this: unknown) => Promise<void>).call(ctx);
		expect(spansOf(editor)).toEqual(["clip text", " /tmp/a.txt"]);
	});

	it("setEditorText, fork text and tree text count as pasted in full", () => {
		const editor = newEditor();
		const ctx = { ...helpers(), editor, ui: { requestRender: vi.fn() } };
		const uiContext = (
			priv.createExtensionUIContext as (this: unknown) => { setEditorText(text: string): void }
		).call(ctx);
		uiContext.setEditorText("from an extension");
		expect(spansOf(editor)).toEqual(["from an extension"]);
		uiContext.setEditorText("");
		expect(editor.getExpandedSubmission().pastedSpans).toEqual([]);
	});

	it("a message submitted while startup is in progress keeps its spans in the editor", () => {
		const editor = newEditor();
		const ctx = { ...helpers(), editor };
		(priv.handleStartupSubmit as (this: unknown, text: string, o?: { pastedSpans?: Spans }) => void).call(
			ctx,
			"go PASTE",
			{ pastedSpans: [[3, 8]] },
		);
		expect(spansOf(editor)).toEqual(["PASTE"]);
		expect(ctx.showStatus).toHaveBeenCalled();
	});

	it("dequeue: session-queued messages are pasted in full, compaction-queued ones keep their spans shifted", () => {
		const editor = newEditor();
		type(editor, "cur ");
		editor.handleInput("\x1b[200~PASTE\x1b[201~");
		const ctx = {
			...helpers(),
			editor,
			session: { clearQueue: () => ({ steering: ["sess"], followUp: [] }), abort: vi.fn() },
			compactionQueuedMessages: [{ text: "b PASTE", mode: "followUp", pastedSpans: [[2, 7]] }],
		};
		const restored = (priv.restoreQueuedMessagesToEditor as (this: unknown) => number).call(ctx);
		expect(restored).toBe(2);
		expect(editor.getText()).toBe("sess\n\nb PASTE\n\ncur PASTE");
		expect(spansOf(editor)).toEqual(["sess", "PASTE", "PASTE"]);
	});

	it("external editor: spans shift with the edit and a touched span grows over what replaced it", async () => {
		const run = async (after: string): Promise<string[]> => {
			const editor = newEditor();
			type(editor, "go ");
			editor.handleInput("\x1b[200~PASTE\x1b[201~");
			type(editor, " now");
			vi.mocked(editInExternalEditor).mockResolvedValue({ status: "complete", content: after } as never);
			const ctx = { ...helpers(), editor, settingsManager: { getExternalEditorCommand: () => "ed" } };
			await (priv.handleOpenExternalEditor as (this: unknown) => Promise<void>).call(ctx);
			expect(editor.getText()).toBe(after);
			return spansOf(editor);
		};
		expect(await run("# title\ngo PASTE now")).toEqual(["PASTE"]);
		expect(await run("go PASTE now, please")).toEqual(["PASTE"]);
		expect(await run("go PQ now")).toEqual(["PQ"]);
		expect(await run("go PASxxTE now")).toEqual(["PASxxTE"]);
		expect(await run("go typed now")).toEqual(["typed"]);
	});

	it("replacing the editor component hands the spans to the new editor", () => {
		const oldEditor = newEditor();
		type(oldEditor, "go ");
		oldEditor.handleInput("\x1b[200~PASTE\x1b[201~");
		const fresh = { setText: vi.fn(), handleInput: vi.fn(), render: () => [], invalidate: () => {} };
		const defaultEditor = {
			onSubmit: undefined,
			onChange: undefined,
			borderColor: (t: string) => t,
			getPaddingX: () => 0,
			getAutocompleteMaxVisible: () => 5,
			actionHandlers: new Map(),
			setText: vi.fn(),
		};
		const ctx = {
			...helpers(),
			editor: oldEditor,
			defaultEditor,
			extensionDialogs: [],
			disposeActiveSelector: vi.fn(),
			editorContainer: { clear: vi.fn(), addChild: vi.fn() },
			keybindings,
			autocompleteProvider: undefined,
			activeStatusIndicator: undefined,
			ui: { requestRender: vi.fn(), setFocus: vi.fn() },
			editorComponentFactory: undefined,
		};
		(priv.setCustomEditorComponent as (this: unknown, f: unknown) => void).call(ctx, () => fresh);
		expect(fresh.setText).toHaveBeenCalledWith("go PASTE", { pastedSpans: [[3, 8]] });
		(priv.setCustomEditorComponent as (this: unknown, f: unknown) => void).call(
			{ ...ctx, editor: oldEditor },
			undefined,
		);
		expect(defaultEditor.setText).toHaveBeenCalledWith("go PASTE", { pastedSpans: [[3, 8]] });
	});
});
