/**
 * GitHub issues and pull requests for `web_fetch`, through `gh`. Ported from pi-web-access (github-issue-pr.ts), trimmed:
 * no REST fallback (without `gh` the URL is fetched as a page) and no inline bounds with an appendix, since the whole
 * document is stored by `web_fetch` and read in parts with `web_read`.
 */
import type { ExtractedContent } from "./extract.ts";
import { apiJson, type GitHubApiContext } from "./github-api.ts";
import { runCommand } from "./github-run.ts";
import type { GitHubIssuePrUrlInfo } from "./github-url.ts";

const GH_TIMEOUT_MS = 10_000;
const GH_TOTAL_TIMEOUT_MS = 20_000;
const MAX_DOC_CHARS = 150_000;
const MAX_COMMENTS = 100;
const MAX_REVIEW_THREADS = 100;

const PR_FIELDS = [
	"title",
	"number",
	"state",
	"isDraft",
	"author",
	"baseRefName",
	"headRefName",
	"headRepositoryOwner",
	"createdAt",
	"mergedAt",
	"closedAt",
	"labels",
	"milestone",
	"additions",
	"deletions",
	"changedFiles",
	"files",
	"commits",
	"reviews",
	"statusCheckRollup",
	"comments",
	"body",
	"closingIssuesReferences",
];
// Older gh versions lack some fields; the core set is what every version has.
const PR_CORE_FIELDS = PR_FIELDS.filter((f) => f !== "statusCheckRollup" && f !== "closingIssuesReferences");
const ISSUE_FIELDS = [
	"title",
	"number",
	"state",
	"stateReason",
	"author",
	"createdAt",
	"closedAt",
	"labels",
	"assignees",
	"milestone",
	"comments",
	"body",
	"closedByPullRequestsReferences",
];
const ISSUE_CORE_FIELDS = ISSUE_FIELDS.filter((f) => f !== "stateReason" && f !== "closedByPullRequestsReferences");

interface Named {
	name?: string;
	login?: string;
	title?: string;
}
interface Comment {
	id?: number | string;
	databaseId?: number | string;
	author?: { login?: string };
	user?: { login?: string };
	body?: string;
	createdAt?: string;
	created_at?: string;
	path?: string;
	line?: number;
	original_line?: number;
}
interface View {
	title?: string;
	number?: number;
	state?: string;
	stateReason?: string;
	isDraft?: boolean;
	author?: { login?: string };
	baseRefName?: string;
	headRefName?: string;
	headRepositoryOwner?: { login?: string };
	createdAt?: string;
	mergedAt?: string;
	closedAt?: string;
	labels?: Named[];
	assignees?: Named[];
	milestone?: { title?: string } | null;
	additions?: number;
	deletions?: number;
	changedFiles?: number;
	files?: { path?: string; additions?: number; deletions?: number }[];
	commits?: { oid?: string; messageHeadline?: string }[];
	reviews?: (Comment & { state?: string })[];
	statusCheckRollup?: {
		name?: string;
		context?: string;
		workflowName?: string;
		conclusion?: string;
		status?: string;
		state?: string;
	}[];
	comments?: Comment[];
	body?: string;
	closingIssuesReferences?: { number?: number; title?: string }[];
	closedByPullRequestsReferences?: { number?: number; title?: string; url?: string }[];
}

function names(items: Named[] | undefined): string {
	const list = (items ?? []).map((item) => item.name || item.login || item.title || "").filter(Boolean);
	return list.length > 0 ? list.join(", ") : "none";
}

function login(who: { login?: string } | undefined): string {
	return who?.login || "unknown";
}

function indent(text: string): string {
	return text.replace(/\n/g, "\n  ");
}

function renderComment(comment: Comment): string {
	const when = comment.createdAt || comment.created_at || "";
	return `- ${login(comment.author ?? comment.user)} at ${when}:\n  ${indent(comment.body ?? "")}`;
}

