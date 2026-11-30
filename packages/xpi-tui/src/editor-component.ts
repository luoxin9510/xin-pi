import type { AutocompleteProvider } from "./autocomplete.ts";
import type { Component } from "./tui.ts";

/**
 * Interface for custom editor components.
 *
 * This allows extensions to provide their own editor implementation
 * (e.g., vim mode, emacs mode, custom keybindings) while maintaining
 * compatibility with the core application.
 */
export interface EditorComponent extends Component {
	// =========================================================================
	// Core text access (required)
	// =========================================================================

	/** Get the current text content */
	getText(): string;

	/**
	 * Set the text content. `options.pastedSpans` marks `[start, end)` ranges of `text` as pasted (text that did not come
	 * from the user's typing); an editor with no paste concept ignores it.
	 */
	setText(text: string, options?: { pastedSpans?: Array<[number, number]> }): void;

	/** Handle raw terminal input (key presses, paste sequences, etc.) */
	handleInput(data: string): void;

	// =========================================================================
	// Callbacks (required)
	// =========================================================================

	/**
	 * Called when user submits (e.g., Enter key). `options.pastedSpans` lists the `[start, end)` ranges of `text` (as
	 * passed, after any trim) that the user pasted, short or long; an editor with no paste concept omits it.
	 */
	onSubmit?: (text: string, options?: { pastedSpans?: Array<[number, number]> }) => void;

	/** Called when text changes */
	onChange?: (text: string) => void;

	// =========================================================================
	// History support (optional)
	// =========================================================================

	/** Add text to history for up/down navigation */
	addToHistory?(text: string): void;

	// =========================================================================
	// Advanced text manipulation (optional)
	// =========================================================================

	/** Insert text at current cursor position */
	insertTextAtCursor?(text: string): void;

	/** Like `insertTextAtCursor`, and the inserted text counts as pasted (Ctrl+V clipboard paste). */
	insertPastedText?(text: string): void;

	/**
	 * Get text with any markers expanded (e.g., paste markers).
	 * Falls back to getText() if not implemented.
	 */
	getExpandedText?(): string;

	/**
	 * Like `getExpandedText()`, with the `[start, end)` ranges of the expanded text that the user pasted. Used where a
	 * message is sent without going through `onSubmit` (Alt+Enter follow-up). When it is missing, the text counts as typed.
	 */
	getExpandedSubmission?(): { text: string; pastedSpans: Array<[number, number]> };

	// =========================================================================
	// Autocomplete support (optional)
	// =========================================================================

	/** Set the autocomplete provider */
	setAutocompleteProvider?(provider: AutocompleteProvider): void;

	// =========================================================================
	// Appearance (optional)
	// =========================================================================

	/** Border color function */
	borderColor?: (str: string) => string;

	/** Set horizontal padding */
	setPaddingX?(padding: number): void;

	/** Set max visible items in autocomplete dropdown */
	setAutocompleteMaxVisible?(maxVisible: number): void;
}
