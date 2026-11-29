/**
 * OpenAI hosted web search through the Responses API. Needs an `openai` or `openai-codex` credential; it comes from
 * xpi's model registry through `WebConfig.getProviderCredentials` (a ChatGPT/Codex login or an API key the registry
 * resolves, `OPENAI_API_KEY` included). Ported from pi-web-access (openai-search.ts). Not kept: the Azure endpoint, the
 * Codex `alpha/search` endpoint, the session's-own-model routing and a configurable Responses URL; a credential with a
 * custom base URL is not used, because a gateway's `web_search` support cannot be assumed.
 */
import { Buffer } from "node:buffer";
import { normalizeDomainFilters, redactCredential, requestSignal, rethrowRedacted, searchFetch } from "./http.ts";
import type { ProviderCredentials, SearchContext, SearchOptions, SearchResponse, SearchResult } from "./types.ts";

const OPENAI_RESPONSES_URL = "https://api.openai.com/v1/responses";
const CODEX_RESPONSES_URL = "https://chatgpt.com/backend-api/codex/responses";
const SEARCH_TIMEOUT_MS = 60_000;
const SEARCH_PROVIDERS = ["openai-codex", "openai"] as const;
const DEFAULT_RECENCY_LABELS = { day: "past 24 hours", week: "past week", month: "past month", year: "past year" };

// The selected model runs the server-side web_search call and writes the cited summary. Prefer the newest low-cost
// ("luna") model, then the newest bare mainline id, then any other versioned GPT id; price tiers ("pro"/"ultra" id
// segments) are excluded, and the numeric-aware sort keeps e.g. gpt-5.10 ahead of gpt-5.9.
const EXCLUDED_MODEL_SEGMENTS = new Set(["pro", "ultra"]);
const MODEL_PREFERENCE = [
	(id: string) => id.includes("luna"),
	(id: string) => /^gpt-\d+(\.\d+)?$/.test(id),
	(id: string) => /^gpt-\d/.test(id),
];

/** Picks the model OpenAI search runs on from a provider's model ids. */
export function pickSearchModel(modelIds: readonly string[]): string | undefined {
	const candidates = modelIds
		.filter((id) => !id.split("-").some((segment) => EXCLUDED_MODEL_SEGMENTS.has(segment)))
		.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
	for (const prefers of MODEL_PREFERENCE) {
		const preferred = candidates.find(prefers);
		if (preferred) return preferred;
	}
	return candidates[0];
}

interface OpenAIAuth {
	provider: string;
	apiKey: string;
	model: string;
	headers: NonNullable<ProviderCredentials["headers"]>;
	responsesUrl: string;
	useCodexEndpoint: boolean;
}

function decodeJwtPayload(token: string): Record<string, unknown> | null {
	const parts = token.split(".");
	if (parts.length !== 3 || !parts[1]) return null;
	try {
		const padded = parts[1]
			.replace(/-/g, "+")
			.replace(/_/g, "/")
			.padEnd(Math.ceil(parts[1].length / 4) * 4, "=");
		const parsed: unknown = JSON.parse(Buffer.from(padded, "base64").toString("utf8"));
		return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
	} catch {
		return null;
	}
}

function isCodexJwt(token: string): boolean {
	return !!decodeJwtPayload(token)?.["https://api.openai.com/auth"];
}

function isOfficialOpenAIBaseUrl(baseUrl: string | undefined): boolean {
	return baseUrl !== undefined && URL.parse(baseUrl)?.toString().replace(/\/+$/u, "") === "https://api.openai.com/v1";
}

function extractAccountId(token: string): string | undefined {
	const auth = decodeJwtPayload(token)?.["https://api.openai.com/auth"];
	if (!auth || typeof auth !== "object") return undefined;
	const id = (auth as Record<string, unknown>).chatgpt_account_id;
	return typeof id === "string" && id.trim().length > 0 ? id.trim() : undefined;
}

