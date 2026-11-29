// The `web` section of the settings as `WebConfig` (xpi-web). The user's and the project's files are read apart: the
// merged settings cannot tell them apart, and a project may set only `search.order` and `fetch.jinaReader: false`
// (spec 01, section 6). Keys, `!command` values, base URLs, custom providers and `allow` come from the user's
// settings only: in a project file they could run a shell, open private networks or send queries to another server.

import {
	type ApiProviderSettings,
	BUILTIN_SEARCH_PROVIDERS,
	type CustomSearchProviderConfig,
	parseCustomSearchProviders,
	type WebConfig,
} from "xpi-web";
import { resolveConfigValue } from "../../core/resolve-config-value.ts";
import type { Settings } from "../../core/settings-manager.ts";

export type WebSection = NonNullable<Settings["web"]>;

export interface ResolvedWebSettings {
	/** Everything of `WebConfig` that settings decide; the caller adds the cache directory, dispatcher options and credentials. */
	config: Pick<WebConfig, "allow" | "exemptEndpoints" | "jinaReader" | "search">;
	/** Problems the user should hear about once: unresolved keys, a bad custom provider, project keys that were ignored. */
	notices: string[];
}

/** What of a project's `web` section is not read: everything but `search.order` and `fetch.jinaReader: false`. */
function projectIgnored(project: WebSection | undefined): string[] {
	if (project === undefined) return [];
	const ignored: string[] = [];
	for (const [key, value] of Object.entries(project)) {
		if (key === "search") {
			for (const inner of Object.keys(value ?? {})) if (inner !== "order") ignored.push(`web.search.${inner}`);
		} else if (key === "fetch") {
			for (const [inner, flag] of Object.entries(value ?? {})) {
				if (inner !== "jinaReader") ignored.push(`web.fetch.${inner}`);
				else if (flag !== false) ignored.push("web.fetch.jinaReader (only false is read from a project)");
			}
		} else ignored.push(`web.${key}`);
	}
	return ignored;
}

export function resolveWebSettings(
	globalWeb: WebSection | undefined,
	projectWeb: WebSection | undefined,
): ResolvedWebSettings {
	const notices: string[] = [];
	const ignored = projectIgnored(projectWeb);
	if (ignored.length > 0) {
		notices.push(
			`web: ${ignored.join(", ")} in the project settings ${ignored.length === 1 ? "is" : "are"} ignored; keys, URLs, custom providers and allow are read from the user's settings only`,
		);
	}

	const resolve = (label: string, value: string | undefined): string | undefined => {
		if (value === undefined) return undefined;
		const resolved = resolveConfigValue(value);
		if (resolved === undefined || resolved === "") {
			const why = value.startsWith("!")
				? "the command printed nothing or failed"
				: "the environment variable is not set";
			notices.push(`web: ${label} could not be resolved (${why})`);
			return undefined;
		}
		return resolved;
	};
	const resolveMap = (label: string, map: Record<string, string> | undefined): Record<string, string> => {
		const out: Record<string, string> = {};
		for (const [name, value] of Object.entries(map ?? {})) {
			const resolved = resolve(`${label}.${name}`, value);
			if (resolved !== undefined) out[name] = resolved;
		}
		return out;
	};
	const apiProvider = (name: "exa" | "brave" | "tavily" | "jina"): ApiProviderSettings | undefined => {
		const entry = globalWeb?.[name];
		if (!entry) return undefined;
		const apiKey = resolve(`web.${name}.apiKey`, entry.apiKey);
		return {
			...(apiKey !== undefined ? { apiKey } : {}),
			...(entry.baseUrl ? { baseUrl: entry.baseUrl } : {}),
		};
	};

	const exemptEndpoints = new Set<string>();
	const addEndpoint = (url: string | undefined) => {
		const origin = url ? URL.parse(url)?.origin : undefined;
		if (origin) exemptEndpoints.add(origin);
	};

	const exa = apiProvider("exa");
	const brave = apiProvider("brave");
	const tavily = apiProvider("tavily");
	const jina = apiProvider("jina");
	for (const entry of [exa, brave, tavily, jina]) addEndpoint(entry?.baseUrl);

	let searxng: { baseUrl: string; headers?: Record<string, string> } | undefined;
	if (globalWeb?.searxng?.baseUrl) {
		const headers = resolveMap("web.searxng.headers", globalWeb.searxng.headers);
		searxng = { baseUrl: globalWeb.searxng.baseUrl, ...(Object.keys(headers).length > 0 ? { headers } : {}) };
		addEndpoint(searxng.baseUrl);
	}

	const customProviders: Record<string, CustomSearchProviderConfig> = {};
	for (const [name, entry] of Object.entries(globalWeb?.customProviders ?? {})) {
		const label = `web.customProviders.${name}`;
		const resolved = {
			...entry,
			...(entry.apiKey !== undefined ? { apiKey: resolve(`${label}.apiKey`, entry.apiKey) } : {}),
			...(entry.headers ? { headers: resolveMap(`${label}.headers`, entry.headers) } : {}),
		};
		// One bad entry must not drop the others, so each is validated alone.
		try {
			Object.assign(customProviders, parseCustomSearchProviders({ [name]: resolved }, BUILTIN_SEARCH_PROVIDERS));
		} catch (err) {
			notices.push(`${err instanceof Error ? err.message : String(err)}; the provider is not used`);
		}
	}
	for (const provider of Object.values(customProviders)) addEndpoint(provider.url);

	return {
		config: {
			allow: globalWeb?.allow ?? [],
			exemptEndpoints: [...exemptEndpoints],
			jinaReader: projectWeb?.fetch?.jinaReader === false ? false : (globalWeb?.fetch?.jinaReader ?? true),
			search: {
				order: projectWeb?.search?.order ?? globalWeb?.search?.order ?? [],
				...(exa ? { exa } : {}),
				...(brave ? { brave } : {}),
				...(tavily ? { tavily } : {}),
				...(jina ? { jina } : {}),
				...(searxng ? { searxng } : {}),
				customProviders,
			},
		},
		notices,
	};
}
