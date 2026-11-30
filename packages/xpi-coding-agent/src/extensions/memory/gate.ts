// The gate (spec 02 section 5, decisions 2, 5, 10, 18, 22, 23, 26): a pipeline of stages that a save passes before one
// atomic write and one commit. Cheap string stages first. Later specs insert stages at the marked seam with `insertAfter`.

import type { CompleteOptions, CompleteResult } from "../../core/side-call.ts";
import { candidatePaths, checkAnchors, extractAnchors, MAX_ANCHORS, resolveAnchor, storedAnchor } from "./anchors.ts";
import { stageAudience } from "./audience.ts";
import { stageDuplicate } from "./dedup.ts";
import { GateError } from "./errors.ts";
import { evidenceProblem, type SaidEntry } from "./evidence.ts";
import {
	indexLine,
	type Memory,
	type MemoryType,
	ORIGINS,
	type Origin,
	parseMemory,
	renderIndex,
	renderMemory,
	type Stored,
	setExtra,
	sortMemories,
	TYPES,
} from "./format.ts";
import { subjectOf } from "./git.ts";
import { buildFrozenText, estimateTextTokens } from "./inject.ts";
import { type ContextFile, coveredBy, refusalText } from "./instruction-files.ts";
import { lint } from "./lint.ts";
import { textProblem } from "./neutralise.ts";
import { gitToplevel, indexRel, type Layer, memoryRel, nameProblem, pendingRel } from "./paths.ts";
import { defaultReview, type ReviewSettings, reviewAfterFor } from "./review.ts";
import { secretProblem } from "./secrets.ts";
import type { MemoryStore, Plan } from "./store.ts";
import { dropUsage, leastUsedOrder, readUsage } from "./usage.ts";

export { GateError };

export interface GateSettings {
	maxIndexTokens: number;
	maxLineChars: number;
	maxBodyBytes: number;
	/** The duplicate check (spec 03); defaults apply when absent. */
	dedup?: { enabled: boolean; model: string; timeoutMs: number; overlap: number };
	/** Share of a sentence's 4-grams an instruction file must hold to refuse a save (spec 03 section 4). */
	instructionOverlap?: number;
	/** Review periods (spec 04); the defaults apply when absent. */
	review?: ReviewSettings;
}

export interface GateEnv {
	store: MemoryStore;
	settings: GateSettings;
	sessionId: string;
	/** `ctx.isProjectTrusted()`. */
	trusted: boolean;
	said: readonly SaidEntry[];
	/** The taint source of this session, or undefined. */
	taint: string | undefined;
	now?: Date;
	/** Absolute store path for the frozen text estimate. */
	projectName?: string;
	/** `ctx.complete`: the side model call of the duplicate check. Absent: word overlap only. */
	complete?: <T = unknown>(options: CompleteOptions) => Promise<CompleteResult<T>>;
	/** The instruction files the session loaded (cached from `before_agent_start`). */
	contextFiles?: readonly ContextFile[];
	/** The session's working directory, where the project's instruction file lives. */
	projectRoot?: string;
}

export interface SaveInput {
	name: string;
	description: string;
	body: string;
	type: MemoryType;
	origin: Origin;
	evidence?: string;
	check?: string;
	layer?: Layer;
	replaces?: string;
	/** Required for a project memory: whose it is (spec 03, decision 29). */
	audience?: "owner" | "everyone";
	/** One sentence: why this is not the duplicate the check found. */
	distinct?: string;
}

export interface RemoveInput {
	name: string;
	reason: string;
	evidence?: string;
}

export interface SaveOutcome {
	pending: boolean;
	layer: Layer;
	name: string;
	/** The path shown to the model: `global/name` or `pending/global/name`. */
	saved: string;
	commit: string;
	replaced?: string;
	notes: string[];
	memory: Stored;
	op: "remember" | "update" | "hold";
}

