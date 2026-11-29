/**
 * `web_check`: the evidence for a claim. Ported from pi-web-access (source-check.ts), retrieval only (spec decision 6):
 * the claim is searched, the top pages are fetched when asked, and the passages that share the most terms with the claim
 * are cut out and returned with their source. Nothing here calls a model and nothing judges the claim; the session's
 * model reads the passages and decides.
 */
import { createHash } from "node:crypto";
import { type ExtractedContent, fetchAllContent } from "./extract.ts";
import { type ChainSearchOptions, searchQueries } from "./search/providers.ts";
import type { QueryResultData, RecencyFilter, SearchContext, SearchResult } from "./search/types.ts";

export type SourceQuality = "official_docs" | "vendor_docs" | "repo_issue" | "blog" | "forum" | "news" | "unknown";

export interface ResearchSource {
	rank: number;
	url: string;
	title: string;
	snippet: string;
	/** "generated" when the snippet is the provider's own answer text around a citation, not page text. */
	snippetSource?: "generated";
	quality: SourceQuality;
	fetched: boolean;
	fetchError?: string;
	contentHash?: string;
}

export interface ResearchPassage {
	passageId: string;
	sourceUrl: string;
	sourceRank: number;
	text: string;
	/** Where the passage sits in the fetched page. Absent for a snippet. */
	span?: { start: number; end: number };
	/** "provider_summary" marks text written by the search provider, not quoted from the page. */
	origin?: "provider_summary";
}

export interface SourceCheck {
	claim: string;
	/** Providers that answered, one per query that got results. */
	providers: string[];
	sources: ResearchSource[];
	passages: ResearchPassage[];
	/** Queries that failed. */
	errors: { query: string; error: string }[];
	/** Queries that ran. */
	queries: string[];
}

export interface SourceCheckOptions {
	/** Extra queries, searched after the claim itself. At most eight run in all. */
	queries?: string[];
	numResults?: number;
	fetchContent?: boolean;
	recencyFilter?: RecencyFilter;
	domainFilter?: string[];
	provider?: string;
	signal?: AbortSignal;
}

const MAX_QUERIES = 8;
const MAX_SOURCES = 20;
const MAX_FETCHED = 5;

const OFFICIAL_DOCS_HOSTS = /^(developers\.|docs\.|learn\.|reference\.)|\.github\.io$/i;
const OFFICIAL_DOCS_PATHS = /\/(docs?|reference)(\/|\b)/i;
const VENDOR_DOCS_PATHS = /\/(documentation|docs?)\//i;
const REPO_ISSUE_PATHS = /\/(issues|pull|pulls)\//i;
const BLOG_HOSTS = /(medium\.com|substack\.com|dev\.to|hashnode\.)/i;
const BLOG_PATHS = /\/blogs?\//i;
const FORUM_HOSTS = /(stackoverflow\.com|serverfault\.com|superuser\.com|discourse\.|community\.)/i;
const FORUM_PATHS = /\/(forum|forums|threads)\//i;
const NEWS_HOSTS =
	/(reuters\.com|bloomberg\.com|techcrunch\.com|theverge\.com|arstechnica\.com|wired\.com|cnet\.com|zdnet\.com)/i;
const NEWS_PATHS = /\/news(\/|$)/i;

export function classifySource(url: string): SourceQuality {
	const parsed = URL.parse(url);
	if (!parsed) return "unknown";
	const { hostname: host, pathname: path } = parsed;
	if (REPO_ISSUE_PATHS.test(path)) return "repo_issue";
	if (OFFICIAL_DOCS_HOSTS.test(host) || OFFICIAL_DOCS_PATHS.test(path)) return "official_docs";
	if (VENDOR_DOCS_PATHS.test(path)) return "vendor_docs";
	if (NEWS_HOSTS.test(host) || NEWS_PATHS.test(path)) return "news";
	if (FORUM_HOSTS.test(host) || FORUM_PATHS.test(path)) return "forum";
	if (BLOG_HOSTS.test(host) || BLOG_PATHS.test(path)) return "blog";
	return "unknown";
}

