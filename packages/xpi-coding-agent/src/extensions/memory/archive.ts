// The archive of unconfirmed `observed` memories (spec 04 section 6, decisions 7 and 31) and the owner's `restore`.
// Archiving happens when a new session builds its frozen text, under the store lock, in one commit. `archive/` is a protect
// `secret` directory: the model's tools cannot read or write it, this extension reads it for the owner.

import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { CHECK_BUDGET, checkAnchors } from "./anchors.ts";
import { parseMemory, renderIndex, renderMemory, type Stored } from "./format.ts";
import { type GateEnv, GateError, todayLocal } from "./gate.ts";
import { subjectOf } from "./git.ts";
import { indexRel, type Layer, layerRel, memoryRel } from "./paths.ts";
import {
	archiveDate,
	defaultReview,
	hasStateWords,
	lastConfirmed,
	type ReviewSettings,
	reviewAfterFor,
} from "./review.ts";
import { GuardError, type MemoryStore } from "./store.ts";
import { dropUsage, readUsage, type UsageFile } from "./usage.ts";

export const archiveRel = (layer: Layer, key: string | undefined, name: string): string =>
	`archive/${layerRel(layer, key)}/${name}.md`;

/** How a candidate's anchors are `stat`ed on the spot (spec 04 section 6). */
export interface AnchorProbe {
	/** The top directory of this session's checkout; undefined outside a project (project memories are then not probed). */
	root: string | undefined;
	exists?: (path: string) => boolean;
	home?: string;
	budget?: number;
}

/**
 * The `observed` memories whose archive date is in the past, with that date. A candidate that names paths is not archived on
 * the strength of the stored `anchorPassed` alone (a lost `usage.json` would archive it): its anchors are `stat`ed now, and
 * when every one exists it counts as passed today. The `stat`s share one budget.
 */
export function archiveCandidates(
	memories: readonly Stored[],
	review: ReviewSettings,
	usage: UsageFile,
	today: string,
	probe?: AnchorProbe,
): Array<{ memory: Stored; date: string; since: string }> {
	const out: Array<{ memory: Stored; date: string; since: string }> = [];
	let budget = probe?.budget ?? CHECK_BUDGET;
	for (const memory of memories) {
		let anchorPassed = usage.memories[`${memory.layer}/${memory.name}`]?.anchorPassed;
		let date = archiveDate(memory, review, anchorPassed);
		if (date === undefined || date >= today) continue;
		if (probe && memory.anchors && memory.anchors.length > 0 && !hasStateWords(memory)) {
			const check = checkAnchors(
				[{ ref: `${memory.layer}/${memory.name}`, layer: memory.layer, anchors: memory.anchors }],
				probe.root,
				{ budget, ...(probe.exists ? { exists: probe.exists } : {}), ...(probe.home ? { home: probe.home } : {}) },
			);
			budget = Math.max(0, budget - check.checked);
			// Not checked (budget used up): not archived on a guess, left for the next session.
			if (check.notChecked.length > 0) continue;
			if (check.passed.length > 0) {
				anchorPassed = today;
				date = archiveDate(memory, review, anchorPassed);
			}
		}
		if (date !== undefined && date < today)
			out.push({ memory, date, since: lastConfirmed(memory, anchorPassed) ?? date });
	}
	return out;
}

export interface ArchiveOutcome {
	names: string[];
	commit?: string;
}

/**
 * Moves the unconfirmed `observed` memories of the loaded layers to `archive/`, in one commit. Does nothing when there are
 * none, or when the store was changed outside this program (the owner is asked at the next start check, not here).
 */
export async function archiveUnconfirmed(
	store: MemoryStore,
	options: {
		trusted: boolean;
		today: string;
		review: ReviewSettings;
		sessionId: string;
		/** For the anchor `stat`s; omitted: anchors are not probed. */
		probe?: AnchorProbe;
	},
): Promise<ArchiveOutcome> {
	if (!store.isRepo()) return { names: [] };
	const layers: Layer[] = store.key !== undefined && options.trusted ? ["global", "project"] : ["global"];
	const usage = readUsage(store.root);
	const found: ReturnType<typeof archiveCandidates> = [];
	for (const layer of layers)
		found.push(
			...archiveCandidates(
				(await store.readLayer(layer)).memories,
				options.review,
				usage,
				options.today,
				options.probe,
			),
		);
	if (found.length === 0) return { names: [] };
	const touched = new Set<string>();
	for (const { memory } of found) {
		touched.add(memoryRel(memory.layer, store.key, memory.name));
		touched.add(archiveRel(memory.layer, store.key, memory.name));
		touched.add(indexRel(memory.layer, store.key));
	}
	try {
		const done = await store.transact([...touched], async () => {
			// Under the lock: the candidates again, from the layer as it is now (another session may have archived them).
			const mineNow = new Map<Layer, Stored[]>();
			const moving: ReturnType<typeof archiveCandidates> = [];
			for (const layer of layers) {
				const memories = (await store.readLayer(layer)).memories;
				mineNow.set(layer, memories);
				moving.push(
					...archiveCandidates(
						memories,
						options.review,
						readUsage(store.root),
						options.today,
						options.probe,
					).filter(({ memory }) => touched.has(memoryRel(memory.layer, store.key, memory.name))),
				);
			}
			if (moving.length === 0) throw new NothingToArchive();
			const leavingRefs = new Set(moving.map(({ memory }) => `${memory.layer}/${memory.name}`));
			const changes: Array<{ path: string; content: string | null }> = [];
			for (const layer of layers) {
				const mine = mineNow.get(layer) ?? [];
				const leaving = mine.filter((m) => leavingRefs.has(`${layer}/${m.name}`));
				if (leaving.length === 0) continue;
				for (const memory of leaving) {
					changes.push({ path: archiveRel(layer, store.key, memory.name), content: renderMemory(memory) });
					changes.push({ path: memoryRel(layer, store.key, memory.name), content: null });
				}
				changes.push({
					path: indexRel(layer, store.key),
					content: renderIndex(mine.filter((m) => !leavingRefs.has(`${layer}/${m.name}`))),
				});
			}
			const names = moving.map(({ memory }) => `${memory.layer}/${memory.name}`);
			const since = moving.map((m) => m.since).sort()[0] ?? options.today;
			return {
				changes,
				subject: `archive ${names.length} memor${names.length === 1 ? "y" : "ies"}: unconfirmed since ${since}`,
				trailers: { Origin: "system", Session: options.sessionId, Memories: names.join(", ") },
				result: names,
			};
		});
		dropUsage(store.root, done.result);
		return { names: done.result, commit: done.commit };
	} catch (error) {
		if (error instanceof GuardError || error instanceof NothingToArchive) return { names: [] };
		throw error;
	}
}