export interface SaveContext {
	env: GateEnv;
	input: SaveInput;
	layer: Layer;
	notes: string[];
	/** Extra commit trailers set by stages (`Distinct-From`). */
	trailers: Record<string, string>;
	today: string;
	/** Set by the taint stage: the reason the memory is held in `pending/`. */
	hold?: string;
	/** The memory `replaces` names, resolved. */
	target?: Stored;
	/** Skips the taint stage (the owner accepted a pending item). */
	skipTaint?: boolean;
	/** `created` and `session` of a memory being written over. */
	existing?: Stored;
	/** Set by the `anchors` stage: the paths the memory names that exist now (spec 04 section 2). */
	anchors?: string[];
	/** Set by the `review` stage. */
	reviewAfter?: string;
	/** The memory is confirmed by this write (the owner accepted it out of `pending/`). */
	confirmed?: boolean;
	/** A `replaces` save of the same name with the same body: it renews nothing (decision 52). */
	sameBody?: boolean;
}

export const SAME_BODY_NOTE =
	"body unchanged: the review date was not renewed and a suspect mark stays; to say it still holds, call memory__confirm";

export interface GateStage {
	name: string;
	run(context: SaveContext): void | Promise<void>;
}

export const todayLocal = (now = new Date()): string => {
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
};

const DEFAULT_LAYER: Record<MemoryType, Layer> = {
	user: "global",
	feedback: "global",
	project: "project",
	reference: "project",
};

function fieldsOf(input: SaveInput): Array<[string, string | undefined]> {
	return [
		["name", input.name],
		["description", input.description],
		["body", input.body],
		["evidence", input.evidence],
		["check", input.check],
	];
}

function candidate(c: SaveContext, now = c.today): Stored {
	const same = c.sameBody ? c.target : undefined;
	const memory: Stored = {
		layer: c.layer,
		name: c.input.name,
		description: c.input.description,
		type: c.input.type,
		origin: c.input.origin,
		session: c.env.sessionId,
		created: c.existing?.created ?? same?.created ?? now,
		updated: same?.updated ?? now,
		extra: c.existing && c.existing.origin === c.input.origin ? [...c.existing.extra] : same ? [...same.extra] : [],
		body: c.input.body,
	};
	if (c.input.evidence !== undefined) memory.evidence = c.input.evidence;
	if (c.input.check !== undefined) memory.check = c.input.check;
	if (same) {
		// Saying the same thing again vouches for nothing: dates, the suspect mark and the anchors stay as they were.
		if (same.reviewAfter !== undefined) memory.reviewAfter = same.reviewAfter;
		if (same.confirmed !== undefined) memory.confirmed = same.confirmed;
		if (same.suspect !== undefined) memory.suspect = same.suspect;
		if (same.suspectFrom !== undefined) memory.suspectFrom = same.suspectFrom;
		if (same.anchors !== undefined) memory.anchors = same.anchors;
		return memory;
	}
	if (c.reviewAfter !== undefined) memory.reviewAfter = c.reviewAfter;
	if (c.confirmed) memory.confirmed = now;
	if (c.anchors !== undefined && c.anchors.length > 0) memory.anchors = c.anchors;
	return memory;
}

const SAFE_REF = /^(?:(?:global|project)\/)?[a-z0-9][a-z0-9-]{0,63}$/;

/** `layer/name` or `name` (the memory's own layer). */
export function parseRef(ref: string, own: Layer): { layer: Layer; name: string } {
	const slash = ref.indexOf("/");
	if (slash === -1) return { layer: own, name: ref };
	const layer = ref.slice(0, slash);
	if (layer !== "global" && layer !== "project")
		throw new GateError("that is not a memory reference: use name or global/name or project/name");
	return { layer, name: ref.slice(slash + 1) };
}

// ---------------------------------------------------------------------------------------------- stages

function stageContext(c: SaveContext): void {
	const { env, input } = c;
	let layer: Layer = input.layer ?? DEFAULT_LAYER[input.type];
	if (layer === "project" && env.store.key === undefined) {
		if (input.layer === "project") throw new GateError("there is no project layer: not in a git repository");
		layer = "global";
		c.notes.push("not in a git repository: saved to the global layer");
	}
	if (layer === "project" && !env.trusted)
		throw new GateError("project memory is not available: this folder is not trusted");
	c.layer = layer;
}

