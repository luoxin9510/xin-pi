// Directories protect guards besides the pattern lists. Protect reads this registry and the memory store's own
// directories (`memoryStoreDirs`) next to the settings lists; the settings cannot remove an entry (the `!` negation and
// `protect.bashExempt` apply to patterns only) and `protect.bash: false` does not stop the bash check of these
// directories. A built-in extension calls `registerProtectedDirs` while it loads (or when its paths are known) and keeps
// the returned function to withdraw them. The registry is module-level: it is empty in a process that did not load that
// extension, which is why the memory store does not go through it.
import { join } from "node:path";

export interface ProtectedDirs {
	/** Absolute directories nothing may write (the file tools and `bash`); reads stay allowed. */
	readOnlyDirs?: readonly string[];
	/** Absolute directories nothing may read or write (the `secret` level). */
	secretDirs?: readonly string[];
	/** Session directories outside the default one: read-only like `readOnlyDirs`, with the session-history reason text. */
	sessionDirs?: readonly string[];
}

const registered = new Set<ProtectedDirs>();

/** Registers directories; returns the function that withdraws exactly this registration. */
export function registerProtectedDirs(dirs: ProtectedDirs): () => void {
	const entry: ProtectedDirs = {
		readOnlyDirs: [...(dirs.readOnlyDirs ?? [])],
		secretDirs: [...(dirs.secretDirs ?? [])],
		sessionDirs: [...(dirs.sessionDirs ?? [])],
	};
	registered.add(entry);
	return () => {
		registered.delete(entry);
	};
}

/** All registered directories, merged. */
export function registeredProtectedDirs(): { readOnlyDirs: string[]; secretDirs: string[] } {
	const readOnlyDirs = new Set<string>();
	const secretDirs = new Set<string>();
	for (const entry of registered) {
		for (const dir of entry.readOnlyDirs ?? []) readOnlyDirs.add(dir);
		for (const dir of entry.sessionDirs ?? []) readOnlyDirs.add(dir);
		for (const dir of entry.secretDirs ?? []) secretDirs.add(dir);
	}
	return { readOnlyDirs: [...readOnlyDirs], secretDirs: [...secretDirs] };
}

/** The registered session directories (a custom `sessionDir` setting or `--session-dir`). */
export function registeredSessionDirs(): string[] {
	const dirs = new Set<string>();
	for (const entry of registered) for (const dir of entry.sessionDirs ?? []) dirs.add(dir);
	return [...dirs];
}

/**
 * The memory store (spec 02 section 12): the store is read-only, so is the record of its HEAD, and the `pending/` inbox
 * and `archive/` are secret (no read, no write). Derived from the agent directory by protect itself, so they hold in every
 * process that loads protect (subagent children included) whether or not the memory extension is loaded. The sessions
 * directory is listed too: the transcript is the evidence of what the owner typed, so the model cannot rewrite it.
 */
export function memoryStoreDirs(agentDir: string): { readOnlyDirs: string[]; secretDirs: string[] } {
	const store = join(agentDir, "memory");
	return {
		readOnlyDirs: [store, join(agentDir, "memory-state"), sessionsDirOf(agentDir)],
		secretDirs: [join(store, "pending"), join(store, "archive")],
	};
}

/** `<agentDir>/sessions`: the session files, which hold the record of what the owner typed. */
export const sessionsDirOf = (agentDir: string): string => join(agentDir, "sessions");

// Whether protect is loaded and on in this process. The memory extension reads it: without protect nothing stops the
// model writing the store with the file tools, so memory is read-only then (spec 02 section 12). The flag is
// process-wide: an SDK host that runs several sessions in one process shares it, and the last session to start or end
// decides (the tool-call checks themselves are per session and live).
let protectEnforcing = false;

/** Set by protect when a session starts (true) or ends (false) and by `/protect on` and `/protect off`. */
export function setProtectEnforcing(value: boolean): void {
	protectEnforcing = value;
}

export const isProtectEnforcing = (): boolean => protectEnforcing;
