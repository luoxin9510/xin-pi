import { describe, expect, test, vi } from "vitest";
import type { AutocompleteProvider } from "xpi-tui";
import type { Skill } from "../src/core/skills.ts";
import { createSyntheticSourceInfo } from "../src/core/source-info.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";

function skill(name: string, extra: Partial<Skill> = {}, source = "claude-user"): Skill {
	const filePath = `/claude/skills/${name}/SKILL.md`;
	return {
		name,
		description: `The ${name} skill.`,
		filePath,
		baseDir: `/claude/skills/${name}`,
		sourceInfo: createSyntheticSourceInfo(filePath, { source, scope: "user" }),
		disableModelInvocation: false,
		allowedTools: [],
		...extra,
	};
}

describe("skill commands in the interactive autocomplete", () => {
	test("hide user-invocable: false skills, show argument-hint and the Claude source label", async () => {
		const proto = InteractiveMode.prototype as unknown as Record<string, unknown>;
		const skills = [
			skill("visible", { argumentHint: "[file]" }),
			skill("model-only", { userInvocable: false }),
			skill("from-plugin", {}, "claude-plugin"),
		];
		const fakeThis = {
			session: {
				scopedModels: [],
				modelRuntime: { getAvailableSnapshot: () => [] },
				promptTemplates: [],
				extensionRunner: { getRegisteredCommands: () => [] },
				resourceLoader: { getSkills: () => ({ skills }) },
			},
			settingsManager: { getEnableSkillCommands: () => true },
			skillCommands: new Map<string, string>(),
			sessionManager: { getCwd: () => "/tmp" },
			fdPath: null,
			prefixAutocompleteDescription: proto.prefixAutocompleteDescription,
			getAutocompleteSourceTag: proto.getAutocompleteSourceTag,
		};
		const provider = (proto.createBaseAutocompleteProvider as (this: typeof fakeThis) => AutocompleteProvider).call(
			fakeThis,
		);
		const suggestions = await provider.getSuggestions(["/skill:"], 0, 7, { signal: new AbortController().signal });
		const items = suggestions?.items ?? [];
		expect(items.map((item) => item.value).sort()).toEqual(["skill:from-plugin", "skill:visible"]);
		expect(items.find((item) => item.value === "skill:visible")?.description).toBe(
			"[u:claude-user] [file] - The visible skill.",
		);
		expect(items.find((item) => item.value === "skill:from-plugin")?.description).toBe(
			"[u:claude-plugin] The from-plugin skill.",
		);
	});
});

describe("refused /skill: commands in the interactive mode", () => {
	const proto = InteractiveMode.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
	const refusal = 'Skill "model-only" cannot be run as a command (user-invocable: false). The model loads it itself.';

	test("a refusal while streaming (steer or follow-up) is shown, not thrown", async () => {
		for (const behavior of ["steer", "followUp"]) {
			const showError = vi.fn();
			const prompt = vi.fn().mockRejectedValue(new Error(refusal));
			const fakeThis = { session: { prompt }, showError };
			await expect(
				proto.promptWhileStreaming.call(fakeThis, "/skill:model-only", behavior, []),
			).resolves.toBeUndefined();
			expect(prompt).toHaveBeenCalledWith("/skill:model-only", { streamingBehavior: behavior });
			expect(showError).toHaveBeenCalledWith(refusal);
		}
	});

	test("the compaction queue drops a refused message with a notice instead of re-queueing it", async () => {
		const showError = vi.fn();
		const prompt = vi.fn().mockResolvedValue(undefined);
		const fakeThis = {
			compactionQueuedMessages: [{ text: "/skill:model-only x", mode: "steer", pastedSpans: [] }],
			session: {
				getSkillCommandRefusal: (text: string) => (text.startsWith("/skill:model-only") ? refusal : undefined),
				prompt,
				clearQueue: vi.fn(),
			},
			showError,
			updatePendingMessagesDisplay: vi.fn(),
			isExtensionCommand: () => false,
		};
		await proto.flushCompactionQueue.call(fakeThis, {});
		expect(showError).toHaveBeenCalledTimes(1);
		expect(showError).toHaveBeenCalledWith(refusal);
		expect(prompt).not.toHaveBeenCalled();
		expect(fakeThis.compactionQueuedMessages).toEqual([]);
	});
});
