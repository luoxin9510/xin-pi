import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createEventBus } from "../src/core/event-bus.ts";
import { createExtensionRuntime, loadExtensionFromFactory, loadExtensions } from "../src/core/extensions/loader.ts";
import type { ExtensionAPI } from "../src/core/extensions/types.ts";

describe("pi.registerCodemodeTemplates", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-codemode-templates-")));
	});

	afterEach(() => {
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	it("resolves a relative directory against the extension's own directory and names the extension", async () => {
		const extDir = path.join(tempDir, "ticket-pack");
		fs.mkdirSync(extDir);
		fs.writeFileSync(
			path.join(extDir, "index.ts"),
			`export default function (pi) { pi.registerCodemodeTemplates("./templates"); }\n`,
		);
		const loaded = await loadExtensions([path.join(extDir, "index.ts")], tempDir);
		expect(loaded.errors).toEqual([]);
		expect(loaded.runtime.codemodeTemplateDirs.list()).toEqual([
			{ extensionName: "ticket-pack", dir: path.join(extDir, "templates") },
		]);
	});

	it("keeps an absolute directory and names a synthetic extension by its label", async () => {
		const runtime = createExtensionRuntime();
		const factory = (pi: ExtensionAPI) => {
			pi.registerCodemodeTemplates(path.join(tempDir, "a"));
		};
		await loadExtensionFromFactory(factory, tempDir, createEventBus(), runtime, "<inline:demo>");
		expect(runtime.codemodeTemplateDirs.list()).toEqual([{ extensionName: "demo", dir: path.join(tempDir, "a") }]);
	});

	it("notifies listeners when a directory is registered later, and the disposer removes it", async () => {
		const runtime = createExtensionRuntime();
		let api: ExtensionAPI | undefined;
		await loadExtensionFromFactory(
			(pi) => {
				api = pi;
			},
			tempDir,
			createEventBus(),
			runtime,
			"<inline:late>",
		);
		const pi = api as ExtensionAPI;
		let changes = 0;
		const stop = pi.onCodemodeTemplateDirsChanged(() => {
			changes++;
		});
		const dispose = pi.registerCodemodeTemplates(path.join(tempDir, "late"));
		expect(changes).toBe(1);
		expect(pi.getCodemodeTemplateDirs()).toEqual([{ name: "late", dir: path.join(tempDir, "late") }]);
		dispose();
		expect(changes).toBe(2);
		expect(pi.getCodemodeTemplateDirs()).toEqual([]);
		dispose();
		expect(changes).toBe(2);
		pi.registerCodemodeTemplates(path.join(tempDir, "again"));
		expect(changes).toBe(3);
		stop();
		pi.registerCodemodeTemplates(path.join(tempDir, "more"));
		expect(changes).toBe(3);
	});

	it("a disposer called while the extension loads cancels the registration", async () => {
		const runtime = createExtensionRuntime();
		await loadExtensionFromFactory(
			(pi) => {
				pi.registerCodemodeTemplates(path.join(tempDir, "gone"))();
				pi.registerCodemodeTemplates(path.join(tempDir, "kept"));
			},
			tempDir,
			createEventBus(),
			runtime,
			"<inline:cancel>",
		);
		expect(runtime.codemodeTemplateDirs.list().map((entry) => entry.dir)).toEqual([path.join(tempDir, "kept")]);
	});

	it("throws for a relative directory when the extension has no directory of its own", async () => {
		const runtime = createExtensionRuntime();
		await expect(
			loadExtensionFromFactory(
				(pi) => {
					pi.registerCodemodeTemplates("./templates");
				},
				tempDir,
				createEventBus(),
				runtime,
				"<inline:nodir>",
			),
		).rejects.toThrow(/absolute path/);
		expect(runtime.codemodeTemplateDirs.list()).toEqual([]);
	});

	it("registers nothing for an extension that fails to load", async () => {
		const runtime = createExtensionRuntime();
		await expect(
			loadExtensionFromFactory(
				(pi) => {
					pi.registerCodemodeTemplates(path.join(tempDir, "x"));
					throw new Error("boom");
				},
				tempDir,
				createEventBus(),
				runtime,
				"<inline:fails>",
			),
		).rejects.toThrow("boom");
		expect(runtime.codemodeTemplateDirs.list()).toEqual([]);
	});
});
