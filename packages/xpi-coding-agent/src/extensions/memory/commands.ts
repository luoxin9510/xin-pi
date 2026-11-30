// `/memory` (spec 02 section 11): list, show, edit, undo, log, purge, review (the pending part) and adopt. Commands that
// change the store run only when the session is idle; across sessions the lock decides.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { getSessionsDir } from "../../config.ts";
import type { ExtensionAPI, ExtensionCommandContext } from "../../core/extensions/types.ts";
import { archiveRel, readArchive, recentlyArchived, restoreArchived } from "./archive.ts";
import { parseMemory, renderIndex, renderMemory, type Stored } from "./format.ts";
import { type GateEnv, GateError, parseRef, refreshAnchors, todayLocal, validateOwnerText } from "./gate.ts";
import { subjectOf } from "./git.ts";
import {
	announce,
	buildFrozenText,
	estimateTextTokens,
	INDEX_TYPE,
	latestCustomMessage,
	WRITE_ENTRY,
} from "./inject.ts";
import { type LiveStale, liveStale, refreshStatus } from "./live.ts";
import { neutralise } from "./neutralise.ts";
import { noModelCheckList } from "./nomodel.ts";
import { indexRel, type Layer, memoryRel } from "./paths.ts";
import { acceptPending, editPending, listPending, rejectPending } from "./pending.ts";
import { promoteMemory } from "./promote.ts";
import { defaultReview, reviewAfterFor } from "./review.ts";
import { afterWrite, gateEnv, projectNameOf, type Runtime, say } from "./runtime.ts";
import { refOf } from "./staleness.ts";
import { reconcileForCommand } from "./startcheck.ts";
import { GuardError, type MemoryStore } from "./store.ts";
import { tidy } from "./tidy.ts";
import { dropUsage, readUsage } from "./usage.ts";
import { applyConfirm } from "./verdicts.ts";

const USAGE =
	"usage: /memory [list [global|project|archive] | show <name> | edit <name> | undo [<commit>] | log [n] | purge <layer/name> | review | restore <layer/name> | tidy | promote <name> | adopt]";

async function find(env: GateEnv, ref: string): Promise<Stored | string> {
	const explicit = ref.includes("/") ? parseRef(ref, "global") : undefined;
	const layers: Layer[] = explicit
		? [explicit.layer]
		: env.store.key !== undefined
			? ["global", "project"]
			: ["global"];
	const name = explicit ? explicit.name : ref;
	const hits: Stored[] = [];
	for (const layer of layers) {
		const hit = (await env.store.readLayer(layer)).memories.find((memory) => memory.name === name);
		if (hit) hits.push(hit);
	}
	if (hits.length === 0) return `${ref} does not exist`;
	if (hits.length > 1) return `${name} exists in both layers: use global/${name} or project/${name}`;
	return hits[0] as Stored;
}

export function registerCommands(pi: ExtensionAPI, rt: Runtime): void {
	pi.registerCommand("memory", {
		description:
			"Long-term memory: list, show, edit, undo, log, purge, review, restore, tidy, promote, adopt [subcommand]",
		handler: async (args, ctx) => {
			if (!rt.active || !rt.store) return say(ctx, "memory is off in this session", "warning");
			const [sub = "", ...rest] = args
				.trim()
				.split(/\s+/)
				.filter((word) => word !== "");
			try {
				switch (sub) {
					case "":
						return await bare(rt, ctx);
					case "list":
						return await list(rt, ctx, rest[0]);
					case "show":
						return await show(rt, ctx, rest[0]);
					case "log":
						return await log(rt, ctx, rest[0]);
					case "edit":
					case "undo":
					case "purge":
					case "review":
					case "restore":
					case "tidy":
					case "promote":
					case "adopt":
						if (!rt.writable) return say(ctx, "memory is read-only in this run (no session file)", "warning");
						if (!ctx.isIdle()) return say(ctx, "wait until the agent is idle", "warning");
						if (sub === "edit") return await edit(pi, rt, ctx, rest[0]);
						if (sub === "undo") return await undo(pi, rt, ctx, rest[0]);
						if (sub === "purge") return await purge(pi, rt, ctx, rest[0]);
						if (sub === "review") return await review(pi, rt, ctx);
						if (sub === "restore") return await restore(pi, rt, ctx, rest[0]);
						if (sub === "tidy") return await tidy(pi, rt, ctx);
						if (sub === "promote") return await promote(pi, rt, ctx, rest[0]);
						return await adopt(pi, rt, ctx);
					default:
						return say(ctx, USAGE, "warning");
				}
			} catch (error) {
				say(
					ctx,
					error instanceof GuardError ? error.message : `${sub || "list"}: ${(error as Error).message}`,
					"error",
				);
			}
		},
	});
}

const validator = (rt: Runtime) => (text: string) => validateOwnerText(rt.settings, text);

