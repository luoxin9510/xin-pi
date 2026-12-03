// The tick renderer and the chat component's spacer (spec xpi-loop, "Quiet ticks and folding", P13): a folded tick shows
// no lines, and no blank line stands for it; the head of a streak shows the count, read at render time.

import { beforeAll, describe, expect, it } from "vitest";
import type { CustomMessage } from "../src/core/messages.ts";
import type { QuietTable } from "../src/extensions/loop/quiet.ts";
import { createTickRenderer, quietLine } from "../src/extensions/loop/render.ts";
import { CustomMessageComponent } from "../src/modes/interactive/components/custom-message.ts";
import type { Theme } from "../src/modes/interactive/theme/theme.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";

const theme = { fg: (_c: string, t: string) => t, bg: (_c: string, t: string) => t } as unknown as Theme;
const options = { expanded: false, outputPad: 1, keyText: () => "", keyHint: () => "" };
const AT = new Date(2026, 11, 3, 14, 20).getTime();
const message = (n: number): CustomMessage<{ loopId: string; n: number; at: number }> => ({
	role: "custom",
	customType: "xpi.loop.tick",
	content: "tick text",
	display: true,
	details: { loopId: "L1", n, at: AT },
	timestamp: AT,
});
const plain = (lines: readonly string[]) => lines.map((l) => l.replace(/\x1b\[[0-9;]*m/g, ""));

describe("quiet tick renderer", () => {
	beforeAll(() => initTheme("dark"));

	it("shows a normal tick as one line, the head of a streak as the count, the rest as nothing", () => {
		let table: QuietTable = new Map();
		const render = createTickRenderer(() => table);
		const lines = (n: number) => plain(render(message(n), options, theme)?.render(80) ?? []);
		expect(lines(1).join("\n")).toContain("loop L1 · run 1 · 14:20");
		table = new Map([
			[
				"L1",
				new Map([
					[1, { head: true as const, total: 3, lastAt: AT }],
					[2, { head: false as const }],
					[3, { head: false as const }],
				]),
			],
		]);
		expect(lines(1).join("\n")).toContain("loop L1 · 3 quiet checks, last 14:20");
		expect(lines(2)).toEqual([]);
		expect(lines(3)).toEqual([]);
		// the same component, later: the count grows without a rebuild
		const component = render(message(1), options, theme);
		table = new Map([["L1", new Map([[1, { head: true as const, total: 4, lastAt: AT }]])]]);
		expect(plain(component?.render(80) ?? []).join("\n")).toContain("4 quiet checks");
		expect(quietLine("L1", 1, undefined)).toBe("loop L1 · 1 quiet check");
	});

	it("the chat leaves no spacer for a folded tick, and keeps its spacer for a shown one", () => {
		const table: QuietTable = new Map([["L1", new Map([[2, { head: false as const }]])]]);
		const render = createTickRenderer(() => table);
		const folded = new CustomMessageComponent(message(2) as CustomMessage<unknown>, render as never);
		expect(folded.render(80)).toEqual([]);
		const shown = new CustomMessageComponent(message(1) as CustomMessage<unknown>, render as never);
		const lines = plain(shown.render(80));
		expect(lines[0].trim()).toBe("");
		expect(lines.join("\n")).toContain("loop L1 · run 1");
	});
});