function stageShape(c: SaveContext): void {
	const { input, env } = c;
	const problem = nameProblem(input.name);
	if (problem) throw new GateError(problem);
	if (typeof input.description !== "string" || input.description.trim() === "")
		throw new GateError("description must not be empty");
	if (input.description.includes("\n")) throw new GateError("description must be one line");
	if (typeof input.body !== "string" || input.body.trim() === "") throw new GateError("body must not be empty");
	const bytes = Buffer.byteLength(input.body, "utf8");
	if (bytes > env.settings.maxBodyBytes)
		throw new GateError(`body is ${bytes} bytes; the limit is ${env.settings.maxBodyBytes}. Shorten it`);
	if (!(TYPES as readonly string[]).includes(input.type))
		throw new GateError(`type must be one of ${TYPES.join(", ")}`);
	if (!(ORIGINS as readonly string[]).includes(input.origin)) throw new GateError("origin must be told or observed");
	if (input.origin === "told") {
		if (!input.evidence) throw new GateError("origin told needs evidence: the owner's exact words");
		if (input.check !== undefined)
			throw new GateError("check belongs to origin observed; a told memory carries evidence");
	} else {
		if (!input.check) throw new GateError("origin observed needs check: one line saying how to verify it");
		if (input.evidence !== undefined)
			throw new GateError("evidence belongs to origin told; an observed memory carries check");
		if (input.check.includes("\n") || input.check.length > 200)
			throw new GateError("check must be one line of at most 200 characters");
	}
	if (input.evidence?.includes("\n")) input.evidence = input.evidence.replace(/\s*\n\s*/g, " ");
}

function stageLine(c: SaveContext): void {
	const text = indexLine(candidate(c));
	const length = [...text].length;
	if (length > c.env.settings.maxLineChars)
		throw new GateError(
			`the index line would be ${length} characters; the limit is ${c.env.settings.maxLineChars}. Shorten the description`,
		);
}

function stageCharacters(c: SaveContext): void {
	for (const [field, text] of fieldsOf(c.input)) {
		if (text === undefined) continue;
		const problem = textProblem(field, text);
		if (problem) throw new GateError(problem);
	}
}

function stageSecrets(c: SaveContext): void {
	for (const [field, text] of fieldsOf(c.input)) {
		if (text === undefined) continue;
		const problem = secretProblem(field, text);
		if (problem) throw new GateError(problem);
	}
}

function stageEvidence(c: SaveContext): void {
	if (c.input.origin !== "told" || c.input.evidence === undefined) return;
	const problem = evidenceProblem(c.input.evidence, c.env.said);
	if (problem) throw new GateError(problem);
}

/** Stage 7, run again under the lock with the layer as it is then. */
function replaceRules(
	c: SaveContext,
	layerMemories: readonly Stored[],
	otherLayer: readonly Stored[] | undefined,
	targetLayer: Layer | undefined,
): void {
	const { input } = c;
	c.target = undefined;
	if (input.replaces !== undefined) {
		const ref = parseRef(input.replaces, c.layer);
		const nameBad = nameProblem(ref.name);
		if (nameBad) throw new GateError(`replaces: ${nameBad}`);
		const pool = ref.layer === c.layer ? layerMemories : (otherLayer ?? []);
		void targetLayer;
		const target = pool.find((memory) => memory.name === ref.name);
		if (!target) throw new GateError(`replaces: ${ref.layer}/${ref.name} does not exist`);
		if (target.origin === "told" && input.origin !== "told")
			throw new GateError(
				`${ref.layer}/${ref.name} is a told memory: it can only be rewritten with the owner's new words (origin told, with evidence typed in this session)`,
			);
		c.target = { ...target, layer: ref.layer };
	}
	const existing = layerMemories.find((memory) => memory.name === input.name);
	c.existing = existing;
	if (existing) {
		const replacesSame = c.target && c.target.layer === c.layer && c.target.name === input.name;
		if (!replacesSame)
			throw new GateError(
				`${c.layer}/${input.name} exists: pass \`replaces: "${input.name}"\` to rewrite it, or choose another name`,
			);
	}
	if (c.target && !c.existing && c.target.layer === c.layer && c.target.name === input.name) c.existing = c.target;
	// Decision 52: rewriting a memory with its own body is not a confirmation.
	// Same words under another name are the same memory: a rename must not clear the suspect mark or renew the dates.
	const words = (text: string): string => text.replace(/\s+/g, " ").trim();
	c.sameBody =
		c.target !== undefined &&
		c.target.origin === input.origin &&
		words(c.target.body) === words(input.body) &&
		!c.confirmed;
	if (c.sameBody && !c.notes.includes(SAME_BODY_NOTE)) c.notes.push(SAME_BODY_NOTE);
}