async function bare(rt: Runtime, ctx: ExtensionCommandContext): Promise<void> {
	const store = rt.store as MemoryStore;
	const lines: string[] = [`store: ${store.root}`];
	if (store.isRepo() && ctx.hasUI && (await store.guardProblem([])) !== undefined) {
		const refused = await reconcileForCommand(store, ctx, [], validator(rt));
		if (refused) lines.push(refused);
	} else if (store.isRepo()) {
		const problem = await store.guardProblem([]);
		if (problem)
			lines.push(
				`the store was changed outside this program (${problem}); open /memory in an interactive session to review it`,
			);
	}
	if (rt.settings.overridden)
		lines.push("a memory block in project or command-line settings is ignored (user settings only)");
	const env = gateEnv(rt, ctx);
	const g = await store.readLayer("global");
	const p = await store.readLayer("project");
	lines.push(
		`global ${g.memories.length}${store.key !== undefined ? `, project ${projectNameOf(store.key)} ${p.memories.length}` : ", no project layer"}`,
	);
	const frozen = latestCustomMessage(ctx.sessionManager.getBranch(), INDEX_TYPE);
	const tokensNow = estimateTextTokens(
		buildFrozenText({
			global: g.memories,
			project: p.memories,
			...(store.key !== undefined ? { projectName: projectNameOf(store.key), projectKey: store.key } : {}),
			storePath: store.root,
			readOnly: !rt.writable,
			now: new Date(),
		}),
	);
	const frozenTokens =
		frozen?.entry.type === "custom_message"
			? (frozen.entry.details as { tokens?: number } | undefined)?.tokens
			: undefined;
	lines.push(
		`frozen text: ${frozenTokens ?? "not built yet"} tokens in this session; the store now: about ${tokensNow}`,
	);
	lines.push(`pending ${listPending(env).length}`);
	const live = await liveStale(rt, ctx, env);
	const usage = readUsage(store.root);
	const totalReads = Object.values(usage.memories).reduce((sum, entry) => sum + entry.reads, 0);
	lines.push(
		`failed anchors ${live.report.failed.length}, anchors not checked ${live.report.notChecked.length}, suspect ${live.report.suspect.length}, review due ${live.report.due.length}, reads ${totalReads} in ${usage.sessions} sessions`,
	);
	lines.push(`no model check ${(await noModelCheckList(store)).length}`);
	const wrote = ctx.sessionManager
		.getBranch()
		.filter((entry) => entry.type === "custom" && entry.customType === WRITE_ENTRY).length;
	lines.push(`this session wrote ${wrote}`);
	say(ctx, lines.join("\n"));
	await list(rt, ctx, undefined, false);
}

async function list(
	rt: Runtime,
	ctx: ExtensionCommandContext,
	which: string | undefined,
	header = true,
): Promise<void> {
	const store = rt.store as MemoryStore;
	if (which === "archive") {
		const rows = (["global", "project"] as const).flatMap((layer) =>
			readArchive(store, layer).map(
				(memory) =>
					`${layer}/${memory.name}  ${memory.type}  ${memory.origin}  ${memory.updated}  ${archiveRel(layer, store.key, memory.name)}`,
			),
		);
		return say(ctx, rows.length > 0 ? rows.join("\n") : "the archive is empty");
	}
	const layers: Layer[] = which === "global" ? ["global"] : which === "project" ? ["project"] : ["global", "project"];
	if (which !== undefined && which !== "global" && which !== "project") return say(ctx, USAGE, "warning");
	const out: string[] = [];
	for (const layer of layers) {
		if (layer === "project" && store.key === undefined) continue;
		const contents = await store.readLayer(layer);
		for (const memory of contents.memories)
			out.push(`${layer}/${memory.name}  ${memory.type}  ${memory.origin}  ${memory.updated}`);
		for (const bad of contents.unreadable) out.push(`${layer}/${bad.file}  (unreadable: ${bad.error})`);
	}
	if (header && out.length === 0) out.push("no memories yet");
	if (out.length > 0) say(ctx, out.join("\n"));
}

async function show(rt: Runtime, ctx: ExtensionCommandContext, ref: string | undefined): Promise<void> {
	if (!ref) return say(ctx, "usage: /memory show <name>", "warning");
	const env = gateEnv(rt, ctx);
	const found = await find(env, ref);
	if (typeof found === "string") return say(ctx, found, "warning");
	const rel = memoryRel(found.layer, env.store.key, found.name);
	const text = env.store.readFile(rel) ?? renderMemory(found);
	const log = await env.store.run(["log", "-3", "--oneline", "--no-decorate", "--", rel]);
	const suspect = found.suspect;
	say(
		ctx,
		`${neutralise(text)}\n--\n${log.stdout.trim() || "(no commits)"}${suspect ? `\nsuspect: ${neutralise(suspect)}` : ""}`,
	);
}

