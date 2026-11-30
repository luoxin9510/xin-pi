import { describe, expect, it } from "vitest";
import { MAX_COMPILED_TEMPLATE_BYTES, selectTemplates } from "../src/extensions/codemode/template-select.ts";
import type { CodemodeTemplate } from "../src/extensions/codemode/templates.ts";

function fake(name: string, wrapped: string): CodemodeTemplate {
	return { name, rawName: name, wrapped } as unknown as CodemodeTemplate;
}

describe("selectTemplates", () => {
	it("gives a script that names no template none, and a script that names one only that one", () => {
		const templates = [fake("a", "x"), fake("b", "y")];
		expect(selectTemplates("return 1", templates).enabled).toBe(false);
		const named = selectTemplates("return templates.a({})", templates);
		expect(named.compiled.map((template) => template.name)).toEqual(["a"]);
		expect(named.table).toHaveLength(2);
	});

	it("counts the compiled source in UTF-8 bytes, not characters", () => {
		// Each source is 100k characters of two bytes: 200 KB each, so only one fits under 256 KiB, though
		// two together have fewer than 256k characters.
		const wide = "é".repeat(100_000);
		expect(wide.length * 2).toBeLessThan(MAX_COMPILED_TEMPLATE_BYTES * 2);
		const selection = selectTemplates("return templates[name]({})", [fake("a", wide), fake("b", wide)]);
		expect(selection.compiled.map((template) => template.name)).toEqual(["a"]);
		expect(selection.table.find((entry) => entry.path.at(-1) === "b")).toMatchObject({
			reason: expect.stringContaining("limit"),
		});
	});
});
