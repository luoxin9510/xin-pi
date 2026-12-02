// Roost's settings: the "roost" section of xpi's settings.json, the user's
// (`<agent dir>/settings.json`) and a project's. Unknown keys are ignored; a bad file or
// section is skipped. The daemon reads the user's section itself; xpi's own settings code
// reads and writes it for the extension and the hub.
import { statSync } from "node:fs";
import { join } from "node:path";
import { readJson } from "./atomic.ts";
import { INBOUND_MODES, type InboundMode } from "./protocol-schema.ts";

/** What the daemon's notifier can tell the owner (decision 22). */
export const NOTIFY_EVENTS = ["needs_input", "done", "failed", "held"] as const;
export type NotifyEvent = (typeof NOTIFY_EVENTS)[number];

export interface RoostConfig {
	leftArrowOpensAgents: boolean;
	reapIdleMinutes: number;
	/** M15: records of sessions ended this many days ago are removed (0: never). */
	cleanupDays: number;
	dispatchModel?: string;
	dispatchThinking?: string;
	envAllowList: string[];
	/** M20: workers start with the launching shell's environment (false: envAllowList only). */
	inheritEnv: boolean;
	/** M20: names (or `PREFIX*`) never carried. */
	envDenyList: string[];
	/** M20: the workspace's environment on top: its shell's cd hooks (direnv, mise, fnm), direnv only, or off. */
	workspaceEnv: "shell" | "direnv" | "off";
	groupBy: "state" | "directory";
	/** The hub covers the whole terminal (false: below the conversation, like the editor). */
	fullscreen: boolean;
	/** M8: each row shows its model and context window use. */
	rowDetails: boolean;
	/** NT-1: how the hub makes the terminal notify. */
	notify: "auto" | "osc9" | "osc777" | "bell" | "off";
	/** M27: saved choices for new sessions, by name (the user's and a project's, merged). */
	presets?: Record<string, Preset>;
	/** xsession decision 22: a command the daemon runs when a session needs you, finished, failed or holds a message (empty: none). User only. */
	notifyCommand: string;
	/** Which of those the command is told about. User only. */
	notifyOn: NotifyEvent[];
	/** Seconds a "needs input" waits to still be true before the command runs (0 to 300). User only. */
	notifySettleSeconds: number;
}

/** M27: what a preset sets for new sessions; everything is optional. */
export interface Preset {
	model?: string;
	thinking?: string;
	/** Relative to the hub's directory, as `@dir` takes it. */
	dir?: string;
}

export const PRESET_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,31}$/;
/** The /preset subcommands: not names. */
const PRESET_WORDS = new Set(["off", "save", "rm"]);
export function presetName(name: string): boolean {
	return PRESET_NAME.test(name) && !PRESET_WORDS.has(name);
}

/** M27: a preset from JSON, or undefined when it is not one. */
export function presetFrom(v: unknown): Preset | undefined {
	if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
	const o = v as Record<string, unknown>;
	const p: Preset = {};
	if (typeof o.model === "string" && o.model.includes("/") && o.model.length <= 200) p.model = o.model;
	if (typeof o.thinking === "string" && /^[a-z]{1,16}$/.test(o.thinking)) p.thinking = o.thinking;
	// a directory under the hub's: a cloned project's preset cannot point elsewhere
	// (the hub checks again, after links, that it stays under the hub's directory)
	if (typeof o.dir === "string" && o.dir && o.dir.length <= 200 && relativeDir(o.dir)) p.dir = o.dir;
	return p;
}

function relativeDir(d: string): boolean {
	if (d.startsWith("/") || d.startsWith("\\") || d.startsWith("~") || /^[A-Za-z]:/.test(d)) return false;
	return !d.split(/[\\/]/).includes("..") && !/[\x00-\x1f]/.test(d);
}

function presetsFrom(v: unknown): Record<string, Preset> | undefined {
	if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
	const out: Record<string, Preset> = Object.create(null);
	for (const [name, raw] of Object.entries(v as Record<string, unknown>).slice(0, 100)) {
		const p = presetName(name) ? presetFrom(raw) : undefined;
		if (p) out[name] = p;
	}
	return out;
}

/**
 * Keys a project's settings may not set: a cloned repository must not choose which of
 * your environment reaches its sessions.
 */
export const USER_ONLY = [
	"envAllowList",
	"inheritEnv",
	"envDenyList",
	"workspaceEnv",
	"notifyCommand",
	"notifyOn",
	"notifySettleSeconds",
] as const;

export const DEFAULTS: RoostConfig = {
	leftArrowOpensAgents: true,
	reapIdleMinutes: 60,
	cleanupDays: 30,
	envAllowList: [],
	inheritEnv: true,
	envDenyList: [],
	workspaceEnv: "shell",
	groupBy: "state",
	fullscreen: true,
	rowDetails: true,
	notify: "auto",
	notifyCommand: "",
	notifyOn: [...NOTIFY_EVENTS],
	notifySettleSeconds: 10,
};