async function log(rt: Runtime, ctx: ExtensionCommandContext, count: string | undefined): Promise<void> {
	const store = rt.store as MemoryStore;
	const n = Math.max(1, Math.min(500, Number.parseInt(count ?? "20", 10) || 20));
	if (!store.isRepo()) return say(ctx, "the store has no history yet");
	const result = await store.run(["log", "--oneline", "--no-decorate", `-n${n}`]);
	say(ctx, result.stdout.trim() || "no commits");
}

async function edit(
	pi: ExtensionAPI,
	rt: Runtime,
	ctx: ExtensionCommandContext,
	ref: string | undefined,
): Promise<void> {
	if (!ref) return say(ctx, "usage: /memory edit <name>", "warning");
	if (!ctx.hasUI) return say(ctx, "edit needs an interactive session", "warning");
	const env = gateEnv(rt, ctx);
	const found = await find(env, ref);
	if (typeof found === "string") return say(ctx, found, "warning");
	const key = env.store.key;
	const file = memoryRel(found.layer, key, found.name);
	const index = indexRel(found.layer, key);
	const refused = await reconcileForCommand(env.store, ctx, [file, index], validator(rt));
	if (refused) return say(ctx, refused, "warning");
	const before = env.store.readFile(file) ?? renderMemory(found);
	const edited = await ctx.ui.editor(`memory: ${found.layer}/${found.name}`, before);
	if (edited === undefined || edited === before) return say(ctx, "nothing changed");
	const problem = validateOwnerText(rt.settings, edited, found.name);
	if (problem) return say(ctx, `not saved: ${problem}. Run /memory edit ${ref} again after fixing it.`, "warning");
	const parsed = parseMemory(edited);
	if ("error" in parsed) return say(ctx, `not saved: ${parsed.error}`, "warning");
	// The owner reading and editing a memory is a confirmation (spec 04 section 4.2): review date renewed, suspect cleared.
	const today = todayLocal();
	const memory: Stored = { ...parsed.memory, layer: found.layer, updated: today, confirmed: today };
	delete memory.suspect;
	delete memory.suspectFrom;
	await refreshAnchors(env, memory);
	if (parsed.memory.reviewAfter === found.reviewAfter) {
		const next = reviewAfterFor(memory, today, rt.settings.review ?? defaultReview());
		if (next === undefined) delete memory.reviewAfter;
		else memory.reviewAfter = next;
	}
	// Stage 10 of the owner-edit stages: the frozen text may not grow over the cap.
	const [globalNow, projectNow] = await Promise.all([env.store.readLayer("global"), env.store.readLayer("project")]);
	const swap = (list: readonly Stored[], layer: Layer) =>
		layer === found.layer ? [...list.filter((m) => m.name !== found.name), { ...memory, layer }] : list;
	const tokens = estimateTextTokens(
		buildFrozenText({
			global: swap(globalNow.memories, "global"),
			project: swap(projectNow.memories, "project"),
			...(env.store.key !== undefined
				? { projectName: projectNameOf(env.store.key), projectKey: env.store.key }
				: {}),
			storePath: env.store.root,
			readOnly: false,
			now: new Date(),
		}),
	);
	if (tokens > rt.settings.maxIndexTokens)
		return say(
			ctx,
			`not saved: the memory index would be about ${tokens} tokens; the limit is ${rt.settings.maxIndexTokens}`,
			"warning",
		);
	const done = await env.store.transact([file, index], async () => {
		const others = (await env.store.readLayer(found.layer)).memories.filter((m) => m.name !== found.name);
		return {
			changes: [
				{ path: file, content: renderMemory(memory) },
				{ path: index, content: renderIndex([...others, memory]) },
			],
			subject: subjectOf("edit", `${found.layer}/${found.name}`, memory.description),
			trailers: { Origin: "owner", Session: env.sessionId },
			result: undefined,
		};
	});
	afterWrite(rt, ctx, {
		op: "edit",
		layer: found.layer,
		name: found.name,
		commit: done.commit,
		origin: "owner",
		by: "owner",
	});
	announce(pi, [
		`- replaced ${found.layer}/${found.name}: ${neutralise(memory.description)} (the file has the new body)`,
	]);
}