/** First usable OpenAI credential: Codex login first, then `openai`. A custom base URL is not used. */
async function resolveOpenAIAuth(ctx: SearchContext): Promise<OpenAIAuth | undefined> {
	const lookup = ctx.config.getProviderCredentials;
	if (!lookup) return undefined;
	for (const provider of SEARCH_PROVIDERS) {
		let credentials: ProviderCredentials | undefined;
		try {
			credentials = await lookup(provider, pickSearchModel);
		} catch {
			continue;
		}
		if (!credentials?.apiKey || !credentials.modelId) continue;
		const official = credentials.baseUrl === undefined || isOfficialOpenAIBaseUrl(credentials.baseUrl);
		const useCodexEndpoint = provider === "openai-codex" || (!official && isCodexJwt(credentials.apiKey));
		// Do not guess Responses/web_search support from a gateway URL, or pair its credential with the official API.
		if (!useCodexEndpoint && !official) continue;
		return {
			provider,
			apiKey: credentials.apiKey,
			model: credentials.modelId,
			headers: credentials.headers ?? {},
			responsesUrl: useCodexEndpoint ? CODEX_RESPONSES_URL : OPENAI_RESPONSES_URL,
			useCodexEndpoint,
		};
	}
	return undefined;
}

export async function isOpenAISearchAvailable(ctx: SearchContext): Promise<boolean> {
	return !!(await resolveOpenAIAuth(ctx));
}

function buildInstructions(options: SearchOptions): string {
	const lines = [
		"Search the web and return a concise answer grounded only in the web results.",
		"Include clickable source citations in the response text when possible.",
	];
	if (options.recencyFilter) lines.push(`Prefer sources from the ${DEFAULT_RECENCY_LABELS[options.recencyFilter]}.`);
	if (typeof options.numResults === "number" && Number.isFinite(options.numResults) && options.numResults > 0) {
		lines.push(`Prefer around ${Math.min(Math.floor(options.numResults), 20)} distinct sources.`);
	}
	const filters = normalizeDomainFilters(options.domainFilter);
	if (filters.allowed.length) lines.push(`Only use sources from: ${filters.allowed.slice(0, 100).join(", ")}.`);
	if (filters.blocked.length) lines.push(`Do not use sources from: ${filters.blocked.slice(0, 100).join(", ")}.`);
	return lines.join(" ");
}

function buildWebSearchTool(options: SearchOptions): Record<string, unknown> {
	const tool: Record<string, unknown> = { type: "web_search" };
	const filters = normalizeDomainFilters(options.domainFilter);
	if (filters.allowed.length > 0 || filters.blocked.length > 0) {
		tool.filters = {
			...(filters.allowed.length > 0 ? { allowed_domains: filters.allowed.slice(0, 100) } : {}),
			...(filters.blocked.length > 0 ? { blocked_domains: filters.blocked.slice(0, 100) } : {}),
		};
	}
	return tool;
}

interface ParsedOpenAIResponse {
	payload: Record<string, unknown>;
	webSearchCallSeen: boolean;
}

function isWebSearchCall(item: unknown): boolean {
	return !!item && typeof item === "object" && (item as { type?: unknown }).type === "web_search_call";
}

