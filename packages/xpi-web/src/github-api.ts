/**
 * GitHub API reads for `web_fetch`. Ported from pi-web-access (github-api.ts). With `gh` installed a call is
 * `gh api <path>` (its login applies, private repositories work); without it the same path is requested from
 * `api.github.com` through `fetchRemoteUrl`, so the network rules and the checked dispatcher apply, anonymously. A failing
 * `gh` falls back to the same anonymous request.
 */
import type { ExtractedContent, ExtractOptions } from "./extract.ts";
import type { CommandRuntime } from "./github-run.ts";
import { runCommand } from "./github-run.ts";
import type { GitHubUrlInfo } from "./github-url.ts";
import { dispatcherInit, fetchRemoteUrl } from "./ssrf-protection.ts";

export const MAX_TREE_ENTRIES = 200;
export const MAX_INLINE_FILE_CHARS = 100_000;
const API_TIMEOUT_MS = 15_000;
const REST_HEADERS = { Accept: "application/vnd.github+json", "User-Agent": "xpi-web" };

/** What an API call needs: how to reach GitHub, and whether `gh` is there to do it. */
export interface GitHubApiContext {
	options: ExtractOptions;
	signal?: AbortSignal;
	/** `gh` is installed: API calls go through it first. */
	gh: boolean;
	runtime?: CommandRuntime;
}

async function restJson<T>(ctx: GitHubApiContext, path: string): Promise<T | null> {
	try {
		const response = await fetchRemoteUrl(
			`https://api.github.com/${path}`,
			{
				headers: REST_HEADERS,
				signal: AbortSignal.any([AbortSignal.timeout(API_TIMEOUT_MS), ...(ctx.signal ? [ctx.signal] : [])]),
				...dispatcherInit(ctx.options.dispatcher),
			},
			{
				rules: ctx.options.config,
				...(ctx.options.lookup ? { lookup: ctx.options.lookup } : {}),
				...(ctx.options.fetch ? { fetch: ctx.options.fetch } : {}),
			},
		);
		return response.ok ? ((await response.json()) as T) : null;
	} catch {
		return null;
	}
}

/**
 * GET `path` (for example `repos/o/r`) from the GitHub API and parse the JSON. Null when the call fails. When `gh` is
 * installed but fails (not logged in, no access, an old version), the same path is tried anonymously over REST, unless the
 * call was aborted or timed out.
 */
export async function apiJson<T>(ctx: GitHubApiContext, path: string): Promise<T | null> {
	if (ctx.gh) {
		const result = await runCommand("gh", ["api", path], {
			timeoutMs: API_TIMEOUT_MS,
			capture: true,
			...(ctx.signal ? { signal: ctx.signal } : {}),
			...(ctx.runtime ? { runtime: ctx.runtime } : {}),
		});
		if (result.ok) {
			try {
				return JSON.parse(result.stdout) as T;
			} catch {
				return null;
			}
		}
		if (result.aborted || result.timedOut || ctx.signal?.aborted) return null;
	}
	return restJson<T>(ctx, path);
}

interface RepoInfo {
	size?: number;
	default_branch?: string;
}

/** Repository size in KB, and the default branch. */
export function fetchRepoInfo(ctx: GitHubApiContext, owner: string, repo: string): Promise<RepoInfo | null> {
	return apiJson<RepoInfo>(ctx, `repos/${owner}/${repo}`);
}

async function fetchTree(ctx: GitHubApiContext, owner: string, repo: string, ref: string): Promise<string | null> {
	const tree = await apiJson<{ tree?: { path: string }[] }>(
		ctx,
		`repos/${owner}/${repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`,
	);
	const paths = (tree?.tree ?? []).map((entry) => entry.path);
	if (paths.length === 0) return null;
	const shown = paths.slice(0, MAX_TREE_ENTRIES).join("\n");
	return paths.length > MAX_TREE_ENTRIES ? `${shown}\n... (${paths.length} total entries)` : shown;
}

function decodeContent(content: string | undefined): string | null {
	return content === undefined ? null : Buffer.from(content, "base64").toString("utf-8");
}

async function fetchReadme(ctx: GitHubApiContext, owner: string, repo: string, ref: string): Promise<string | null> {
	const readme = await apiJson<{ content?: string }>(
		ctx,
		`repos/${owner}/${repo}/readme?ref=${encodeURIComponent(ref)}`,
	);
	const text = decodeContent(readme?.content);
	if (text === null) return null;
	return text.length > MAX_INLINE_FILE_CHARS
		? `${text.slice(0, MAX_INLINE_FILE_CHARS)}\n\n[README truncated at 100K chars]`
		: text;
}

async function fetchFile(
	ctx: GitHubApiContext,
	owner: string,
	repo: string,
	path: string,
	ref: string,
): Promise<string | null> {
	const encoded = path.split("/").map(encodeURIComponent).join("/");
	const file = await apiJson<{ content?: string }>(
		ctx,
		`repos/${owner}/${repo}/contents/${encoded}?ref=${encodeURIComponent(ref)}`,
	);
	return decodeContent(file?.content);
}

/** The API-only view of a repository, directory or file: tree and README, or the file. Null when the API cannot give it. */
export async function fetchViaApi(
	ctx: GitHubApiContext,
	url: string,
	info: GitHubUrlInfo,
	note?: string,
): Promise<ExtractedContent | null> {
	const { owner, repo } = info;
	const ref = info.ref ?? (await fetchRepoInfo(ctx, owner, repo))?.default_branch;
	if (!ref) return null;

	const lines: string[] = note ? [note, ""] : [];
	if (info.type === "blob" && info.path) {
		const content = await fetchFile(ctx, owner, repo, info.path, ref);
		if (!content) return null;
		lines.push(`## ${info.path}`);
		lines.push(
			content.length > MAX_INLINE_FILE_CHARS
				? `${content.slice(0, MAX_INLINE_FILE_CHARS)}\n[File truncated at 100K chars]`
				: content,
		);
		return { url, title: `${owner}/${repo} - ${info.path}`, content: lines.join("\n"), error: null };
	}

	const [tree, readme] = await Promise.all([fetchTree(ctx, owner, repo, ref), fetchReadme(ctx, owner, repo, ref)]);
	if (!tree && !readme) return null;
	if (tree) lines.push("## Structure", tree, "");
	if (readme) lines.push("## README.md", readme, "");
	lines.push("This is an API-only view. Clone the repo (web_fetch with forceClone: true) for deeper exploration.");
	const title = info.path ? `${owner}/${repo} - ${info.path}` : `${owner}/${repo}`;
	return { url, title, content: lines.join("\n"), error: null };
}