async function undo(
	pi: ExtensionAPI,
	rt: Runtime,
	ctx: ExtensionCommandContext,
	arg: string | undefined,
): Promise<void> {
	const store = rt.store as MemoryStore;
	const recent = await store.extensionCommits(200);
	let target: { sha: string; subject: string; session: string } | undefined;
	if (arg === undefined) {
		const entry = [...ctx.sessionManager.getBranch()]
			.reverse()
			.find((e) => e.type === "custom" && e.customType === WRITE_ENTRY);
		const commit =
			(entry?.type === "custom" ? (entry.data as { commit?: string } | undefined)?.commit : undefined) ?? undefined;
		if (!commit) {
			const lines = recent
				.slice(0, 5)
				.map((c) => `${c.sha.slice(0, 7)}  ${c.subject}  (session ${c.session.slice(0, 8) || "?"})`);
			return say(
				ctx,
				`this session has not written anything. Newest memory commits (use /memory undo <commit>):\n${lines.join("\n") || "(none)"}`,
			);
		}
		target = recent.find((c) => c.sha.startsWith(commit));
	} else {
		target = recent.find((c) => c.sha.startsWith(arg));
		if (!target) return say(ctx, `${arg} is not a commit this program made`, "warning");
		if (!ctx.hasUI) return say(ctx, "undo <commit> needs an interactive session", "warning");
		const ok = await ctx.ui.confirm(
			"memory: undo a commit",
			`${target.subject}\nsession ${target.session}\n\nRevert it?`,
		);
		if (!ok) return say(ctx, "cancelled");
	}
	if (!target) return say(ctx, "that commit is no longer in the store", "warning");
	const refused = await reconcileForCommand(store, ctx, [], validator(rt));
	if (refused) return say(ctx, refused, "warning");
	const original = target;
	const commit = await store.exclusive(() =>
		store.revert(original.sha, `undo ${original.subject}`.slice(0, 100), {
			Origin: "owner",
			Session: ctx.sessionManager.getSessionId(),
			Undoes: original.sha.slice(0, 7),
		}),
	);
	afterWrite(rt, ctx, {
		op: "undo",
		layer: "store",
		name: original.subject.replace(/^\S+ /, ""),
		commit,
		origin: "owner",
		by: "owner",
	});
	announce(pi, [`- undone: ${neutralise(original.subject)}`]);
}

/** The `sed` of the purge's message filter: keeps an earlier subject's verb and reference, drops its words. */
export const purgeMsgFilter = (layer: string, name: string): string =>
	`sed -E 's#^((undo )*)([a-z]+) (pending/)?${layer}/${name}: .*#\\1\\3 \\4${layer}/${name}: (purged)#'`;

const GREP_SAFE = /^[a-z0-9-]+$/;

async function purge(
	pi: ExtensionAPI,
	rt: Runtime,
	ctx: ExtensionCommandContext,
	ref: string | undefined,
): Promise<void> {
	void pi;
	if (!ref) return say(ctx, "usage: /memory purge <layer/name>", "warning");
	if (!ctx.hasUI) return say(ctx, "purge is the owner's act: it needs an interactive session", "warning");
	const env = gateEnv(rt, ctx);
	const store = env.store;
	const parsed = parseRef(ref, "global");
	if (!GREP_SAFE.test(parsed.name)) return say(ctx, "not a valid name", "warning");
	const rel = memoryRel(parsed.layer, store.key, parsed.name);
	const layerIndex = indexRel(parsed.layer, store.key);
	const texts: string[] = [];
	const paths = [rel, `pending/${rel}`, `archive/${rel}`];
	for (const path of paths) {
		const raw = store.readFile(path);
		const memory = raw === null ? undefined : parseMemory(raw);
		if (memory && "memory" in memory)
			texts.push(memory.memory.description, ...(memory.memory.evidence ? [memory.memory.evidence] : []));
	}
	const ok = await ctx.ui.confirm(
		"memory: purge",
		`${ref} will be removed from the store and from its git history. This cannot be undone.`,
	);
	if (!ok) return say(ctx, "cancelled");
	const refused = await reconcileForCommand(store, ctx, [], validator(rt));
	if (refused) return say(ctx, refused, "warning");
	const rewritten = await store.exclusive(async () => {
		const contents = await store.readLayer(parsed.layer);
		const rest = contents.memories.filter((memory) => memory.name !== parsed.name);
		const { rmSync } = await import("node:fs");
		const { atomicWrite } = await import("./store.ts");
		for (const path of paths) rmSync(join(store.root, path), { force: true });
		atomicWrite(join(store.root, layerIndex), renderIndex(rest));
		await store.run(["add", "-A", "--", layerIndex]);
		await store.run(["rm", "-q", "--cached", "--ignore-unmatch", "--", ...paths]);
		await store.commitStaged(subjectOf("purge", ref, "removed"), { Origin: "owner", Session: env.sessionId });
		store.refreshLock();
		const listCommits = async () => (await store.run(["rev-list", "--all"])).stdout.split("\n").filter(Boolean);
		const before = await listCommits();
		// One index filter: drop the files from every commit and the memory's line from the derived index (no checkout).
		const indexFilter = [
			`git rm -q --cached --ignore-unmatch -r -- ${paths.join(" ")}`,
			`mode=$(git ls-files -s -- ${layerIndex} | cut -d' ' -f1)`,
			`if [ -n "$mode" ]; then blob=$(git show ":${layerIndex}" | { grep -v -F '(${parsed.name}.md)' || true; } | git hash-object -w --stdin); git update-index --cacheinfo "$mode,$blob,${layerIndex}"; fi`,
		].join("; ");
		const filtered = await store.run([
			"filter-branch",
			"-f",
			"--index-filter",
			indexFilter,
			"--msg-filter",
			// The subject of an earlier commit holds the description: keep the line, drop the words. Undo and pending
			// subjects carry the same reference.
			purgeMsgFilter(parsed.layer, parsed.name),
			"--",
			"--all",
		]);
		if (filtered.code !== 0)
			throw new Error(`the history rewrite failed: ${filtered.stderr.trim().split("\n").slice(-2).join(" ")}`);
		store.refreshLock();
		const refs = await store.run(["for-each-ref", "--format=%(refname)", "refs/original/"]);
		for (const name of refs.stdout.split("\n").filter(Boolean)) await store.run(["update-ref", "-d", name]);
		store.refreshLock();
		await store.run(["reflog", "expire", "--expire=now", "--all"]);
		store.refreshLock();
		await store.run(["gc", "-q", "--prune=now", "--aggressive"]);
		const sha = (await store.head()) ?? "";
		store.writeRecord(sha);
		const after = new Set(await listCommits());
		return before.filter((commit) => !after.has(commit)).length;
	});
	const remote = (await store.run(["remote"])).stdout.trim();
	dropUsage(store.root, [ref]);
	const sessions = scanSessions(texts);
	say(
		ctx,
		[
			`purged ${ref}: ${rewritten} commit${rewritten === 1 ? "" : "s"} rewritten.`,
			remote ? "The store has a remote: it still holds the old history." : "",
			sessions.length > 0
				? `These session files still contain the text; edit or delete them yourself:\n${sessions.join("\n")}`
				: "No session file holds the text.",
			"Any session that held the text also sent it to the model provider.",
		]
			.filter(Boolean)
			.join("\n"),
	);
}