function hashContent(text: string): string {
	return `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;
}

interface Span {
	text: string;
	start: number;
	end: number;
}

function tokenize(value: string): string[] {
	// Short words are mostly noise ("the", "for"), but short acronyms and numbers ("API", "TLS", "429") carry meaning.
	return [
		...new Set(
			value
				.split(/[^A-Za-z0-9]+/)
				.filter((term) => term.length > 3 || (term.length > 1 && /^[A-Z0-9]+$/.test(term)))
				.map((term) => (term.length > 3 ? term.toLowerCase() : term)),
		),
	];
}

/** Long terms match inside words in any case; short acronyms only as whole words in the same case ("API" skips "rapid"). */
function countMatches(terms: string[], text: string): number {
	const lower = text.toLowerCase();
	const words = new Set(text.split(/[^A-Za-z0-9]+/));
	return terms.filter((term) => (term.length > 3 ? lower.includes(term) : words.has(term))).length;
}

function relevantSpans(content: string, claim: string, snippet: string): Span[] {
	const sentences: Span[] = [];
	// A sentence ends at punctuation (plus closing quotes, brackets, emphasis or a [n] citation) followed by whitespace or
	// the end, so "example.com" stays inside its sentence. The lookbehind starts each attempt only at the beginning of a
	// punctuation run, which keeps the scan linear on long runs such as "!!!...x".
	const boundary = /(?<![.!?])[.!?]+(?:["'”’)\]*_]|\[\d+\])*(?=\s|$)/g;
	let segmentStart = 0;
	const addSentence = (end: number) => {
		const raw = content.slice(segmentStart, end);
		const text = raw.trim();
		if (text.length > 0 && text.length <= 400) {
			const start = segmentStart + raw.indexOf(text);
			sentences.push({ text, start, end: start + text.length });
		}
		segmentStart = end;
	};
	for (const match of content.matchAll(boundary)) addSentence(match.index + match[0].length);
	addSentence(content.length);
	const claimTerms = tokenize(claim);
	const snippetTerms = tokenize(snippet);
	return sentences
		.map((sentence, index) => ({
			sentence,
			index,
			claim: countMatches(claimTerms, sentence.text),
			snippet: countMatches(snippetTerms, sentence.text),
		}))
		.filter((item) => item.claim + item.snippet > 0)
		.sort((a, b) => b.claim - a.claim || b.snippet - a.snippet || a.index - b.index)
		.slice(0, 3)
		.map(({ sentence }) => sentence);
}

function buildPassages(sources: ResearchSource[], fetched: ExtractedContent[], claim: string): ResearchPassage[] {
	const passages: ResearchPassage[] = [];
	const pages = new Map(fetched.map((page) => [page.url, page]));
	for (const source of sources) {
		const id = (index: number) => `p-${source.rank}-${index}`;
		if (source.snippet) {
			passages.push({
				passageId: id(0),
				sourceUrl: source.url,
				sourceRank: source.rank,
				text: source.snippet,
				// The provider's paraphrase around a citation, not a quote, so it is never presented as page text.
				...(source.snippetSource === "generated" ? { origin: "provider_summary" as const } : {}),
			});
		}
		const page = pages.get(source.url);
		if (page && !page.error && page.content) {
			for (const [index, span] of relevantSpans(page.content, claim, source.snippet).entries()) {
				passages.push({
					passageId: id(index + 1),
					sourceUrl: source.url,
					sourceRank: source.rank,
					text: span.text,
					span: { start: span.start, end: span.end },
				});
			}
		}
	}
	return passages;
}

function buildSources(results: SearchResult[], fetched: ExtractedContent[]): ResearchSource[] {
	const pages = new Map(fetched.map((page) => [page.url, page]));
	return results.map((result, index) => {
		const page = pages.get(result.url);
		const ok = page !== undefined && !page.error;
		return {
			rank: index + 1,
			url: result.url,
			title: result.title,
			snippet: result.snippet,
			...(result.snippetSource === "generated" && result.snippet ? { snippetSource: "generated" as const } : {}),
			quality: classifySource(result.url),
			fetched: ok,
			...(page?.error ? { fetchError: page.error } : {}),
			...(ok ? { contentHash: hashContent(page.content) } : {}),
		};
	});
}

/**
 * Searches for a claim and gathers its evidence. Throws when every query failed (the error names each) or the call was
 * cancelled; a query that returns nothing is not a failure.
 */
export async function checkClaim(
	ctx: SearchContext,
	claim: string,
	options: SourceCheckOptions = {},
): Promise<SourceCheck> {
	// The claim is searched first, then the extra queries; the same text twice runs once.
	const requested = [claim, ...(options.queries ?? [])].map((query) => query.trim()).filter(Boolean);
	const queries = [...new Set(requested)].slice(0, MAX_QUERIES);
	const search: ChainSearchOptions = {
		numResults: options.numResults ?? 5,
		...(options.recencyFilter ? { recencyFilter: options.recencyFilter } : {}),
		...(options.domainFilter ? { domainFilter: options.domainFilter } : {}),
		...(options.provider ? { provider: options.provider } : {}),
		...(options.signal ? { signal: options.signal } : {}),
	};
	const outcomes = await searchQueries(ctx, queries, search);
	const results: QueryResultData[] = outcomes.map((outcome) => outcome.result);
	if (results.every((result) => result.error)) {
		throw new Error(results.map((result) => `"${result.query}": ${result.error}`).join("\n"));
	}

	const byUrl = new Map<string, SearchResult>();
	for (const result of results) {
		for (const found of result.results) if (!byUrl.has(found.url)) byUrl.set(found.url, found);
	}
	const unique = [...byUrl.values()].slice(0, MAX_SOURCES);
	const fetched =
		options.fetchContent && unique.length > 0
			? await fetchAllContent(
					unique.slice(0, MAX_FETCHED).map((result) => result.url),
					options.signal,
					{ ...ctx, apiOnly: true },
				)
			: [];
	const sources = buildSources(unique, fetched);
	return {
		claim,
		queries,
		providers: [...new Set(results.flatMap((result) => (result.provider && !result.error ? [result.provider] : [])))],
		sources,
		passages: buildPassages(sources, fetched, claim),
		errors: results.flatMap((result) => (result.error ? [{ query: result.query, error: result.error }] : [])),
	};
}