function stageLint(c: SaveContext): void {
	const problems = lint(c.input);
	if (problems.length > 0) throw new GateError(problems.join("\n"));
}

function stageInstructionFiles(c: SaveContext): void {
	const files = c.env.contextFiles;
	if (files === undefined || files.length === 0) return;
	const hit = coveredBy(`${c.input.description}\n${c.input.body}`, files, c.env.settings.instructionOverlap ?? 0.85);
	if (hit) throw new GateError(refusalText(hit));
}

function stageTaint(c: SaveContext): void {
	if (c.skipTaint) return;
	if (c.env.taint !== undefined && c.input.origin === "observed") c.hold = `tainted: ${c.env.taint}`;
}

function stageReview(c: SaveContext): void {
	c.reviewAfter = reviewAfterFor(candidate(c), c.today, c.env.settings.review ?? defaultReview());
}

/** The paths `text` names that exist now (spec 04 section 2), for a memory of `layer`. Never throws. */
export async function anchorsFor(env: GateEnv, layer: Layer, text: string): Promise<string[]> {
	try {
		const root = layer === "project" && env.projectRoot ? await gitToplevel(env.projectRoot) : undefined;
		return extractAnchors(text, { layer, root });
	} catch {
		return [];
	}
}

/**
 * The anchors among `anchors` that do not exist now (a model confirm keeps these: it must not clear them unverified).
 * `undefined` when they could not be checked (a project memory with no resolvable project root). Never throws.
 */
export async function missingAnchors(
	env: GateEnv,
	layer: Layer,
	anchors: readonly string[],
): Promise<string[] | undefined> {
	try {
		const root = layer === "project" && env.projectRoot ? await gitToplevel(env.projectRoot) : undefined;
		if (layer === "project" && root === undefined) return undefined;
		const check = checkAnchors([{ ref: "x", layer, anchors: [...anchors] }], root, {
			budget: Number.MAX_SAFE_INTEGER,
		});
		return check.failed.flatMap((f) => f.missing);
	} catch {
		return undefined;
	}
}

/** Sets or clears `anchors` on a memory from its current words: owner edit and confirm re-check what the memory names. */
export async function refreshAnchors(env: GateEnv, memory: Stored): Promise<void> {
	const anchors = await anchorsFor(env, memory.layer, `${memory.description}\n${memory.body}`);
	if (anchors.length > 0) memory.anchors = anchors;
	else delete memory.anchors;
}

/** Paths the memory names that exist now (spec 04 section 2). Never fails a save. */
async function stageAnchors(c: SaveContext): Promise<void> {
	c.anchors = undefined;
	const text = `${c.input.description}\n${c.input.body}`;
	const anchors = await anchorsFor(c.env, c.layer, text);
	// A model rewrite of a memory must not drop a gone path the new words still name: that would clear its (unverified) mark.
	const carried = await carriedAnchors(c, text, anchors);
	const all = [...carried, ...anchors.filter((a) => !carried.includes(a))].slice(0, MAX_ANCHORS);
	if (all.length === 0) return;
	c.anchors = all;
	c.notes.push(`anchors: ${all.length}`);
}

/**
 * The target's stored anchors a `replaces` save keeps: gone now (or unchecked) and still named by the new words. A rewrite that
 * moves the memory to the other layer keeps its gone anchors, resolved against the project root and stored as
 * `extractAnchors` stores them for the new layer: project to global collapses the home, global to project is relative
 * again inside the project root. The root is looked up only when one of the two layers is the project.
 */