function scanSessions(texts: string[]): string[] {
	const needles = texts
		.filter((text) => text.length >= 4)
		.flatMap((text) => [text, JSON.stringify(text).slice(1, -1)]);
	if (needles.length === 0) return [];
	const found: string[] = [];
	const walk = (dir: string, depth: number) => {
		let names: string[] = [];
		try {
			names = readdirSync(dir);
		} catch {
			return;
		}
		for (const name of names) {
			const path = join(dir, name);
			let stat: ReturnType<typeof statSync>;
			try {
				stat = statSync(path);
			} catch {
				continue;
			}
			if (stat.isDirectory()) {
				if (depth < 4) walk(path, depth + 1);
			} else if (name.endsWith(".jsonl")) {
				try {
					const content = readFileSync(path, "utf8");
					if (needles.some((needle) => content.includes(needle))) found.push(path);
				} catch {}
			}
		}
	};
	walk(getSessionsDir(), 0);
	return found;
}

/** The five staleness lists of `/memory review` (spec 04 section 10), as text for the owner. */
function staleLists(
	live: LiveStale,
	archived: Array<{ memory: Stored; date: string }>,
	unused: number,
): Array<{ title: string; lines: string[] }> {
	const byRef = new Map(live.memories.map((memory) => [refOf(memory), memory]));
	return [
		{
			title: "failed anchors",
			lines: live.report.failed.map(
				(f) =>
					`${f.ref}: ${neutralise(f.missing.slice(0, 3).join(", "))}${f.missing.length > 3 ? ` +${f.missing.length - 3} more` : ""} not found`,
			),
		},
		{
			title: "suspect",
			lines: live.report.suspect.map((m) => `${refOf(m)}: ${neutralise(m.suspect ?? "")}`),
		},
		{ title: "review due", lines: live.report.due.map((d) => `${refOf(d.memory)} (due ${d.due})`) },
		{
			title: `never read in the last ${unused} sessions`,
			lines: live.report.neverRead.filter((ref) => byRef.has(ref)),
		},
		{
			title: "recently archived (30 days)",
			lines: archived.map((a) => `${a.memory.layer}/${a.memory.name} (${a.date})`),
		},
	];
}

