import { describe, expect, it } from "vitest";
import { CLAIM_PATTERNS, claimsToRemember } from "../src/extensions/memory/claim.ts";

describe("claimsToRemember", () => {
	it.each([
		"I'll remember that.",
		"I will remember to use tabs.",
		"Got it. I’ll keep that in mind.",
		"I've noted it.",
		"Noted for next time.",
		"I'll always remember this.",
		"好的，记住了。",
		"我会记住你的偏好。",
		"记下了，以后都按这个来。",
		"下次会先问你。",
		"好的，我记住了",
		"我会记住的",
		"记下了，以后都按你说的做",
		"下次会先跑测试",
		'The monitor is 27" wide.\nGot it, I\'ll remember that.\nSet "x" in config.',
		"没问题我会记住这个。",
		"I can't promise it, but I'll remember that.",
		"我不保证；但我会记住。",
		"It's fine, I'll remember it's your call.",
	])("matches %s", (text) => {
		expect(claimsToRemember(text)).toBe(true);
	});

	it.each([
		"I won't remember that.",
		"I can't promise I'll remember it.",
		"I will not remember it.",
		'You said "I\'ll remember this".',
		"> I'll remember this\nthat is your text",
		"Use `I'll remember` as the string.",
		"我不会记住这个。",
		"我无法保证会记住。",
		"「我会记住」是你写的。",
		"下次会议在周五。",
		"下次会话启动时会重新加载索引。",
		"这个函数下次会被调用时缓存命中。",
		"以后都按需加载模块，启动更快。",
		"你记住了吗？",
		"You said 'I'll remember this' earlier.",
		"下次会更好。",
		"I can't say that, but I won't remember it.",
		"Here is the plan.",
	])("does not match %s", (text) => {
		expect(claimsToRemember(text)).toBe(false);
	});

	it("keeps the phrases in one table of non-global patterns", () => {
		expect(CLAIM_PATTERNS.length).toBeGreaterThan(5);
		for (const pattern of CLAIM_PATTERNS) expect(pattern.global).toBe(false);
	});
});
