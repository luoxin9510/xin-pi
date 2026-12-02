import { expect, it } from "vitest";
import { getBuiltinModels } from "../src/providers/all.ts";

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

// Prices and zero-price gaps come from upstream and change, so the tests assert how the catalog
// treats them (shared ids agree across both plans; a price is all or nothing), not their values.
it("uses the same API-equivalent reference costs on both Coding Plan catalogs", () => {
	const international = new Map(getBuiltinModels("zai").map((model) => [model.id, model]));
	const shared = getBuiltinModels("zai-coding-cn").filter((model) => international.has(model.id));

	expect(shared.length).toBeGreaterThan(0);
	for (const model of shared) {
		expect(model.cost, model.id).toEqual(international.get(model.id)?.cost);
	}
});

it("keeps a Coding Plan model without a matching API price at zero cost, never partly priced", () => {
	for (const provider of ["zai", "zai-coding-cn"] as const) {
		const models = getBuiltinModels(provider);
		expect(models.length).toBeGreaterThan(0);
		for (const { id, cost } of models) {
			const prices = [cost.input, cost.output, cost.cacheRead, cost.cacheWrite];
			const unpriced = prices.every((price) => price === 0);
			const priced = cost.input > 0 && cost.output > 0;
			expect(unpriced || priced, `${provider}/${id}`).toBe(true);
		}
	}
});
