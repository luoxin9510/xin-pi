// `memory.*` settings, read from the user's settings only (spec 02 section 14, decision 33): a repository's settings must not
// lower the gate or switch memory off.

import type { ExtensionAPI } from "../../core/extensions/types.ts";
import { SETTINGS_DEFAULTS } from "../../core/settings-defaults.ts";
import type { GateSettings } from "./gate.ts";

export interface MemorySettings extends GateSettings {
	enabled: boolean;
	/** The merged settings hold a `memory` block that differs from the user's: a project or CLI override that is ignored. */
	overridden: boolean;
}

const positive = (value: unknown, fallback: number): number =>
	typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;

export function readMemorySettings(pi: ExtensionAPI): MemorySettings {
	const user = pi.getGlobalSettings().memory;
	const defaults = SETTINGS_DEFAULTS.memory;
	const merged = pi.getSettings().memory;
	return {
		enabled: user?.enabled !== false,
		maxIndexTokens: positive(user?.maxIndexTokens, defaults.maxIndexTokens),
		maxLineChars: positive(user?.maxLineChars, defaults.maxLineChars),
		maxBodyBytes: positive(user?.maxBodyBytes, defaults.maxBodyBytes),
		overridden: JSON.stringify(merged ?? null) !== JSON.stringify(user ?? null),
	};
}

/** The defaults, for before `session_start` (the settings cannot be read while the extension loads). */
export const defaultMemorySettings = (): MemorySettings => ({ ...SETTINGS_DEFAULTS.memory, overridden: false });
