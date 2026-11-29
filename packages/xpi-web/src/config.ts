import type { EnvHttpProxyAgent } from "undici";
import type { GetProviderCredentials, WebSearchSettings } from "./search/types.ts";

/**
 * Everything the fetch side needs from settings, resolved by the caller (`builtin:web` in the coding agent).
 * No module in this package reads a settings file, an environment variable for configuration, or the home directory.
 */
export interface WebConfig {
	/** Directory of the stored-result cache. The caller picks it (under the agent directory); this package never derives it. */
	cacheDir: string;
	/** Hosts (`example.com`, `*.example.com`) or CIDR ranges (`10.0.0.0/8`, a bare IP) that may be reached although they are private (`web.allow`). */
	allow: string[];
	/** Base URLs of endpoints the user configured (a SearXNG or custom provider). Reached even on a private address, for that origin only; redirects are never exempt. */
	exemptEndpoints: string[];
	/** Send a page to Jina Reader when the local fetch fails or extracts nothing (`web.fetch.jinaReader`). */
	jinaReader: boolean;
	/** Options of xpi's global HTTP dispatcher (idle timeouts, proxy), copied into the checked dispatcher. */
	dispatcherOptions: EnvHttpProxyAgent.Options;
	/** Search providers: keys, base URLs, custom providers and the provider order (`web.*`). */
	search: WebSearchSettings;
	/** Credentials of the model registry for OpenAI and Kimi search; without it those two are unavailable. */
	getProviderCredentials?: GetProviderCredentials;
}
