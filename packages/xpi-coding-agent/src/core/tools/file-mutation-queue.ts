import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { getPathComparisonKey } from "../../utils/paths.ts";

const fileMutationQueues = new Map<string, Promise<void>>();
let registrationQueue = Promise.resolve();

function isMissingPathError(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		(error.code === "ENOENT" || error.code === "ENOTDIR")
	);
}

// Platform casing too: a file that does not exist yet has no real path, so on
// Windows `a.txt` and `A.txt` would otherwise get separate queues for one file.
async function getMutationQueueKey(filePath: string): Promise<string> {
	const resolvedPath = resolve(filePath);
	try {
		return getPathComparisonKey(await realpath(resolvedPath));
	} catch (error) {
		if (isMissingPathError(error)) {
			return getPathComparisonKey(resolvedPath);
		}
		throw error;
	}
}

/**
 * Serialize file mutation operations targeting the same file.
 * Operations for different files still run in parallel.
 */
export async function withFileMutationQueue<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
	return withMutationQueueKey(() => getMutationQueueKey(filePath), fn);
}

/** Serialize mutations of one virtual resource (see `registerScheme`), keyed by its URL. */
export async function withUrlMutationQueue<T>(url: string, fn: () => Promise<T>): Promise<T> {
	// Real keys are absolute paths, so the prefix keeps the two apart.
	return withMutationQueueKey(async () => `url:${url}`, fn);
}

async function withMutationQueueKey<T>(getKey: () => Promise<string>, fn: () => Promise<T>): Promise<T> {
	const registration = registrationQueue.then(async () => {
		const key = await getKey();
		const currentQueue = fileMutationQueues.get(key) ?? Promise.resolve();

		let releaseNext!: () => void;
		const nextQueue = new Promise<void>((resolveQueue) => {
			releaseNext = resolveQueue;
		});
		const chainedQueue = currentQueue.then(() => nextQueue);
		fileMutationQueues.set(key, chainedQueue);

		return { key, currentQueue, chainedQueue, releaseNext };
	});
	registrationQueue = registration.then(
		() => undefined,
		() => undefined,
	);

	const { key, currentQueue, chainedQueue, releaseNext } = await registration;
	await currentQueue;
	try {
		return await fn();
	} finally {
		releaseNext();
		if (fileMutationQueues.get(key) === chainedQueue) {
			fileMutationQueues.delete(key);
		}
	}
}
