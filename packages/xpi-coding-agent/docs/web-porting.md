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

## 2. The extension (`coding-agent/src/extensions/web/`)

| File | Does |
|---|---|
| `index.ts` | The factory. Returns without registering anything when `XPI_OFFLINE` is set. Builds one `ResultStore` under `<agent dir>/web`, keeps the session's resolved config and dispatcher, restores stored results on `session_start` and `session_tree`, writes them with `pi.appendEntry(RESULT_ENTRY_TYPE, data)`. |
| `settings.ts` | `resolveWebSettings(globalWeb, projectWeb)`: resolves values, validates custom providers one by one, and drops what a project may not set. Pure; takes the two sections apart. |
| `credentials.ts` | `getProviderCredentials` over the host's model registry: all models of the provider, `selectModel(ids) ?? ids[0]`, the registry's key resolution, `undefined` without a model, login or key. |
| `tools.ts` | The three tool definitions: parameters, `outputSchema`, `structuredContent`, the text and its hints, concise renderers, `effect: "read"`. |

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

## 4. What to rewrite

The tool names, the `web` settings namespace and its schema, the cache directory (`<agent dir>/web`), the `XPI_OFFLINE`
check, the package names in imports, and the one-line `promptSnippet`s. Keep the provider base URLs, custom providers and `allow` fed from the
user's settings only, and `jinaReader` from a project only when false.

## 5. Verify

- `npm test` in `packages/xpi-web` (vitest; temporary directories, injected `fetch` and DNS, no network): extraction,
  PDF, the network rules and the checked address, the store and its pruning, the provider chain, the custom providers.
- `test/web-extension.test.ts` in coding-agent (vitest, singly): registration, offline, `-builtin:web`, settings and the
  project rule, credentials, and a session that fetches from a local server through `web.allow`.
- By hand on a real model (never in CI): a session that searches, fetches, reads a stored page in parts and is refused a
  loopback URL.

## 6. Platform notes

**Linux** (reference): nothing special; PDF text uses pdfjs through `unpdf` in plain JavaScript. **macOS**: the same.
Fake-IP proxies (Clash in TUN mode, common on macOS) answer every name in `198.18.0.0/15`, which is allowed, so fetches
work. Windows: works the same; GitHub URLs, planned later, need `gh` or `git`, which a Windows host may lack.

## 7. Bundling

xpi inlines the package into its single bundle, `unpdf` and its pdfjs build included; `npm run build` in the repository
root builds it, and the `node packages/xpi-coding-agent/dist/bundle/cli.js --help` smoke start shows the bundle loads.
