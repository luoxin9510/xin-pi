// Directories an extension asks protect to guard. Protect reads this registry next to the settings lists; the
// settings cannot remove an entry (the `!` negation and `protect.bashExempt` apply to patterns only) and
// `protect.bash: false` does not stop the bash check of these directories. A built-in extension calls
// `registerProtectedDirs` while it loads (or when its paths are known) and keeps the returned function to withdraw them.

export interface ProtectedDirs {
	/** Absolute directories nothing may write (the file tools and `bash`); reads stay allowed. */
	readOnlyDirs?: readonly string[];
	/** Absolute directories nothing may read or write (the `secret` level). */
	secretDirs?: readonly string[];
}

const registered = new Set<ProtectedDirs>();

/** Registers directories; returns the function that withdraws exactly this registration. */
export function registerProtectedDirs(dirs: ProtectedDirs): () => void {
	const entry: ProtectedDirs = {
		readOnlyDirs: [...(dirs.readOnlyDirs ?? [])],
		secretDirs: [...(dirs.secretDirs ?? [])],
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
		for (const dir of entry.secretDirs ?? []) secretDirs.add(dir);
	}
	return { readOnlyDirs: [...readOnlyDirs], secretDirs: [...secretDirs] };
}
