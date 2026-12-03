import { describe, expect, test } from "vitest";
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
