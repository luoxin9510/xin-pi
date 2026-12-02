import { expect, it } from "vitest";
import { getBuiltinModel, getBuiltinModels } from "../src/providers/all.ts";

// Asserts the catalog wiring (endpoint, API, compat) and the shape of a vision model, not
// upstream prices or limits: models.dev retires entries (GLM-4.6V left on 2026-12-02), so
// the model is chosen by capability.
it("exposes a vision reasoning model on the China Coding Plan catalog", () => {
	const model = getBuiltinModels("zai-coding-cn").find((candidate) => candidate.input.includes("image"));

	expect(model).toMatchObject({
		provider: "zai-coding-cn",
		api: "openai-completions",
		baseUrl: "https://open.bigmodel.cn/api/coding/paas/v4",
		reasoning: true,
		input: expect.arrayContaining(["text", "image"]),
		compat: {
			maxTokensField: "max_tokens",
			thinkingFormat: "zai",
			zaiToolStream: true,
		},
	});
});

it("uses API-equivalent reference costs for Coding Plan models", () => {
	expect(getBuiltinModel("zai", "glm-5.2").cost).toEqual({
		input: 1.4,
		output: 4.4,
		cacheRead: 0.26,
		cacheWrite: 0,
	});
	for (const provider of ["zai", "zai-coding-cn"] as const) {
		expect(getBuiltinModel(provider, "glm-5.3").cost).toEqual({
			input: 1.4,
			output: 4.4,
			cacheRead: 0.26,
			cacheWrite: 0,
		});
	}
});

it("keeps zero costs for Coding Plan models without a matching API price", () => {
	const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

	expect(getBuiltinModel("zai", "glm-5.2-highspeed").cost).toEqual(zeroCost);

	expect(getBuiltinModel("zai", "glm-5.3-highspeed").cost).toEqual(zeroCost);
	expect(getBuiltinModel("zai-coding-cn", "glm-5.4").cost).toEqual(zeroCost);
});
