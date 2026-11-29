/**
 * Which GitHub URLs `web_fetch` handles itself. Ported from pi-web-access (github-extract.ts, github-issue-pr.ts). Only
 * `github.com` and `www.github.com` are recognised, and owner, repository and ref are validated here, before any of them
 * reaches a command line or an API path.
 */

export interface GitHubUrlInfo {
	owner: string;
	repo: string;
	ref?: string;
	refIsFullSha: boolean;
	path?: string;
	type: "root" | "blob" | "tree";
}

export interface GitHubIssuePrUrlInfo {
	owner: string;
	repo: string;
	kind: "pull" | "issue";
	number: number;
}

const NON_CODE_SEGMENTS = new Set([
	"issues",
	"pull",
	"pulls",
	"discussions",
	"releases",
	"wiki",
	"actions",
	"settings",
	"security",
	"projects",
	"graphs",
	"compare",
	"commits",
	"tags",
	"branches",
	"stargazers",
	"watchers",
	"network",
	"forks",
	"milestone",
	"labels",
	"packages",
	"codespaces",
	"contribute",
	"community",
	"sponsors",
	"invitations",
	"notifications",
	"insights",
]);

const PR_SUBPATHS = new Set(["files", "commits", "checks", "conversation"]);

export function isValidOwner(owner: string): boolean {
	return /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/.test(owner) && !owner.includes("--");
}

export function isValidRepo(repo: string): boolean {
	return /^[A-Za-z0-9._-]{1,100}$/.test(repo) && repo !== "." && repo !== "..";
}

/** The decoded path segments of a github.com URL, or null for another host or a path that does not decode. */
function githubSegments(url: string): string[] | null {
	const parsed = URL.parse(url);
	if (!parsed) return null;
	if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
	const host = parsed.hostname.toLowerCase();
	if (host !== "github.com" && host !== "www.github.com") return null;
	const segments: string[] = [];
	for (const segment of parsed.pathname.split("/").filter(Boolean)) {
		try {
			segments.push(decodeURIComponent(segment));
		} catch {
			return null;
		}
	}
	return segments;
}

/** A repository, a file (`blob`) or a directory (`tree`) URL. Issues, pull requests and the other pages are not code. */
export function parseGitHubUrl(url: string): GitHubUrlInfo | null {
	const segments = githubSegments(url);
	if (!segments || segments.length < 2) return null;

	const owner = segments[0];
	const repo = segments[1].replace(/\.git$/, "");
	if (!isValidOwner(owner) || !isValidRepo(repo)) return null;
	if (NON_CODE_SEGMENTS.has(segments[2]?.toLowerCase())) return null;
	if (segments.length === 2) return { owner, repo, refIsFullSha: false, type: "root" };

	const action = segments[2];
	if (action !== "blob" && action !== "tree") return null;
	if (segments.length < 4) return null;

	// A ref that starts with "-" would read as an option of `git clone`; control characters never belong in a ref.
	const ref = segments[3];
	if (ref.length === 0 || ref.length > 1024 || ref.startsWith("-") || /[\0-\x1f\x7f]/.test(ref)) return null;
	return {
		owner,
		repo,
		ref,
		refIsFullSha: /^[0-9a-f]{40}$/.test(ref),
		path: segments.slice(4).join("/"),
		type: action,
	};
}

/** An issue (`/issues/N`) or a pull request (`/pull/N`, optionally `/files`, `/commits`, `/checks`, `/conversation`). */
export function parseGitHubIssuePrUrl(url: string): GitHubIssuePrUrlInfo | null {
	const segments = githubSegments(url);
	if (!segments || segments.length < 4) return null;
	const owner = segments[0];
	const repo = segments[1].replace(/\.git$/, "");
	if (!isValidOwner(owner) || !isValidRepo(repo)) return null;
	const route = segments[2].toLowerCase();
	if (route !== "pull" && route !== "issues") return null;
	if (!/^\d+$/.test(segments[3])) return null;
	const subpath = segments[4]?.toLowerCase();
	if (route === "pull" && subpath && !PR_SUBPATHS.has(subpath)) return null;
	if (route === "issues" && subpath) return null;
	const number = Number.parseInt(segments[3], 10);
	if (!Number.isSafeInteger(number) || number <= 0) return null;
	return { owner, repo, kind: route === "pull" ? "pull" : "issue", number };
}
