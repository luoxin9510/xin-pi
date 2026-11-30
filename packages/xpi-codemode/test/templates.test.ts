import { afterEach, describe, expect, it } from "vitest";
import {
	type CodemodeHostCall,
	CodemodeSandbox,
	type CodemodeSandboxBase,
	type CodemodeSandboxBaseOptions,
	type CodemodeTemplate,
	type CodemodeTool,
	InlineCodemodeSandbox,
	loadQuickJSWasm,
	RemoteCodemodeSandbox,
	serveCodemodeRemote,
} from "../src/index.ts";

/**
 * Templates run inside the script's own VM: the same tools proxy, memory limit, deadline and cancellation. The same script
 * must give the same output on every backend (the remote one clones every message, as Workers RPC does; the Cloudflare
 * sandbox is that remote sandbox, and the portable entry exports the inline and remote ones).
 */
const BUDGET = 50_000;
const BACKENDS: Record<string, (options: CodemodeSandboxBaseOptions) => CodemodeSandboxBase> = {
	worker: (options) => new CodemodeSandbox(options),
	inline: (options) => new InlineCodemodeSandbox({ ...options, wasm: loadQuickJSWasm(), interruptBudget: BUDGET }),
	remote: (options) =>
		new RemoteCodemodeSandbox({
			...options,
			remote: () => ({
				execute: (request, exchange) =>
					serveCodemodeRemote(
						structuredClone(request),
						async (messages) => structuredClone(await exchange(structuredClone(messages))),
						{ wasm: loadQuickJSWasm(), maxInterruptBudget: BUDGET },
					),
			}),
		}),
};

const sandboxes: CodemodeSandboxBase[] = [];
afterEach(async () => {
	await Promise.all(sandboxes.splice(0).map((sandbox) => sandbox.close()));
});

const double: CodemodeTool = { name: "double", execute: (args) => (args as { n: number }).n * 2 };
const wrap = (body: string): string => `((tools, console) => { let __template; ${body}\n return __template; })`;
const triple: CodemodeTemplate = {
	path: ["mcp__x", "triple"],
	source: wrap(
		"/** doc */ const twice = async (n) => tools.double({ n });\n__template = async function triple(params) { return (await twice(params.n)) + params.n; }",
	),
};
const plain: CodemodeTemplate = {
	path: ["add_one"],
	rawName: "add-one",
	source: wrap("__template = async (params) => params.n + 1"),
};

