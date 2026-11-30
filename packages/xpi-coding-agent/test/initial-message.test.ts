import { describe, expect, test } from "vitest";
import type { Args } from "../src/cli/args.ts";
import { buildInitialMessage } from "../src/cli/initial-message.ts";

function createArgs(messages: string[] = []): Args {
	return {
		messages: [...messages],
		fileArgs: [],
		unknownFlags: new Map(),
		resumeFlags: [],
		diagnostics: [],
	};
}

describe("buildInitialMessage", () => {
	test("merges piped stdin with the first CLI message into one prompt", () => {
		const parsed = createArgs(["Summarize the text given"]);
		const result = buildInitialMessage({
			parsed,
			stdinContent: "README contents\n",
		});

		expect(result.initialMessage).toBe("README contents\nSummarize the text given");
		expect(parsed.messages).toEqual([]);
	});

	test("uses stdin as the initial prompt when no CLI message is present", () => {
		const parsed = createArgs();
		const result = buildInitialMessage({
			parsed,
			stdinContent: "README contents",
		});

		expect(result.initialMessage).toBe("README contents");
		expect(parsed.messages).toEqual([]);
	});

	test("combines stdin, file text, and first CLI message in one prompt", () => {
		const parsed = createArgs(["Explain it", "Second message"]);
		const result = buildInitialMessage({
			parsed,
			stdinContent: "stdin\n",
			fileText: "file\n",
		});

		expect(result.initialMessage).toBe("stdin\nfile\nExplain it");
		expect(parsed.messages).toEqual(["Second message"]);
	});

	test("returns the spans of the stdin and file parts, and not of the typed message", () => {
		const parsed = createArgs(["Explain it"]);
		const result = buildInitialMessage({ parsed, stdinContent: "stdin\n", fileText: "file\n" });

		expect(result.initialMessage).toBe("stdin\nfile\nExplain it");
		// stdin and the file touch: one span
		expect(result.initialPastedSpans).toEqual([[0, 11]]);
	});

	test("returns a span for stdin alone, for a file alone, and for both around nothing", () => {
		const stdinOnly = buildInitialMessage({ parsed: createArgs(["Q"]), stdinContent: "abc" });
		expect(stdinOnly.initialMessage).toBe("abcQ");
		expect(stdinOnly.initialPastedSpans).toEqual([[0, 3]]);

		const fileOnly = buildInitialMessage({ parsed: createArgs(["Q"]), fileText: "file text" });
		expect(fileOnly.initialPastedSpans).toEqual([[0, 9]]);

		const noStdinText = buildInitialMessage({ parsed: createArgs(["Q"]), stdinContent: "" });
		expect(noStdinText.initialMessage).toBe("Q");
		expect(noStdinText.initialPastedSpans).toBeUndefined();
	});

	test("returns no spans when the message is typed on the command line only, and for no message at all", () => {
		expect(buildInitialMessage({ parsed: createArgs(["just typed"]) }).initialPastedSpans).toBeUndefined();
		const none = buildInitialMessage({ parsed: createArgs() });
		expect(none.initialMessage).toBeUndefined();
		expect(none.initialPastedSpans).toBeUndefined();
	});
});