async function carriedAnchors(c: SaveContext, text: string, fresh: readonly string[]): Promise<string[]> {
	const stored = c.target?.anchors;
	if (!c.target || c.confirmed || stored === undefined || stored.length === 0) return [];
	try {
		// Only a project layer on either side has a root to resolve or relativise against.
		const root =
			c.env.projectRoot && (c.target.layer === "project" || c.layer === "project")
				? await gitToplevel(c.env.projectRoot)
				: undefined;
		const gone = (await missingAnchors(c.env, c.target.layer, stored)) ?? stored;
		const tokens = candidatePaths(text);
		const out: string[] = [];
		for (const anchor of stored) {
			if (!gone.includes(anchor)) continue;
			let carried = anchor;
			if (c.target.layer !== c.layer) {
				// Moved between layers: resolve against the project root, then store as `extractAnchors` would for the new layer
				// (project to global collapses the home; global to project is relative again inside the project root).
				const resolved = resolveAnchor(anchor, root);
				if (resolved === undefined) continue;
				carried = storedAnchor(resolved, c.layer, root);
			}
			const abs = resolveAnchor(carried, root);
			const named = tokens.some(
				(t) => t === anchor || t === carried || (abs !== undefined && resolveAnchor(t, root) === abs),
			);
			if (named && !fresh.includes(carried) && !out.includes(carried)) out.push(carried);
		}
		return out;
	} catch {
		return [];
	}
}

function estimateWith(env: GateEnv, global: readonly Stored[], project: readonly Stored[]): number {
	const text = buildFrozenText({
		global: sortMemories(global),
		project: sortMemories(project),
		...(env.store.key !== undefined ? { projectName: env.projectName ?? "project", projectKey: env.store.key } : {}),
		storePath: env.store.root,
		readOnly: false,
		now: env.now ?? new Date(),
	});
	return estimateTextTokens(text);
}

function capCheck(c: SaveContext, global: readonly Stored[], project: readonly Stored[]): void {
	if (c.hold) return;
	const next = candidate(c);
	const without = (list: readonly Stored[], layer: Layer) =>
		list.filter(
			(memory) =>
				!(
					memory.layer === layer &&
					(memory.name === next.name || (c.target && c.target.layer === layer && memory.name === c.target.name))
				),
		);
	const g = c.layer === "global" ? [...without(global, "global"), next] : without(global, "global");
	const p = c.layer === "project" ? [...without(project, "project"), next] : without(project, "project");
	if (c.target && c.target.layer === "global" && c.layer !== "global") {
		/* the target was removed from its own layer by `without` above */
	}
	const tokens = estimateWith(c.env, g, p);
	if (tokens <= c.env.settings.maxIndexTokens) return;
	const rank = leastUsedOrder([...global, ...project], (m) => `${m.layer}/${m.name}`, readUsage(c.env.store.root));
	const named = rank
		.slice(0, 5)
		.map((memory) => `${memory.layer}/${memory.name} (${memory.origin}, updated ${memory.updated})`);
	throw new GateError(
		`the memory index would be about ${tokens} tokens; the limit is ${c.env.settings.maxIndexTokens}. Nothing is truncated: remove or replace one first. Least used: ${named.join("; ")}`,
	);
}