async function review(pi: ExtensionAPI, rt: Runtime, ctx: ExtensionCommandContext): Promise<void> {
	const env = gateEnv(rt, ctx);
	const items = listPending(env);
	const unchecked = await noModelCheckList(env.store);
	const live = await liveStale(rt, ctx, env);
	const archived = await recentlyArchived(env.store, todayLocal());
	const lists = staleLists(live, archived, rt.settings.review.unusedSessions);
	const staleCount = lists.reduce((sum, list) => sum + list.lines.length, 0);
	if (items.length === 0 && unchecked.length === 0 && staleCount === 0) return say(ctx, "nothing to review");
	if (!ctx.hasUI) {
		const out: string[] = [];
		if (items.length > 0) {
			const lines = items.map(
				(item) =>
					`${item.layer}/${item.memory.name} (${item.flag !== undefined ? "held flag, " : ""}${item.reason}, since ${item.since})${item.old ? " (old)" : ""}: ${neutralise(item.memory.description)}${item.flag !== undefined ? ` [flag: ${neutralise(item.flag)}]` : ""}`,
			);
			out.push(`${items.length} pending (review in an interactive session):\n${lines.join("\n")}`);
		}
		if (unchecked.length > 0)
			out.push(
				`${unchecked.length} saved with no model check (review in an interactive session):\n${unchecked.map((u) => `${u.layer}/${u.name}`).join("\n")}`,
			);
		for (const list of lists)
			out.push(`${list.title} (${list.lines.length})${list.lines.length > 0 ? `:\n${list.lines.join("\n")}` : ""}`);
		return say(ctx, out.join("\n"));
	}
	let stopped = false;
	for (const item of items) {
		const title =
			item.flag !== undefined
				? `memory review: held flag on ${item.layer}/${item.memory.name} (${item.reason}, since ${item.since})\nthe model doubts this memory of yours: ${neutralise(item.flag)}\n${neutralise(item.memory.description)}\n${neutralise(item.memory.body).slice(0, 600)}\naccept marks it (suspect); edit reason marks it with your own words; reject keeps it as it is`
				: `memory review: ${item.layer}/${item.memory.name}${item.old ? " (old)" : ""} (${item.reason}, since ${item.since})\n${neutralise(item.memory.description)}\n${neutralise(item.memory.body).slice(0, 600)}\ncheck: ${neutralise(item.memory.check ?? "")}${item.replaces ? `\nreplaces: ${item.replaces}` : ""}`;
		const choice = await ctx.ui.select(
			title,
			item.flag !== undefined ? ["accept", "edit reason", "reject", "skip"] : ["accept", "edit", "reject", "skip"],
		);
		if (choice === undefined) {
			stopped = true;
			break;
		}
		const fresh = gateEnv(rt, ctx);
		const refused = await reconcileForCommand(
			fresh.store,
			ctx,
			[item.rel, indexRel(item.layer, fresh.store.key), memoryRel(item.layer, fresh.store.key, item.memory.name)],
			validator(rt),
		);
		if (refused) {
			say(ctx, refused, "warning");
			stopped = true;
			break;
		}
		try {
			if (choice === "accept" || choice === "edit reason") {
				let reason: string | undefined;
				if (choice === "edit reason") {
					const typed = await ctx.ui.input?.("Reason (one line)", neutralise(item.flag ?? ""));
					if (typed === undefined || typed.trim() === "") continue;
					reason = typed;
				}
				const outcome = await acceptPending(fresh, item, reason);
				afterWrite(rt, ctx, {
					op: "accept",
					layer: outcome.layer,
					name: outcome.name,
					commit: outcome.commit,
					origin: "owner",
					by: "owner",
				});
				announce(pi, [`- accepted ${outcome.layer}/${outcome.name}: ${neutralise(outcome.memory.description)}`]);
			} else if (choice === "edit") {
				const edited = await ctx.ui.editor(
					`memory pending: ${item.layer}/${item.memory.name}`,
					fresh.store.readFile(item.rel) ?? renderMemory(item.memory),
				);
				if (edited === undefined) continue;
				const result = await editPending(fresh, item, edited);
				if ("problem" in result) say(ctx, `not saved: ${result.problem}`, "warning");
				else say(ctx, `memory: edited pending ${item.layer}/${item.memory.name} ${result.commit}`);
			} else if (choice === "reject") {
				const reason = (await ctx.ui.input?.("Reason (optional)", "")) ?? "";
				const commit = await rejectPending(fresh, item, reason);
				afterWrite(rt, ctx, {
					op: "reject",
					layer: item.layer,
					name: item.memory.name,
					commit,
					origin: "owner",
					by: "owner",
				});
			}
		} catch (error) {
			say(ctx, `${choice} failed, the item stays: ${(error as Error).message}`, "error");
		}
	}
	if (!stopped) stopped = !(await reviewUnchecked(pi, rt, ctx));
	if (!stopped) await reviewStale(pi, rt, ctx);
	await refreshStatus(rt, ctx, gateEnv(rt, ctx));
}