/** The keys of a "roost" section that are well formed. */
export function pickConfig(raw: unknown): Partial<RoostConfig> {
	if (!raw || typeof raw !== "object") return {};
	const r = raw as Record<string, unknown>;
	const out: Partial<RoostConfig> = {};
	if (typeof r.leftArrowOpensAgents === "boolean") out.leftArrowOpensAgents = r.leftArrowOpensAgents;
	if (typeof r.reapIdleMinutes === "number" && r.reapIdleMinutes > 0) out.reapIdleMinutes = r.reapIdleMinutes;
	if (typeof r.cleanupDays === "number" && r.cleanupDays >= 0 && r.cleanupDays <= 3650)
		out.cleanupDays = r.cleanupDays;
	for (const k of ["dispatchModel", "dispatchThinking"] as const) {
		if (typeof r[k] === "string" && r[k]) out[k] = r[k] as string;
	}
	if (Array.isArray(r.envAllowList))
		out.envAllowList = r.envAllowList.filter((v): v is string => typeof v === "string");
	if (typeof r.inheritEnv === "boolean") out.inheritEnv = r.inheritEnv;
	if (r.workspaceEnv === "shell" || r.workspaceEnv === "direnv" || r.workspaceEnv === "off")
		out.workspaceEnv = r.workspaceEnv;
	if (Array.isArray(r.envDenyList))
		out.envDenyList = r.envDenyList.filter((v): v is string => typeof v === "string" && v !== "");
	if (typeof r.fullscreen === "boolean") out.fullscreen = r.fullscreen;
	if (typeof r.rowDetails === "boolean") out.rowDetails = r.rowDetails;
	if (r.groupBy === "state" || r.groupBy === "directory") out.groupBy = r.groupBy;
	if (typeof r.notifyCommand === "string") out.notifyCommand = r.notifyCommand.trim();
	if (Array.isArray(r.notifyOn)) out.notifyOn = NOTIFY_EVENTS.filter((e) => (r.notifyOn as unknown[]).includes(e));
	if (typeof r.notifySettleSeconds === "number" && r.notifySettleSeconds >= 0 && r.notifySettleSeconds <= 300)
		out.notifySettleSeconds = r.notifySettleSeconds;
	const presets = presetsFrom(r.presets);
	if (presets) out.presets = presets;
	if (
		r.notify === "auto" ||
		r.notify === "osc9" ||
		r.notify === "osc777" ||
		r.notify === "bell" ||
		r.notify === "off"
	) {
		out.notify = r.notify;
	}
	return out;
}

/** The settings from the user's and a project's "roost" sections (a project cannot set USER_ONLY keys). */
export function mergeConfig(user: unknown, project: unknown): RoostConfig {
	const u = pickConfig(user);
	const p = pickConfig(project);
	for (const k of USER_ONLY) delete p[k];
	// M27: presets merge by name (a project's wins)
	const presets =
		u.presets || p.presets
			? Object.assign(Object.create(null) as Record<string, Preset>, u.presets, p.presets)
			: undefined;
	return { ...DEFAULTS, ...u, ...p, ...(presets ? { presets } : {}) };
}

/** The "roost" section of a settings.json file, or undefined. */
export function roostSection(settingsFile: string): unknown {
	return readJson<Record<string, unknown>>(settingsFile)?.roost;
}

/** The user's settings, as the daemon reads them: `<agent dir>/settings.json` (the daemon has no project). */
export function loadUserConfig(agentDir: string | undefined): RoostConfig {
	return mergeConfig(agentDir ? roostSection(join(agentDir, "settings.json")) : undefined, undefined);
}

/** M20: the environment settings, as buildLaunch takes them. */
export function envPolicy(config: Pick<RoostConfig, "envAllowList" | "inheritEnv" | "envDenyList" | "workspaceEnv">): {
	extraEnv: string[];
	inheritEnv: boolean;
	envDenyList: string[];
	workspaceEnv: "shell" | "direnv" | "off";
} {
	return {
		extraEnv: config.envAllowList,
		inheritEnv: config.inheritEnv,
		envDenyList: config.envDenyList,
		workspaceEnv: config.inheritEnv ? config.workspaceEnv : "off",
	};
}

// -- xsession: what the daemon reads of the user's `"xsession"` block ----------------------

export interface XsessionConfig {
	/** The user's own inbound policy: what an ended background session that never joined falls back to. */
	inbound: InboundMode;
	/** Hours a held message waits for its owner (1 to 168). */
	holdHours: number;
	/** Days a message waits in the mailbox of an ended session (1 to 30). */
	mailboxDays: number;
}

export const XSESSION_DEFAULTS: XsessionConfig = { inbound: "accept", holdHours: 24, mailboxDays: 7 };

/** The well formed keys of an `"xsession"` section. A value of `inbound` that is not one of the three is `hold` (spec: it fails closed). */
export function pickXsession(raw: unknown): XsessionConfig {
	const out = { ...XSESSION_DEFAULTS };
	if (!raw || typeof raw !== "object") return out;
	const r = raw as Record<string, unknown>;
	if (r.inbound !== undefined)
		out.inbound = INBOUND_MODES.includes(r.inbound as InboundMode) ? (r.inbound as InboundMode) : "hold";
	const inRange = (v: unknown, lo: number, hi: number): v is number => typeof v === "number" && v >= lo && v <= hi;
	if (inRange(r.holdHours, 1, 168)) out.holdHours = r.holdHours;
	if (inRange(r.mailboxDays, 1, 30)) out.mailboxDays = r.mailboxDays;
	return out;
}

/**
 * The user's settings as the daemon uses them: read again when the file's modification time or size changes, so a
 * change applies without a restart (xsession decision 22), and not at each use.
 */
export function userSettingsReader(
	agentDir: string | undefined,
): () => { roost: RoostConfig; xsession: XsessionConfig } {
	const file = agentDir ? join(agentDir, "settings.json") : undefined;
	let key = "";
	let cached = { roost: mergeConfig(undefined, undefined), xsession: pickXsession(undefined) };
	return () => {
		let now = "none";
		try {
			if (file) {
				const st = statSync(file);
				now = `${st.mtimeMs}:${st.size}`;
			}
		} catch {}
		if (now !== key) {
			key = now;
			const all = file ? readJson<Record<string, unknown>>(file) : undefined;
			cached = { roost: mergeConfig(all?.roost, undefined), xsession: pickXsession(all?.xsession) };
		}
		return cached;
	};
}
