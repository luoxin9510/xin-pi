// builtin:web (`web_search`, `web_fetch`, `web_read`, `web_check`): web search and page fetch on xpi-web (spec 01,
// `.scratch/xpi-web/01-xpi-web.md`; user docs `docs/web.md`). Not registered under `--offline` / `XPI_OFFLINE`, where the
// tools could only fail. Settings are the `web` section, read from the user's and the project's files apart (settings.ts).

import { join } from "node:path";
import type { EnvHttpProxyAgent } from "undici";
import {
	configuredEndpoints,
	createWebDispatcher,
	GitHubClones,
	RESULT_ENTRY_TYPE,
	ResultStore,
	type SearchContext,
	type WebConfig,
} from "xpi-web";
import { getAgentDir, isBunRuntime } from "../../config.ts";
import type { ExtensionAPI, ExtensionContext } from "../../core/extensions/types.ts";
import { createHttpDispatcherOptions, withUndiciErrorListener } from "../../core/http-dispatcher.ts";
import { SettingsManager } from "../../core/settings-manager.ts";
import { trackDetachedChildPid, untrackDetachedChildPid } from "../../utils/shell.ts";
import { providerCredentials } from "./credentials.ts";
import { resolveWebSettings } from "./settings.ts";
import { registerWebTools } from "./tools.ts";

interface SessionRuntime {
	key: string;
	config: WebConfig;
	/**
	 * For page fetches and everything but a provider's own endpoint: no host is exempt. Undefined under Bun: its
	 * built-in `undici` is a stub whose agents have no `close` and whose `fetch` ignores the dispatcher, so the
	 * connect-time address check cannot run there; the per-request and per-redirect checks still do.
	 */
	dispatcher: EnvHttpProxyAgent | undefined;
	/** For a search provider's requests to its configured endpoint: that endpoint's host is not address-checked. */
	endpointDispatcher: EnvHttpProxyAgent | undefined;
}

export default function webExtension(pi: ExtensionAPI) {
	if (process.env.XPI_OFFLINE) return;

	// The cache directory moves with XPI_CODING_AGENT_DIR, so a sandboxed test never touches ~/.pi/agent.
	const cacheDir = join(getAgentDir(), "web");
	// The extension instance is one session's: the stored results are its own, so a subagent child's handles are not here.
	const store = new ResultStore(cacheDir);
	// Clones of GitHub URLs this session fetched; removed at shutdown (and by the next session if this process dies).
	// Its `git` and `gh` children run in their own process groups: they are registered like bash children, so a
	// shutdown signal kills them too.
	const github = new GitHubClones(cacheDir, {
		trackChild: trackDetachedChildPid,
		untrackChild: untrackDetachedChildPid,
	});
	let runtime: SessionRuntime | undefined;

	function say(ctx: Pick<ExtensionContext, "hasUI" | "ui">, message: string): void {
		if (ctx.hasUI) ctx.ui.notify(message, "warning");
		else console.error(message);
	}

	function closeRuntime(): void {
		void runtime?.dispatcher?.close().catch(() => {});
		void runtime?.endpointDispatcher?.close().catch(() => {});
		runtime = undefined;
	}

	/** The resolved configuration of this session, built once per working directory and trust. Notices go out as it is built. */
	function sessionRuntime(ctx: ExtensionContext): SessionRuntime {
		const trusted = ctx.isProjectTrusted();
		const key = `${ctx.cwd}\0${trusted}`;
		if (runtime?.key === key) return runtime;
		closeRuntime();
		const settings = SettingsManager.create(ctx.cwd, getAgentDir(), { projectTrusted: trusted });
		const { config: resolved, notices } = resolveWebSettings(
			settings.getGlobalSettings().web,
			settings.getProjectSettings().web,
		);
		for (const notice of notices) say(ctx, notice);
		const config: WebConfig = {
			...resolved,
			cacheDir,
			dispatcherOptions: createHttpDispatcherOptions(settings.getHttpIdleTimeoutMs()),
		};
		runtime = {
			key,
			config,
			dispatcher: isBunRuntime ? undefined : withUndiciErrorListener(createWebDispatcher(config)),
			endpointDispatcher: isBunRuntime
				? undefined
				: withUndiciErrorListener(createWebDispatcher(config, undefined, configuredEndpoints(config.search))),
		};
		return runtime;
	}

	function restore(ctx: ExtensionContext): void {
		store.restoreFromSession(ctx.sessionManager.getEntries());
		store.pruneExpiredFetchCache();
	}

	pi.on("session_start", (_event, ctx) => {
		closeRuntime();
		sessionRuntime(ctx);
		restore(ctx);
	});
	pi.on("session_tree", (_event, ctx) => restore(ctx));
	pi.on("session_shutdown", () => {
		closeRuntime();
		store.clearResults();
		github.dispose();
	});

	registerWebTools(pi, {
		store,
		appendEntry: (data) => pi.appendEntry(RESULT_ENTRY_TYPE, data),
		context(ctx): SearchContext {
			const { config, dispatcher, endpointDispatcher } = sessionRuntime(ctx);
			return {
				config: {
					...config,
					getProviderCredentials: (provider, select) => providerCredentials(ctx.modelRegistry, provider, select),
				},
				dispatcher,
				endpointDispatcher,
				github,
			};
		},
	});
}