/** The staleness lists, item by item (spec 04 section 10): still true, edit, remove or skip; restore for an archived one. */
async function reviewStale(pi: ExtensionAPI, rt: Runtime, ctx: ExtensionCommandContext): Promise<void> {
	const env = gateEnv(rt, ctx);
	const live = await liveStale(rt, ctx, env);
	const archived = await recentlyArchived(env.store, todayLocal());
	const lists = staleLists(live, archived, rt.settings.review.unusedSessions);
	const byRef = new Map(live.memories.map((memory) => [refOf(memory), memory]));
	const seen = new Set<string>();
	const why = (ref: string): string[] =>
		lists
			.filter(
				(list) =>
					list.title !== "recently archived (30 days)" &&
					list.lines.some((l) => l === ref || l.startsWith(`${ref}:`) || l.startsWith(`${ref} (`)),
			)
			.map((list) => list.title);
	const refs = [
		...live.report.failed.map((f) => f.ref),
		...live.report.suspect.map(refOf),
		...live.report.due.map((d) => refOf(d.memory)),
		...live.report.neverRead,
	];
	for (const ref of refs) {
		if (seen.has(ref)) continue;
		seen.add(ref);
		const memory = byRef.get(ref);
		if (!memory) continue;
		const fresh = gateEnv(rt, ctx);
		const title = `memory review: ${ref} (${why(ref).join("; ")})\n${neutralise(memory.description)}\n${neutralise(memory.body).slice(0, 600)}${memory.suspect ? `\nsuspect: ${neutralise(memory.suspect)}` : ""}${memory.anchors ? `\nanchors: ${neutralise(memory.anchors.join(", "))}` : ""}`;
		const choice = await ctx.ui.select(title, ["still true", "edit", "remove", "skip"]);
		if (choice === undefined) return;
		try {
			if (choice === "still true") {
				const file = memoryRel(memory.layer, fresh.store.key, memory.name);
				const refused = await reconcileForCommand(fresh.store, ctx, [file], validator(rt));
				if (refused) return say(ctx, refused, "warning");
				const done = await applyConfirm(fresh, memory, { origin: "owner" });
				afterWrite(rt, ctx, {
					op: "confirm",
					layer: done.layer,
					name: done.name,
					commit: done.commit,
					origin: memory.origin,
					by: "owner",
				});
				announce(pi, [`- confirmed ${ref}`]);
			} else if (choice === "edit") await edit(pi, rt, ctx, ref);
			else if (choice === "remove") await ownerRemove(pi, rt, ctx, memory);
		} catch (error) {
			say(ctx, `${choice} failed, the item stays: ${(error as Error).message}`, "error");
		}
	}
	for (const { memory } of archived) {
		const ref = `${memory.layer}/${memory.name}`;
		const choice = await ctx.ui.select(
			`memory review (archived, unconfirmed): ${ref}\n${neutralise(memory.description)}\n${neutralise(memory.body).slice(0, 600)}`,
			["restore", "skip"],
		);
		if (choice === undefined) return;
		if (choice === "restore") await restore(pi, rt, ctx, ref);
	}
}

/** `/memory restore <layer/name>`: an archived memory comes back, confirmed today (the owner restoring it is a confirmation). */
async function restore(
	pi: ExtensionAPI,
	rt: Runtime,
	ctx: ExtensionCommandContext,
	ref: string | undefined,
): Promise<void> {
	if (!ref) return say(ctx, "usage: /memory restore <layer/name> (/memory list archive shows the names)", "warning");
	const env = gateEnv(rt, ctx);
	const parsed = ref.includes("/") ? parseRef(ref, "global") : undefined;
	const file = parsed ? memoryRel(parsed.layer, env.store.key, parsed.name) : undefined;
	const refused = await reconcileForCommand(
		env.store,
		ctx,
		file && parsed
			? [file, indexRel(parsed.layer, env.store.key), archiveRel(parsed.layer, env.store.key, parsed.name)]
			: [],
		validator(rt),
	);
	if (refused) return say(ctx, refused, "warning");
	try {
		const done = await restoreArchived(env, ref);
		afterWrite(rt, ctx, {
			op: "restore",
			layer: done.memory.layer,
			name: done.memory.name,
			commit: done.commit,
			origin: "owner",
			by: "owner",
		});
		announce(pi, [
			`- restored ${done.memory.layer}/${done.memory.name} from the archive (the index above does not list it; it is loaded from the next session)`,
		]);
	} catch (error) {
		if (error instanceof GateError || error instanceof GuardError) return say(ctx, error.message, "warning");
		throw error;
	}
}

