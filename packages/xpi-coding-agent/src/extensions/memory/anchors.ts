// Anchors (spec 04 sections 2 and 3, decision 9): the paths a memory names that exist when it is saved, and the `stat`
// check at the start of a session. No file is read and nothing leaves the machine. An anchor proves only that a path
// exists, not that the memory about it is still right.

import { statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import type { Layer } from "./paths.ts";

export const MAX_ANCHORS = 8;
/** Anchors checked per session start; the rest are reported "not checked". */
export const CHECK_BUDGET = 200;

const KNOWN_EXTENSIONS = "ts tsx js mjs cjs json md py rs go sh yml yaml toml c h cpp css html".split(" ");
const BARE_FILE = new RegExp(`^[A-Za-z0-9_.@+-]+\\.(?:${KNOWN_EXTENSIONS.join("|")})$`);
/** A run of the characters a path is written with; CJK text and spaces end it. */
const RUN = /[A-Za-z0-9_.~/@+-]+/g;
const URL_RE = /[A-Za-z][A-Za-z0-9+.-]*:\/\/\S*/g;
const GLOB_CHARS = "*?{<[";

export interface ExtractOptions {
	layer: Layer;
	/** The project root of the session's checkout; undefined for a global memory or outside a project. */
	root: string | undefined;
	home?: string;
	/** Whether a path exists (a `stat` that does not throw). */
	exists?: (path: string) => boolean;
	/** Whether an existing path is a regular file; a directory is no anchor. Defaults to a `stat` (and to yes when `exists` is injected). */
	isFile?: (path: string) => boolean;
}

/** File names every repository has: they exist whatever the memory says, so they prove nothing (decision 51). */
const COMMON_NAMES = new Set(
	"package.json package-lock.json .gitignore tsconfig.json Cargo.toml go.mod pyproject.toml".split(" "),
);
const COMMON_STEMS = /^(readme|license|licence|changelog)(\.(md|txt|rst|markdown|adoc))?$/i;
/** `COPYING`, `LICENSE-MIT`, `LICENSE.APACHE`, `COPYING.LESSER`: licence files by name. */
const LICENSE_FILES =
	/^(?:copying(?:[.-][a-z0-9.+-]+)?|(?:license|licence)(?:-[a-z0-9.+-]+|\.(?:mit|apache|bsd|gpl|lgpl|agpl|mpl|isc|unlicense)))$/i;
const COMMON_BUILD = /^(makefile|gnumakefile|dockerfile)$/i;
const TMP_ROOTS = ["/tmp", "/private/tmp"];

const underTmp = (path: string): boolean => TMP_ROOTS.some((root) => path === root || path.startsWith(`${root}/`));

/** Whether `absolute` (written as `token`) is too common or too loose to anchor a memory (decision 51). */
export function weakAnchor(token: string, absolute: string, home: string, root?: string): boolean {
	if (token.endsWith("/")) return true;
	// Both rules read the path as the memory wrote it: a relative path under a project that lives in /tmp is a fine anchor.
	// A relative token that climbs out of the project (`../.zshrc`, `../../tmp/x`) names a place outside it: it counts as written.
	const climbs =
		!isAbsolute(token) && !token.startsWith("~/") && root !== undefined && relative(root, absolute).startsWith("..");
	const written = token.startsWith("~/") || isAbsolute(token) || climbs;
	if (underTmp(isAbsolute(token) ? normalize(token) : climbs ? absolute : token)) return true;
	if (written && dirname(absolute) === home && basename(absolute).startsWith(".")) return true;
	const name = basename(absolute);
	if (COMMON_NAMES.has(name)) return true;
	return COMMON_STEMS.test(name) || LICENSE_FILES.test(name) || COMMON_BUILD.test(name);
}

function isRegularFile(path: string): boolean {
	try {
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

export function pathExists(path: string): boolean {
	try {
		statSync(path);
		return true;
	} catch {
		return false;
	}
}

/** The tokens of `text` that look like a path, in order of appearance, without duplicates. */
export function candidatePaths(text: string): string[] {
	const flat = text.replace(URL_RE, (m) => " ".repeat(m.length));
	const out: string[] = [];
	for (const match of flat.matchAll(RUN)) {
		const start = match.index ?? 0;
		const end = start + match[0].length;
		// A glob or a template is not a path: `src/*.ts` splits into `src/` and `.ts` around the star.
		const before = flat[start - 1];
		const after = flat[end];
		if ((before !== undefined && GLOB_CHARS.includes(before)) || (after !== undefined && GLOB_CHARS.includes(after)))
			continue;
		const token = match[0].replace(/[.,;:!?-]+$/, "");
		if (token === "" || token === "." || token === ".." || /^[./~]+$/.test(token)) continue;
		if (!(token.includes("/") || BARE_FILE.test(token))) continue;
		if (!out.includes(token)) out.push(token);
	}
	return out;
}

/** `~` collapsed for storage in a file that may move between machines with the same home layout. */
export function collapseHome(path: string, home: string): string {
	return path === home ? "~" : path.startsWith(home + sep) ? `~/${path.slice(home.length + 1)}` : path;
}

/** The form an absolute path is stored in: relative to the project root inside it (project layer), else `~` collapsed. */
export function storedAnchor(absolute: string, layer: Layer, root: string | undefined, home = homedir()): string {
	if (layer === "project" && root !== undefined) {
		const rel = relative(root, absolute);
		if (rel !== "" && !rel.startsWith("..") && !isAbsolute(rel)) return rel.split(sep).join("/");
	}
	return collapseHome(absolute, home);
}

/**
 * The anchors to store for a memory: specific source files that exist now, at most {@link MAX_ANCHORS}. Directories, `/tmp`,
 * dotfiles in the home directory and common names (`package.json`, `README*`, ...) are not anchors (decision 51).
 */
export function extractAnchors(text: string, options: ExtractOptions): string[] {
	const exists = options.exists ?? pathExists;
	const isFile = options.isFile ?? (options.exists ? () => true : isRegularFile);
	const home = options.home ?? homedir();
	const out: string[] = [];
	for (const token of candidatePaths(text)) {
		if (out.length >= MAX_ANCHORS) break;
		let absolute: string | undefined;
		if (token.startsWith("~/")) absolute = join(home, token.slice(2));
		else if (isAbsolute(token)) absolute = normalize(token);
		else if (options.layer === "project" && options.root !== undefined) absolute = resolve(options.root, token);
		if (
			absolute === undefined ||
			weakAnchor(token, absolute, home, options.root) ||
			!exists(absolute) ||
			!isFile(absolute)
		)
			continue;
		const stored = storedAnchor(absolute, options.layer, options.root, home);
		if (!out.includes(stored)) out.push(stored);
	}
	return out;
}

/** The absolute path of a stored anchor, for a layer and the root of this session's checkout. */
export function resolveAnchor(anchor: string, root: string | undefined, home = homedir()): string | undefined {
	if (anchor === "~") return home;
	if (anchor.startsWith("~/")) return join(home, anchor.slice(2));
	if (isAbsolute(anchor)) return normalize(anchor);
	return root === undefined ? undefined : resolve(root, anchor);
}

export interface AnchorFailure {
	/** `global/name` or `project/name` */
	ref: string;
	/** The anchors that do not exist, in the memory's order. */
	missing: string[];
}

export interface AnchorCheck {
	/** Memories whose anchors all exist (at least one anchor). */
	passed: string[];
	failed: AnchorFailure[];
	/** Memories left unchecked because the budget ran out. */
	notChecked: string[];
	checked: number;
}

export interface CheckItem {
	ref: string;
	layer: Layer;
	anchors: readonly string[];
}

/**
 * `stat` every anchor, up to `budget`. A project memory is checked against `root`; with no root it is not checked at all
 * (the session is in another folder than the one that wrote it). A `stat` that throws counts as not found.
 */
export function checkAnchors(
	items: readonly CheckItem[],
	root: string | undefined,
	options: { budget?: number; home?: string; exists?: (path: string) => boolean } = {},
): AnchorCheck {
	const exists = options.exists ?? pathExists;
	let budget = options.budget ?? CHECK_BUDGET;
	const result: AnchorCheck = { passed: [], failed: [], notChecked: [], checked: 0 };
	for (const item of items) {
		if (item.anchors.length === 0) continue;
		if (item.layer === "project" && root === undefined) continue;
		if (item.anchors.length > budget) {
			result.notChecked.push(item.ref);
			budget = 0;
			continue;
		}
		const missing: string[] = [];
		for (const anchor of item.anchors) {
			budget--;
			result.checked++;
			const path = resolveAnchor(anchor, item.layer === "project" ? root : undefined, options.home);
			let found = false;
			try {
				found = path !== undefined && exists(path);
			} catch {
				found = false;
			}
			if (!found) missing.push(anchor);
		}
		if (missing.length === 0) result.passed.push(item.ref);
		else result.failed.push({ ref: item.ref, missing });
	}
	return result;
}
