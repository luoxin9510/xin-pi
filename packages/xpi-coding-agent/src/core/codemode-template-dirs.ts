/** Codemode template directories that extensions register with `pi.registerCodemodeTemplates()`. */

export interface RegisteredCodemodeTemplateDir {
	/** Name of the extension that registered the directory (`extension:<name>` in diagnostics). */
	extensionName: string;
	/** Absolute directory. */
	dir: string;
}

/** Template directories registered by the extensions of one runtime. */
export class CodemodeTemplateDirRegistry {
	private readonly entries: RegisteredCodemodeTemplateDir[] = [];
	private readonly listeners = new Set<() => void>();

	/** Add a directory; the returned function removes this registration. */
	add(entry: RegisteredCodemodeTemplateDir): () => void {
		const stored = { ...entry };
		this.entries.push(stored);
		this.notify();
		return () => {
			const index = this.entries.indexOf(stored);
			if (index === -1) return;
			this.entries.splice(index, 1);
			this.notify();
		};
	}

	/** Copies of the registered directories, in registration order. */
	list(): RegisteredCodemodeTemplateDir[] {
		return this.entries.map((entry) => ({ ...entry }));
	}

	/** Call `listener` after every change; the returned function stops it. */
	onChange(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	private notify(): void {
		for (const listener of [...this.listeners]) {
			try {
				listener();
			} catch {
				// A failing listener must not block the others or the registration.
			}
		}
	}
}
