// The store (spec 02 section 4 and 8): a git repository under `<agentDir>/memory`, one lock, atomic writes, one commit per
// write, and the guard that refuses a write when the history moved outside this program (review 2, blocker B1-r).

import { randomBytes } from "node:crypto";
import {
	closeSync,
	existsSync,
	fsyncSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { type Memory, parseMemory, renderIndex, type Stored } from "./format.ts";
import { commitMessage, type GitResult, type GitRunner, runGit, type Trailers } from "./git.ts";
import { assertSafePath, headRecordPath, type Layer, layerRel, stateDir, storeRoot } from "./paths.ts";

export const GUARD_TEXT =
	"memory: the store was changed outside this program since this session started (or this file has uncommitted changes); nothing was written. Tell the owner: /memory offers to review it.";

export class GuardError extends Error {
	constructor() {
		super(GUARD_TEXT);
	}
}

export interface Change {
	/** Path relative to the store root. */
	path: string;
	/** New content, or null to delete the file. */
	content: string | null;
}

export interface Plan<T> {
	changes: Change[];
	subject: string;
	trailers: Trailers;
	result: T;
}

export interface LayerContents {
	memories: Stored[];
	unreadable: Array<{ file: string; error: string }>;
}

export interface HeadRecord {
	head: string;
	at: string;
}

const LOCK_WAIT_MS = 3000;
const LOCK_STALE_MS = 30_000;
/** A lock this old is stale whatever the process: the pid may have been given to another program. */
const LOCK_MAX_MS = 10 * 60_000;
const IGNORE_LINES = [".lock", "*.tmp", "usage.json"];

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function pidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

export function atomicWrite(path: string, content: string, mode = 0o600): void {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	// A name of its own per call: two writers (two sessions, or a reload) never share or truncate one temp file.
	const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	const fd = openSync(tmp, "wx", mode);
	try {
		try {
			writeSync(fd, content);
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
		renameSync(tmp, path);
	} catch (error) {
		try {
			unlinkSync(tmp);
		} catch {}
		throw error;
	}
}

function readIfExists(path: string): string | null {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return null;
	}
}

export class MemoryStore {
	readonly root: string;
	readonly state: string;
	readonly headFile: string;
	readonly lockFile: string;
	readonly agentDir: string;
	readonly key: string | undefined;
	readonly git: GitRunner;

	constructor(agentDir: string, key: string | undefined, git: GitRunner = runGit) {
		this.agentDir = agentDir;
		this.key = key;
		this.git = git;
		this.root = storeRoot(agentDir);
		this.state = stateDir(agentDir);
		this.headFile = headRecordPath(agentDir);
		this.lockFile = join(this.root, ".lock");
	}

	layerRel(layer: Layer): string {
		return layerRel(layer, this.key);
	}

	isRepo(): boolean {
		return existsSync(join(this.root, ".git"));
	}

	async run(args: string[], input?: string): Promise<GitResult> {
		return this.git(this.root, args, input);
	}

	/** The commit HEAD points at, or undefined for no repository or no commit. */
	async head(): Promise<string | undefined> {
		if (!this.isRepo()) return undefined;
		const result = await this.run(["rev-parse", "--verify", "-q", "HEAD"]);
		return result.code === 0 ? result.stdout.trim() : undefined;
	}

	// ---------------------------------------------------------------------------------------------- HEAD record

	readRecord(): HeadRecord | undefined {
		const raw = readIfExists(this.headFile);
		if (raw === null) return undefined;
		try {
			const value = JSON.parse(raw) as Partial<HeadRecord>;
			return typeof value.head === "string" ? { head: value.head, at: String(value.at ?? "") } : undefined;
		} catch {
			return undefined;
		}
	}

	writeRecord(sha: string): void {
		mkdirSync(this.state, { recursive: true, mode: 0o700 });
		atomicWrite(this.headFile, `${JSON.stringify({ head: sha, at: new Date().toISOString() })}\n`);
	}

	/** Does the commit exist in the store? */
	async hasCommit(sha: string): Promise<boolean> {
		if (!this.isRepo()) return false;
		return (await this.run(["cat-file", "-e", `${sha}^{commit}`])).code === 0;
	}

	// ---------------------------------------------------------------------------------------------- lock

	async withLock<T>(fn: () => Promise<T>): Promise<T> {
		mkdirSync(this.root, { recursive: true, mode: 0o700 });
		const deadline = Date.now() + LOCK_WAIT_MS;
		for (;;) {
			try {
				const fd = openSync(this.lockFile, "wx", 0o600);
				try {
					writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
				} finally {
					closeSync(fd);
				}
				break;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
				if (this.lockIsStale()) {
					try {
						unlinkSync(this.lockFile);
					} catch {}
					continue;
				}
				if (Date.now() > deadline)
					throw new Error("memory is being written by another session; try again in a moment");
				await sleep(50);
			}
		}
		try {
			return await fn();
		} finally {
			try {
				unlinkSync(this.lockFile);
			} catch {}
		}
	}

	/**
	 * Marks the lock as just taken. A long operation (the purge's history rewrite runs several git steps of up to 120 s)
	 * calls it between steps so the absolute age cap does not free a lock that is still in use. Call inside `exclusive`.
	 */
	refreshLock(): void {
		try {
			atomicWrite(this.lockFile, JSON.stringify({ pid: process.pid, at: Date.now() }));
		} catch {}
	}

	private lockIsStale(): boolean {
		const raw = readIfExists(this.lockFile);
		if (raw === null) return false;
		try {
			const value = JSON.parse(raw) as { pid?: number; at?: number };
			if (typeof value.at !== "number" || typeof value.pid !== "number") return true;
			const age = Date.now() - value.at;
			return age > LOCK_MAX_MS || (age > LOCK_STALE_MS && !pidAlive(value.pid));
		} catch {
			return true;
		}
	}

	// ---------------------------------------------------------------------------------------------- repository

	/** `git init` on first use, with the `.gitignore` and the HEAD record. Call under the lock. */
	async ensureRepo(): Promise<void> {
		mkdirSync(this.root, { recursive: true, mode: 0o700 });
		if (!this.isRepo()) {
			const init = await this.run(["init", "-q", "-b", "main"]);
			if (init.code !== 0) throw new Error(`memory: git init failed: ${init.stderr.trim()}`);
			atomicWrite(join(this.root, ".gitignore"), `${IGNORE_LINES.join("\n")}\n`);
			await this.run(["add", "--", ".gitignore"]);
			const commit = await this.run(
				["commit", "-q", "--no-verify", "-m", commitMessage("init memory store", { Origin: "system" })],
				undefined,
			);
			if (commit.code !== 0) throw new Error(`memory: the first commit failed: ${commit.stderr.trim()}`);
			const head = await this.head();
			if (head) this.writeRecord(head);
			return;
		}
		const path = join(this.root, ".gitignore");
		const current = readIfExists(path) ?? "";
		const present = new Set(current.split("\n").map((line) => line.trim()));
		if (IGNORE_LINES.every((line) => present.has(line))) return;
		// An older store without the lines: one commit, only when the history is where this program left it.
		if ((await this.guardProblem([".gitignore"])) !== undefined) return;
		const missing = IGNORE_LINES.filter((line) => !present.has(line));
		atomicWrite(path, `${current}${current === "" || current.endsWith("\n") ? "" : "\n"}${missing.join("\n")}\n`);
		await this.run(["add", "--", ".gitignore"]);
		const commit = await this.run([
			"commit",
			"-q",
			"--no-verify",
			"-m",
			commitMessage("edit .gitignore", { Origin: "system" }),
			"--",
			".gitignore",
		]);
		if (commit.code === 0) {
			const head = await this.head();
			if (head) this.writeRecord(head);
		}
	}

	// ---------------------------------------------------------------------------------------------- the guard

	/** Why a write touching `paths` must be refused (HEAD moved, or the files are dirty), or undefined. */
	async guardProblem(paths: readonly string[]): Promise<string | undefined> {
		if (!this.isRepo()) return undefined;
		const head = await this.head();
		const record = this.readRecord();
		if (head === undefined) return record === undefined ? undefined : "the store has no commit but a record exists";
		if (record === undefined) return "the store has commits and no HEAD record";
		if (record.head !== head) return "HEAD moved outside this program";
		if (paths.length > 0) {
			const status = await this.run(["status", "--porcelain", "--", ...paths]);
			if (status.code !== 0) return `git status failed: ${status.stderr.trim()}`;
			if (status.stdout.trim() !== "")
				return `uncommitted changes in ${status.stdout.trim().split("\n").length} touched file(s)`;
		}
		return undefined;
	}

	/**
	 * One write: under the lock, refuse when the guard fails, build the plan from the layer as it is now, write the files
	 * atomically, commit only their paths, and move the HEAD record. Any failure restores the previous bytes.
	 */
	async transact<T>(
		touched: readonly string[],
		build: () => Promise<Plan<T>>,
	): Promise<{ commit: string; result: T }> {
		return this.withLock(async () => {
			await this.ensureRepo();
			if ((await this.guardProblem(touched)) !== undefined) throw new GuardError();
			const plan = await build();
			const allowed = new Set(touched);
			for (const change of plan.changes) {
				if (!allowed.has(change.path)) throw new Error(`memory: internal error: ${change.path} was not declared`);
				assertSafePath(this.root, change.path);
			}
			const applied: Array<{ path: string; before: string | null }> = [];
			const paths = plan.changes.map((change) => change.path);
			try {
				for (const change of plan.changes) {
					const full = join(this.root, change.path);
					applied.push({ path: change.path, before: readIfExists(full) });
					if (change.content === null) {
						try {
							unlinkSync(full);
						} catch {}
					} else atomicWrite(full, change.content);
				}
				const live = plan.changes.filter((change) => change.content !== null).map((change) => change.path);
				const gone = plan.changes.filter((change) => change.content === null).map((change) => change.path);
				if (live.length > 0) {
					const add = await this.run(["add", "-A", "--", ...live]);
					if (add.code !== 0) throw new Error(`memory: git add failed: ${add.stderr.trim()}`);
				}
				if (gone.length > 0) await this.run(["rm", "-q", "--cached", "--ignore-unmatch", "--", ...gone]);
				const commit = await this.run([
					"commit",
					"-q",
					"--no-verify",
					"-m",
					commitMessage(plan.subject, plan.trailers),
					"--",
					...paths,
				]);
				if (commit.code !== 0)
					throw new Error(`memory: git commit failed: ${(commit.stderr || commit.stdout).trim()}`);
			} catch (error) {
				for (const item of applied.reverse()) {
					const full = join(this.root, item.path);
					try {
						if (item.before === null) unlinkSync(full);
						else atomicWrite(full, item.before);
					} catch {}
				}
				await this.run(["reset", "-q", "--", ...paths]).catch(() => undefined);
				throw error;
			}
			const sha = (await this.head()) ?? "";
			this.writeRecord(sha);
			return { commit: sha.slice(0, 7), result: plan.result };
		});
	}

	/** Runs `fn` under the lock on a repository whose history and whole tree are as this program left them. */
	async exclusive<T>(fn: () => Promise<T>): Promise<T> {
		return this.withLock(async () => {
			await this.ensureRepo();
			const status = await this.run(["status", "--porcelain"]);
			if ((await this.guardProblem([])) !== undefined || status.stdout.trim() !== "") throw new GuardError();
			return fn();
		});
	}

	/** Commits what is staged for `paths` (a step of an `exclusive` operation) and moves the record. */
	async commitStaged(subject: string, trailers: Trailers, paths?: readonly string[]): Promise<string> {
		const commit = await this.run([
			"commit",
			"-q",
			"--no-verify",
			"-m",
			commitMessage(subject, trailers),
			...(paths && paths.length > 0 ? ["--", ...paths] : []),
		]);
		if (commit.code !== 0) throw new Error(`memory: git commit failed: ${(commit.stderr || commit.stdout).trim()}`);
		const sha = (await this.head()) ?? "";
		this.writeRecord(sha);
		return sha.slice(0, 7);
	}

	/**
	 * Undoes one commit as a new commit that carries the trailers: the files it touched go back to their state before it
	 * (the index files `MEMORY.md` are derived, so they are rebuilt from the files, never reverted). Refused when a later
	 * commit changed one of those files. Call inside `exclusive`.
	 */
	async revert(sha: string, subject: string, trailers: Trailers): Promise<string> {
		const touched = await this.run(["diff-tree", "--root", "--no-commit-id", "--name-only", "-r", sha]);
		if (touched.code !== 0)
			throw new Error(`memory: cannot read the commit: ${touched.stderr.trim().split("\n")[0]}`);
		const all = touched.stdout.split("\n").filter((line) => line !== "");
		const isIndex = (path: string) => path.endsWith("/MEMORY.md");
		const files = all.filter((path) => !isIndex(path));
		if (files.length > 0) {
			const later = await this.run(["log", "--format=%h", `${sha}..HEAD`, "--", ...files]);
			if (later.stdout.trim() !== "")
				throw new Error(
					"memory: the undo conflicts with later changes to the same memory and was refused: undo the later change first",
				);
		}
		const hasParent = (await this.run(["rev-parse", "--verify", "-q", `${sha}^`])).code === 0;
		try {
			for (const path of files) {
				assertSafePath(this.root, path);
				const before = hasParent && (await this.run(["cat-file", "-e", `${sha}^:${path}`])).code === 0;
				if (before) await this.run(["checkout", `${sha}^`, "--", path]);
				else await this.run(["rm", "-q", "-f", "--ignore-unmatch", "--", path]);
			}
			const dirs = new Set(
				all.map((path) => dirname(path)).filter((dir) => dir === "global" || dir.startsWith("projects/")),
			);
			for (const dir of dirs) {
				const out: LayerContents = { memories: [], unreadable: [] };
				let names: string[] = [];
				try {
					names = readdirSync(join(this.root, dir));
				} catch {}
				for (const file of names.sort()) {
					if (!file.endsWith(".md") || file === "MEMORY.md") continue;
					const text = readIfExists(join(this.root, dir, file));
					if (text !== null) this.parseInto(file, text, dir === "global" ? "global" : "project", out);
				}
				const rendered = renderIndex(out.memories);
				if (rendered === "" && readIfExists(join(this.root, dir, "MEMORY.md")) === null) continue;
				atomicWrite(join(this.root, dir, "MEMORY.md"), rendered);
				await this.run(["add", "--", `${dir}/MEMORY.md`]);
			}
			const staged = await this.run(["diff", "--cached", "--quiet"]);
			if (staged.code === 0) throw new Error("memory: reverting that commit changes nothing");
			return await this.commitStaged(subject, trailers);
		} catch (error) {
			await this.run(["reset", "-q", "--hard", "HEAD"]);
			throw error;
		}
	}

	// ---------------------------------------------------------------------------------------------- reading

	private parseInto(file: string, text: string, layer: Layer, out: LayerContents): void {
		const parsed = parseMemory(text);
		if ("error" in parsed) out.unreadable.push({ file, error: parsed.error });
		else if (`${parsed.memory.name}.md` !== file)
			out.unreadable.push({ file, error: "name does not match the file name" });
		else out.memories.push({ ...parsed.memory, layer });
	}

	/** The memories of a layer: from the working tree, or (with `rev`) as committed at `rev`, never the working tree. */
	async readLayer(layer: Layer, rev?: string, skip?: ReadonlySet<string>): Promise<LayerContents> {
		const out: LayerContents = { memories: [], unreadable: [] };
		if (layer === "project" && this.key === undefined) return out;
		const rel = this.layerRel(layer);
		if (rev === undefined) {
			let names: string[] = [];
			try {
				names = readdirSync(join(this.root, rel));
			} catch {
				return out;
			}
			for (const file of names.sort()) {
				if (!file.endsWith(".md") || file === "MEMORY.md") continue;
				if (skip?.has(`${rel}/${file}`)) continue;
				try {
					assertSafePath(this.root, `${rel}/${file}`);
					this.parseInto(file, readFileSync(join(this.root, rel, file), "utf8"), layer, out);
				} catch (error) {
					out.unreadable.push({ file, error: (error as Error).message });
				}
			}
			return out;
		}
		const list = await this.run(["ls-tree", "--name-only", rev, `${rel}/`]);
		if (list.code !== 0) return out;
		for (const line of list.stdout.split("\n")) {
			const file = line.trim().slice(rel.length + 1);
			if (!file.endsWith(".md") || file === "MEMORY.md" || file === "") continue;
			if (skip?.has(`${rel}/${file}`)) continue;
			const shown = await this.run(["show", `${rev}:${rel}/${file}`]);
			if (shown.code === 0) this.parseInto(file, shown.stdout, layer, out);
			else out.unreadable.push({ file, error: "cannot be read from the history" });
		}
		return out;
	}

	/** Pending items of a layer (files of `pending/`), read from disk. */
	readPending(layer: Layer): LayerContents {
		const out: LayerContents = { memories: [], unreadable: [] };
		if (layer === "project" && this.key === undefined) return out;
		const rel = `pending/${this.layerRel(layer)}`;
		let names: string[] = [];
		try {
			names = readdirSync(join(this.root, rel));
		} catch {
			return out;
		}
		for (const file of names.sort()) {
			if (!file.endsWith(".md")) continue;
			try {
				this.parseInto(file, readFileSync(join(this.root, rel, file), "utf8"), layer, out);
			} catch (error) {
				out.unreadable.push({ file, error: (error as Error).message });
			}
		}
		return out;
	}

	readFile(rel: string): string | null {
		return readIfExists(join(this.root, rel));
	}

	/** Every `Xpi-Memory: 1` commit, newest first: sha, subject, session. */
	async extensionCommits(limit: number): Promise<Array<{ sha: string; subject: string; session: string }>> {
		if (!this.isRepo()) return [];
		const result = await this.run([
			"log",
			"--no-decorate",
			`-n${Math.max(limit * 4, 50)}`,
			"--format=%H%x1f%s%x1f%(trailers:key=Xpi-Memory,valueonly,separator=%x2c)%x1f%(trailers:key=Session,valueonly,separator=%x2c)%x1e",
		]);
		if (result.code !== 0) return [];
		const out: Array<{ sha: string; subject: string; session: string }> = [];
		for (const record of result.stdout.split("\x1e")) {
			const [sha, subject, marker, session] = record.trim().split("\x1f");
			if (sha && marker?.trim() === "1") out.push({ sha, subject: subject ?? "", session: (session ?? "").trim() });
			if (out.length >= limit) break;
		}
		return out;
	}
}

export type { Memory };
