import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// A readdir that returns names in reverse order stands for a file system with no stable order.
vi.mock("fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("fs")>();
	return {
		...actual,
		readdirSync: ((...args: Parameters<typeof actual.readdirSync>) => {
			const result = (actual.readdirSync as (...a: unknown[]) => unknown)(...args);
			return Array.isArray(result) ? [...result].reverse() : result;
		}) as typeof actual.readdirSync,
	};
});

import { scanClaudeSkillChildren } from "../src/core/claude-skills.ts";

let root: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "xpi-claude-order-"));
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

it("sorts the user children by name regardless of the order readdir returns", () => {
	for (const name of ["m", "z", "a", "k"]) {
		mkdirSync(join(root, name));
		writeFileSync(join(root, name, "SKILL.md"), `---\nname: ${name}\ndescription: d\n---\n`);
	}
	expect(scanClaudeSkillChildren(root).map((file) => file.split("/").at(-2))).toEqual(["a", "k", "m", "z"]);
});
