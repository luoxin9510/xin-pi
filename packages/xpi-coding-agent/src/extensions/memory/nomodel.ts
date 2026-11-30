// Memories saved while the duplicate check had no model (spec 03 sections 5.4 and 7): the latest commit that touched the
// memory's file carries `Stages: no model check`. A later edit, rewrite or removal takes the memory off the list.

import type { Layer } from "./paths.ts";
import { memoryRel } from "./paths.ts";
import type { MemoryStore } from "./store.ts";

export const NO_MODEL_CHECK = "no model check";

export interface Unchecked {
	layer: Layer;
	name: string;
}

export async function noModelCheckList(store: MemoryStore): Promise<Unchecked[]> {
	if (!store.isRepo()) return [];
	const wanted = new Map<string, Unchecked>();
	for (const layer of ["global", "project"] as const) {
		if (layer === "project" && store.key === undefined) continue;
		for (const memory of (await store.readLayer(layer)).memories)
			wanted.set(memoryRel(layer, store.key, memory.name), { layer, name: memory.name });
	}
	if (wanted.size === 0) return [];
	// No commit cap (decision 48): the log is limited by path, to the memory files of the loaded layers.
	const result = await store.run([
		"log",
		"--no-decorate",
		"--name-only",
		"--format=%x1e%H%x1f%(trailers:key=Stages,valueonly,separator=%x2c)",
		"--",
		...[...wanted.keys()].map((file) => `:(literal)${file}`),
	]);
	if (result.code !== 0) return [];
	const seen = new Set<string>();
	const out: Unchecked[] = [];
	for (const record of result.stdout.split("\x1e")) {
		const [header = "", ...rest] = record.split("\n");
		const stages = header.split("\x1f")[1] ?? "";
		for (const file of rest.map((line) => line.trim()).filter((line) => line !== "")) {
			if (seen.has(file)) continue;
			seen.add(file);
			const hit = wanted.get(file);
			if (hit && stages.includes(NO_MODEL_CHECK)) out.push(hit);
		}
	}
	return out;
}
