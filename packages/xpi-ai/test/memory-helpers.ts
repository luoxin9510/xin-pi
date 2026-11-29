// GC-based measurements for cost guards and leak tests: bytes a function allocates, and collecting garbage on demand.
import { GCProfiler, getHeapStatistics, setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

setFlagsFromString("--expose-gc");
const gc = runInNewContext("gc") as () => void;

/** Run a full garbage collection a few times, yielding in between so finalizers and weak references settle. */
export async function collectGarbage(): Promise<void> {
	for (let round = 0; round < 4; round++) {
		await new Promise((resolve) => setImmediate(resolve));
		gc();
	}
}

/**
 * Bytes `run` allocates on the JavaScript heap, including garbage collected while it ran: the heap growth plus what
 * every collection during the run freed.
 */
export async function allocatedBytes(run: () => unknown): Promise<number> {
	gc();
	const profiler = new GCProfiler();
	profiler.start();
	const before = getHeapStatistics().used_heap_size;
	await run();
	const after = getHeapStatistics().used_heap_size;
	const { statistics } = profiler.stop();
	let freed = 0;
	for (const collection of statistics) {
		freed += collection.beforeGC.heapStatistics.usedHeapSize - collection.afterGC.heapStatistics.usedHeapSize;
	}
	return after - before + freed;
}

/**
 * The references whose targets are still alive once nothing else should hold them. A collection does not always finalize a
 * weak reference at once (a target can survive a round or two for reasons inside the engine), so this collects up to
 * `rounds` times with a short wait between and returns as soon as none is left: a real leak still fails, within seconds.
 */
export async function survivors(references: WeakRef<object>[], rounds = 50): Promise<WeakRef<object>[]> {
	let alive = references;
	for (let round = 0; round < rounds && alive.length > 0; round++) {
		await collectGarbage();
		alive = alive.filter((reference) => reference.deref() !== undefined);
		if (alive.length > 0) await new Promise((resolve) => setTimeout(resolve, 10));
	}
	return alive;
}
