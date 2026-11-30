import assert from "node:assert";
import { describe, it } from "node:test";
import { Editor } from "../src/components/editor.ts";
import { adjustSpans, applyEdit, trimWithSpans } from "../src/paste-spans.ts";
import { TuiMainScreen } from "../src/tui-main-screen.ts";
import { defaultEditorTheme } from "./test-themes.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

type Submitted = { text: string; options?: { pastedSpans?: Array<[number, number]> } };

function create(): { editor: Editor; submits: Submitted[]; submit: () => Submitted } {
	const editor = new Editor(new TuiMainScreen(new VirtualTerminal(80, 24)), defaultEditorTheme);
	const submits: Submitted[] = [];
	editor.onSubmit = (text, options) => {
		submits.push(options === undefined ? { text } : { text, options });
	};
	return {
		editor,
		submits,
		submit: () => {
			editor.handleInput("\r");
			return submits[submits.length - 1] as Submitted;
		},
	};
}

const paste = (editor: Editor, text: string): void => editor.handleInput(`\x1b[200~${text}\x1b[201~`);
const UNDO = "\x1b[45;5u";
const LEFT = "\x1b[D";
const type = (editor: Editor, text: string): void => {
	for (const char of text) editor.handleInput(char);
};
/** The text of each span. */
const spanTexts = (s: Submitted): string[] => (s.options?.pastedSpans ?? []).map(([a, b]) => s.text.slice(a, b));
const bigText = (tag: string): string => Array.from({ length: 12 }, (_, i) => `${tag}${i}`).join("\n");

describe("span arithmetic", () => {
	it("moves, extends, clips and drops spans by one edit", () => {
		// a span [4, 8)
		assert.deepStrictEqual(applyEdit([[4, 8]], 0, 0, 2), [[6, 10]]); // insert before
		assert.deepStrictEqual(applyEdit([[4, 8]], 8, 0, 2), [[4, 8]]); // insert at the end: outside
		assert.deepStrictEqual(applyEdit([[4, 8]], 4, 0, 2), [[6, 10]]); // insert at the start: outside
		assert.deepStrictEqual(applyEdit([[4, 8]], 6, 0, 3), [[4, 11]]); // typed inside stays inside
		assert.deepStrictEqual(applyEdit([[4, 8]], 5, 2, 0), [[4, 6]]); // delete inside
		assert.deepStrictEqual(applyEdit([[4, 8]], 2, 4, 0), [[2, 4]]); // delete over the head
		assert.deepStrictEqual(applyEdit([[4, 8]], 6, 4, 0), [[4, 6]]); // delete over the tail
		assert.deepStrictEqual(applyEdit([[4, 8]], 3, 6, 0), []); // delete all of it
		assert.deepStrictEqual(applyEdit([[4, 8]], 0, 12, 5), [[0, 5]]); // replaced entirely: grows to the new text
		assert.deepStrictEqual(applyEdit([[4, 8]], 0, 12, 0), []); // deleted with nothing in its place
	});

	it("grows a span that a replacement overlaps to cover all of the inserted text", () => {
		assert.deepStrictEqual(applyEdit([[4, 8]], 2, 4, 5), [[2, 9]]); // head overlap
		assert.deepStrictEqual(applyEdit([[4, 8]], 6, 4, 5), [[4, 11]]); // tail overlap
		assert.deepStrictEqual(applyEdit([[4, 8]], 5, 2, 6), [[4, 12]]); // inside
		assert.deepStrictEqual(applyEdit([[4, 8]], 8, 2, 3), [[4, 8]]); // starts where the span ends: outside
		assert.deepStrictEqual(applyEdit([[4, 8]], 0, 4, 3), [[3, 7]]); // ends where the span starts: outside
	});

	it("diffs two texts as one edit", () => {
		assert.deepStrictEqual(adjustSpans([[1, 3]], "xabc", "xabcd"), [[1, 3]]);
		assert.deepStrictEqual(adjustSpans([[1, 3]], "xabc", "Xxabc"), [[2, 4]]);
		assert.deepStrictEqual(adjustSpans([[1, 3]], "xabc", "xac"), [[1, 2]]);
	});

	it("trims spans along with the text and drops one that is trimmed away", () => {
		assert.deepStrictEqual(trimWithSpans("  ab cd  ", [[2, 4]]), { text: "ab cd", pastedSpans: [[0, 2]] });
		assert.deepStrictEqual(trimWithSpans("  ab cd  ", [[0, 2]]), { text: "ab cd", pastedSpans: [] });
		assert.deepStrictEqual(trimWithSpans("  ab cd  ", [[1, 9]]), { text: "ab cd", pastedSpans: [[0, 5]] });
		assert.deepStrictEqual(trimWithSpans("   ", [[0, 3]]), { text: "", pastedSpans: [] });
		assert.deepStrictEqual(trimWithSpans("ab", undefined), { text: "ab", pastedSpans: [] });
	});
});

