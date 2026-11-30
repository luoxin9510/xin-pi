import { describe, expect, it } from "vitest";
import { getRenderablePreviewInput } from "../src/core/tools/renderers/edit.ts";

describe("getRenderablePreviewInput", () => {
	const edits = [{ oldText: "a", newText: "b" }];

	it("accepts an array of edits", () => {
		expect(getRenderablePreviewInput({ path: "f.ts", edits })).toEqual({ path: "f.ts", edits });
	});

	it("parses edits sent as a JSON string", () => {
		expect(getRenderablePreviewInput({ path: "f.ts", edits: JSON.stringify(edits) })).toEqual({
			path: "f.ts",
			edits,
		});
	});

	it("rejects an unparseable or malformed string", () => {
		expect(getRenderablePreviewInput({ path: "f.ts", edits: "not json" })).toBeNull();
		expect(getRenderablePreviewInput({ path: "f.ts", edits: JSON.stringify([{ oldText: 1 }]) })).toBeNull();
	});
});
