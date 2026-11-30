// `memory.*` settings, read from the user's settings only (spec 02 section 14, decision 33): a repository's settings must not
// lower the gate or switch memory off.

import type { ExtensionAPI } from "../../core/extensions/types.ts";
import { SETTINGS_DEFAULTS } from "../../core/settings-defaults.ts";
import type { GateSettings } from "./gate.ts";
import { DEFAULT_REVIEW_TEXT, defaultReview, type Period, parsePeriod, type ReviewSettings } from "./review.ts";

export interface MemorySettings extends GateSettings {
	enabled: boolean;
	/** The merged settings hold a `memory` block that differs from the user's: a project or CLI override that is ignored. */
	overridden: boolean;
	review: ReviewSettings;
	/** The model of `/memory tidy`. */
	tidyModel: string;
}

const fraction = (value: unknown, fallback: number): number =>
	typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1 ? value : fallback;

const positive = (value: unknown, fallback: number): number =>
	typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;

export function readMemorySettings(pi: ExtensionAPI): MemorySettings {
	const user = pi.getGlobalSettings().memory;
	const defaults = SETTINGS_DEFAULTS.memory;
	const merged = pi.getSettings().memory;
	const dedup = user?.dedup;
	const userReview = user?.review as Record<string, unknown> | undefined;
	const review = defaultReview();
	for (const key of Object.keys(DEFAULT_REVIEW_TEXT) as Array<keyof typeof DEFAULT_REVIEW_TEXT>) {
		const period: Period | undefined = parsePeriod(userReview?.[key]);
		if (period !== undefined) review[key] = period;
	}
	review.unusedSessions = positive(userReview?.unusedSessions, review.unusedSessions);
	const tidy = user?.tidy?.model;
	return {
		review,
		tidyModel: typeof tidy === "string" && tidy.trim() !== "" ? tidy : defaults.tidy.model,
		enabled: user?.enabled !== false,
		maxIndexTokens: positive(user?.maxIndexTokens, defaults.maxIndexTokens),
		maxLineChars: positive(user?.maxLineChars, defaults.maxLineChars),
		maxBodyBytes: positive(user?.maxBodyBytes, defaults.maxBodyBytes),
		dedup: {
			enabled: dedup?.enabled !== false,
			model: typeof dedup?.model === "string" && dedup.model.trim() !== "" ? dedup.model : defaults.dedup.model,
			timeoutMs: positive(dedup?.timeoutMs, defaults.dedup.timeoutMs),
			overlap: fraction(dedup?.overlap, defaults.dedup.overlap),
		},
		instructionOverlap: fraction(user?.instructionOverlap, defaults.instructionOverlap),
		overridden: JSON.stringify(merged ?? null) !== JSON.stringify(user ?? null),
	};
}

/** The defaults, for before `session_start` (the settings cannot be read while the extension loads). */
export const defaultMemorySettings = (): MemorySettings => ({
	...SETTINGS_DEFAULTS.memory,
	overridden: false,
	review: defaultReview(),
	tidyModel: SETTINGS_DEFAULTS.memory.tidy.model,
});
