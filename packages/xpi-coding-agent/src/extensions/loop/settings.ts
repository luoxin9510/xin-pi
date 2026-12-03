/** The `"loop"` settings (spec xpi-loop, "Caps and settings"): what a session reads of them. */

import { SETTINGS_DEFAULTS } from "../../core/settings-defaults.ts";

export interface LoopSettings {
	enabled: boolean;
	minIntervalSeconds: number;
	maxActive: number;
	expiryHours: number;
	maxIterations: number;
	warnings: string[];
}

interface Block {
	enabled?: unknown;
	minIntervalSeconds?: unknown;
	maxActive?: unknown;
	expiryHours?: unknown;
	maxIterations?: unknown;
}

type Key = "minIntervalSeconds" | "maxActive" | "expiryHours" | "maxIterations";

/** The range each number may take; a value outside it is clamped (and said). */
const RANGE: Record<Key, [number, number]> = {
	minIntervalSeconds: [10, 86_400],
	maxActive: [1, 5],
	expiryHours: [1, 720],
	maxIterations: [1, 1000],
};

const block = (v: unknown): Block => (v && typeof v === "object" ? (v as Block) : {});

/**
 * `user` is the user's `loop` block, `merged` the one in the merged settings (a project's keys over the user's).
 * `enabled`: off when either is false. A project can only tighten: `minIntervalSeconds` is the higher of the two,
 * `maxActive`, `expiryHours` and `maxIterations` the lower. A value that is not a number, or outside its range, is
 * clamped (not a number: the default), with a warning.
 */
export function readLoopSettings(user: unknown, merged: unknown): LoopSettings {
	const u = block(user);
	const m = block(merged);
	const warnings: string[] = [];
	const read = (key: Key, v: unknown, where: string): number => {
		const fallback = SETTINGS_DEFAULTS.loop[key];
		if (v === undefined) return fallback;
		const [min, max] = RANGE[key];
		if (typeof v !== "number" || !Number.isFinite(v)) {
			warnings.push(`loop.${key} in ${where} settings is ${JSON.stringify(v)}: using ${fallback}`);
			return fallback;
		}
		const clamped = Math.min(max, Math.max(min, Math.round(v)));
		if (clamped !== v) warnings.push(`loop.${key} in ${where} settings is ${v}: using ${clamped} (${min} to ${max})`);
		return clamped;
	};
	const both = (key: Key, pick: (a: number, b: number) => number): number => {
		const fromUser = read(key, u[key], "your");
		// the merged value is the project's when it set one: report a bad one only once
		const project = m[key] !== undefined && m[key] !== u[key] ? read(key, m[key], "the project's") : fromUser;
		return pick(fromUser, project);
	};
	return {
		enabled: u.enabled !== false && m.enabled !== false,
		minIntervalSeconds: both("minIntervalSeconds", Math.max),
		maxActive: both("maxActive", Math.min),
		expiryHours: both("expiryHours", Math.min),
		maxIterations: both("maxIterations", Math.min),
		warnings,
	};
}
