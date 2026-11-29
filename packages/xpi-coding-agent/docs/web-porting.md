# Porting the web tools

The detailed guide for the web unit of the [porting menu](porting.md#web). The user docs are [Web search and fetch](web.md).
The unit is the `packages/xpi-web` package plus the extension `builtin:web`. The package imports nothing of xpi: the
extension hands it one resolved `WebConfig` and reads nothing back but results.

## 1. The package (`packages/xpi-web/src`)

Node 22.19 or newer. Runtime dependencies, pinned: `defuddle`, `@mozilla/readability`, `linkedom`, `turndown`, `unpdf`,
`p-limit`, `undici`.

| Piece | API (`src/index.ts`) | What it is |
|---|---|---|
| Configuration | `WebConfig` | Everything a call needs: `cacheDir`, `allow`, `jinaReader`, `dispatcherOptions`, `search` (keys, base URLs, custom providers, `order`) and optional `getProviderCredentials(provider, selectModel?)`. No module reads a file, the home directory or an environment variable for configuration. |
| Network rules | `createWebDispatcher(config, resolve?, exemptEndpoints?)`, `validateRemoteUrl`, `fetchRemoteUrl`, `configuredEndpoints`, `isBlockedAddress`, `parseAllowList` | The refusal list, `allow`, and an `EnvHttpProxyAgent` whose `connect.lookup` resolves once, checks the answer and gives that address to the socket (never for the proxy's own address). A search provider's configured endpoint (origin and path prefix, first request only) is exempt for provider requests only: they pass `exemptEndpoints` to `fetchRemoteUrl` and use a second dispatcher built with them (`SearchContext.endpointDispatcher`); page fetches and Jina Reader use the dispatcher without it. All requests go through undici's own `fetch`. |
| Fetch | `extractContent(url, signal, { config, dispatcher })`, `fetchAllContent(urls, signal, options)` | Local fetch and extraction (defuddle, readability, linkedom, turndown), local PDF text, then Jina Reader when `config.jinaReader` and the failure is not a 404/410, a refusal or an unreadable type. |
| Search | `searchQueries(ctx, queries, options)`, `searchWithProviders`, `resolveSearchProviders`, `parseCustomSearchProviders` | The provider chain with fallback; `ctx` is `{ config, dispatcher }`. OpenAI and Kimi take their credentials from `getProviderCredentials`. |
| Store | `ResultStore(cacheDir)`, `RESULT_ENTRY_TYPE`, `generateId` | Results in memory, fetched content in files under `cacheDir` (one hour, 128 entries, 128 MB; extracted PDFs in `cacheDir/pdf` with the same time to live), and restoring from session entries. |
| Reading | `findContent(text, queries, mode)` | The passage finder for `web_read` (`exact`, `case-insensitive`, `fuzzy`). |
| GitHub | `GitHubClones(cacheDir, hooks?)`, `parseGitHubUrl`, `parseGitHubIssuePrUrl`, `runCommand` | A repository, directory or file is shallow-cloned and shown from the clone; an issue or pull request is read with `gh`; API views go through `gh api` or `fetchRemoteUrl`; a failing `gh` falls back to `git` for a clone and to `fetchRemoteUrl` for an API call. `ExtractOptions.apiOnly` makes a GitHub URL use the API view, never a clone (search content and `web_check`). `hooks` (`trackChild(pid)`, `untrackChild(pid)`) register each `git` and `gh` child with the host; `dispose()` also aborts clones still running. One `GitHubClones` per session, passed as `ExtractOptions.github` (and `SearchContext.github`); `dispose()` removes its clones; a runtime directory whose owner process is gone is swept by the next one. `git` and `gh` are spawned by `runCommand` with an argument array in their own process group, killed on abort and timeout, and the call returns only after they closed. Without `git` and `gh` the result carries a note and the page is fetched. |
| Claim check | `checkClaim(ctx, claim, options)` | Searches, merges and classifies the sources, optionally fetches the top five pages, and cuts the passages that share the most terms with the claim. Retrieval only. |

## 2. The extension (`coding-agent/src/extensions/web/`)

| File | Does |
|---|---|
| `index.ts` | The factory. Returns without registering anything when `XPI_OFFLINE` is set. Builds one `ResultStore` and one `GitHubClones` under `<agent dir>/web` (the clones in `web/github`, disposed at `session_shutdown`; its `git` and `gh` children are registered with `trackDetachedChildPid` and `untrackDetachedChildPid` through the `trackChild` and `untrackChild` hooks), keeps the session's resolved config and dispatcher, restores stored results on `session_start` and `session_tree`, writes them with `pi.appendEntry(RESULT_ENTRY_TYPE, data)`. |
| `settings.ts` | `resolveWebSettings(globalWeb, projectWeb)`: resolves values, validates custom providers one by one, and drops what a project may not set. Pure; takes the two sections apart. |
| `credentials.ts` | `getProviderCredentials` over the host's model registry: all models of the provider, `selectModel(ids) ?? ids[0]`, the registry's key resolution, `undefined` without a model, login or key. |
| `tools.ts` | The four tool definitions (`web_search`, `web_fetch` with `forceClone`, `web_read`, `web_check`): parameters, `outputSchema`, `structuredContent`, the text and its hints, concise renderers, `effect: "read"`. |

Wiring lines: `src/extensions/index.ts` (`{ name: "web", factory, replaceable: true, builtin: true }`); the `web` block in
`src/core/settings-schema.ts` (and the generated `schemas/settings.schema.json`); `createHttpDispatcherOptions` and the
exported `withUndiciErrorListener` in `src/core/http-dispatcher.ts` (the extension builds its own dispatcher from the
global dispatcher's options so proxy settings and idle timeouts apply). Remove the `index.ts` line to turn the feature off.

## 3. Host capabilities needed

- Tool registration with an `effect` field, `outputSchema` and `structuredContent` (for scripts), `prepareArguments`,
  renderers (optional: leave `renderCall`/`renderResult` out and the host's default shows the call).
- `pi.appendEntry` and `ctx.sessionManager.getEntries()` for stored results; `session_start`, `session_tree`,
  `session_shutdown`.
- A settings reader that gives the user's and the project's files apart (the merged view cannot enforce the project
  rule), a resolver for `$NAME` / `${NAME}` / `!command` values, and a notice channel (`ctx.ui.notify`).
- A model registry that resolves a provider's key and headers, for OpenAI and Kimi search. Without it those two providers
  are unavailable and everything else works.
- undici as the HTTP client (`xpi-web` declares it at the coding agent's exact version and calls its `fetch` itself, so it
  does not matter who installed the process's `fetch`).
- For GitHub URLs (optional; without them every URL is a page): `git` and `gh` on the `PATH`, a process that can be
  started with an argument array and killed by process group, and a directory the extension may create under the cache
  directory for the clones.

## 4. What to rewrite

The tool names, the `web` settings namespace and its schema, the cache directory (`<agent dir>/web`), the `XPI_OFFLINE`
check, the package names in imports, and the one-line `promptSnippet`s. Keep the provider base URLs, custom providers and `allow` fed from the
user's settings only, and `jinaReader` from a project only when false.

## 5. Verify

- `npm test` in `packages/xpi-web` (vitest; temporary directories, injected `fetch` and DNS, no network): extraction,
  PDF, the network rules and the checked address, the store and its pruning, the provider chain, the custom providers.
- `test/web-extension.test.ts` in coding-agent (vitest, singly): registration, offline, `-builtin:web`, settings and the
  project rule, credentials, `web_check`, and a session that fetches from a local server through `web.allow`.
- `test/github.test.ts` and `test/source-check.test.ts` in `packages/xpi-web`: URL parsing, the clone commands (a fake
  `spawn`: nothing is cloned), the `gh` and `git` fallbacks, an abort that kills the child (two tests start a real
  process), the stale-directory sweep, the issue and pull request document, and `web_check`.
- `test/web-subagent.test.ts` in coding-agent: the `Explore` and `Plan` tool lists, the `WebSearch` and `WebFetch`
  names, and a child whose tool list names web tools while the extension is off.
- By hand on a real model (never in CI), `npm run test:web:real` after `npm run build`: a session that searches,
  fetches, reads a stored page in parts, runs a codemode script that fetches two pages and is refused a loopback URL.

## 6. Platform notes

**Linux** (reference): nothing special; PDF text uses pdfjs through `unpdf` in plain JavaScript. **macOS**: the same.
Fake-IP proxies (Clash in TUN mode, common on macOS) answer every name in `198.18.0.0/15`, which is allowed, so fetches
work. **GitHub URLs, Linux first:** `git` is usually installed and `gh` comes from the distribution or GitHub's package
repository; clones go under the cache directory, and a stale one is recognised by its owner's boot id and process start
time (`/proc`). **macOS:** `git` comes with the Xcode command line tools and `gh` with `brew install gh`; a stale clone
is recognised with `kill(pid, 0)` (there is no `/proc`). **Windows:** pages work the same; `git` and `gh` are often
missing, and then every GitHub URL is fetched as a page with a note. When they are there, the process tree is killed with
`taskkill /T /F`.

## 7. Bundling

xpi inlines the package into its single bundle, `unpdf` and its pdfjs build included; `npm run build` in the repository
root builds it, and the `node packages/xpi-coding-agent/dist/bundle/cli.js --help` smoke start shows the bundle loads.

linkedom requires the optional native `canvas` package inside a `try` and falls back to its own shim. A bundler that
follows that require into `canvas`'s `.node` bindings fails: the esbuild bundle replaces it with a module that throws
(`canvasShimPlugin` in `scripts/build-coding-agent-bundle.mjs`), and the Bun binaries leave it external
(`--external canvas` in `scripts/build-binaries.sh`).

Under Bun, `undici` is Bun's built-in stub: its agents have no `close` and its `fetch` ignores `dispatcher`, so the
checked `connect.lookup` never runs. `builtin:web` creates no dispatcher there (`isBunRuntime`); the per-request and
per-redirect checks of `fetchRemoteUrl` still apply. A harness on Bun that needs the connect-time check has to pin the
address another way.