/** The save pipeline, in order. Specs 03 and 04 insert stages with {@link insertAfter}. */
export const SAVE_STAGES: GateStage[] = [
	{ name: "context", run: stageContext },
	{ name: "shape", run: stageShape },
	{ name: "line", run: stageLine },
	{ name: "characters", run: stageCharacters },
	{ name: "secrets", run: stageSecrets },
	{ name: "evidence", run: stageEvidence },
	{
		name: "replace",
		run: async (c) => {
			const own = await c.env.store.readLayer(c.layer);
			const ref = c.input.replaces ? parseRef(c.input.replaces, c.layer) : undefined;
			const otherLayer = ref && ref.layer !== c.layer ? await c.env.store.readLayer(ref.layer) : undefined;
			replaceRules(c, own.memories, otherLayer?.memories, ref?.layer);
		},
	},
	// spec 03: lint, audience, instruction-file check, duplicate check and quote judgement
	{ name: "lint", run: stageLint },
	{ name: "review", run: stageReview },
	{ name: "audience", run: stageAudience },
	{ name: "instruction-files", run: stageInstructionFiles },
	{ name: "duplicate", run: stageDuplicate },
	{ name: "taint", run: stageTaint },
	{
		name: "cap",
		run: async (c) => {
			const [g, p] = await Promise.all([c.env.store.readLayer("global"), c.env.store.readLayer("project")]);
			capCheck(c, g.memories, p.memories);
		},
	},
	{ name: "anchors", run: stageAnchors },
];

export function insertAfter(name: string, stage: GateStage): void {
	const at = SAVE_STAGES.findIndex((s) => s.name === name);
	if (at === -1) throw new Error(`no gate stage named ${name}`);
	SAVE_STAGES.splice(at + 1, 0, stage);
}

// ---------------------------------------------------------------------------------------------- save

export interface SaveOptions {
	/** The owner accepted this memory out of `pending/`: skip the taint stage. */
	skipTaint?: boolean;
	/** Values for the pending file's extra fields. */
	pendingExtra?: Array<[string, string]>;
	origin?: string;
	/** `Confirmed-By` trailer value. */
	confirmedBy?: string;
	op?: "accept";
	/** A `pending/` file the same commit deletes (accepting a held memory). */
	deletePending?: string;
	/** The write confirms the memory (`confirmed` = today): the owner accepted it. */
	confirmed?: boolean;
}

