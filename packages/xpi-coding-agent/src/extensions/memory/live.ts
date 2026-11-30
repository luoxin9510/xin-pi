// The staleness report as it is now (spec 04 section 10), computed when `/memory review` runs and for the status line: not
// the frozen marks, so a path that was fixed since disappears from the list. Reads and `stat`s only; writes nothing.

import type { ExtensionContext } from "../../core/extensions/types.ts";
import type { Stored } from "./format.ts";
import { type GateEnv, todayLocal } from "./gate.ts";
import { gitToplevel } from "./paths.ts";
import { listPending } from "./pending.ts";
import { defaultReview } from "./review.ts";
import type { Runtime } from "./runtime.ts";
import { refOf, type StaleReport, staleReport } from "./staleness.ts";
import { readUsage } from "./usage.ts";

export interface LiveStale {
	report: StaleReport;
	memories: Stored[];
	pending: number;
}

export async function liveStale(
	rt: Runtime,
	ctx: ExtensionContext,
	env: GateEnv,
	now = new Date(),
	/** Read the memories as committed at this sha, not from the working tree (tidy builds its proposal on one commit). */
	rev?: string,
): Promise<LiveStale> {
	const store = env.store;
	const layers = store.key !== undefined && env.trusted ? (["global", "project"] as const) : (["global"] as const);
	const memories: Stored[] = [];
	for (const layer of layers) memories.push(...(await store.readLayer(layer, rev)).memories);
	const root = store.key !== undefined ? await gitToplevel(ctx.cwd) : undefined;
	const report = staleReport({
		memories,
		root,
		today: todayLocal(now),
		review: rt.settings.review ?? defaultReview(),
		usage: readUsage(store.root),
	});
	return { report, memories, pending: listPending(env).length };
}

/** `memory: 2 to review, 1 unverified`, or undefined when there is nothing (spec 04 section 10, UI only). */
export function statusText(live: LiveStale): string | undefined {
	const doubted = new Set([...live.report.suspect.map(refOf), ...live.report.due.map((d) => refOf(d.memory))]);
	const toReview = live.pending + doubted.size;
	const unverified = live.report.failed.length;
	const parts = [
		...(toReview > 0 ? [`${toReview} to review`] : []),
		...(unverified > 0 ? [`${unverified} unverified`] : []),
	];
	return parts.length > 0 ? `memory: ${parts.join(", ")}` : undefined;
}

export async function refreshStatus(rt: Runtime, ctx: ExtensionContext, env: GateEnv): Promise<void> {
	if (!ctx.hasUI || !rt.store?.isRepo()) return;
	try {
		ctx.ui.setStatus("memory", statusText(await liveStale(rt, ctx, env)));
	} catch {}
}

export { refOf };
