import type { Model } from "../src/types.ts";

/**
 * A budget-thinking Anthropic model for tests that only need "some Anthropic
 * model". It is a fixture, not a catalog read: the generated catalog is
 * refreshed from models.dev, which retires old ids (claude-sonnet-4-5 was
 * dropped on 2026-12-02), so a test that read it by id would break without any
 * change in this repository. Keep in sync with its twin, packages/xpi-coding-agent/test/anthropic-test-model.ts (separate
 * packages cannot import each other's tests). Returns a fresh copy so tests may mutate it.
 */
export function anthropicBudgetModel(): Model<"anthropic-messages"> {
	return {
		id: "claude-sonnet-4-5",
		name: "Claude Sonnet 4.5",
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "https://api.anthropic.com",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
		contextWindow: 200000,
		maxTokens: 64000,
		compat: { supportsStrictTools: true },
		promptCache: { short: 300, long: 3600 },
	};
}
