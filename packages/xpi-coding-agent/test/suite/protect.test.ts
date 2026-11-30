import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fauxAssistantMessage, fauxToolCall } from "xpi-ai";
import { createCodemodeExtension } from "../../src/extensions/codemode/index.ts";
import { registerProtectedDirs } from "../../src/extensions/protect/dirs.ts";
import protectExtension from "../../src/extensions/protect/index.ts";
import { createHarness, createTestUiContext, getMessageText, getToolResult, type Harness } from "./harness.ts";

describe("protect extension", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	async function setup() {
		const harness = await createHarness({
			initialActiveToolNames: ["read", "write", "grep", "bash", "codemode"],
			extensionFactories: [createCodemodeExtension(), protectExtension],
		});
		harnesses.push(harness);
		const notifications: string[] = [];
		await harness.session.bindExtensions({
			uiContext: createTestUiContext({ notify: (message) => notifications.push(message) }),
		});
		writeFileSync(join(harness.tempDir, ".env"), "TOKEN=hunter2\n");
		writeFileSync(join(harness.tempDir, "notes.txt"), "hello\n");
		mkdirSync(join(harness.tempDir, ".git"));
		mkdirSync(join(harness.tempDir, "node_modules"));
		mkdirSync(join(harness.tempDir, "codemode-templates"));
		const call = (name: string, input: Record<string, string>) =>
			harness.setResponses([
				fauxAssistantMessage(fauxToolCall(name, input), { stopReason: "toolUse" }),
				fauxAssistantMessage("done"),
			]);
		const resultText = (name: string) => getMessageText(getToolResult(harness, name));
		return { harness, notifications, call, resultText };
	}

	it("blocks a direct read of .env with the reason", async () => {
		const { harness, notifications, call, resultText } = await setup();
		call("read", { path: ".env" });
		await harness.session.prompt("go");
		const text = resultText("read");
		expect(text).toContain(
			"`.env` is protected (secret): it cannot be read or written. If it is needed, ask the user.",
		);
		expect(text).not.toContain("hunter2");
		expect(notifications).toContain("protect: blocked read of .env (secret)");
	});

	it("lets an ordinary read through", async () => {
		const { harness, call, resultText } = await setup();
		call("read", { path: "notes.txt" });
		await harness.session.prompt("go");
		expect(resultText("read")).toContain("hello");
	});

	it("blocks a nested codemode write to .git/x, until /protect off, and again after /protect on", async () => {
		const { harness, notifications, call, resultText } = await setup();
		const script = `try { await tools.write({ path: ".git/x", content: "1" }); return "written"; } catch (error) { return error.message; }`;
		call("codemode", { code: script });
		await harness.session.prompt("go");
		expect(resultText("codemode")).toContain("`.git/x` is protected (read-only): it cannot be written.");
		expect(notifications).toContain("protect: blocked write of .git/x (read-only)");

		await harness.session.prompt("/protect off");
		call("codemode", { code: script });
		await harness.session.prompt("go again");
		expect(resultText("codemode")).toContain("written");

		await harness.session.prompt("/protect on");
		call("codemode", { code: script.replace(".git/x", ".git/y") });
		await harness.session.prompt("and again");
		expect(resultText("codemode")).toContain("is protected (read-only)");
	});

	it("shows the state and the lists with /protect", async () => {
		const { harness, notifications } = await setup();
		await harness.session.prompt("/protect");
		const text = notifications.find((n) => n.startsWith("protect: on for this session")) ?? "";
		expect(text).toContain("secret (no read, no write): .env, .env.*");
		expect(text).toContain("read-only (no write): .git/, node_modules/");
	});

	it("does not block a grep over the project", async () => {
		const { harness, call, resultText } = await setup();
		call("grep", { pattern: "TOKEN", path: "." });
		await harness.session.prompt("go");
		const text = resultText("grep");
		expect(text).not.toContain("is protected");
		// The search ran and printed the secret: the documented gap outside a git repository.
		expect(text).toContain("hunter2");
	});

	it("blocks a grep named at .env", async () => {
		const { harness, call, resultText } = await setup();
		call("grep", { pattern: "TOKEN", path: ".env" });
		await harness.session.prompt("go");
		expect(resultText("grep")).toContain("is protected (secret)");
	});

	describe("bash commands", () => {
		it("blocks a write to a read-only path, with the reason, and does not run the command", async () => {
			const { harness, notifications, call, resultText } = await setup();
			call("bash", { command: "echo x > .git/config" });
			await harness.session.prompt("go");
			expect(resultText("bash")).toContain(
				"`echo x > .git/config` writes `.git/config`, which is protected (read-only): bash cannot write it. If a change is needed, ask the user.",
			);
			expect(existsSync(join(harness.tempDir, ".git", "config"))).toBe(false);
			expect(notifications).toContain("protect: blocked bash write of .git/config (read-only)");
		});

		it("lets an ordinary command run", async () => {
			const { harness, call, resultText } = await setup();
			call("bash", { command: "echo x > made.txt && cat made.txt" });
			await harness.session.prompt("go");
			expect(resultText("bash")).not.toContain("is protected");
			expect(existsSync(join(harness.tempDir, "made.txt"))).toBe(true);
		});

		it("allows removing node_modules by default, and blocks it when the exemption list is emptied", async () => {
			const { harness, call, resultText } = await setup();
			mkdirSync(join(harness.tempDir, "node_modules", "pkg"));
			call("bash", { command: "rm -rf node_modules/pkg" });
			await harness.session.prompt("go");
			expect(resultText("bash")).not.toContain("is protected");
			expect(existsSync(join(harness.tempDir, "node_modules", "pkg"))).toBe(false);

			mkdirSync(join(harness.tempDir, "node_modules", "pkg"));
			harness.settingsManager.applyOverrides({ protect: { bashExempt: ["!node_modules/"] } });
			call("bash", { command: "rm -rf node_modules/pkg" });
			await harness.session.prompt("again");
			expect(resultText("bash")).toContain("`node_modules/pkg`, which is protected (read-only)");
			expect(existsSync(join(harness.tempDir, "node_modules", "pkg"))).toBe(true);
		});

		it("never lifts a secret with the exemption list", async () => {
			const { harness, call, resultText } = await setup();
			call("bash", { command: "echo x > node_modules/.env" });
			await harness.session.prompt("go");
			expect(resultText("bash")).toContain("(secret): bash cannot read or write it");
		});

		it("blocks a read of a secret and lets a read of .env.example and of a read-only path through", async () => {
			const { harness, notifications, call, resultText } = await setup();
			call("bash", { command: "cat .env" });
			await harness.session.prompt("go");
			const text = resultText("bash");
			expect(text).toContain(
				"`cat .env` reads `.env`, which is protected (secret): bash cannot read it. If it is needed, ask the user.",
			);
			expect(text).not.toContain("hunter2");
			expect(notifications).toContain("protect: blocked bash read of .env (secret)");

			writeFileSync(join(harness.tempDir, ".env.example"), "TOKEN=\n");
			writeFileSync(join(harness.tempDir, ".git", "HEAD"), "ref: main\n");
			call("bash", { command: "cat .env.example .git/HEAD" });
			await harness.session.prompt("again");
			expect(resultText("bash")).toContain("ref: main");
		});

		it("blocks a write through the template directories", async () => {
			const { harness, call, resultText } = await setup();
			call("bash", { command: "echo x > codemode-templates/mine.js" });
			await harness.session.prompt("go");
			expect(resultText("bash")).toContain("`codemode-templates/mine.js`, which is protected (read-only)");
			expect(existsSync(join(harness.tempDir, "codemode-templates", "mine.js"))).toBe(false);
		});

		it("reports further protected paths", async () => {
			const { harness, call, resultText } = await setup();
			call("bash", { command: "touch .git/a .git/b" });
			await harness.session.prompt("go");
			expect(resultText("bash")).toContain("(and 1 more protected path)");
		});

		it("is switched off by protect.bash: false for commands, while the file tools stay protected", async () => {
			const { harness, call, resultText } = await setup();
			harness.settingsManager.applyOverrides({ protect: { bash: false } });
			call("bash", { command: "echo x > .git/config && cat .env" });
			await harness.session.prompt("go");
			expect(resultText("bash")).toContain("hunter2");
			expect(existsSync(join(harness.tempDir, ".git", "config"))).toBe(true);
			call("read", { path: ".env" });
			await harness.session.prompt("read");
			expect(resultText("read")).toContain("is protected (secret)");
		});

		it("still guards a registered directory when protect.bash is false", async () => {
			const { harness, call, resultText } = await setup();
			const store = join(harness.tempDir, "store");
			mkdirSync(store);
			const off = registerProtectedDirs({ readOnlyDirs: [store] });
			try {
				harness.settingsManager.applyOverrides({ protect: { bash: false, bashExempt: ["*"] } });
				call("bash", { command: "echo x > store/a.md" });
				await harness.session.prompt("go");
				expect(resultText("bash")).toContain("is protected (read-only)");
				expect(existsSync(join(store, "a.md"))).toBe(false);
				call("bash", { command: "echo x > free.md" });
				await harness.session.prompt("again");
				expect(existsSync(join(harness.tempDir, "free.md"))).toBe(true);
			} finally {
				off();
			}
		});

		describe("the memory store under the agent directory", () => {
			afterEach(() => vi.unstubAllEnvs());

			async function withStore(env: Record<string, string> = {}) {
				const made = await setup();
				const agentDir = join(made.harness.tempDir, "agent");
				for (const dir of ["memory/global", "memory/pending", "memory/archive", "memory-state"]) {
					mkdirSync(join(agentDir, dir), { recursive: true });
				}
				writeFileSync(join(agentDir, "memory/global/a.md"), "live\n");
				writeFileSync(join(agentDir, "memory/pending/p.md"), "held\n");
				vi.stubEnv("XPI_CODING_AGENT_DIR", agentDir);
				for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
				return { ...made, agentDir };
			}

			it("is read-only for the file tools and bash with no memory extension loaded", async () => {
				const { harness, call, resultText, agentDir } = await withStore();
				call("write", { path: join(agentDir, "memory/global/b.md"), content: "x" });
				await harness.session.prompt("go");
				expect(resultText("write")).toContain("is the memory store (read-only): use the `memory` functions");
				expect(existsSync(join(agentDir, "memory/global/b.md"))).toBe(false);
				call("bash", { command: `echo x > ${agentDir}/memory-state/head` });
				await harness.session.prompt("again");
				expect(resultText("bash")).toContain("is the memory store (read-only): use the `memory` functions");
				call("read", { path: join(agentDir, "memory/global/a.md") });
				await harness.session.prompt("read");
				expect(resultText("read")).toContain("live");
			});

			it("lists the store and the inbox in /protect", async () => {
				const { harness, agentDir } = await withStore();
				const notices: string[] = [];
				await harness.session.bindExtensions({
					uiContext: createTestUiContext({ notify: (message) => notices.push(message) }),
				});
				await harness.session.prompt("/protect");
				const text = notices.find((n) => n.startsWith("protect: on")) ?? "";
				expect(text).toContain(
					`memory store (no write, no bash write, git writes included): ${join(agentDir, "memory")}`,
				);
				expect(text).toContain("memory inbox and archive (secret: no read, no write):");
			});

			it("keeps pending/ and archive/ secret", async () => {
				const { harness, call, resultText, agentDir } = await withStore();
				call("read", { path: join(agentDir, "memory/pending/p.md") });
				await harness.session.prompt("go");
				expect(resultText("read")).toContain("holds memory waiting for the owner's review (or archived)");
				expect(resultText("read")).not.toContain("held");
				call("bash", { command: `cat ${agentDir}/memory/archive/x.md` });
				await harness.session.prompt("again");
				expect(resultText("bash")).toContain("holds memory waiting for the owner's review (or archived)");
			});

			it("still guards the store in a child process environment (XPI_SUBAGENT_DEPTH set)", async () => {
				const { harness, call, resultText, agentDir } = await withStore({ XPI_SUBAGENT_DEPTH: "1" });
				call("write", { path: join(agentDir, "memory/global/c.md"), content: "x" });
				await harness.session.prompt("go");
				expect(resultText("write")).toContain("is the memory store (read-only): use the `memory` functions");
				call("bash", { command: `git -C ${agentDir}/memory commit -m x` });
				await harness.session.prompt("again");
				expect(resultText("bash")).toContain("is the memory store (read-only): use the `memory` functions");
			});

			it("is guarded when protect.bash is false, too", async () => {
				const { harness, call, resultText, agentDir } = await withStore();
				harness.settingsManager.applyOverrides({ protect: { bash: false, bashExempt: ["*"] } });
				call("bash", { command: `echo x > ${agentDir}/memory/global/d.md` });
				await harness.session.prompt("go");
				expect(resultText("bash")).toContain("is the memory store (read-only): use the `memory` functions");
			});
		});

		it("is lifted by /protect off and back with /protect on", async () => {
			const { harness, call, resultText } = await setup();
			await harness.session.prompt("/protect off");
			call("bash", { command: "echo x > .git/config" });
			await harness.session.prompt("go");
			expect(resultText("bash")).not.toContain("is protected");
			expect(existsSync(join(harness.tempDir, ".git", "config"))).toBe(true);
			await harness.session.prompt("/protect on");
			call("bash", { command: "echo y > .git/config2" });
			await harness.session.prompt("again");
			expect(resultText("bash")).toContain("is protected (read-only)");
		});

		it("checks a nested codemode bash call with the command it really runs", async () => {
			const { harness, call, resultText } = await setup();
			const script = `const target = ".git/" + "config"; try { await tools.bash({ command: "echo x > " + target }); return "written"; } catch (error) { return error.message; }`;
			call("codemode", { code: script });
			await harness.session.prompt("go");
			expect(resultText("codemode")).toContain("which is protected (read-only): bash cannot write it");
			expect(existsSync(join(harness.tempDir, ".git", "config"))).toBe(false);
		});

		it("shows the bash switch and the exemptions with /protect", async () => {
			const { harness, notifications } = await setup();
			await harness.session.prompt("/protect");
			const text = notifications.find((n) => n.startsWith("protect: on for this session")) ?? "";
			expect(text).toContain("bash commands: checked");
			expect(text).toContain("node_modules/");
		});
	});
});