/** The document `web_fetch` shows for an issue or a pull request. Exported for tests. */
export function renderGitHubPrIssue(
	url: string,
	info: GitHubIssuePrUrlInfo,
	view: View,
	reviewThreads: Comment[],
	notes: string[],
): ExtractedContent {
	const title = view.title || `${info.owner}/${info.repo}#${info.number}`;
	const number = view.number ?? info.number;
	const state = [view.state || "unknown", ...(view.isDraft ? ["draft"] : [])].join(" ");
	const lines: string[] = [`#${number} ${title}`, ""];
	lines.push(`- type: ${info.kind}`);
	lines.push(`- state: ${state}${view.stateReason ? ` (${view.stateReason})` : ""}`);
	lines.push(`- author: ${login(view.author)}`);
	if (info.kind === "pull") {
		const headOwner = login(view.headRepositoryOwner);
		const head =
			headOwner !== "unknown" && headOwner !== info.owner ? `${headOwner}:${view.headRefName}` : view.headRefName;
		lines.push(`- branch: ${view.baseRefName ?? ""} <- ${head ?? ""}`);
		lines.push(
			`- changes: +${view.additions ?? 0} -${view.deletions ?? 0}, ${view.changedFiles ?? view.files?.length ?? 0} files, ${view.commits?.length ?? 0} commits`,
		);
	} else {
		lines.push(`- assignees: ${names(view.assignees)}`);
	}
	lines.push(`- created: ${view.createdAt || "unknown"}`);
	if (view.mergedAt) lines.push(`- merged: ${view.mergedAt}`);
	if (view.closedAt) lines.push(`- closed: ${view.closedAt}`);
	lines.push(`- labels: ${names(view.labels)}`);
	lines.push(`- milestone: ${view.milestone?.title || "none"}`, "");

	lines.push("## Body", view.body || "(empty)", "");

	if (info.kind === "pull") {
		const checks = (view.statusCheckRollup ?? []).map((check) => {
			const name = check.name || check.context || check.workflowName || "check";
			return `- ${name}: ${check.conclusion || check.status || check.state || "unknown"}`;
		});
		lines.push("## Checks", ...(checks.length > 0 ? checks : ["No check rollup data available."]), "");

		const latest = new Map<string, Comment & { state?: string }>();
		for (const review of view.reviews ?? []) latest.set(login(review.author ?? review.user), review);
		const verdicts = [...latest].map(
			([author, review]) =>
				`- ${author}: ${review.state || "COMMENTED"}${review.body ? ` - ${review.body.replace(/\n/g, " ")}` : ""}`,
		);
		lines.push("## Review verdicts", ...(verdicts.length > 0 ? verdicts : ["none"]), "");

		const linked = (view.closingIssuesReferences ?? []).map((i) => `- #${i.number ?? "?"} ${i.title ?? ""}`);
		lines.push("## Linked references", ...(linked.length > 0 ? linked : ["none"]), "");

		const files = (view.files ?? []).map((f) => `- ${f.path || "file"} (+${f.additions ?? 0}/-${f.deletions ?? 0})`);
		lines.push("## Files", ...(files.length > 0 ? files : ["none"]), "");

		const commits = (view.commits ?? []).map((c) =>
			`- ${(c.oid ?? "").slice(0, 7)} ${c.messageHeadline ?? ""}`.trim(),
		);
		lines.push("## Commits", ...(commits.length > 0 ? commits : ["none"]), "");
	} else {
		const closedBy = (view.closedByPullRequestsReferences ?? []).map(
			(p) => `- #${p.number ?? "?"} ${p.title ?? ""} (${p.url ?? ""})`,
		);
		lines.push("## Closed by pull requests", ...(closedBy.length > 0 ? closedBy : ["none"]), "");
	}

	const comments = (view.comments ?? []).slice(0, MAX_COMMENTS).map(renderComment);
	const more = (view.comments?.length ?? 0) - comments.length;
	lines.push("## Conversation comments", ...(comments.length > 0 ? comments : ["none"]));
	if (more > 0) lines.push(`[${more} more comments: gh ${info.kind === "pull" ? "pr" : "issue"} view -c]`);
	lines.push("");

	if (info.kind === "pull") {
		const threads = reviewThreads.slice(0, MAX_REVIEW_THREADS).map((c) => {
			const line = c.line ?? c.original_line ?? "?";
			return `- ${c.path || "unknown path"}:${line} - ${login(c.user ?? c.author)}:\n  ${indent(c.body ?? "")}`;
		});
		lines.push("## Review thread comments", ...(threads.length > 0 ? threads : ["none"]), "");
	}
	if (notes.length > 0) lines.push("## Availability notes", ...notes.map((note) => `- ${note}`), "");

	const slug = `${info.number} --repo ${info.owner}/${info.repo}`;
	lines.push("## Escalation commands");
	lines.push(
		`- Full view: \`gh ${info.kind === "pull" ? "pr" : "issue"} view ${slug}${info.kind === "pull" ? "" : " -c"}\``,
	);
	if (info.kind === "pull") lines.push(`- Complete diff: \`gh pr diff ${slug}\``);

	const content = lines.join("\n");
	return {
		url,
		title: `${info.owner}/${info.repo} ${info.kind} #${info.number}: ${title}`,
		content:
			content.length > MAX_DOC_CHARS
				? `${content.slice(0, MAX_DOC_CHARS)}\n\n[GitHub document truncated at ${MAX_DOC_CHARS} chars]`
				: content,
		error: null,
	};
}