class NothingToArchive extends Error {}

// ---------------------------------------------------------------------------------------------- reading the archive

export function readArchive(store: MemoryStore, layer: Layer): Stored[] {
	if (layer === "project" && store.key === undefined) return [];
	const rel = `archive/${layerRel(layer, store.key)}`;
	let names: string[] = [];
	try {
		names = readdirSync(join(store.root, rel));
	} catch {
		return [];
	}
	const out: Stored[] = [];
	for (const file of names.sort()) {
		if (!file.endsWith(".md")) continue;
		const text = store.readFile(`${rel}/${file}`);
		const parsed = text === null ? undefined : parseMemory(text);
		if (parsed && "memory" in parsed && `${parsed.memory.name}.md` === file) out.push({ ...parsed.memory, layer });
	}
	return out;
}

/** Archived memories of the loaded layers that went into the archive in the last `days` days, newest first. */
export async function recentlyArchived(
	store: MemoryStore,
	today: string,
	days = 30,
): Promise<Array<{ memory: Stored; date: string }>> {
	if (!store.isRepo()) return [];
	const result = await store.run([
		"log",
		"--no-decorate",
		"--diff-filter=A",
		"--name-only",
		"--format=%x1e%cs",
		"--",
		"archive/",
	]);
	if (result.code !== 0) return [];
	const since = new Date(`${today}T00:00:00Z`);
	since.setUTCDate(since.getUTCDate() - days);
	const limit = since.toISOString().slice(0, 10);
	const dates = new Map<string, string>();
	for (const record of result.stdout.split("\x1e")) {
		const [date = "", ...files] = record.split("\n").map((line) => line.trim());
		for (const file of files) if (file !== "" && !dates.has(file)) dates.set(file, date);
	}
	const out: Array<{ memory: Stored; date: string }> = [];
	for (const layer of ["global", "project"] as const) {
		for (const memory of readArchive(store, layer)) {
			const date = dates.get(archiveRel(layer, store.key, memory.name));
			if (date !== undefined && date >= limit) out.push({ memory, date });
		}
	}
	return out.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
}

/** The owner restores an archived memory: back into its layer, confirmed today (one commit, `Origin: owner`). */
export async function restoreArchived(env: GateEnv, ref: string): Promise<{ commit: string; memory: Stored }> {
	const { store } = env;
	const slash = ref.indexOf("/");
	const layer = (slash === -1 ? "" : ref.slice(0, slash)) as Layer;
	const name = slash === -1 ? ref : ref.slice(slash + 1);
	if (layer !== "global" && layer !== "project")
		throw new GateError("name the layer: restore global/<name> or project/<name>");
	if (layer === "project" && (store.key === undefined || !env.trusted))
		throw new GateError("project memory is not available here");
	const found = readArchive(store, layer).find((m) => m.name === name);
	if (!found) throw new GateError(`${layer}/${name} is not in the archive (/memory list archive shows what is)`);
	const file = memoryRel(layer, store.key, name);
	const from = archiveRel(layer, store.key, name);
	const index = indexRel(layer, store.key);
	const done = await store.transact([file, from, index], async () => {
		const live = (await store.readLayer(layer)).memories;
		if (live.some((m) => m.name === name))
			throw new GateError(`${layer}/${name} exists again: edit or remove it first`);
		const today = todayLocal(env.now);
		const memory: Stored = { ...found, confirmed: today };
		delete memory.suspect;
		delete memory.suspectFrom;
		const reviewAfter = reviewAfterFor(memory, today, env.settings.review ?? defaultReview());
		if (reviewAfter === undefined) delete memory.reviewAfter;
		else memory.reviewAfter = reviewAfter;
		return {
			changes: [
				{ path: file, content: renderMemory(memory) },
				{ path: from, content: null },
				{ path: index, content: renderIndex([...live, memory]) },
			],
			subject: subjectOf("restore", `${layer}/${name}`, "restored from the archive"),
			trailers: { Origin: "owner", Session: env.sessionId },
			result: memory,
		};
	});
	return { commit: done.commit, memory: done.result };
}

export const archiveExists = (store: MemoryStore): boolean => existsSync(join(store.root, "archive"));
