// The bash check of the protect extension: which accesses block, the exemption list, and the text of the reason.
// Pure text and path matching; no command is run.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SETTINGS_DEFAULTS } from "../src/core/settings-defaults.ts";
import { findProtectedAccess, reasonForCommand } from "../src/extensions/protect/bash-check.ts";

const rules = { secret: SETTINGS_DEFAULTS.protect.secret, readOnly: SETTINGS_DEFAULTS.protect.readOnly };
const exempt = SETTINGS_DEFAULTS.protect.bashExempt;
let root: string;

beforeAll(() => {
	root = mkdtempSync(join(tmpdir(), "protect-bash-check-"));
	mkdirSync(join(root, "node_modules"));
	mkdirSync(join(root, ".git"));
	writeFileSync(join(root, ".env"), "x");
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const reason = (command: string, list: readonly unknown[] = exempt): string | undefined => {
	const hit = findProtectedAccess(rules, list, command, root);
	return hit && reasonForCommand(hit);
};

describe("findProtectedAccess", () => {
	it("blocks writes at both levels and reads at the secret level only", () => {
		expect(reason("echo x > .git/config")).toContain("writes `.git/config`");
		expect(reason("cp .env.example .env")).toBe(
			"`cp .env.example .env` writes `.env`, which is protected (secret): bash cannot read or write it. If it is needed, ask the user.",
		);
		expect(reason("cat .env")).toBe(
			"`cat .env` reads `.env`, which is protected (secret): bash cannot read it. If it is needed, ask the user.",
		);
		expect(reason("cat .git/HEAD node_modules/x/index.js")).toBeUndefined();
		expect(reason("cat .env.example")).toBeUndefined();
		expect(reason("echo x > .env.example")).toBeUndefined();
	});

	it("lifts only the read-only level for bash with the exemption list", () => {
		expect(reason("rm -rf node_modules")).toBeUndefined();
		expect(reason("rm -rf node_modules/x/y")).toBeUndefined();
		expect(reason("mkdir -p node_modules/.cache")).toBeUndefined();
		expect(reason("echo x > node_modules/x/.env")).toContain("(secret)");
		expect(reason("echo x > node_modules/key.pem")).toContain("(secret)");
		expect(reason("rm -rf node_modules", [])).toBe(
			"`rm -rf node_modules` writes `node_modules`, which is protected (read-only): bash cannot write it. If a change is needed, ask the user.",
		);
		expect(reason("echo x > .git/config", [".git/"])).toBeUndefined();
		expect(reason("cat node_modules/../.env", [".git/", "node_modules/", "*"])).toContain("(secret)");
	});

	it("matches after cd and for absolute paths inside the project", () => {
		expect(reason("cd .git && echo x > config")).toContain("`.git/config`");
		expect(reason(`echo x > ${root}/.git/x`)).toContain("`.git/x`");
		expect(reason("cd /tmp && echo x > ok.txt")).toBeUndefined();
	});

	it("matches a path outside the project as the file tools do", () => {
		expect(reason("cat ~/.ssh/id_rsa")).toContain("id_rsa");
		expect(reason("cat ~/.ssh/id_rsa.pub")).toBeUndefined();
	});

	it("reports the first hit and the number of the others", () => {
		const hit = findProtectedAccess(rules, exempt, "touch .git/a .git/b .git/b && cat .env", root);
		expect(hit?.more).toBe(2);
		expect(reasonForCommand(hit as NonNullable<typeof hit>)).toContain("(and 2 more protected paths)");
		const one = findProtectedAccess(rules, exempt, "touch .git/a .git/b", root);
		expect(reasonForCommand(one as NonNullable<typeof one>)).toContain("(and 1 more protected path)");
	});

	it("shows the simple command that matched, cut at 80 characters", () => {
		const long = `echo ${"x".repeat(200)} > .git/config`;
		const text = reason(`ls && ${long}`) ?? "";
		expect(text.startsWith(`\`echo ${"x".repeat(75)}…\` writes`)).toBe(true);
		expect(text).not.toContain("ls &&");
	});

	it("does not look at a command that does not parse", () => {
		expect(reason("echo 'unterminated > .git/config")).toBeUndefined();
	});
});