function unknownField(stderr: string): boolean {
	return /unknown (?:json )?field|UnknownField|Unknown JSON field/i.test(stderr);
}

async function ghView(ctx: GitHubApiContext, info: GitHubIssuePrUrlInfo, deadline: number) {
	const command = info.kind === "pull" ? "pr" : "issue";
	const run = (fields: string[]) =>
		runCommand(
			"gh",
			[command, "view", String(info.number), "--repo", `${info.owner}/${info.repo}`, "--json", fields.join(",")],
			{
				timeoutMs: Math.max(1, Math.min(GH_TIMEOUT_MS, deadline - Date.now())),
				capture: true,
				...(ctx.signal ? { signal: ctx.signal } : {}),
				...(ctx.runtime ? { runtime: ctx.runtime } : {}),
			},
		);
	const notes: string[] = [];
	let result = await run(info.kind === "pull" ? PR_FIELDS : ISSUE_FIELDS);
	if (!result.ok && unknownField(result.stderr)) {
		result = await run(info.kind === "pull" ? PR_CORE_FIELDS : ISSUE_CORE_FIELDS);
		notes.push("Some GitHub fields were unavailable from this gh version; retried with the core field set.");
	}
	if (!result.ok) return null;
	try {
		return { view: JSON.parse(result.stdout) as View, notes };
	} catch {
		return null;
	}
}

/** Up to three pages of review thread comments of a pull request. */
async function reviewThreads(ctx: GitHubApiContext, info: GitHubIssuePrUrlInfo): Promise<Comment[]> {
	const comments: Comment[] = [];
	for (let page = 1; page <= 3; page++) {
		const items = await apiJson<Comment[]>(
			ctx,
			`repos/${info.owner}/${info.repo}/pulls/${info.number}/comments?per_page=100&page=${page}`,
		);
		if (!items || items.length === 0) break;
		comments.push(...items);
		if (items.length < 100) break;
	}
	return comments;
}

/** The issue or pull request as a document, or null when `gh` cannot read it (the caller then fetches the page). */
export async function extractGitHubIssuePr(
	ctx: GitHubApiContext,
	url: string,
	info: GitHubIssuePrUrlInfo,
): Promise<ExtractedContent | null> {
	const deadline = Date.now() + GH_TOTAL_TIMEOUT_MS;
	const viewed = await ghView(ctx, info, deadline);
	if (!viewed || ctx.signal?.aborted) return null;
	const threads = info.kind === "pull" ? await reviewThreads(ctx, info) : [];
	if (ctx.signal?.aborted) return null;
	return renderGitHubPrIssue(url, info, viewed.view, threads, viewed.notes);
}