/** The memories saved with no model check (spec 03 section 7): edit, remove or skip (nothing is written for a skip). */
async function reviewUnchecked(pi: ExtensionAPI, rt: Runtime, ctx: ExtensionCommandContext): Promise<boolean> {
	for (const item of await noModelCheckList(rt.store as MemoryStore)) {
		const env = gateEnv(rt, ctx);
		const found = (await env.store.readLayer(item.layer)).memories.find((m) => m.name === item.name);
		if (!found) continue;
		const title = `memory review (saved with no model check, so the duplicate check did not run): ${item.layer}/${found.name}\n${neutralise(found.description)}\n${neutralise(found.body).slice(0, 600)}`;
		const choice = await ctx.ui.select(title, ["edit", "remove", "skip"]);
		if (choice === undefined) return false;
		try {
			if (choice === "edit") await edit(pi, rt, ctx, `${item.layer}/${found.name}`);
			else if (choice === "remove") await ownerRemove(pi, rt, ctx, found);
		} catch (error) {
			say(ctx, `${choice} failed, the item stays: ${(error as Error).message}`, "error");
		}
	}
	return true;
}

async function ownerRemove(pi: ExtensionAPI, rt: Runtime, ctx: ExtensionCommandContext, found: Stored): Promise<void> {
	const env = gateEnv(rt, ctx);
	const file = memoryRel(found.layer, env.store.key, found.name);
	const index = indexRel(found.layer, env.store.key);
	const refused = await reconcileForCommand(env.store, ctx, [file, index], validator(rt));
	if (refused) return say(ctx, refused, "warning");
	const done = await env.store.transact([file, index], async () => {
		const contents = await env.store.readLayer(found.layer);
		return {
			changes: [
				{ path: file, content: null },
				{ path: index, content: renderIndex(contents.memories.filter((m) => m.name !== found.name)) },
			],
			subject: subjectOf("remove", `${found.layer}/${found.name}`, "removed in review"),
			trailers: { Origin: "owner", Session: env.sessionId },
			result: undefined,
		};
	});
	dropUsage(env.store.root, [`${found.layer}/${found.name}`]);
	afterWrite(rt, ctx, {
		op: "remove",
		layer: found.layer,
		name: found.name,
		commit: done.commit,
		origin: found.origin,
		by: "owner",
		reason: "removed in review",
	});
	announce(pi, [`- removed ${found.layer}/${found.name}`]);
}

async function promote(
	pi: ExtensionAPI,
	rt: Runtime,
	ctx: ExtensionCommandContext,
	ref: string | undefined,
): Promise<void> {
	if (!ref) return say(ctx, "usage: /memory promote <name>", "warning");
	const found = await find(gateEnv(rt, ctx), ref);
	if (typeof found === "string") return say(ctx, found, "warning");
	await promoteMemory(pi, rt, ctx, found);
}

async function adopt(pi: ExtensionAPI, rt: Runtime, ctx: ExtensionCommandContext): Promise<void> {
	const store = rt.store as MemoryStore;
	if (store.key === undefined) return say(ctx, "not in a git repository: there is no project layer", "warning");
	if (!ctx.hasUI) return say(ctx, "adopt needs an interactive session", "warning");
	const prefix = `${projectNameOf(store.key)}-`;
	const dir = join(store.root, "projects");
	const older = existsSync(dir)
		? readdirSync(dir).filter(
				(name) => name !== store.key && name.startsWith(prefix) && /^[0-9a-f]{8}$/.test(name.slice(prefix.length)),
			)
		: [];
	if (older.length === 0) return say(ctx, "no older project layer with this repository's name");
	const current = await store.readLayer("project");
	if (current.memories.length > 0)
		return say(ctx, "the current project layer already has memories; merge by hand with /memory edit", "warning");
	const choices = await Promise.all(
		older.map(async (name) => {
			const files = existsSync(join(dir, name))
				? readdirSync(join(dir, name)).filter((f) => f.endsWith(".md") && f !== "MEMORY.md")
				: [];
			return `${name} (${files.length} memories)`;
		}),
	);
	const picked = await ctx.ui.select("memory: adopt which layer?", choices);
	if (picked === undefined) return;
	const old = picked.split(" ")[0] as string;
	const refused = await reconcileForCommand(store, ctx, [], validator(rt));
	if (refused) return say(ctx, refused, "warning");
	const commit = await store.exclusive(async () => {
		const { mkdirSync, rmSync } = await import("node:fs");
		const target = join(store.root, "projects", store.key as string);
		try {
			rmSync(target, { recursive: true, force: true });
		} catch {}
		mkdirSync(join(store.root, "projects"), { recursive: true, mode: 0o700 });
		const moved = await store.run(["mv", `projects/${old}`, `projects/${store.key}`]);
		if (moved.code !== 0) throw new Error(moved.stderr.trim());
		return store.commitStaged(`adopt projects/${old}`, {
			Origin: "owner",
			Session: ctx.sessionManager.getSessionId(),
		});
	});
	afterWrite(rt, ctx, { op: "adopt", layer: "project", name: old, commit, origin: "owner", by: "owner" });
	announce(pi, [
		`- adopted the project layer ${old} (the index above does not list it; it is loaded from the next session)`,
	]);
	ctx.ui.setStatus("memory", undefined);
}

export type { GateEnv };