export async function saveMemory(env: GateEnv, input: SaveInput, options: SaveOptions = {}): Promise<SaveOutcome> {
	const now = env.now ?? new Date();
	const c: SaveContext = {
		env,
		input: { ...input },
		layer: "global",
		notes: [],
		trailers: {},
		today: todayLocal(now),
	};
	if (options.skipTaint) c.skipTaint = true;
	if (options.confirmed) c.confirmed = true;
	for (const stage of SAVE_STAGES) await stage.run(c);
	const memory = candidate(c);
	const key = env.store.key;
	const touched: string[] = [];
	let replacedRef: string | undefined;
	if (c.hold) {
		touched.push(pendingRel(c.layer, key, memory.name));
		const pending: Stored = { ...memory, extra: [...memory.extra] };
		setExtra(pending, "pending_since", c.today);
		setExtra(pending, "pending_reason", JSON.stringify(c.hold));
		setExtra(pending, "pending_session", JSON.stringify(env.sessionId));
		if (input.replaces !== undefined) setExtra(pending, "replaces", JSON.stringify(input.replaces));
		const rel = touched[0] as string;
		const subject = subjectOf("hold", `${c.layer}/${memory.name}`, c.hold);
		const trailers = {
			Origin: "observed",
			Session: env.sessionId,
			Stages: c.notes.join("; ") || undefined,
			...c.trailers,
		};
		const done = await env.store.transact(touched, async () => {
			// Never overwrite an item that waits for the owner: a second save under its name would replace what they are about to read.
			if (env.store.readFile(rel) !== null)
				throw new GateError(
					`pending/${c.layer}/${memory.name} already waits for the owner's review: choose another name, or ask the owner to review it first`,
				);
			return { changes: [{ path: rel, content: renderMemory(pending) }], subject, trailers, result: undefined };
		});
		return {
			pending: true,
			layer: c.layer,
			name: memory.name,
			saved: `pending/${c.layer}/${memory.name}`,
			commit: done.commit,
			notes: c.notes,
			memory,
			op: "hold",
		};
	}
	if (
		c.sameBody &&
		c.existing &&
		renderMemory({ ...memory, session: c.existing.session }) === renderMemory(c.existing)
	) {
		// Nothing would change: no commit (git has nothing to commit), the note says why.
		return {
			pending: false,
			layer: c.layer,
			name: memory.name,
			saved: `${c.layer}/${memory.name}`,
			commit: ((await env.store.head()) ?? "").slice(0, 7),
			notes: c.notes,
			memory: c.existing,
			op: "update",
		};
	}
	const file = memoryRel(c.layer, key, memory.name);
	touched.push(file, indexRel(c.layer, key));
	if (options.deletePending) touched.push(options.deletePending);
	const target = c.target;
	const targetMoves = target !== undefined && !(target.layer === c.layer && target.name === memory.name);
	if (targetMoves && target) {
		touched.push(memoryRel(target.layer, key, target.name));
		if (target.layer !== c.layer) touched.push(indexRel(target.layer, key));
		replacedRef = `${target.layer}/${target.name}`;
	}
	const rewrote = c.existing !== undefined;
	const op = rewrote || targetMoves ? "update" : "remember";
	const done = await env.store.transact([...new Set(touched)], async () => {
		// Under the lock: the layer as it is now, and the stages that read the store again.
		const own = await env.store.readLayer(c.layer);
		const otherLayer = target && target.layer !== c.layer ? await env.store.readLayer(target.layer) : undefined;
		const fresh: SaveContext = { ...c, notes: [...c.notes] };
		replaceRules(fresh, own.memories, otherLayer?.memories, target?.layer);
		const g = await env.store.readLayer("global");
		const p = await env.store.readLayer("project");
		capCheck(fresh, g.memories, p.memories);
		const final = candidate(fresh);
		const changes: Array<{ path: string; content: string | null }> = [{ path: file, content: renderMemory(final) }];
		const ownList = [
			...own.memories.filter(
				(memory) =>
					memory.name !== final.name && !(targetMoves && target?.layer === c.layer && memory.name === target.name),
			),
			final,
		];
		changes.push({ path: indexRel(c.layer, key), content: renderIndex(ownList) });
		if (options.deletePending) changes.push({ path: options.deletePending, content: null });
		if (targetMoves && target) {
			changes.push({ path: memoryRel(target.layer, key, target.name), content: null });
			if (target.layer !== c.layer) {
				changes.push({
					path: indexRel(target.layer, key),
					content: renderIndex((otherLayer?.memories ?? []).filter((memory) => memory.name !== target.name)),
				});
			}
		}
		return {
			changes,
			subject: subjectOf(options.op === "accept" ? "accept" : op, `${c.layer}/${final.name}`, final.description),
			trailers: {
				Origin: options.origin ?? final.origin,
				Session: env.sessionId,
				Stages: fresh.notes.join("; ") || undefined,
				...c.trailers,
				...(options.confirmedBy ? { "Confirmed-By": options.confirmedBy } : {}),
			},
			result: final,
		};
	});
	if (replacedRef) dropUsage(env.store.root, [replacedRef]);
	return {
		pending: false,
		layer: c.layer,
		name: memory.name,
		saved: `${c.layer}/${memory.name}`,
		commit: done.commit,
		...(replacedRef ? { replaced: replacedRef } : {}),
		notes: c.notes,
		memory: done.result,
		op,
	};
}

// ---------------------------------------------------------------------------------------------- remove

export interface RemoveOutcome {
	layer: Layer;
	name: string;
	commit: string;
	memory: Stored;
}

/** The one memory `name` (or `layer/name`) means, or a GateError (not found, or in both layers). */
export async function locateMemory(env: GateEnv, ref: string): Promise<Stored> {
	const explicit = ref.includes("/") ? parseRef(ref, "global") : undefined;
	const layers: Layer[] = explicit
		? [explicit.layer]
		: env.store.key !== undefined && env.trusted
			? ["global", "project"]
			: ["global"];
	const name = explicit ? explicit.name : ref;
	const found: Stored[] = [];
	for (const layer of layers) {
		const contents = await env.store.readLayer(layer);
		const hit = contents.memories.find((memory) => memory.name === name);
		if (hit) found.push(hit);
	}
	if (found.length === 0) throw new GateError(`${SAFE_REF.test(ref) ? ref : "that memory"} does not exist`);
	if (found.length > 1)
		throw new GateError(`${name} exists in both layers: name it as global/${name} or project/${name}`);
	const target = found[0] as Stored;
	if (target.layer === "project" && !env.trusted)
		throw new GateError("project memory is not available: this folder is not trusted");
	return target;
}