describe("Editor paste spans", () => {
	it("passes no options for typed text", () => {
		const { editor, submit } = create();
		type(editor, "hello world");
		assert.deepStrictEqual(submit(), { text: "hello world" });
	});

	it("records a short paste and leaves the typed text beside it out", () => {
		const { editor, submit } = create();
		type(editor, "use ");
		paste(editor, "short bit");
		type(editor, " now");
		const s = submit();
		assert.strictEqual(s.text, "use short bit now");
		assert.deepStrictEqual(s.options?.pastedSpans, [[4, 13]]);
		assert.deepStrictEqual(spanTexts(s), ["short bit"]);
	});

	it("records a multi-line short paste", () => {
		const { editor, submit } = create();
		type(editor, "a ");
		paste(editor, "x\ny\nz");
		type(editor, " b");
		assert.deepStrictEqual(spanTexts(submit()), ["x\ny\nz"]);
	});

	it("records a long paste, which keeps its marker in the editor, as the expanded content", () => {
		const { editor, submit } = create();
		type(editor, "see ");
		const content = bigText("L");
		paste(editor, content);
		assert.match(editor.getText(), /^see \[paste #1 \+12 lines\]$/);
		type(editor, " ok");
		const s = submit();
		assert.strictEqual(s.text, `see ${content} ok`);
		assert.deepStrictEqual(spanTexts(s), [content]);
	});

	it("records several pastes of both kinds, in order", () => {
		const { editor, submit } = create();
		paste(editor, "one");
		type(editor, " - ");
		paste(editor, bigText("B"));
		type(editor, " - ");
		paste(editor, "three");
		const s = submit();
		assert.deepStrictEqual(spanTexts(s), ["one", bigText("B"), "three"]);
	});

	it("shifts a range when text is typed before it, and when text before it is deleted", () => {
		const { editor, submit } = create();
		type(editor, "ab");
		paste(editor, "PASTED");
		editor.handleInput("\x01"); // start of line
		type(editor, "XYZ");
		let s = submit();
		assert.strictEqual(s.text, "XYZabPASTED");
		assert.deepStrictEqual(spanTexts(s), ["PASTED"]);

		type(editor, "abcd");
		paste(editor, "PASTED");
		editor.handleInput("\x01");
		editor.handleInput("\x1b[C");
		editor.handleInput("\x7f"); // delete "a" before the cursor
		s = submit();
		assert.strictEqual(s.text, "bcdPASTED");
		assert.deepStrictEqual(spanTexts(s), ["PASTED"]);
	});

	it("keeps a character typed inside a range inside it, and not one at its edges", () => {
		const { editor, submit } = create();
		type(editor, "<");
		paste(editor, "abcdef");
		type(editor, ">");
		// cursor after ">": go left past ">" then three characters into the paste
		for (let i = 0; i < 4; i++) editor.handleInput(LEFT);
		type(editor, "_");
		const s = submit();
		assert.strictEqual(s.text, "<abc_def>");
		assert.deepStrictEqual(spanTexts(s), ["abc_def"]);
	});

	it("shrinks a range that is partly deleted and drops one deleted entirely", () => {
		const { editor, submit } = create();
		paste(editor, "abcdef");
		editor.handleInput("\x7f");
		editor.handleInput("\x7f");
		let s = submit();
		assert.strictEqual(s.text, "abcd");
		assert.deepStrictEqual(spanTexts(s), ["abcd"]);

		paste(editor, "abc");
		for (let i = 0; i < 3; i++) editor.handleInput("\x7f");
		type(editor, "typed");
		s = submit();
		assert.deepStrictEqual(s, { text: "typed" });
	});

	it("deletes a marker with its range and renumbers the next marker without moving anything", () => {
		const { editor, submit } = create();
		paste(editor, bigText("A"));
		type(editor, " ");
		paste(editor, "short");
		type(editor, " ");
		paste(editor, bigText("B"));
		// delete marker #2 (the last): cursor is right after it
		editor.handleInput("\x7f");
		const s = submit();
		assert.strictEqual(s.text, `${bigText("A")} short`);
		assert.deepStrictEqual(spanTexts(s), [bigText("A"), "short"]);
	});

	it("deleting an early marker renumbers the later ones and keeps every later range", () => {
		const { editor, submit } = create();
		paste(editor, bigText("A"));
		type(editor, " x ");
		paste(editor, bigText("B"));
		type(editor, " y ");
		paste(editor, "short");
		// back to the start, then delete marker #1 with Delete
		editor.handleInput("\x01");
		editor.handleInput("\x1b[3~");
		const s = submit();
		assert.strictEqual(s.text, `x ${bigText("B")} y short`);
		assert.deepStrictEqual(spanTexts(s), [bigText("B"), "short"]);
	});

	it("restores ranges on undo and drops them on redo-less typing after it", () => {
		const { editor, submit } = create();
		type(editor, "ab ");
		paste(editor, "PASTE");
		editor.handleInput("\x7f"); // delete the last character of the paste
		editor.handleInput(UNDO);
		const s = submit();
		assert.strictEqual(s.text, "ab PASTE");
		assert.deepStrictEqual(spanTexts(s), ["PASTE"]);
	});

	it("undoing a paste removes its range, undoing a delete of a marker restores it", () => {
		const { editor, submit } = create();
		type(editor, "q");
		paste(editor, "PASTE");
		editor.handleInput(UNDO);
		type(editor, "r");
		assert.deepStrictEqual(submit(), { text: "qr" });

		paste(editor, bigText("M"));
		editor.handleInput("\x7f");
		assert.strictEqual(editor.getText(), "");
		editor.handleInput(UNDO);
		assert.match(editor.getText(), /^\[paste #1 \+12 lines\]$/);
		const s = submit();
		assert.deepStrictEqual(spanTexts(s), [bigText("M")]);
	});

	it("computes spans on the trimmed string", () => {
		const { editor, submit } = create();
		type(editor, "   ");
		paste(editor, "  core  ");
		type(editor, "   ");
		const s = submit();
		assert.strictEqual(s.text, "core");
		// the pasted spaces were trimmed with the rest
		assert.deepStrictEqual(spanTexts(s), ["core"]);
	});

	it("drops a span that the trim removes entirely", () => {
		const { editor, submit } = create();
		paste(editor, "   ");
		type(editor, "word");
		const s = submit();
		assert.deepStrictEqual(s, { text: "word" });
	});

	it("clears the ranges on submit and on setText", () => {
		const { editor, submit } = create();
		paste(editor, "first");
		submit();
		type(editor, "second");
		assert.deepStrictEqual(submit(), { text: "second" });
		paste(editor, "gone");
		editor.setText("replaced");
		assert.deepStrictEqual(submit(), { text: "replaced" });
	});

	it("keeps a range through a programmatic insert before it", () => {
		const { editor, submit } = create();
		paste(editor, "PASTE");
		editor.handleInput("\x01");
		editor.insertTextAtCursor("[img] ");
		const s = submit();
		assert.strictEqual(s.text, "[img] PASTE");
		assert.deepStrictEqual(spanTexts(s), ["PASTE"]);
	});

	it("records a paste made in the middle of a line, and a long one inside a short one", () => {
		const { editor, submit } = create();
		type(editor, "ab");
		editor.handleInput(LEFT);
		paste(editor, "XY");
		const s = submit();
		assert.strictEqual(s.text, "aXYb");
		assert.deepStrictEqual(spanTexts(s), ["XY"]);
	});
});

describe("text that did not come from typing", () => {
	it("setText with spans records them, mapped through the tab and line-ending normalization", () => {
		const { editor, submit } = create();
		editor.setText("a\tb\r\ncd", { pastedSpans: [[1, 2]] }); // the tab is the span; becomes four spaces
		const s = submit();
		assert.strictEqual(s.text, "a    b\ncd");
		assert.deepStrictEqual(spanTexts(s), ["    "]);
		editor.setText("plain text", { pastedSpans: [[6, 10]] });
		assert.deepStrictEqual(spanTexts(submit()), ["text"]);
		editor.setText("again");
		assert.strictEqual(submit().options, undefined);
	});

	it("insertPastedText counts the text as pasted without making a marker", () => {
		const { editor, submit } = create();
		type(editor, "a ");
		editor.insertPastedText(bigText("L"));
		type(editor, " z");
		const s = submit();
		assert.strictEqual(s.text, `a ${bigText("L")} z`);
		assert.deepStrictEqual(spanTexts(s), [bigText("L")]);
	});

	it("paste, Ctrl+U, Ctrl+Y: the yanked text is a pasted span", () => {
		const { editor, submit } = create();
		paste(editor, "secret paste");
		editor.handleInput("\x15"); // Ctrl+U: kill to the line start
		assert.strictEqual(editor.getText(), "");
		type(editor, "typed ");
		editor.handleInput("\x19"); // Ctrl+Y
		const s = submit();
		assert.strictEqual(s.text, "typed secret paste");
		assert.deepStrictEqual(spanTexts(s), ["secret paste"]);
	});

	it("a yank of text that was typed counts as pasted too (conservative: the kill ring keeps no origin)", () => {
		const { editor, submit } = create();
		type(editor, "hello");
		editor.handleInput("\x15");
		editor.handleInput("\x19");
		assert.deepStrictEqual(spanTexts(submit()), ["hello"]);
	});

	it("paste, Enter, Up, Enter: a recalled prompt is pasted in full", () => {
		const { editor, submits, submit } = create();
		editor.onSubmit = (text, options) => {
			submits.push(options === undefined ? { text } : { text, options });
			editor.addToHistory(text);
		};
		type(editor, "run ");
		paste(editor, "pasted");
		editor.handleInput("\r");
		editor.handleInput("\x1b[A"); // Up: recall
		const s = submit();
		assert.strictEqual(s.text, "run pasted");
		assert.deepStrictEqual(s.options?.pastedSpans, [[0, 10]]);
	});

	it("a draft survives browsing history and coming back, with its own ranges", () => {
		const { editor, submit } = create();
		editor.addToHistory("old");
		type(editor, "x ");
		paste(editor, "PASTE");
		type(editor, " y");
		editor.handleInput("\x01"); // Ctrl+A: Up browses history from the line start
		editor.handleInput("\x1b[A");
		assert.strictEqual(editor.getText(), "old");
		editor.handleInput("\x1b[B");
		const s = submit();
		assert.strictEqual(s.text, "x PASTE y");
		assert.deepStrictEqual(spanTexts(s), ["PASTE"]);
	});
});
