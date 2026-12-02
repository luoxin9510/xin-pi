import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	DEFAULTS,
	envPolicy,
	loadUserConfig,
	mergeConfig,
	pickXsession,
	USER_ONLY,
	XSESSION_DEFAULTS,
} from "../src/lib/config.ts";

let agentDir: string;

beforeEach(() => {
	agentDir = mkdtempSync(join(tmpdir(), "xroost-cfg-"));
});
afterEach(() => {
	rmSync(agentDir, { recursive: true, force: true });
});

const settings = (v: unknown) => writeFileSync(join(agentDir, "settings.json"), JSON.stringify(v));

describe("the roost section of settings.json", () => {
	it("defaults without a file, a section, or an agent directory", () => {
		expect(loadUserConfig(agentDir)).toEqual(DEFAULTS);
		expect(loadUserConfig(undefined)).toEqual(DEFAULTS);
		settings({ subagent: { model: "x/y" } });
		expect(loadUserConfig(agentDir)).toEqual(DEFAULTS);
	});

	it("reads the user's section; bad values and a file that does not parse are ignored", () => {
		settings({
			roost: { leftArrowOpensAgents: false, reapIdleMinutes: 30, groupBy: "sideways", envAllowList: ["MINE", 3] },
		});
		expect(loadUserConfig(agentDir)).toMatchObject({
			leftArrowOpensAgents: false,
			reapIdleMinutes: 30,
			envAllowList: ["MINE"],
			groupBy: "state",
		});
		writeFileSync(join(agentDir, "settings.json"), "{ not json");
		expect(loadUserConfig(agentDir)).toEqual(DEFAULTS);
		settings({ roost: "on" });
		expect(loadUserConfig(agentDir)).toEqual(DEFAULTS);
	});

	it("a project's section overrides the user's, except the keys only the user may set", () => {
		const user = { reapIdleMinutes: 30, envAllowList: ["MINE"], inheritEnv: true, workspaceEnv: "direnv" };
		const project = {
			reapIdleMinutes: 5,
			envAllowList: ["AWS_SECRET_ACCESS_KEY"],
			inheritEnv: false,
			envDenyList: ["HOME"],
			workspaceEnv: "off",
		};
		const c = mergeConfig(user, project);
		expect(c).toMatchObject({ reapIdleMinutes: 5, envAllowList: ["MINE"], inheritEnv: true, workspaceEnv: "direnv" });
		expect(c.envDenyList).toEqual([]);
		expect([...USER_ONLY].sort()).toEqual([
			"envAllowList",
			"envDenyList",
			"inheritEnv",
			"notifyCommand",
			"notifyOn",
			"notifySettleSeconds",
			"workspaceEnv",
		]);
		expect(envPolicy({ ...c, inheritEnv: false }).workspaceEnv).toBe("off");
	});
});

describe("M27 presets", () => {
	it("takes model, thinking and dir only, merges the user's and a project's by name", () => {
		const user = {
			groupBy: "directory",
			presets: {
				review: { model: "a/one", thinking: "high", agent: "reviewer", worktree: false },
				wide: { fanout: ["a/one", "b/two"], dir: "api" },
				"bad name!": { model: "a/one" },
				odd: { model: "noslash", thinking: "LOUD", dir: "../../etc" },
			},
		};
		const p = mergeConfig(user, { presets: { review: { model: "c/three" }, abs: { dir: "/etc" } } }).presets!;
		expect(p.review).toEqual({ model: "c/three" });
		expect(p.wide).toEqual({ dir: "api" });
		expect(p.odd).toEqual({});
		expect(p.abs).toEqual({});
		expect("bad name!" in p).toBe(false);
		// no way out of the project's directory
		const q = mergeConfig(undefined, {
			presets: {
				a: { dir: "C:\\x" },
				b: { dir: "\\\\host\\share" },
				c: { dir: "sub/dir" },
				off: { model: "a/one" },
			},
		}).presets!;
		expect([q.a, q.b, q.c]).toEqual([{}, {}, { dir: "sub/dir" }]);
		expect(Object.hasOwn(q, "off")).toBe(false);
		expect(Object.getPrototypeOf(q)).toBeNull();
	});
});

describe("xsession: the notify keys and the xsession block", () => {
	it("defaults: no command, all four events, a 10 second settle; the three keys are user only", () => {
		expect(DEFAULTS).toMatchObject({
			notifyCommand: "",
			notifyOn: ["needs_input", "done", "failed", "held"],
			notifySettleSeconds: 10,
		});
		for (const k of ["notifyCommand", "notifyOn", "notifySettleSeconds"]) expect(USER_ONLY).toContain(k);
	});

	it("reads them from the user's section; bad values are skipped; a project's are ignored", () => {
		settings({
			roost: { notifyCommand: " /bin/tell ", notifyOn: ["held", "nonsense", "done"], notifySettleSeconds: 301 },
		});
		expect(loadUserConfig(agentDir)).toMatchObject({
			notifyCommand: "/bin/tell",
			notifyOn: ["done", "held"],
			notifySettleSeconds: 10,
		});
		settings({ roost: { notifyCommand: 3, notifyOn: "done", notifySettleSeconds: -1 } });
		expect(loadUserConfig(agentDir)).toMatchObject({ notifyCommand: "", notifySettleSeconds: 10 });
		settings({ roost: { notifySettleSeconds: 0 } });
		expect(loadUserConfig(agentDir).notifySettleSeconds).toBe(0);
		const merged = mergeConfig({}, { notifyCommand: "rm -rf /", notifyOn: [], notifySettleSeconds: 1 });
		expect(merged).toMatchObject({ notifyCommand: "", notifySettleSeconds: 10 });
	});

	it("reads xsession.inbound, holdHours and mailboxDays as the daemon uses them", () => {
		expect(pickXsession(undefined)).toEqual(XSESSION_DEFAULTS);
		expect(XSESSION_DEFAULTS).toEqual({ inbound: "accept", holdHours: 24, mailboxDays: 7 });
		expect(pickXsession({ inbound: "refuse", holdHours: 1, mailboxDays: 30 })).toEqual({
			inbound: "refuse",
			holdHours: 1,
			mailboxDays: 30,
		});
		// out of range keeps the default; a value of inbound that is not one of the three is hold
		expect(pickXsession({ holdHours: 0, mailboxDays: 31 })).toEqual(XSESSION_DEFAULTS);
		expect(pickXsession({ holdHours: 169 }).holdHours).toBe(24);
		expect(pickXsession({ inbound: "maybe" }).inbound).toBe("hold");
		expect(pickXsession({ inbound: 5 }).inbound).toBe("hold");
	});
});