export async function removeMemory(env: GateEnv, input: RemoveInput): Promise<RemoveOutcome> {
	const nameBad = (ref: string) => {
		const problem = nameProblem(parseRef(ref, "global").name);
		if (problem) throw new GateError(problem);
	};
	nameBad(input.name);
	if (typeof input.reason !== "string" || input.reason.trim() === "" || input.reason.includes("\n"))
		throw new GateError("reason must be one non-empty line");
	for (const [field, text] of [
		["reason", input.reason],
		["evidence", input.evidence],
	] as const) {
		if (text === undefined) continue;
		const problem = textProblem(field, text) ?? secretProblem(field, text);
		if (problem) throw new GateError(problem);
	}
	const key = env.store.key;
	const target = await locateMemory(env, input.name);
	if (target.origin === "told") {
		if (!input.evidence)
			throw new GateError(
				"this memory is origin told: removing it needs evidence, the owner's words typed in this session. If the owner has not said so, tell the owner instead.",
			);
		const problem = evidenceProblem(input.evidence, env.said);
		if (problem)
			throw new GateError(`${problem} The owner has not typed this in this session: tell the owner instead.`);
	} else if (env.taint !== undefined) {
		throw new GateError(
			"this session read outside content, so it may not remove an observed memory: flag it with tools.memory__flag instead, or tell the owner.",
		);
	}
	const file = memoryRel(target.layer, key, target.name);
	const index = indexRel(target.layer, key);
	const done = await env.store.transact([file, index], async () => {
		const contents = await env.store.readLayer(target.layer);
		if (!contents.memories.some((memory) => memory.name === target.name))
			throw new GateError(`${target.layer}/${target.name} no longer exists`);
		return {
			changes: [
				{ path: file, content: null },
				{ path: index, content: renderIndex(contents.memories.filter((memory) => memory.name !== target.name)) },
			],
			subject: subjectOf("remove", `${target.layer}/${target.name}`, input.reason),
			trailers: { Origin: "model", Session: env.sessionId },
			result: undefined,
		} satisfies Plan<undefined>;
	});
	dropUsage(env.store.root, [`${target.layer}/${target.name}`]);
	return { layer: target.layer, name: target.name, commit: done.commit, memory: target };
}

// ---------------------------------------------------------------------------------------------- owner edits

/** The owner-edit stages (spec 02 5.3): parse, shape, index line, characters, secrets. Returns the problem or undefined. */
export function validateOwnerText(settings: GateSettings, text: string, expectName?: string): string | undefined {
	const parsed = parseMemory(text);
	if ("error" in parsed) return parsed.error;
	const memory = parsed.memory;
	const nameBad = nameProblem(memory.name);
	if (nameBad) return nameBad;
	if (expectName !== undefined && memory.name !== expectName) return `name must stay ${expectName}`;
	if (memory.description.includes("\n")) return "description must be one line";
	const bytes = Buffer.byteLength(memory.body, "utf8");
	if (bytes > settings.maxBodyBytes) return `body is ${bytes} bytes; the limit is ${settings.maxBodyBytes}`;
	const length = [...indexLine(memory)].length;
	if (length > settings.maxLineChars)
		return `the index line would be ${length} characters; the limit is ${settings.maxLineChars}`;
	if (memory.origin === "told" && !memory.evidence) return "origin told needs evidence";
	if (memory.origin === "observed" && !memory.check) return "origin observed needs check";
	const texts: Array<[string, string | undefined]> = [
		["name", memory.name],
		["description", memory.description],
		["body", memory.body],
		["evidence", memory.evidence],
		["check", memory.check],
		...memory.extra.map(([key, raw]) => [key, raw] as [string, string]),
	];
	for (const [field, value] of texts) {
		if (value === undefined) continue;
		const problem = textProblem(field, value) ?? secretProblem(field, value);
		if (problem) return problem;
	}
	return undefined;
}

export type { Memory };
