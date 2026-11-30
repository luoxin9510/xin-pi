// The bash check of the protect extension: which accesses block, the exemption list, and the text of the reason.
// Pure text and path matching; no command is run.

import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
	it("applies secret patterns to values naming the repository itself", () => {
		for (const c of [
			"GIT_INDEX_FILE=.env git add -A",
			"GIT_INDEX_FILE=server.key git read-tree HEAD",
			"git --git-dir=.env init",
		])
			expect(reason(c), c).toContain("(secret)");
		expect(reason("git --git-dir=.git commit -m x")).toBeUndefined();
	});

	it("treats git config -f with a read flag as a read", () => {
		expect(reason("git config -f .git/config --get k")).toBeUndefined();
		expect(reason("git config --file .git/config --list")).toBeUndefined();
		expect(reason("git config -f .git/config k v")).toContain("writes `.git/config`");
	});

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

describe("registered directories and git", () => {
	// Created while the suite is collected: the case names below hold the paths.
	const base = realpathSync(mkdtempSync(join(tmpdir(), "protect-dirs-")));
	const project = join(base, "project");
	const store = join(base, "store");
	const inbox = join(store, "pending");
	const other = join(base, "other-repo");
	for (const dir of [project, join(store, "global"), inbox, other]) mkdirSync(dir, { recursive: true });
	const dirRules = { ...rules, readOnlyDirs: [store], secretDirs: [inbox] };

	afterAll(() => rmSync(base, { recursive: true, force: true }));

	const check = (command: string, cwd = project, list: readonly unknown[] = exempt) => {
		const hit = findProtectedAccess(dirRules, list, command, cwd);
		return hit && reasonForCommand(hit);
	};

	it("blocks writes under a read-only directory, lets reads through, and ignores bashExempt", () => {
		expect(check(`echo x > ${store}/global/a.md`)).toContain("(read-only)");
		expect(check(`cat ${store}/global/a.md`)).toBeUndefined();
		expect(check(`rm ${store}/global/a.md`, project, ["*", "/"])).toContain("(read-only)");
		expect(check(`echo x > ${store}/a`, project, [`${store}/`])).toContain("(read-only)");
	});

	it("blocks every access to a secret directory, also when it lies inside a read-only one", () => {
		expect(check(`cat ${inbox}/x.md`)).toContain("(secret)");
		expect(check(`echo x > ${inbox}/x.md`)).toContain("(secret)");
		expect(check(`cat ${store}/global/x.md`)).toBeUndefined();
	});

	it("matches a symlink into the directory and a directory that does not exist yet", () => {
		symlinkSync(store, join(project, "link"));
		expect(check("echo x > link/global/a.md")).toContain("(read-only)");
		expect(check(`echo x > ${store}/new/deeper/a.md`)).toContain("(read-only)");
		expect(check(`echo x > ${store}-sibling/a.md`)).toBeUndefined();
	});

	describe("git forms that write into the directory", () => {
		const blocked = [
			`git -C ${store} commit -m x`,
			`git -C ${store}/global add .`,
			`git -C ${base} -C store -C global commit -m x`,
			`git -C .. -C store add .`,
			`git --git-dir=${store}/.git commit -m x`,
			`git --git-dir ${store}/.git commit -m x`,
			`git --work-tree=${store} checkout .`,
			`git --work-tree ${store} reset --hard`,
			`git -c user.name=x -C ${store} commit -m x`,
			`git -c core.worktree=${store} add .`,
			`GIT_DIR=${store}/.git git commit -m x`,
			`GIT_WORK_TREE=${store} git checkout .`,
			`GIT_INDEX_FILE=${store}/.git/index git add x`,
			`export GIT_DIR=${store}/.git; git reset --hard`,
			`export GIT_WORK_TREE=${store} && git checkout -- x.md`,
			`cd ${store} && git commit -m x`,
			`cd ${store}/global; git checkout -- x.md`,
			`env GIT_DIR=${store}/.git git commit -m x`,
			`env GIT_WORK_TREE=${store} git checkout .`,
			`env -C ${store} git commit -m x`,
			`env --chdir=${store} git commit -m x`,
			`env -i GIT_DIR=${store}/.git git reset --hard`,
			`env -u FOO -i -C ${store} git add .`,
			`git -C ${store} frobnicate`,
			`git -C ${store} stash`,
			`git -C ${store} branch -D x`,
			`git -C ${store} config user.name x`,
			`git clone ${other} ${store}/clone`,
			`git init ${store}/sub`,
			`git worktree add ${store}/wt`,
			`git submodule add ${other} ${store}/sm`,
			`sudo git -C ${store} commit -m x`,
			`git -C ${store} commit -m x | cat`,
			`bash -c 'git -C ${store} add .'`,
			`git -C ${store} tag -a v1 -m x`,
			`git -C ${store} tag -d v1`,
			`git -C ${store} tag -l -f v1`,
			`git -C ${store} branch -d -r origin/x`,
			`git -C ${store} branch -dr origin/x`,
			`git -C ${store} branch --list -D foo`,
			`git -C ${store} branch --delete --list foo`,
			`git -C ${store} branch -m old new`,
			`git -C ${store} branch -u origin/main`,
			`git -C ${store} branch --set-upstream-to=origin/main`,
			`git -C ${store} branch --unset-upstream`,
			`git -C ${store} branch --edit-description`,
			`git -C ${store} branch -t new origin/main`,
			`git config -f ${store}/x.cfg a b`,
			`git config --file ${store}/x.cfg a b`,
			`git config --file=${store}/x.cfg a b`,
			`git -C ${other} log --output=${store}/x.patch`,
			`git -C ${other} diff --output ${store}/x.patch`,
			`env -P /usr/bin git -C ${store} commit -m x`,
		];
		for (const command of blocked) {
			it(`blocks ${command}`, () => {
				expect(check(command)).toContain("(read-only)");
			});
		}

		const allowed = [
			"git commit -m x",
			"git add . && git commit -m x",
			"git commit -C HEAD",
			"git push origin main",
			`git -C ${other} commit -m x`,
			`git -C ${other} log --oneline`,
			`git -C ${store} log`,
			`git -C ${store} status`,
			`git -C ${store} show HEAD`,
			`git -C ${store} diff HEAD~1`,
			`git -C ${store} branch`,
			`git -C ${store} branch --list`,
			`git -C ${store} config --get user.name`,
			`git -C ${store} stash list`,
			`git --git-dir=${store}/.git log`,
			`env -C ${store} git log`,
			`env GIT_DIR=${store}/.git git log`,
			`GIT_DIR=${store}/.git git status`,
			`cd ${store} && git log --oneline`,
			`cd ${other} && git commit -m x`,
			`cd ${store} && cd ${other} && git commit -m x`,
			`env -C ${other} git commit -m x`,
			"git -C ../other-repo commit -m x",
			"git $UNKNOWN_SUBCOMMAND_PLACEHOLDER",
			`git -C ${store} tag`,
			`git -C ${store} tag -l`,
			`git -C ${store} tag --list 'v*'`,
			`git -C ${store} branch -a`,
			`git -C ${store} branch -r -v`,
			`git -C ${store} branch --list 'f*' --contains HEAD`,
			`git -C ${other} log --output=${other}/o.patch`,
			`git -C ${store} log --oneline > /dev/null`,
			`env -P /usr/bin git -C ${store} log`,
			"git --version",
			`git -C ${store} version`,
			`git -C ${store} help log`,
			`git -C ${store} ls-remote origin`,
			`git -C ${store} check-ignore x`,
			`git -C ${store} check-attr -a x`,
			`git -C ${store} show-branch`,
			`git -C ${store} count-objects -v`,
			`git -C ${store} cherry -v`,
			`git -C ${store} range-diff a...b`,
			`git -C ${store} var -l`,
			// Values naming the repository itself are tested against registered directories only, not against `.git/`.
			"git --git-dir=.git commit -m x",
			"git --git-dir .git add .",
			"GIT_DIR=.git git commit -m x",
			"GIT_INDEX_FILE=.git/index git add x",
			"GIT_OBJECT_DIRECTORY=.git/objects git gc",
			"export GIT_DIR=.git; git commit -m x",
			"env GIT_DIR=.git git commit -m x",
		];
		for (const command of allowed) {
			it(`allows ${command}`, () => {
				expect(check(command)).toBeUndefined();
			});
		}

		it("still blocks a repository value that points into a registered directory", () => {
			expect(check(`git --git-dir=${store}/.git commit -m x`)).toContain("(read-only)");
			expect(check(`GIT_INDEX_FILE=${store}/.git/index git add x`)).toContain("(read-only)");
			expect(check(`GIT_OBJECT_DIRECTORY=${store}/.git/objects git gc`)).toContain("(read-only)");
		});

		it("does not emit for an unresolved directory", () => {
			expect(check("cd $X && git commit -m x")).toBeUndefined();
			expect(check("git -C $X commit -m x")).toBeUndefined();
		});

		it("names the directory in the reason", () => {
			const text = check(`git -C ${store} commit -m x`);
			expect(text).toContain(`writes \`${store}\`, which is protected (read-only): bash cannot write it.`);
		});
	});
});
