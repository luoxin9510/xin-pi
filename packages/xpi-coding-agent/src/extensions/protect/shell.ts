// Shell command reader of the protect extension: finds, in the text of a `bash` command, the files it writes and (for
// secrets) reads, by the common forms only (redirections, `tee`, `cp`, `mv`, `rm`, `sed -i`, `cat`, ...). A hand-written
// tokenizer and walker; it prevents mistakes and is not a shell, a sandbox or a security boundary. What it does not
// read (a program that writes files, an unresolved variable, a command substitution used as a path, ...) is listed in
// docs/protect.md. A command that does not parse (an unterminated quote) yields nothing: bash does not run it either.

import { lstatSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { expand as expandBraces } from "brace-expansion";
import { minimatch } from "minimatch";

export interface ShellAccess {
	/** Absolute path, or (when only the tail after an unresolved prefix is known, `partial`) relative to the session cwd. */
	path: string;
	access: "write" | "read";
	/** Text of the simple command that matched. */
	command: string;
	/** The construct: `redirect`, `tee`, `rm`, `cat`, ... */
	via: string;
	partial?: boolean;
	/** Tested against the registered directories only, not the pattern rules (`.git/` and the like): see `git()`. */
	dirsOnly?: boolean;
}

export interface ShellOptions {
	/** Session working directory: where the tracked directory starts. */
	cwd: string;
	home?: string;
	/** Directory entries one glob may read before it stops (default 2000). */
	globEntryCap?: number;
}

export const MAX_DEPTH = 8;
const FOR_VALUES = 20;
/** Combinations of loop-variable values one simple command is read with; further ones are not read. */
export const MAX_COMBINATIONS = 100;
const MAX_BRACES = 100;
const DEFAULT_GLOB_CAP = 2000;

class ParseFailure extends Error {}
class Limit extends Error {}

type Part = { k: "lit"; s: string; q: boolean } | { k: "var"; name: string } | { k: "unres" };
interface Word {
	parts: Part[];
}
interface Redir {
	op: string;
	target: Word;
}
interface State {
	dir: string | undefined;
	oldpwd: string | undefined;
	vars: Map<string, string>;
	forVars: Map<string, string[]>;
}
interface Ctx {
	out: ShellAccess[];
	steps: number;
	maxSteps: number;
	depth: number;
	opts: ShellOptions;
	home: string;
}

function cloneState(st: State): State {
	return { dir: st.dir, oldpwd: st.oldpwd, vars: new Map(st.vars), forVars: new Map(st.forVars) };
}

const quotedWord = (s: string): Word => ({ parts: [{ k: "lit", s, q: true }] });
const escapeGlob = (s: string): string => s.replace(/[\\*?[\]]/g, "\\$&");
const unescapeGlob = (s: string): string => s.replace(/\\(.)/gs, "$1");
const hasGlobChar = (pattern: string): boolean => /(^|[^\\])(\\\\)*[*?[]/.test(pattern);

interface Resolved {
	/** Glob and brace pattern with quoted metacharacters escaped; undefined when some part is unresolved. */
	pattern: string | undefined;
	/** The literal text (quotes removed, variables substituted); undefined when unresolved. */
	lit: string | undefined;
	/** Fixed text after the last unresolved part, when it begins with `/`. */
	tail: string | undefined;
	quotedBrace: boolean;
}

const RESERVED = new Set(["if", "then", "elif", "else", "fi", "while", "until", "do", "done", "!", "time", "{", "}"]);
const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh"]);
const DEV_SKIP = new Set(["/dev/null", "/dev/stdout", "/dev/stderr", "/dev/tty", "/dev/zero"]);

type Arity = Record<string, number>;

/** Wrappers: option arities, and how many words follow before the wrapped command. */
const WRAPPERS: Record<string, { opts: Arity; extra?: number }> = {
	env: { opts: { "-u": 1, "-C": 1, "-S": 1, "--unset": 1, "--chdir": 1 } },
	sudo: {
		opts: { "-u": 1, "-g": 1, "-C": 1, "-h": 1, "-p": 1, "-r": 1, "-t": 1, "-U": 1, "-D": 1, "-R": 1, "-T": 1 },
	},
	doas: { opts: { "-u": 1, "-C": 1 } },
	command: { opts: {} },
	builtin: { opts: {} },
	exec: { opts: { "-a": 1 } },
	nice: { opts: { "-n": 1, "--adjustment": 1 } },
	nohup: { opts: {} },
	time: { opts: { "-f": 1, "-o": 1, "--format": 1, "--output": 1 } },
	timeout: { opts: { "-s": 1, "-k": 1, "--signal": 1, "--kill-after": 1 }, extra: 1 },
	stdbuf: { opts: {} },
	setsid: { opts: {} },
};

/** Commands whose operands are all written (or removed, or created), with the options that take a value. */
const WRITERS: Record<string, Arity> = {
	tee: {},
	rm: {},
	rmdir: {},
	unlink: {},
	sponge: {},
	touch: { "-d": 1, "-r": 1, "-t": 1, "--date": 1, "--reference": 1 },
	mkdir: { "-m": 1, "--mode": 1 },
	truncate: { "-s": 1, "-r": 1, "--size": 1, "--reference": 1 },
	shred: { "-n": 1, "-s": 1, "--iterations": 1, "--size": 1 },
};

/** Subcommands of `git` that only read. Every other one is read as a write (default deny). */
const GIT_READ = new Set([
	"status",
	"log",
	"show",
	"diff",
	"blame",
	"rev-parse",
	"rev-list",
	"ls-files",
	"ls-tree",
	"cat-file",
	"grep",
	"shortlog",
	"describe",
	"show-ref",
	"for-each-ref",
	"name-rev",
	"merge-base",
	"diff-tree",
	"diff-index",
	"diff-files",
	"whatchanged",
	"version",
	"help",
	"ls-remote",
	"check-ignore",
	"check-attr",
	"show-branch",
	"count-objects",
	"cherry",
	"range-diff",
	"var",
]);
/** Flags that make `branch`, `tag`, `remote`, `config` and `reflog` list instead of change. */
const GIT_LIST_FLAGS = new Set(["-l", "--list", "-v", "-vv", "--verbose", "--show-current", "-a", "--all", "-r"]);
/** Flags that make `branch` or `tag` change something (short ones may be bundled: `-dr`). Long ones match by prefix too. */
const GIT_BRANCH_MUTATING = {
	short: "dDmMcCfut",
	long: [
		"--delete",
		"--move",
		"--copy",
		"--force",
		"--set-upstream-to",
		"--unset-upstream",
		"--edit-description",
		"--track",
		"--no-track",
		"--set-upstream",
		"--create-reflog",
	],
};
const GIT_TAG_MUTATING = {
	short: "dasufmFe",
	long: [
		"--delete",
		"--annotate",
		"--sign",
		"--local-user",
		"--force",
		"--message",
		"--file",
		"--edit",
		"--no-sign",
		"--cleanup",
		"--create-reflog",
	],
};
/** Global options of `git` that make it print something and exit: nothing to guard. */
const GIT_INFO_OPTIONS = new Set(["--version", "--help", "--html-path", "--man-path", "--info-path"]);
/** Variables and global options that name the repository itself (`.git`, an index, the object store). */
const GIT_REPO_VARS = ["GIT_DIR", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY"];
function changes(word: string, flags: { short: string; long: string[] }): boolean {
	if (!word.startsWith("-") || word === "-" || word === "--") return false;
	if (word.startsWith("--")) {
		// git accepts an unambiguous prefix of a long option, so a prefix of a mutating one counts.
		const name = word.split("=")[0] as string;
		return name.length > 2 && flags.long.some((long) => long.startsWith(name));
	}
	return [...word.slice(1)].some((c) => flags.short.includes(c));
}
const GIT_CONFIG_SCOPE = new Set(["--global", "--local", "--system", "--worktree"]);
const GIT_CLONE_ARITY: Arity = {
	"-b": 1,
	"--branch": 1,
	"--depth": 1,
	"-o": 1,
	"--origin": 1,
	"--reference": 1,
	"--separate-git-dir": 1,
	"-c": 1,
	"--config": 1,
	"--template": 1,
	"-j": 1,
	"--jobs": 1,
	"--filter": 1,
};
const GIT_INIT_ARITY: Arity = {
	"-b": 1,
	"--initial-branch": 1,
	"--template": 1,
	"--separate-git-dir": 1,
	"--object-format": 1,
};

const COPY_ARITY: Record<string, Arity> = {
	cp: { "-t": 1, "-S": 1, "--target-directory": 1, "--suffix": 1 },
	mv: { "-t": 1, "-S": 1, "--target-directory": 1, "--suffix": 1 },
	ln: { "-t": 1, "-S": 1, "--target-directory": 1, "--suffix": 1 },
	install: {
		"-t": 1,
		"-S": 1,
		"-m": 1,
		"-o": 1,
		"-g": 1,
		"--target-directory": 1,
		"--suffix": 1,
		"--mode": 1,
		"--owner": 1,
		"--group": 1,
	},
	rsync: {
		"-e": 1,
		"-f": 1,
		"--rsh": 1,
		"--exclude": 1,
		"--include": 1,
		"--filter": 1,
		"--exclude-from": 1,
		"--include-from": 1,
		"--rsync-path": 1,
		"--timeout": 1,
		"--port": 1,
	},
};

const READERS: Record<string, Arity> = {
	cat: {},
	tac: { "-s": 1 },
	head: { "-n": 1, "-c": 1, "--lines": 1, "--bytes": 1 },
	tail: { "-n": 1, "-c": 1, "--lines": 1, "--bytes": 1, "--pid": 1 },
	less: { "-p": 1, "-P": 1, "-b": 1, "-h": 1, "-j": 1, "-t": 1, "-x": 1, "-y": 1, "-z": 1 },
	more: { "-n": 1, "-p": 1 },
	nl: { "-b": 1, "-f": 1, "-h": 1, "-i": 1, "-l": 1, "-n": 1, "-s": 1, "-v": 1, "-w": 1 },
	od: { "-N": 1, "-j": 1, "-t": 1, "-w": 1, "-A": 1 },
	xxd: { "-l": 1, "-s": 1, "-c": 1, "-g": 1, "-o": 1 },
	hexdump: { "-n": 1, "-s": 1, "-e": 1, "-f": 1 },
	strings: { "-n": 1, "-t": 1, "-e": 1 },
	cut: { "-d": 1, "-f": 1, "-c": 1, "-b": 1 },
	uniq: { "-f": 1, "-s": 1, "-w": 1 },
	diff: { "-U": 1, "-C": 1, "-x": 1, "-I": 1, "-F": 1, "-L": 1 },
	cmp: { "-n": 1, "-i": 1 },
	paste: { "-d": 1 },
	column: { "-t": 0, "-s": 1, "-c": 1, "-o": 1, "-n": 1 },
};

const GREP_OPTS: Record<string, Arity> = {
	grep: {
		"-m": 1,
		"-A": 1,
		"-B": 1,
		"-C": 1,
		"-d": 1,
		"-D": 1,
		"--include": 1,
		"--exclude": 1,
		"--exclude-dir": 1,
		"--max-count": 1,
		"--context": 1,
		"--label": 1,
	},
	rg: {
		"-m": 1,
		"-A": 1,
		"-B": 1,
		"-C": 1,
		"-g": 1,
		"-t": 1,
		"-T": 1,
		"--glob": 1,
		"--type": 1,
		"--max-count": 1,
		"--context": 1,
		"-j": 1,
		"--threads": 1,
	},
	ag: { "-m": 1, "-A": 1, "-B": 1, "-C": 1, "-G": 1, "-g": 1, "--max-count": 1 },
};

interface Parsed {
	flags: string[];
	operands: Word[];
	vals: Map<string, Word[]>;
}

function wordLit(w: Word): string | undefined {
	let s = "";
	for (const p of w.parts) {
		if (p.k !== "lit") return undefined;
		s += p.s;
	}
	return s;
}

/** Whether `w` is a plain (unquoted) literal word, as reserved words and `VAR=` assignments must be. */
function plainLit(w: Word): string | undefined {
	return w.parts.length === 1 && w.parts[0]?.k === "lit" && !w.parts[0].q ? w.parts[0].s : undefined;
}

function isDir(path: string): boolean {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}

class Scanner {
	pos = 0;
	private pending: { delim: string; strip: boolean; expand: boolean }[] = [];
	private prevPipe = false;
	readonly src: string;
	readonly ctx: Ctx;
	st: State;

	constructor(src: string, ctx: Ctx, st: State) {
		this.src = src;
		this.ctx = ctx;
		this.st = st;
	}

	private tick(n = 1): void {
		this.ctx.steps += n;
		if (this.ctx.steps > this.ctx.maxSteps) throw new Limit();
	}

	private peek(offset = 0): string {
		return this.src[this.pos + offset] ?? "";
	}

	private adv(n = 1): void {
		this.pos += n;
		this.tick(n);
	}

	// ---------------------------------------------------------------------------------------------------------------
	// Tokenizing

	/** Sub-scanner on other text (a backtick body, `bash -c` text) with its own copy of the state. */
	private sub(text: string): void {
		// Past the depth limit this text is not read; the command line around it still is.
		if (this.ctx.depth >= MAX_DEPTH) return;
		this.ctx.depth++;
		try {
			new Scanner(text, this.ctx, cloneState(this.st)).parseList(false);
		} finally {
			this.ctx.depth--;
		}
	}

	/** After `$(` or `(`: the commands up to the matching `)`, run on a copy of the state. */
	private nested(): void {
		if (this.ctx.depth >= MAX_DEPTH) {
			// Too deep: skip this group (to its matching `)`) unread and go on with the rest of the line.
			this.skipGroup();
			return;
		}
		this.ctx.depth++;
		const saved = this.st;
		const savedPipe = this.prevPipe;
		this.st = cloneState(saved);
		try {
			this.parseList(true);
		} finally {
			this.st = saved;
			this.prevPipe = savedPipe;
			this.ctx.depth--;
		}
	}

	/** After an opening `(`: moves past the matching `)`, looking only at quotes, escapes and parentheses. */
	private skipGroup(): void {
		let depth = 1;
		while (this.pos < this.src.length) {
			const c = this.peek();
			if (c === "\\") this.adv(2);
			else if (c === "'") {
				const end = this.src.indexOf("'", this.pos + 1);
				this.adv((end < 0 ? this.src.length : end + 1) - this.pos);
			} else if (c === '"') {
				this.adv();
				while (this.pos < this.src.length && this.peek() !== '"') this.adv(this.peek() === "\\" ? 2 : 1);
				this.adv();
			} else {
				this.adv();
				if (c === "(") depth++;
				else if (c === ")" && --depth === 0) return;
			}
		}
	}

	private isArithmetic(): boolean {
		// At `$((` (the first `(` consumed): arithmetic when the matching close is `))`.
		let depth = 1;
		for (let p = this.pos; p < this.src.length; p++) {
			this.tick();
			const c = this.src[p];
			if (c === "(") depth++;
			else if (c === ")" && --depth === 0) return this.src[p - 1] === ")";
		}
		return false;
	}

	/** Past the end of an arithmetic expansion or command; a `$(...)` or backtick inside it is a command and is read. */
	private skipArithmetic(): void {
		let depth = 1;
		while (this.pos < this.src.length) {
			const c = this.peek();
			if (c === "$" && this.peek(1) === "(") {
				this.adv(2);
				if (this.peek() === "(" && this.isArithmetic()) this.skipArithmetic();
				else this.nested();
				continue;
			}
			this.adv();
			if (c === "`") this.backtick();
			else if (c === "(") depth++;
			else if (c === ")" && --depth === 0) return;
		}
	}

	private backtick(): void {
		// `this.pos` is after the opening backtick.
		let body = "";
		for (;;) {
			if (this.pos >= this.src.length) throw new ParseFailure();
			const c = this.peek();
			if (c === "`") {
				this.adv();
				break;
			}
			if (c === "\\" && /[`\\$]/.test(this.peek(1))) {
				body += this.peek(1);
				this.adv(2);
				continue;
			}
			body += c;
			this.adv();
		}
		this.sub(body);
	}

	private dollar(parts: Part[], inQuotes: boolean): void {
		// `this.pos` is at `$`.
		const next = this.peek(1);
		if (next === "(") {
			this.adv(2);
			if (this.peek() === "(" && this.isArithmetic()) {
				this.skipArithmetic();
			} else this.nested();
			parts.push({ k: "unres" });
		} else if (next === "{") {
			const end = this.src.indexOf("}", this.pos);
			if (end < 0) throw new ParseFailure();
			const inner = this.src.slice(this.pos + 2, end);
			this.adv(end + 1 - this.pos);
			parts.push(/^[A-Za-z_][A-Za-z0-9_]*$/.test(inner) ? { k: "var", name: inner } : { k: "unres" });
		} else if (/[A-Za-z_]/.test(next)) {
			let end = this.pos + 1;
			while (/[A-Za-z0-9_]/.test(this.src[end] ?? "")) end++;
			parts.push({ k: "var", name: this.src.slice(this.pos + 1, end) });
			this.adv(end - this.pos);
		} else if (/[0-9?$!#@*-]/.test(next)) {
			parts.push({ k: "unres" });
			this.adv(2);
		} else if (next === "'" && !inQuotes) {
			this.adv(2);
			parts.push({ k: "lit", s: this.ansiC(), q: true });
		} else if (next === '"' && !inQuotes) {
			this.adv();
		} else {
			parts.push({ k: "lit", s: "$", q: true });
			this.adv();
		}
	}

	private ansiC(): string {
		// After `$'`: to the closing quote, with the usual escapes.
		let s = "";
		for (;;) {
			if (this.pos >= this.src.length) throw new ParseFailure();
			const c = this.peek();
			if (c === "'") {
				this.adv();
				return s;
			}
			if (c !== "\\") {
				s += c;
				this.adv();
				continue;
			}
			const e = this.peek(1);
			const simple: Record<string, string> = {
				n: "\n",
				t: "\t",
				r: "\r",
				a: "\x07",
				b: "\b",
				e: "\x1b",
				f: "\f",
				v: "\v",
			};
			const hex = /^x([0-9a-fA-F]{1,2})/.exec(this.src.slice(this.pos + 1, this.pos + 4));
			const oct = /^([0-7]{1,3})/.exec(this.src.slice(this.pos + 1, this.pos + 4));
			if (e !== "" && e in simple) {
				s += simple[e];
				this.adv(2);
			} else if (hex?.[1]) {
				s += String.fromCharCode(Number.parseInt(hex[1], 16));
				this.adv(1 + hex[0].length);
			} else if (oct?.[1]) {
				s += String.fromCharCode(Number.parseInt(oct[1], 8));
				this.adv(1 + oct[0].length);
			} else {
				s += e;
				this.adv(2);
			}
		}
	}

	private readWord(): Word {
		const parts: Part[] = [];
		let buf = "";
		const flush = (): void => {
			if (buf !== "") parts.push({ k: "lit", s: buf, q: false });
			buf = "";
		};
		loop: while (this.pos < this.src.length) {
			const c = this.peek();
			switch (c) {
				case " ":
				case "\t":
				case "\n":
				case ";":
				case "&":
				case "|":
				case "<":
				case ">":
				case "(":
				case ")":
					break loop;
				case "'": {
					flush();
					const end = this.src.indexOf("'", this.pos + 1);
					if (end < 0) throw new ParseFailure();
					parts.push({ k: "lit", s: this.src.slice(this.pos + 1, end), q: true });
					this.adv(end + 1 - this.pos);
					break;
				}
				case '"': {
					flush();
					this.adv();
					let text = "";
					const dump = (): void => {
						if (text !== "") parts.push({ k: "lit", s: text, q: true });
						text = "";
					};
					const start = parts.length;
					for (;;) {
						if (this.pos >= this.src.length) throw new ParseFailure();
						const d = this.peek();
						if (d === '"') {
							this.adv();
							break;
						}
						if (d === "\\" && /["\\$`\n]/.test(this.peek(1))) {
							if (this.peek(1) !== "\n") text += this.peek(1);
							this.adv(2);
						} else if (d === "$") {
							dump();
							this.dollar(parts, true);
						} else if (d === "`") {
							dump();
							this.adv();
							this.backtick();
							parts.push({ k: "unres" });
						} else {
							text += d;
							this.adv();
						}
					}
					dump();
					if (parts.length === start) parts.push({ k: "lit", s: "", q: true });
					break;
				}
				case "$": {
					flush();
					this.dollar(parts, false);
					break;
				}
				case "`": {
					flush();
					this.adv();
					this.backtick();
					parts.push({ k: "unres" });
					break;
				}
				case "\\": {
					const e = this.peek(1);
					if (e === "") {
						buf += "\\";
						this.adv();
					} else if (e === "\n") this.adv(2);
					else {
						flush();
						parts.push({ k: "lit", s: e, q: true });
						this.adv(2);
					}
					break;
				}
				default:
					buf += c;
					this.adv();
			}
		}
		flush();
		return { parts };
	}

	// ---------------------------------------------------------------------------------------------------------------
	// Command lists

	private skipBlanks(): void {
		for (;;) {
			const c = this.peek();
			if (c === " " || c === "\t") this.adv();
			else if (c === "\\" && this.peek(1) === "\n") this.adv(2);
			else return;
		}
	}

	/** After a newline: the bodies of the here-documents opened on the line, to their delimiters or to the end. */
	private readHeredocs(): void {
		const todo = this.pending;
		this.pending = [];
		for (const doc of todo) {
			let body = "";
			for (;;) {
				if (this.pos >= this.src.length) break; // unclosed: the body runs to the end, as in bash
				let end = this.src.indexOf("\n", this.pos);
				if (end < 0) end = this.src.length;
				let line = this.src.slice(this.pos, end);
				this.adv(Math.min(end + 1, this.src.length) - this.pos);
				if (doc.strip) line = line.replace(/^\t+/, "");
				if (line === doc.delim) break;
				body += `${line}\n`;
			}
			if (doc.expand) this.bodyExpansions(body);
		}
	}

	/** An unquoted here-document runs `$(...)` and backticks in its body. */
	private bodyExpansions(body: string): void {
		for (let i = 0; i < body.length; i++) {
			this.tick();
			if (body[i] === "\\") i++;
			else if (body[i] === "$" && body[i + 1] === "(") {
				const inner = new Scanner(body.slice(i + 2), this.ctx, cloneState(this.st));
				if (this.ctx.depth >= MAX_DEPTH) inner.skipGroup();
				else {
					this.ctx.depth++;
					try {
						inner.parseList(true);
					} finally {
						this.ctx.depth--;
					}
				}
				i += 1 + inner.pos;
			} else if (body[i] === "`") {
				const end = body.indexOf("`", i + 1);
				if (end < 0) return;
				this.sub(body.slice(i + 1, end));
				i = end;
			}
		}
	}

	private readRedirOp(): string | undefined {
		for (const op of ["<<<", "<<-", "<<", "<>", "<&", "<", ">>", ">&", ">|", ">", "&>>", "&>"]) {
			if (this.src.startsWith(op, this.pos)) return op;
		}
		return undefined;
	}

	parseList(closer: boolean): void {
		let words: Word[] = [];
		let redirs: Redir[] = [];
		let start = -1;
		let inDoubleBracket = false;
		const mark = (): void => {
			if (start < 0) start = this.pos;
		};
		const flush = (termPos: number, term: string): void => {
			const text = start < 0 ? "" : this.src.slice(start, termPos).trim();
			const w = words;
			const r = redirs;
			words = [];
			redirs = [];
			start = -1;
			inDoubleBracket = false;
			const pipeStage = this.prevPipe || term === "|" || term === "&";
			this.prevPipe = term === "|";
			if (w.length === 0 && r.length === 0) return;
			const saved = pipeStage ? cloneState(this.st) : undefined;
			try {
				analyse(this, w, r, text);
			} finally {
				if (saved) this.st = saved;
			}
		};
		for (;;) {
			this.skipBlanks();
			if (this.pos >= this.src.length) {
				flush(this.pos, "");
				return;
			}
			const c = this.peek();
			const here = this.pos;
			if (c === "#") {
				while (this.pos < this.src.length && this.peek() !== "\n") this.adv();
				continue;
			}
			if (c === "\n") {
				this.adv();
				flush(here, "\n");
				if (this.pending.length > 0) this.readHeredocs();
				continue;
			}
			if (inDoubleBracket && "<>()&|".includes(c)) {
				mark();
				this.adv();
				words.push(quotedWord(c));
				continue;
			}
			if (c === ";") {
				this.adv();
				if (this.peek() === ";") this.adv();
				flush(here, ";");
				continue;
			}
			if (c === "&" && this.peek(1) !== ">") {
				if (this.peek(1) === "&") this.adv(2);
				else this.adv();
				flush(here, this.src[here + 1] === "&" ? "&&" : "&");
				continue;
			}
			if (c === "|") {
				const term = this.peek(1) === "|" ? "||" : this.peek(1) === "&" ? "|&" : "|";
				this.adv(term.length);
				flush(here, term === "||" ? "||" : "|");
				continue;
			}
			if (c === ")") {
				this.adv();
				flush(here, ";");
				if (closer) return;
				continue;
			}
			if (
				c === "(" &&
				words.length > 0 &&
				/^[A-Za-z_]\w*\+?=$/.test(plainLit(words[words.length - 1] as Word) ?? "")
			) {
				// Array assignment `name=(a b c)`: the elements are words (substitutions in them run), not a command.
				this.adv();
				for (;;) {
					this.skipBlanks();
					if (this.peek() === "\n") this.adv();
					if (this.pos >= this.src.length) break;
					if (this.peek() === ")") {
						this.adv();
						break;
					}
					const before = this.pos;
					this.readWord();
					if (this.pos === before) this.adv();
				}
				words[words.length - 1] = {
					parts: [{ k: "lit", s: plainLit(words[words.length - 1] as Word) as string, q: false }, { k: "unres" }],
				};
				continue;
			}
			if (c === "(") {
				if (this.peek(1) === "(" && words.every((w) => RESERVED.has(plainLit(w) ?? "\0"))) {
					// `(( expression ))` is arithmetic, with no redirections, also after `if`, `while`, `!` and the like;
					// a `$(...)` inside it runs.
					this.adv();
					if (this.isArithmetic()) this.skipArithmetic();
					else this.nested();
					continue;
				}
				if (words.length > 0) {
					// `name ()` of a function definition: nothing runs here.
					const m = /^\(\s*\)/.exec(this.src.slice(this.pos));
					if (m) {
						this.adv(m[0].length);
						words = [];
						redirs = [];
						start = -1;
						continue;
					}
					flush(here, ";");
				}
				this.adv();
				this.nested();
				continue;
			}
			if ((c === "<" || c === ">") && this.peek(1) === "(") {
				mark();
				this.adv(2);
				this.nested();
				words.push({ parts: [{ k: "unres" }] });
				continue;
			}
			const op = this.readRedirOp();
			if (op !== undefined) {
				mark();
				this.adv(op.length);
				this.skipBlanks();
				if (this.pos >= this.src.length || "\n;|&)(".includes(this.peek())) throw new ParseFailure();
				const target = this.readWord();
				if (op === "<<" || op === "<<-") {
					const lit = wordLit(target) ?? "";
					this.pending.push({
						delim: lit,
						strip: op === "<<-",
						expand: target.parts.every((p) => p.k !== "lit" || !p.q),
					});
				} else redirs.push({ op, target });
				continue;
			}
			mark();
			const word = this.readWord();
			// An all-digit word right before `<` or `>` is a file descriptor number.
			const digits = plainLit(word);
			if (digits !== undefined && /^\d+$/.test(digits) && (this.peek() === "<" || this.peek() === ">")) continue;
			words.push(word);
			if (words.length === 1 && plainLit(word) === "[[") inDoubleBracket = true;
			else if (plainLit(word) === "]]") inDoubleBracket = false;
		}
	}
}

// -------------------------------------------------------------------------------------------------------------------
// Words to paths

function resolveWord(w: Word, st: State, ctx: Ctx): Resolved {
	let pattern: string | undefined = "";
	let lit: string | undefined = "";
	let after = "";
	let quotedBrace = false;
	w.parts.forEach((p, index) => {
		let text: string | undefined;
		let quoted = true;
		if (p.k === "lit") {
			text = p.s;
			quoted = p.q;
			if (!quoted && index === 0 && text.startsWith("~")) {
				if (text === "~" || text.startsWith("~/")) {
					text = ctx.home + text.slice(1);
					quoted = true;
				} else {
					// `~user`: another home directory, not known here.
					const slash = text.indexOf("/");
					after = slash < 0 ? "" : text.slice(slash);
					pattern = undefined;
					lit = undefined;
					return;
				}
			}
		} else if (p.k === "var") {
			text =
				p.name === "HOME"
					? ctx.home
					: p.name === "PWD"
						? st.dir
						: p.name === "OLDPWD"
							? st.oldpwd
							: st.vars.get(p.name);
		}
		if (text === undefined) {
			pattern = undefined;
			lit = undefined;
			after = "";
			return;
		}
		if (quoted && /[{},]/.test(text)) quotedBrace = true;
		if (pattern !== undefined) pattern += quoted ? escapeGlob(text) : text;
		if (lit !== undefined) lit += text;
		after += text;
	});
	const tail = pattern === undefined && after.startsWith("/") && after.length > 1 ? after : undefined;
	return { pattern, lit, tail, quotedBrace };
}

interface PathRef {
	path: string;
	partial: boolean;
	text: string;
}

function globWalk(base: string, segments: string[], cap: number): string[] {
	const results: string[] = [];
	let entries = 0;
	let stopped = false;
	const walk = (dir: string, index: number): void => {
		if (stopped) return;
		const seg = segments[index];
		if (seg === undefined) {
			results.push(dir);
			return;
		}
		if (!hasGlobChar(seg)) {
			// A literal segment of a glob must exist, or the pattern matches nothing (bash keeps the pattern text).
			const next = join(dir, unescapeGlob(seg));
			try {
				lstatSync(next);
			} catch {
				return;
			}
			walk(next, index + 1);
			return;
		}
		const pattern = seg.replace(/\*{2,}/g, "*");
		let names: { name: string; dirLike: boolean }[];
		try {
			names = readdirSync(dir, { withFileTypes: true }).map((e) => ({
				name: e.name,
				dirLike: e.isDirectory() || e.isSymbolicLink(),
			}));
		} catch {
			return;
		}
		for (const entry of names) {
			if (++entries > cap) {
				stopped = true;
				return;
			}
			if (!minimatch(entry.name, pattern, { dot: false, nocomment: true, nonegate: true, nobrace: true })) continue;
			if (index < segments.length - 1 && !entry.dirLike) continue;
			walk(join(dir, entry.name), index + 1);
			if (stopped) return;
		}
	};
	walk(base, 0);
	return results;
}

// -------------------------------------------------------------------------------------------------------------------
// Analysis of simple commands

function analyse(scan: Scanner, words: Word[], redirs: Redir[], text: string): void {
	new Analyser(scan, text).command(words, redirs);
}

class Analyser {
	private readonly scan: Scanner;
	private readonly text: string;
	private readonly ctx: Ctx;
	/** `NAME=value` words that apply to the one command being run: prefix assignments and those of `env`. */
	private pendingAssigns = new Map<string, string>();

	constructor(scan: Scanner, text: string) {
		this.scan = scan;
		this.text = text;
		this.ctx = scan.ctx;
	}

	private get st(): State {
		return this.scan.st;
	}

	private res(w: Word): Resolved {
		return resolveWord(w, this.st, this.ctx);
	}

	private lit(w: Word): string | undefined {
		return this.res(w).lit;
	}

	/** The files a word names: braces and globs expanded, resolved against the tracked directory. */
	private paths(w: Word): PathRef[] {
		const r = this.res(w);
		if (r.pattern === undefined) {
			return r.tail === undefined ? [] : [{ path: r.tail.slice(1), partial: true, text: r.tail }];
		}
		const alternatives =
			!r.quotedBrace && r.pattern.includes("{")
				? expandBraces(r.pattern, { max: MAX_BRACES }).slice(0, MAX_BRACES)
				: [r.pattern];
		const out: PathRef[] = [];
		const cap = this.ctx.opts.globEntryCap ?? DEFAULT_GLOB_CAP;
		for (const alt of alternatives) {
			if (alt === "") continue;
			const absolute = alt.startsWith("/");
			if (!absolute && this.st.dir === undefined) continue;
			const base = absolute ? "/" : (this.st.dir as string);
			if (!hasGlobChar(alt)) {
				const literal = unescapeGlob(alt);
				out.push({ path: absolute ? resolve(literal) : resolve(base, literal), partial: false, text: literal });
				continue;
			}
			for (const found of globWalk(
				base,
				alt.split("/").filter((s) => s !== "" && s !== "."),
				cap,
			)) {
				out.push({ path: found, partial: false, text: found });
			}
		}
		return out;
	}

	private emit(w: Word, access: "write" | "read", via: string, dirsOnly = false): void {
		if (this.lit(w) === "-" && access === "read") return;
		for (const p of this.paths(w)) {
			if (DEV_SKIP.has(p.path) || p.path.startsWith("/dev/fd/")) continue;
			const entry: ShellAccess = { path: p.path, access, command: this.text, via };
			if (p.partial) entry.partial = true;
			if (dirsOnly) entry.dirsOnly = true;
			this.ctx.out.push(entry);
		}
	}

	private parse(args: Word[], arity: Arity = {}): Parsed {
		const flags: string[] = [];
		const operands: Word[] = [];
		const vals = new Map<string, Word[]>();
		let only = false;
		for (let i = 0; i < args.length; i++) {
			const w = args[i] as Word;
			const lit = this.lit(w);
			if (only || lit === undefined || lit === "-" || !lit.startsWith("-")) {
				operands.push(w);
				continue;
			}
			if (lit === "--") {
				only = true;
				continue;
			}
			const add = (name: string, value: Word[]): void => {
				vals.set(name, [...(vals.get(name) ?? []), ...value]);
			};
			if (lit.startsWith("--")) {
				const eq = lit.indexOf("=");
				const name = eq < 0 ? lit : lit.slice(0, eq);
				flags.push(name);
				if (eq >= 0) add(name, [quotedWord(lit.slice(eq + 1))]);
				else if (arity[name]) {
					add(name, args.slice(i + 1, i + 1 + (arity[name] as number)));
					i += arity[name] as number;
				}
				continue;
			}
			const short = lit.slice(0, 2);
			if (arity[short]) {
				flags.push(short);
				if (lit.length > 2) add(short, [quotedWord(lit.slice(2))]);
				else {
					add(short, args.slice(i + 1, i + 1 + (arity[short] as number)));
					i += arity[short] as number;
				}
			} else flags.push(lit);
		}
		return { flags, operands, vals };
	}

	/** Skips a wrapper's options (and its `extra` leading words); the wrapped command is the first word after. */
	private unwrap(name: string, args: Word[]): Word[] {
		const spec = WRAPPERS[name] as { opts: Arity; extra?: number };
		let i = 0;
		while (i < args.length) {
			const lit = this.lit(args[i] as Word);
			if (lit === undefined) break;
			if (lit === "--") {
				i++;
				break;
			}
			if (name === "env" && /^[A-Za-z_][A-Za-z0-9_]*=/.test(lit)) {
				i++;
				continue;
			}
			if (!lit.startsWith("-") || lit === "-") break;
			i += 1 + (spec.opts[lit] ?? 0);
		}
		return args.slice(i + (spec.extra ?? 0));
	}

	command(rawWords: Word[], redirs: Redir[]): void {
		const via = "redirect";
		let words = rawWords;
		const stripReserved = (): void => {
			while (words.length > 0 && RESERVED.has(plainLit(words[0] as Word) ?? "\0")) words = words.slice(1);
		};
		// Reserved words and `!` come first; `for`, `case` and `select` have their own handling.
		stripReserved();
		let first = words[0] === undefined ? undefined : plainLit(words[0]);
		if (first === "function") {
			// `function NAME { body; }`: the body (after the name and the `{`) is read like any command.
			words = words.slice(2);
			stripReserved();
			first = words[0] === undefined ? undefined : plainLit(words[0]);
		}
		if (first === "for" || first === "select") {
			for (const r of redirs) this.redirect(r, via);
			this.forLoop(words);
			return;
		}
		if (first === "case") {
			for (const r of redirs) this.redirect(r, via);
			return;
		}
		// Loop variables with several values: the command and its redirections are read once for each value.
		const names = new Set<string>();
		const collect = (w: Word): void => {
			for (const p of w.parts) if (p.k === "var" && this.st.forVars.has(p.name)) names.add(p.name);
		};
		for (const w of words) collect(w);
		for (const r of redirs) collect(r.target);
		this.withLoopValues([...names], 0, { left: MAX_COMBINATIONS }, () => {
			for (const r of redirs) this.redirect(r, via);
			this.runWords(words);
		});
	}

	/** Runs `body` for the combinations of the values of `names`, at most `budget.left` in all (the rest are not read). */
	private withLoopValues(names: string[], index: number, budget: { left: number }, body: () => void): void {
		const name = names[index];
		if (name === undefined) {
			if (budget.left <= 0) return;
			budget.left--;
			body();
			return;
		}
		const values = this.st.forVars.get(name) ?? [];
		const previous = this.st.vars.get(name);
		for (const value of values.slice(0, FOR_VALUES)) {
			if (budget.left <= 0) break;
			this.st.vars.set(name, value);
			this.withLoopValues(names, index + 1, budget, body);
		}
		if (previous === undefined) this.st.vars.delete(name);
		else this.st.vars.set(name, previous);
	}

	private forLoop(words: Word[]): void {
		const name = this.lit(words[1] as Word);
		if (name === undefined || !/^[A-Za-z_]\w*$/.test(name) || plainLit(words[2] as Word) !== "in") return;
		const values: string[] = [];
		for (const w of words.slice(3)) {
			const lit = this.lit(w);
			if (lit !== undefined) values.push(lit);
			if (values.length >= FOR_VALUES) break;
		}
		this.st.vars.delete(name);
		if (values.length > 0) this.st.forVars.set(name, values);
		else this.st.forVars.delete(name);
	}

	private assignment(w: Word): { name: string; value: Word } | undefined {
		const head = w.parts[0];
		if (head?.k !== "lit" || head.q) return undefined;
		const m = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(head.s);
		if (!m?.[1]) return undefined;
		return {
			name: m[1],
			value: { parts: [{ k: "lit", s: head.s.slice(m[0].length), q: false }, ...w.parts.slice(1)] },
		};
	}

	private setVar(name: string, value: Word): void {
		this.st.forVars.delete(name);
		const lit = this.lit(value);
		if (lit === undefined) this.st.vars.delete(name);
		else this.st.vars.set(name, lit);
	}

	private runWords(words: Word[]): void {
		let i = 0;
		const assigns: { name: string; value: Word }[] = [];
		while (i < words.length) {
			const a = this.assignment(words[i] as Word);
			if (!a) break;
			assigns.push(a);
			i++;
		}
		const rest = words.slice(i);
		if (rest.length === 0) {
			for (const a of assigns) this.setVar(a.name, a.value);
			return;
		}
		// Prefix assignments belong to the one command that follows (`GIT_DIR=x git commit`).
		const saved = this.pendingAssigns;
		this.pendingAssigns = new Map(saved);
		for (const a of assigns) {
			const value = this.lit(a.value);
			if (value !== undefined) this.pendingAssigns.set(a.name, value);
		}
		try {
			this.run(rest);
		} finally {
			this.pendingAssigns = saved;
		}
	}

	private run(args: Word[]): void {
		const head = args[0] as Word;
		const full = this.lit(head);
		if (full === undefined || full === "") return;
		const name = full.includes("/") && full !== "." ? basename(full) : full;
		const rest = args.slice(1);
		if (name === "env") {
			this.env(rest);
			return;
		}
		if (Object.hasOwn(WRAPPERS, name)) {
			const inner = this.unwrap(name, rest);
			if (inner.length > 0) this.run(inner);
			return;
		}
		switch (name) {
			case "export":
			case "declare":
			case "typeset":
			case "local":
			case "readonly":
				for (const w of rest) {
					const a = this.assignment(w);
					if (a) this.setVar(a.name, a.value);
				}
				return;
			case "unset":
				for (const w of rest) {
					const lit = this.lit(w);
					if (lit) this.st.vars.delete(lit);
				}
				return;
			case "git":
				this.git(rest);
				return;
			case "cd":
			case "pushd":
				this.cd(rest);
				return;
			case "popd":
				this.st.dir = undefined;
				return;
			case "eval": {
				const lits = rest.map((w) => this.lit(w));
				if (lits.length > 0 && lits.every((l) => l !== undefined)) this.subscript(lits.join(" "));
				return;
			}
			case "xargs":
				this.xargs(rest);
				return;
			case "find":
				this.find(rest);
				return;
			case "chmod":
			case "chown":
			case "chgrp": {
				// `chmod -w f`: a mode that starts with `-` is not an option.
				const isMode = (w: Word): boolean => /^-[rwxXst]+$/.test(this.lit(w) ?? "");
				const p = this.parse(
					rest.filter((w) => !isMode(w)),
					{ "--reference": 1 },
				);
				const modeGiven = p.vals.has("--reference") || rest.some(isMode);
				this.each(modeGiven ? p.operands : p.operands.slice(1), "write", name);
				return;
			}
			case "cp":
			case "install":
			case "rsync":
			case "ln":
			case "mv":
				this.copyLike(name, rest);
				return;
			case "scp": {
				const operands = this.parse(rest, { "-P": 1, "-i": 1, "-o": 1, "-F": 1, "-l": 1 }).operands;
				this.each(
					operands.slice(0, -1).filter((w) => !/^[^/.][^/]*:/.test(this.lit(w) ?? "")),
					"read",
					name,
				);
				return;
			}
			case "sed":
				this.sed(rest);
				return;
			case "perl":
			case "ruby":
				this.perl(name, rest);
				return;
			case "awk":
			case "gawk":
			case "mawk":
				this.awk(name, rest);
				return;
			case "dd":
				for (const w of rest) {
					const lit = this.lit(w);
					if (lit?.startsWith("of=")) this.emit(quotedWord(lit.slice(3)), "write", name);
					else if (lit?.startsWith("if=")) this.emit(quotedWord(lit.slice(3)), "read", name);
				}
				return;
			case "curl":
				this.curl(rest);
				return;
			case "wget":
				this.wget(rest);
				return;
			case "grep":
			case "egrep":
			case "fgrep":
			case "rg":
			case "ag":
				this.grep(name, rest);
				return;
			case "sort": {
				const p = this.parse(rest, {
					"-o": 1,
					"-k": 1,
					"-t": 1,
					"-T": 1,
					"-S": 1,
					"--output": 1,
					"--key": 1,
					"--field-separator": 1,
					"--temporary-directory": 1,
				});
				this.each(p.vals.get("-o") ?? p.vals.get("--output") ?? [], "write", name);
				this.each(p.operands, "read", name);
				return;
			}
			case "uniq": {
				const p = this.parse(rest, READERS.uniq);
				this.each(p.operands.slice(0, 1), "read", name);
				this.each(p.operands.slice(1, 2), "write", name);
				return;
			}
			case "base64": {
				const p = this.parse(rest, {
					"-i": 1,
					"-o": 1,
					"-w": 1,
					"-b": 1,
					"--input": 1,
					"--output": 1,
					"--wrap": 1,
				});
				this.each(p.vals.get("-o") ?? p.vals.get("--output") ?? [], "write", name);
				this.each([...(p.vals.get("-i") ?? p.vals.get("--input") ?? []), ...p.operands], "read", name);
				return;
			}
			case "jq":
			case "yq": {
				const p = this.parse(rest, {
					"--arg": 2,
					"--argjson": 2,
					"--slurpfile": 2,
					"--rawfile": 2,
					"-f": 1,
					"--from-file": 1,
				});
				const program = p.vals.has("-f") || p.vals.has("--from-file");
				this.each(p.vals.get("-f") ?? p.vals.get("--from-file") ?? [], "read", name);
				this.each(program ? p.operands : p.operands.slice(1), "read", name);
				return;
			}
			case "source":
			case ".":
				this.each(this.parse(rest).operands.slice(0, 1), "read", name);
				return;
			default:
		}
		if (Object.hasOwn(WRITERS, name)) {
			this.each(this.parse(rest, WRITERS[name]).operands, "write", name);
			return;
		}
		if (SHELLS.has(name)) {
			const index = rest.findIndex((w) => {
				const lit = this.lit(w);
				return lit !== undefined && /^-[A-Za-z]*c[A-Za-z]*$/.test(lit);
			});
			const script = index < 0 ? undefined : rest[index + 1];
			const lit = script === undefined ? undefined : this.lit(script);
			if (lit !== undefined) this.subscript(lit);
			return;
		}
		if (Object.hasOwn(READERS, name)) this.each(this.parse(rest, READERS[name]).operands, "read", name);
	}

	private each(words: Word[], access: "write" | "read", via: string): void {
		for (const w of words) this.emit(w, access, via);
	}

	private redirect(r: Redir, via: string): void {
		const lit = this.lit(r.target);
		if (r.op === "<<<" || r.op === "<&") return;
		if (r.op === ">&" && (lit === "-" || (lit !== undefined && /^\d+-?$/.test(lit)))) return;
		if (r.op === "<") this.emit(r.target, "read", via);
		else this.emit(r.target, "write", via);
	}

	private subscript(text: string): void {
		const ctx = this.ctx;
		if (ctx.depth >= MAX_DEPTH) return;
		ctx.depth++;
		try {
			new Scanner(text, ctx, cloneState(this.st)).parseList(false);
		} finally {
			ctx.depth--;
		}
	}

	/**
	 * `env [-i] [-u NAME] [-C dir] [NAME=value ...] command`: the assignments apply to the command, `-C` is a `cd` for it
	 * alone (an unresolved directory leaves it unknown). `-S` takes a string that is not parsed.
	 */
	private env(args: Word[]): void {
		const assigns = new Map<string, string>();
		let chdir: string | undefined | null = null;
		let i = 0;
		for (; i < args.length; i++) {
			const lit = this.lit(args[i] as Word);
			if (lit === undefined) break;
			if (lit === "--") {
				i++;
				break;
			}
			const a = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s.exec(lit);
			if (a?.[1] !== undefined) {
				assigns.set(a[1], a[2] ?? "");
				continue;
			}
			if (!lit.startsWith("-") || lit === "-") break;
			if (lit === "-C" || lit === "--chdir" || lit.startsWith("--chdir=")) {
				const value = lit.startsWith("--chdir=") ? quotedWord(lit.slice("--chdir=".length)) : args[++i];
				chdir = value === undefined ? undefined : this.dirOf(value);
				continue;
			}
			if (lit.startsWith("-C") && lit.length > 2) {
				chdir = this.dirOf(quotedWord(lit.slice(2)));
				continue;
			}
			if (lit === "-u" || lit === "--unset" || lit === "-S" || lit === "--split-string" || lit === "-P") i++;
		}
		const inner = args.slice(i);
		if (inner.length === 0) return;
		const savedAssigns = this.pendingAssigns;
		const savedDir = this.st.dir;
		this.pendingAssigns = new Map([...savedAssigns, ...assigns]);
		if (chdir !== null) this.st.dir = chdir;
		try {
			this.run(inner);
		} finally {
			this.pendingAssigns = savedAssigns;
			this.st.dir = savedDir;
		}
	}

	/** The single directory a word names (resolved against the tracked one), or undefined when it is not known. */
	private dirOf(w: Word): string | undefined {
		const r = this.paths(w);
		return r.length !== 1 || r[0]?.partial ? undefined : (r[0] as PathRef).path;
	}

	/** A path word as an absolute path against `base`; undefined when the word or the base is unknown. */
	private against(w: Word, base: string | undefined): string | undefined {
		const lit = this.lit(w);
		if (lit === undefined || lit === "") return undefined;
		if (lit.startsWith("/")) return resolve(lit);
		return base === undefined ? undefined : resolve(base, lit);
	}

	private writeAt(path: string | undefined, via: string, dirsOnly = false): void {
		if (path !== undefined) this.emit(quotedWord(path), "write", via, dirsOnly);
	}

	/**
	 * `git [global options] subcommand ...`: a subcommand that is not in the read-only table is read as a write to the
	 * directory git runs in (the `-C` chain, else the tracked one), to every `--git-dir` and `--work-tree`, and to the
	 * paths in `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE` and `GIT_OBJECT_DIRECTORY` (prefix, `env` or `export`).
	 */
	private git(args: Word[]): void {
		const via = "git";
		let dir: string | undefined = this.st.dir;
		const gitDirs: (string | undefined)[] = [];
		const workTrees: (string | undefined)[] = [];
		const configWorkTrees: string[] = [];
		let infoOnly = false;
		let i = 0;
		const takes = (): Word | undefined => {
			if (i + 1 >= args.length) return undefined;
			i++;
			return args[i];
		};
		// A dedicated loop, not `parse`: `git commit -C HEAD` is not a global `-C`.
		for (; i < args.length; i++) {
			const lit = this.lit(args[i] as Word);
			if (lit === undefined || !lit.startsWith("-") || lit === "-") break;
			const eq = lit.indexOf("=");
			const name = lit.startsWith("--") && eq >= 0 ? lit.slice(0, eq) : lit;
			const inline = lit.startsWith("--") && eq >= 0 ? quotedWord(lit.slice(eq + 1)) : undefined;
			if (name === "-C") {
				const value = takes();
				dir = value === undefined ? undefined : this.against(value, dir);
			} else if (name === "--git-dir" || name === "--work-tree") {
				const value = inline ?? takes();
				(name === "--git-dir" ? gitDirs : workTrees).push(
					value === undefined ? undefined : this.against(value, dir),
				);
			} else if (GIT_INFO_OPTIONS.has(name)) {
				infoOnly = true;
			} else if (name === "-c") {
				const value = takes();
				const text = value === undefined ? undefined : this.lit(value);
				const m = text === undefined ? null : /^core\.worktree=(.+)$/is.exec(text);
				if (m?.[1] !== undefined) configWorkTrees.push(m[1]);
			} else if (
				name === "--namespace" ||
				name === "--exec-path" ||
				name === "--super-prefix" ||
				name === "--config-env"
			) {
				if (inline === undefined && name !== "--exec-path") takes();
			}
		}
		const subWord = args[i];
		const sub = subWord === undefined ? undefined : this.lit(subWord);
		const rest = args.slice(i + 1);
		if (sub !== undefined && GIT_READ.has(sub)) {
			// `log --output=<file>` and `diff --output <file>` write the file.
			for (let k = 0; k < rest.length; k++) {
				const lit = this.lit(rest[k] as Word);
				if (lit === "--output")
					this.writeAt(rest[k + 1] === undefined ? undefined : this.against(rest[k + 1] as Word, dir), via);
				else if (lit?.startsWith("--output="))
					this.writeAt(this.against(quotedWord(lit.slice("--output=".length)), dir), via);
			}
		}
		if (sub === undefined && infoOnly) return;
		if (sub !== undefined && this.gitReads(sub, rest)) return;
		// The values naming the repository itself (`.git`, an index file, the object store) are tested against registered
		// directories only: a pattern like `.git/` must not block `git --git-dir=.git commit` in the project.
		for (const p of gitDirs) this.writeAt(p, via, true);
		for (const p of workTrees) this.writeAt(p, via);
		for (const w of configWorkTrees) this.writeAt(this.against(quotedWord(w), dir), via);
		for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY"]) {
			const value = this.pendingAssigns.get(name) ?? this.st.vars.get(name);
			if (value !== undefined && value !== "") {
				this.writeAt(this.against(quotedWord(value), dir), via, GIT_REPO_VARS.includes(name));
			}
		}
		this.writeAt(dir, via);
		if (sub === undefined) return;
		if (sub === "config") {
			// `-f <file>` / `--file <file>` is the file the command writes.
			for (let k = 0; k < rest.length; k++) {
				const lit = this.lit(rest[k] as Word);
				if (lit === "-f" || lit === "--file")
					this.writeAt(rest[k + 1] === undefined ? undefined : this.against(rest[k + 1] as Word, dir), via);
				else if (lit?.startsWith("--file="))
					this.writeAt(this.against(quotedWord(lit.slice("--file=".length)), dir), via);
			}
		}
		// Subcommands that name a path they create.
		const operandsOf = (from: Word[], arity: Arity): Word[] => this.parse(from, arity).operands;
		if (sub === "clone") {
			const p = this.parse(rest, GIT_CLONE_ARITY);
			this.writeAt(p.operands[1] === undefined ? undefined : this.against(p.operands[1], dir), via);
			for (const w of p.vals.get("--separate-git-dir") ?? []) this.writeAt(this.against(w, dir), via);
		} else if (sub === "init") {
			const p = this.parse(rest, GIT_INIT_ARITY);
			this.writeAt(p.operands[0] === undefined ? undefined : this.against(p.operands[0], dir), via);
			for (const w of p.vals.get("--separate-git-dir") ?? []) this.writeAt(this.against(w, dir), via);
		} else if (sub === "worktree" && this.lit(rest[0] as Word) === "add") {
			const target = operandsOf(rest.slice(1), { "-b": 1, "-B": 1, "--reason": 1 })[0];
			this.writeAt(target === undefined ? undefined : this.against(target, dir), via);
		} else if (sub === "submodule" && this.lit(rest[0] as Word) === "add") {
			const target = operandsOf(rest.slice(1), { "-b": 1, "--name": 1, "--reference": 1, "--depth": 1 })[1];
			this.writeAt(target === undefined ? undefined : this.against(target, dir), via);
		}
	}

	/** Whether `git <sub> <args>` only reads (the table of docs/protect.md); every other subcommand is a write. */
	private gitReads(sub: string, args: Word[]): boolean {
		if (GIT_READ.has(sub)) return true;
		const lits = args.map((w) => this.lit(w));
		if (lits.some((l) => l === undefined)) return false;
		// Scope flags and `-f <file>` / `--file <file>` are not part of what the command does; the file is written
		// (or only read) by the caller's own handling of `config -f`.
		const words: string[] = [];
		for (let k = 0; k < lits.length; k++) {
			const w = lits[k] as string;
			if (sub === "config" && GIT_CONFIG_SCOPE.has(w)) continue;
			if (sub === "config" && (w === "-f" || w === "--file")) {
				k++;
				continue;
			}
			if (sub === "config" && w.startsWith("--file=")) continue;
			words.push(w);
		}
		const listFlag = (w: string): boolean =>
			(GIT_LIST_FLAGS.has(w) && !(sub === "tag" && w === "-a")) ||
			w.startsWith("--get") ||
			w.startsWith("--list") ||
			w.startsWith("--show");
		// Any flag that changes something makes it a write, whatever else the command lists.
		const mutating = sub === "branch" ? GIT_BRANCH_MUTATING : sub === "tag" ? GIT_TAG_MUTATING : undefined;
		if (mutating && words.some((w) => changes(w, mutating))) return false;
		switch (sub) {
			case "branch":
			case "tag":
			case "remote":
			case "config":
				// No arguments lists; `-l` / `--list` may be followed by a pattern; `remote show <name>`.
				if (words.length === 0) return true;
				if (words.some(listFlag) && (sub === "branch" || sub === "tag" || words.every(listFlag))) return true;
				if (sub === "remote" && (words[0] === "show" || words[0] === "get-url")) return true;
				if (sub === "config" && words.every((w) => listFlag(w) || !w.startsWith("-")) && words.some(listFlag))
					return true;
				return false;
			case "reflog":
				return words.length === 0 || words[0] === "show" || (words[0] ?? "").startsWith("-");
			case "stash":
			case "worktree":
				return words[0] === "list" || (sub === "stash" && words[0] === "show");
			default:
				return false;
		}
	}

	private cd(args: Word[]): void {
		const operands = args.filter((w) => !(this.lit(w) ?? "").startsWith("-") || this.lit(w) === "-");
		const target = operands[0];
		const before = this.st.dir;
		if (target === undefined) this.st.dir = this.ctx.home;
		else {
			const lit = this.lit(target);
			const r = this.paths(target);
			this.st.dir = lit === "-" || r.length !== 1 || r[0]?.partial ? undefined : (r[0] as PathRef).path;
		}
		if (before !== undefined) this.st.oldpwd = before;
	}

	private copyLike(name: string, args: Word[]): void {
		const p = this.parse(args, COPY_ARITY[name]);
		const local = (w: Word): boolean => !/^[^/.~][^/]*:/.test(this.lit(w) ?? "");
		const operands = p.operands.filter(local);
		const target = p.vals.get("-t") ?? p.vals.get("--target-directory");
		if (name === "install" && p.flags.some((f) => /^-[A-Za-z]*d/.test(f))) {
			this.each(operands, "write", name);
			return;
		}
		const sources = target ? operands : operands.slice(0, -1);
		const dests = target ?? operands.slice(-1);
		if (operands.length < (target ? 1 : 2)) return;
		if (name !== "ln" && name !== "mv") for (const w of sources) this.emit(w, "read", name);
		if (name === "mv") for (const w of sources) this.emit(w, "write", name);
		for (const d of dests) {
			this.emit(d, "write", name);
			const dirLike = target !== undefined || this.lit(d)?.endsWith("/") || sources.length > 1;
			for (const dp of this.paths(d)) {
				if (!dirLike && !isDir(dp.path)) continue;
				for (const s of sources) {
					for (const sp of this.paths(s)) {
						if (sp.partial) continue;
						this.ctx.out.push({
							path: join(dp.path, basename(sp.path)),
							access: "write",
							command: this.text,
							via: name,
							...(dp.partial ? { partial: true } : {}),
						});
					}
				}
			}
		}
	}

	/** Script and files of `sed`, `awk`, `perl`: the first operand is the program unless a script option gave it. */
	private files(p: Parsed, programOptions: string[]): Word[] {
		const given = programOptions.some((o) => p.vals.has(o));
		return given ? p.operands : p.operands.slice(1);
	}

	private sed(args: Word[]): void {
		let inPlace = false;
		for (const w of args) {
			const lit = this.lit(w) ?? "";
			if (lit === "--in-place" || lit.startsWith("--in-place=")) inPlace = true;
			else if (/^-[A-Za-z]*i/.test(lit) && !lit.startsWith("--")) {
				// `-e`, `-f` and `-l` take the rest of the cluster as their value, so an `i` after them is not the option.
				const cluster = lit.slice(1);
				const stop = cluster.search(/[efl]/);
				const at = cluster.indexOf("i");
				if (stop < 0 || at < stop) inPlace = true;
			}
		}
		const p = this.parse(args, { "-e": 1, "-f": 1, "-l": 1, "--expression": 1, "--file": 1, "--line-length": 1 });
		// macOS: `sed -i '' s/a/b/ f` passes the (empty) suffix as a separate word.
		const operands = inPlace ? p.operands.filter((w, index) => !(index === 0 && this.lit(w) === "")) : p.operands;
		const sub = { ...p, operands };
		this.each(p.vals.get("-f") ?? p.vals.get("--file") ?? [], "read", "sed");
		this.each(this.files(sub, ["-e", "-f", "--expression", "--file"]), inPlace ? "write" : "read", "sed");
	}

	private perl(name: string, args: Word[]): void {
		let inPlace = false;
		for (const w of args) {
			const lit = this.lit(w) ?? "";
			if (!/^-[A-Za-z]/.test(lit) || lit.startsWith("--")) continue;
			const cluster = lit.slice(1);
			const stop = cluster.search(/[eE]/);
			const at = cluster.indexOf("i");
			if (at >= 0 && (stop < 0 || at < stop)) inPlace = true;
		}
		const p = this.parse(args, { "-e": 1, "-E": 1, "-I": 1, "-M": 1, "-m": 1 });
		this.each(this.files(p, ["-e", "-E"]), inPlace ? "write" : "read", name);
	}

	private awk(name: string, args: Word[]): void {
		const p = this.parse(args, {
			"-F": 1,
			"-v": 1,
			"-f": 1,
			"-i": 1,
			"-e": 1,
			"--file": 1,
			"--include": 1,
			"--source": 1,
			"--assign": 1,
		});
		const inPlace = (p.vals.get("-i") ?? []).some((w) => this.lit(w) === "inplace");
		this.each(p.vals.get("-f") ?? p.vals.get("--file") ?? [], "read", name);
		this.each(this.files(p, ["-f", "--file", "-e", "--source"]), inPlace ? "write" : "read", name);
	}

	private grep(name: string, args: Word[]): void {
		const family = name === "rg" || name === "ag" ? name : "grep";
		const p = this.parse(args, { ...GREP_OPTS[family], "-e": 1, "-f": 1, "--regexp": 1, "--file": 1 });
		this.each(p.vals.get("-f") ?? p.vals.get("--file") ?? [], "read", name);
		this.each(this.files(p, ["-e", "-f", "--regexp", "--file"]), "read", name);
	}

	private curl(args: Word[]): void {
		const p = this.parse(args, {
			"-o": 1,
			"--output": 1,
			"-d": 1,
			"--data": 1,
			"--data-binary": 1,
			"--data-raw": 1,
			"--data-urlencode": 1,
			"-F": 1,
			"--form": 1,
			"-T": 1,
			"--upload-file": 1,
			"-H": 1,
			"-X": 1,
			"-u": 1,
			"-A": 1,
			"-e": 1,
			"-w": 1,
			"-b": 1,
			"-c": 1,
			"--cookie-jar": 1,
		});
		this.each(
			["-o", "--output", "-c", "--cookie-jar"].flatMap((k) => p.vals.get(k) ?? []),
			"write",
			"curl",
		);
		this.each([...(p.vals.get("-T") ?? []), ...(p.vals.get("--upload-file") ?? [])], "read", "curl");
		for (const key of ["-d", "--data", "--data-binary", "--data-urlencode", "-F", "--form"]) {
			for (const w of p.vals.get(key) ?? []) {
				const lit = this.lit(w);
				if (lit === undefined) continue;
				const at =
					key === "-F" || key === "--form" || key === "--data-urlencode"
						? lit.indexOf("=@") + 1 || (lit.startsWith("@") ? 0 : -1)
						: lit.startsWith("@")
							? 0
							: -1;
				if (at >= 0) this.emit(quotedWord(lit.slice(at + 1).replace(/;.*$/, "")), "read", "curl");
			}
		}
	}

	private wget(args: Word[]): void {
		const p = this.parse(args, {
			"-O": 1,
			"--output-document": 1,
			"-o": 1,
			"--output-file": 1,
			"-P": 1,
			"--directory-prefix": 1,
			"-a": 1,
			"--append-output": 1,
		});
		const keys = ["-O", "--output-document", "-o", "--output-file", "-a", "--append-output"];
		this.each(
			keys.flatMap((k) => p.vals.get(k) ?? []),
			"write",
			"wget",
		);
	}

	private xargs(args: Word[]): void {
		// The options of xargs, then the command with its own options.
		const arity: Arity = {
			"-I": 1,
			"-n": 1,
			"-P": 1,
			"-d": 1,
			"-E": 1,
			"-L": 1,
			"-s": 1,
			"-a": 1,
			"-J": 1,
			"--max-args": 1,
			"--max-procs": 1,
			"--delimiter": 1,
			"--arg-file": 1,
		};
		let i = 0;
		while (i < args.length) {
			const lit = this.lit(args[i] as Word) ?? "";
			if (lit === "--") {
				i++;
				break;
			}
			if (!lit.startsWith("-") || lit === "-") break;
			if ((lit === "-a" || lit === "--arg-file") && args[i + 1]) this.emit(args[i + 1] as Word, "read", "xargs");
			i += 1 + (arity[lit] ?? 0);
		}
		const command = args.slice(i);
		if (command.length > 0) this.run(command);
	}

	private find(args: Word[]): void {
		let i = 0;
		while (i < args.length && /^-([HLPEXdsx]|[OD].*)$/.test(this.lit(args[i] as Word) ?? "")) i++;
		const starts: Word[] = [];
		while (i < args.length) {
			const lit = this.lit(args[i] as Word);
			if (lit !== undefined && (lit.startsWith("-") || lit === "(" || lit === "!")) break;
			starts.push(args[i] as Word);
			i++;
		}
		for (; i < args.length; i++) {
			const lit = this.lit(args[i] as Word);
			if (lit === "-delete") this.each(starts, "write", "find -delete");
			else if (lit === "-fprint" || lit === "-fprint0" || lit === "-fls" || lit === "-fprintf") {
				const target = args[i + 1];
				if (target) this.emit(target, "write", `find ${lit}`);
			} else if (lit === "-exec" || lit === "-execdir" || lit === "-ok" || lit === "-okdir") {
				const command: Word[] = [];
				for (i++; i < args.length; i++) {
					const word = args[i] as Word;
					const text = this.lit(word);
					if (text === ";" || text === "+") break;
					if (text === "{}") command.push(...starts);
					else command.push(word);
				}
				if (command.length > 0) this.run(command);
			}
		}
	}
}

// -------------------------------------------------------------------------------------------------------------------

export interface ShellParse {
	accesses: ShellAccess[];
	/** Tokenizer steps taken (tests assert it grows linearly with the command's length). */
	steps: number;
}

/** The files `command` writes, and the files it reads that matter, as far as the forms above reach. Never throws. */
export function parseShellDetailed(command: string, options: ShellOptions): ShellParse {
	const ctx: Ctx = {
		out: [],
		steps: 0,
		maxSteps: 200 * command.length + 20000,
		depth: 0,
		opts: options,
		home: options.home ?? homedir(),
	};
	const st: State = { dir: resolve(options.cwd), oldpwd: undefined, vars: new Map(), forVars: new Map() };
	try {
		new Scanner(command, ctx, st).parseList(false);
	} catch (error) {
		if (error instanceof ParseFailure) return { accesses: [], steps: ctx.steps };
		if (!(error instanceof Limit)) throw error;
	}
	return { accesses: ctx.out, steps: ctx.steps };
}

export function parseShellAccess(command: string, options: ShellOptions): ShellAccess[] {
	return parseShellDetailed(command, options).accesses;
}
