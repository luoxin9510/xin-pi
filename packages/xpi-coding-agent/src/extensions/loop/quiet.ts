// Quiet ticks (spec xpi-loop, "Quiet ticks and folding"): a run that ended with `loop_next({ noop: true })` adds one to
// the loop's `quietStreak` in its snapshot. In the conversation a streak is shown as one line, `loop L1 · 3 quiet checks,
// last 14:20`, on its first tick; the others show nothing. Display only: the model still sees every tick, and the entries
// stay in the session file. Pure.

import { LOOP_CUSTOM_TYPE, type LoopData, loopOf } from "../../core/loops.ts";
import type { SessionEntry } from "../../core/session-manager.ts";

/** What a tick shows: the head of a streak the whole streak, the rest nothing. */
export type QuietView = { head: true; total: number; lastAt: number | undefined } | { head: false };

/** loop id, then tick number to its view. A tick that was not quiet has no entry. */
export type QuietTable = Map<string, Map<number, QuietView>>;

/**
 * Built from the loops' snapshots: the last snapshot of tick `n` (the one with `iterations === n` written at the run's
 * end) holds the streak after that tick, so tick `n` was quiet when it is above zero.
 */
export function quietTable(entries: readonly SessionEntry[]): QuietTable {
	const perLoop = new Map<string, Map<number, { q: number; at: number | undefined }>>();
	for (const entry of entries) {
		if (entry.type !== "custom" || entry.customType !== LOOP_CUSTOM_TYPE) continue;
		const loop: LoopData | undefined = loopOf(entry);
		if (!loop) continue;
		const ticks = perLoop.get(loop.id) ?? new Map();
		ticks.set(loop.iterations, { q: loop.quietStreak, at: loop.lastTickAt });
		perLoop.set(loop.id, ticks);
	}
	const table: QuietTable = new Map();
	for (const [id, ticks] of perLoop) {
		const views = new Map<number, QuietView>();
		for (const [n, { q }] of ticks) {
			// quiet only when the streak grew by one since the tick before (an interrupted or failed run resets it)
			if (q < 1 || q !== (ticks.get(n - 1)?.q ?? 0) + 1) continue;
			if (q > 1) {
				views.set(n, { head: false });
				continue;
			}
			let total = 1;
			while (ticks.get(n + total)?.q === total + 1) total++;
			views.set(n, { head: true, total, lastAt: ticks.get(n + total - 1)?.at });
		}
		table.set(id, views);
	}
	return table;
}