for (const [name, create] of Object.entries(BACKENDS)) {
	describe(`templates on the ${name} backend`, () => {
		const run = (
			code: string,
			templates: CodemodeTemplate[],
			tools: CodemodeTool[] = [double],
			timeoutMs = 10_000,
		) => {
			const sandbox = create({ tools, timeoutMs });
			sandboxes.push(sandbox);
			return sandbox.execute(code, { templates });
		};

		it("calls a namespaced and a top-level template, both spellings of the name", async () => {
			const result = await run(
				`return [await templates.mcp__x.triple({ n: 5 }), await templates.add_one({ n: 1 }), await templates["add-one"]({ n: 2 })]`,
				[triple, plain],
			);
			expect(result).toMatchObject({ ok: true, value: [15, 2, 3] });
			if (result.ok) expect(result.calls.map((call) => call.name)).toEqual(["double"]);
		});

		it("runs the template's tool calls through the script's tool table", async () => {
			const seen: string[] = [];
			const spy: CodemodeTool = {
				name: "double",
				execute: (args) => {
					seen.push(JSON.stringify(args));
					return 2;
				},
			};
			const result = await run("return await templates.mcp__x.triple({ n: 7 })", [triple], [spy]);
			expect(result).toMatchObject({ ok: true, value: 9 });
			expect(seen).toEqual(['{"n":7}']);
		});

		it("freezes the table and guards unknown names, listing every name", async () => {
			const result = await run(
				`let msg = ""; try { templates.mcp__x.trple } catch (e) { msg = e.message }
				 try { templates.nope } catch (e) { msg += "|" + e.message }
				 let frozen = Object.isFrozen(templates) && Object.isFrozen(templates.mcp__x);
				 try { templates.add_one = 1 } catch (e) {}
				 return { msg, frozen, kept: typeof templates.add_one }`,
				[triple, plain],
			);
			expect(result.ok).toBe(true);
			if (!result.ok) return;
			const value = result.value as { msg: string; frozen: boolean; kept: string };
			expect(value.msg).toContain("templates.mcp__x.trple does not exist");
			expect(value.msg).toContain("templates.mcp__x.triple");
			expect(value.msg).toContain("templates.nope does not exist");
			expect(value.frozen).toBe(true);
			expect(value.kept).toBe("function");
		});

		it("rejects a template that throws, with its dotted name in the stack", async () => {
			const boom: CodemodeTemplate = {
				path: ["boom"],
				source: wrap("__template = async function boom() { throw new Error('bad'); }"),
			};
			const result = await run("return await templates.boom({})", [boom]);
			expect(result).toMatchObject({ ok: false, error: { kind: "script", message: "bad" } });
			if (!result.ok) expect(result.error.stack).toContain("codemode-template:boom");
		});

		it("reports a template that does not compile when it is called, not before", async () => {
			const broken: CodemodeTemplate = { path: ["broken"], source: "((tools, console) => { let x = ; })" };
			const result = await run(
				"const ok = templates.add_one; try { await templates.broken({}) } catch (e) { return e.message }",
				[broken, plain],
			);
			expect(result.ok).toBe(true);
			if (result.ok) expect(String(result.value)).toContain("templates.broken is broken");
		});

		it("throws the reason for a template that is listed but not loaded", async () => {
			const skipped: CodemodeTemplate = { path: ["big"], reason: "the 256 KiB limit" };
			const result = await run("try { await templates.big({}) } catch (e) { return e.message }", [skipped]);
			expect(result.ok && String(result.value)).toContain("templates.big is not loaded: the 256 KiB limit");
		});

		it("has no templates global when none is passed", async () => {
			const sandbox = create({ timeoutMs: 10_000 });
			sandboxes.push(sandbox);
			expect(await sandbox.execute("return typeof templates")).toMatchObject({ ok: true, value: "undefined" });
		});

		it("covers template code with the script's memory limit", async () => {
			const hog: CodemodeTemplate = {
				path: ["hog"],
				source: wrap("__template = async () => { const a = []; while (true) a.push(new Array(100000).fill(1)); }"),
			};
			const sandbox = create({ timeoutMs: 20_000, memoryLimitBytes: 16 * 1024 * 1024 });
			sandboxes.push(sandbox);
			const result = await sandbox.execute("return await templates.hog({})", { templates: [hog] });
			expect(result.ok).toBe(false);
		});

		it("ends a template that spins at the script's deadline", async () => {
			const spin: CodemodeTemplate = {
				path: ["spin"],
				source: wrap("__template = async () => { while (true) {} }"),
			};
			const result = await run("return await templates.spin({})", [spin], [double], 1_500);
			expect(result).toMatchObject({ ok: false });
			if (!result.ok) expect(["timeout"]).toContain(result.error.kind);
			// The 1.5 s deadline plus killing a spinning worker can pass vitest's 5 s default on a loaded CI runner.
		}, 20_000);

		it("cancels a template's pending tool call when the script is aborted", async () => {
			let aborted = false;
			const slow: CodemodeTool = {
				name: "slow",
				execute: (_args, { signal }) =>
					new Promise((_resolve, reject) => {
						signal.addEventListener("abort", () => {
							aborted = true;
							reject(new Error("aborted"));
						});
					}),
			};
			const waits: CodemodeTemplate = { path: ["waits"], source: wrap("__template = async () => tools.slow({})") };
			const controller = new AbortController();
			const sandbox = create({ tools: [slow], timeoutMs: 10_000 });
			sandboxes.push(sandbox);
			const pending = sandbox.execute("return await templates.waits({})", {
				templates: [waits],
				signal: controller.signal,
			});
			await new Promise((resolve) => setTimeout(resolve, 300));
			controller.abort();
			expect(await pending).toMatchObject({ ok: false, error: { kind: "aborted" } });
			expect(aborted).toBe(true);
		});
	});
}

describe("templates in deterministic runs", () => {
	it("changes the fingerprint when a template's source changes", async () => {
		const fingerprints: string[] = [];
		for (const source of ["__template = async () => 1", "__template = async () => 2"]) {
			const sandbox = new CodemodeSandbox({});
			const calls: CodemodeHostCall[] = [];
			const run = sandbox.start("return await templates.t({})", {
				startedAt: 0,
				seed: 1,
				templates: [{ path: ["t"], source: wrap(source) }],
				onStarted: (fingerprint) => fingerprints.push(fingerprint),
				onCall: (call) => calls.push(call),
			});
			expect(await run.result).toMatchObject({ ok: true });
			await sandbox.close();
		}
		expect(fingerprints).toHaveLength(2);
		expect(fingerprints[0]).not.toBe(fingerprints[1]);
	});
});