async function parseOpenAIResponse(response: Response): Promise<ParsedOpenAIResponse> {
	const text = await response.text();
	const trimmed = text.trim();
	if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
		try {
			const parsed: unknown = JSON.parse(trimmed);
			const payload = Array.isArray(parsed)
				? { output: parsed }
				: parsed && typeof parsed === "object"
					? (parsed as Record<string, unknown>)
					: { output: [] };
			const output = Array.isArray(payload.output) ? payload.output : [];
			return { payload, webSearchCallSeen: output.some(isWebSearchCall) };
		} catch (err) {
			throw new Error(`OpenAI API returned invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
		}
	}

	const outputItems: unknown[] = [];
	let completedResponse: Record<string, unknown> | null = null;
	let webSearchCallSeen = false;
	let streamError: { code?: unknown; type?: unknown; message?: unknown } | null = null;
	for (const line of text.split("\n")) {
		if (!line.startsWith("data: ")) continue;
		const data = line.slice(6).trim();
		if (!data || data === "[DONE]") continue;
		try {
			const parsed = JSON.parse(data) as Record<string, unknown>;
			// The API can fail mid-stream with HTTP 200: a terminal `error` event and `response.failed` carry the real
			// error (e.g. quota exhaustion), while no output items or completed response ever arrive.
			if (parsed.type === "error") {
				const err = parsed.error;
				streamError ??=
					err && typeof err === "object"
						? (err as { code?: unknown; type?: unknown; message?: unknown })
						: {
								code: parsed.code,
								message:
									typeof err === "string"
										? err
										: typeof parsed.message === "string"
											? parsed.message
											: undefined,
							};
			}
			if (typeof parsed.type === "string" && parsed.type.startsWith("response.web_search_call"))
				webSearchCallSeen = true;
			if (parsed.type === "response.output_item.done" && parsed.item) {
				outputItems.push(parsed.item);
				webSearchCallSeen ||= isWebSearchCall(parsed.item);
			}
			if (
				(parsed.type === "response.failed" ||
					parsed.type === "response.incomplete" ||
					parsed.type === "response.done" ||
					parsed.type === "response.completed") &&
				parsed.response &&
				typeof parsed.response === "object"
			) {
				completedResponse = parsed.response as Record<string, unknown>;
				const responseError = (completedResponse as { error?: unknown }).error;
				if (responseError && typeof responseError === "object") {
					streamError ??= responseError as { code?: unknown; type?: unknown; message?: unknown };
				}
				// A failed response can carry `error: null`; never let its partial output pass for a successful search.
				if (parsed.type === "response.failed") {
					streamError ??= { message: "response stream failed with no error payload (invalid response)" };
				}
			}
		} catch {
			// A line that is not JSON is not an event.
		}
	}

	if (streamError) {
		const code = typeof streamError.code === "string" ? streamError.code : undefined;
		const type = typeof streamError.type === "string" ? streamError.type : undefined;
		const message =
			typeof streamError.message === "string" && streamError.message.trim().length > 0
				? streamError.message
				: "OpenAI API stream failed";
		const detail = [type, code].filter(Boolean).join("/");
		throw new Error(`OpenAI API stream error${detail ? ` (${detail})` : ""}: ${message}`);
	}

	if (completedResponse) {
		const output = Array.isArray(completedResponse.output) ? completedResponse.output : [];
		const payload = output.length > 0 ? completedResponse : { ...completedResponse, output: outputItems };
		return { payload, webSearchCallSeen: webSearchCallSeen || output.some(isWebSearchCall) };
	}
	if (outputItems.length > 0) {
		return {
			payload: { output: outputItems },
			webSearchCallSeen: webSearchCallSeen || outputItems.some(isWebSearchCall),
		};
	}
	throw new Error("OpenAI API returned no parseable response output");
}

function cleanSourceUrl(rawUrl: string): string {
	const url = URL.parse(rawUrl);
	if (!url) return rawUrl.replace(/[?&]utm_source=openai$/, "");
	if (url.searchParams.get("utm_source") === "openai") url.searchParams.delete("utm_source");
	return url.toString();
}

function extractSnippetAround(text: string, start: unknown, end: unknown): string {
	if (typeof start !== "number" || typeof end !== "number" || !text) return "";
	const before = Math.max(0, start - 100);
	const after = Math.min(text.length, end + 100);
	const snippet = text
		.slice(before, after)
		.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
		.trim();
	return snippet.length > 300 ? `${snippet.slice(0, 297)}...` : snippet;
}

function addResult(
	results: SearchResult[],
	seen: Set<string>,
	url: unknown,
	title: unknown,
	snippet = "",
	generated = false,
): void {
	if (typeof url !== "string" || url.trim().length === 0) return;
	const cleanUrl = cleanSourceUrl(url);
	if (seen.has(cleanUrl)) return;
	seen.add(cleanUrl);
	results.push({
		title: typeof title === "string" && title.trim().length > 0 ? title : cleanUrl,
		url: cleanUrl,
		snippet,
		...(generated && snippet ? { snippetSource: "generated" as const } : {}),
	});
}

function extractSearchResults(output: unknown[], numResults: number | undefined): SearchResult[] {
	const results: SearchResult[] = [];
	const seenUrls = new Set<string>();

	for (const item of output) {
		if (!item || typeof item !== "object" || (item as { type?: unknown }).type !== "message") continue;
		const content = (item as { content?: unknown }).content;
		if (!Array.isArray(content)) continue;
		for (const part of content) {
			if (!part || typeof part !== "object") continue;
			const text = typeof (part as { text?: unknown }).text === "string" ? (part as { text: string }).text : "";
			const annotations = (part as { annotations?: unknown }).annotations;
			if (!Array.isArray(annotations)) continue;
			for (const annotation of annotations) {
				if (
					!annotation ||
					typeof annotation !== "object" ||
					(annotation as { type?: unknown }).type !== "url_citation"
				)
					continue;
				addResult(
					results,
					seenUrls,
					(annotation as { url?: unknown }).url,
					(annotation as { title?: unknown }).title,
					extractSnippetAround(
						text,
						(annotation as { start_index?: unknown }).start_index,
						(annotation as { end_index?: unknown }).end_index,
					),
					true,
				);
			}
		}
	}

	for (const item of output) {
		if (!item || typeof item !== "object" || (item as { type?: unknown }).type !== "web_search_call") continue;
		const value = item as { action?: unknown; sources?: unknown; results?: unknown };
		const actionSources =
			value.action && typeof value.action === "object" ? (value.action as { sources?: unknown }).sources : undefined;
		for (const group of [actionSources, value.sources, value.results]) {
			if (!Array.isArray(group)) continue;
			for (const source of group) {
				if (!source || typeof source !== "object") continue;
				const record = source as Record<string, unknown>;
				addResult(results, seenUrls, record.url ?? record.source_website_url, record.title ?? record.caption);
			}
		}
	}

	if (typeof numResults === "number" && Number.isFinite(numResults) && numResults > 0) {
		return results.slice(0, Math.min(Math.floor(numResults), 20));
	}
	return results;
}

function extractAnswer(output: unknown[]): string {
	const parts: string[] = [];
	for (const item of output) {
		if (!item || typeof item !== "object" || (item as { type?: unknown }).type !== "message") continue;
		const content = (item as { content?: unknown }).content;
		if (!Array.isArray(content)) continue;
		for (const part of content) {
			if (!part || typeof part !== "object") continue;
			const text = (part as { text?: unknown }).text;
			if (typeof text === "string" && text.trim().length > 0) parts.push(text);
		}
	}
	return parts.join("\n").trim();
}

function toRequestHeaders(headers: OpenAIAuth["headers"]): Record<string, string> {
	const requestHeaders: Record<string, string> = {};
	for (const [name, value] of Object.entries(headers)) {
		if (value !== null) requestHeaders[name] = value;
	}
	return requestHeaders;
}

export async function searchWithOpenAI(
	ctx: SearchContext,
	query: string,
	options: SearchOptions = {},
): Promise<SearchResponse> {
	const auth = await resolveOpenAIAuth(ctx);
	if (!auth) {
		throw new Error(
			"OpenAI web search unavailable. Sign in with /login (ChatGPT/Codex) or set up an OpenAI API key for the openai provider.",
		);
	}
	const body = {
		model: auth.model,
		instructions: buildInstructions(options),
		input: [{ role: "user", content: [{ type: "input_text", text: query }] }],
		tools: [buildWebSearchTool(options)],
		include: ["web_search_call.action.sources"],
		store: false,
		stream: true,
		tool_choice: "required" as const,
		parallel_tool_calls: true,
	};
	const headers: Record<string, string> = {
		...toRequestHeaders(auth.headers),
		Authorization: `Bearer ${auth.apiKey}`,
		"Content-Type": "application/json",
		"OpenAI-Beta": "responses=experimental",
	};
	if (auth.useCodexEndpoint) {
		const accountId = extractAccountId(auth.apiKey);
		if (accountId) headers["chatgpt-account-id"] = accountId;
		headers.originator = "pi";
	}

	try {
		const response = await searchFetch(
			ctx,
			auth.responsesUrl,
			{
				method: "POST",
				headers,
				body: JSON.stringify(body),
				signal: requestSignal(SEARCH_TIMEOUT_MS, options.signal),
			},
			["Authorization", "chatgpt-account-id", ...Object.keys(auth.headers)],
		);
		if (!response.ok) {
			const errorText = redactCredential(await response.text(), auth.apiKey);
			throw new Error(`OpenAI API error ${response.status}: ${errorText.slice(0, 300)}`);
		}
		const parsed = await parseOpenAIResponse(response);
		const output = Array.isArray(parsed.payload.output) ? parsed.payload.output : [];
		if (!parsed.webSearchCallSeen) throw new Error("OpenAI web_search returned no web_search_call");
		const answer = extractAnswer(output);
		const results = extractSearchResults(output, options.numResults);
		if (!answer && results.length === 0) throw new Error("OpenAI web_search returned no answer or sources");
		return { answer, results };
	} catch (err) {
		return rethrowRedacted(err, auth.apiKey);
	}
}
