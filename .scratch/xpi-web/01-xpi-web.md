# Spec 01: xpi-web, web search and page fetch

Status: approved by the owner on 2026-11-29 (Grill 1, decisions 1 to 14, and Grill 2 after the spec review, decisions
15 to 18; all as recommended; recorded below with their numbers).

## Problem

xpi has no way to search the web or read a page. A model that needs current documentation, a changelog or an error
message it has not seen falls back to `bash curl`, which returns raw HTML (a 40 KB page of markup for a 2 KB answer),
follows any link it is given, including `http://127.0.0.1:<port>` of a local service, and offers no search at all.

The mature pi extension for this, `pi-web-access` (nicobailon, MIT, 0.48.0, about 35,000 lines), does far more than
xpi needs: about 40 search providers, a local web UI for curating results, Chrome cookie and keychain reading, video
transcription through `yt-dlp` and `ffmpeg`, an MCP server, and helpers that call a model on the user's credentials
for summaries, query rewrites and page answers. Installing it as is would load all of that into every session, with
its own config file outside xpi's settings.

## Goal

Every xpi session can search the web and read pages, out of the box and without an API key, through four tools whose
output is the content itself, with private networks out of reach. The code is ours to trim and extend.

Not in this spec: a results UI, browser cookies or logged-in fetches, video and YouTube, an MCP server, any feature
that calls a model from inside the extension, provider-native search (Anthropic or OpenAI server tools; xpi-ai has no
server-tool support).

## Design

### 1. Where it lives (decisions 1, 7)

- `packages/xpi-web`, a private workspace package, version in step with the others, laid out like
  `packages/xpi-shadow-git` (`src/`, `test/`, `tsconfig.build.json`). A devDependency of the coding agent, so the
  bundle carries it.
- `builtin:web` (`packages/xpi-coding-agent/src/extensions/web/`), registered in `extensions/index.ts`, on by default.
  `-builtin:web` in the `extensions` setting turns it off (the command line cannot turn a built-in off: `-e -builtin:x`
  is an error, `docs/cli.md`; `-ne` with `-e` for each extension to keep is the only way there).
- Not registered under `--offline` / `XPI_OFFLINE`: the tools would only fail.
- Replaceable (`replaceable: true`, as `mcp` and `codemode`): an installed extension that registers one of its tool
  names (`web_search` is one upstream also uses) takes its place instead of failing on a duplicate name.
- Dependencies pinned to exact versions (upstream uses ranges): defuddle, `@mozilla/readability`, linkedom, turndown,
  unpdf, p-limit. xpi-web declares undici at the coding agent's exact version and uses its `fetch` (6), so it does not depend on who installed the global `fetch`. The bundle inlines them, so `unpdf`/pdfjs must bundle
  cleanly; the PR changes `package-lock.json` and `packages/xpi-coding-agent/install-lock/`.

### 2. Origin and upstream (decision 2)

A hard fork of `pi-web-access` at commit `4427fb204` (2026-11-26). Its `LICENSE` (MIT, copyright kept) goes into the
package; `docs/xin-pi.md` gets a section that names the fork point and, like "Keeping up with pi", says upstream is
read and ported from, never merged. Later ports are recorded in the same table format as for pi.

### 3. Tools (decisions 3, 9)

| Tool | From | Does |
|---|---|---|
| `web_search` | `web_search` | one query or several (run three at a time); result count, recency and domain filters; titles, URLs, snippets, optionally page content |
| `web_fetch` | `fetch_content` | one URL or several; page to markdown; PDF to text; GitHub URLs (PR 3); long content is stored and returned in part, with a handle |
| `web_read` | `get_search_content` | reads a stored result or page by handle: offset and limit, or find text (exact, case-insensitive, fuzzy) |
| `web_check` | `source_check` | searches for a claim (plus optional queries) and returns the sources with the passages that bear on it; the session's model judges for and against (no model call, decision 6) (PR 3) |

All four are visible to the model and callable from codemode scripts, with `outputSchema` and `structuredContent` so
scripts get typed data. Their effect (`ToolEffect`) is `read`; a GitHub URL makes `web_fetch` clone into a temporary
directory or run `gh`, which writes nothing in the workspace, so it stays `read`. Parameters that only drove removed
features (`workflow`, `model`, `prompt`, `mode: answer|extract`, `fields`, `answerModel`, auth-fetch, `frames`,
`timestamp`) are removed, not kept as no-ops. The per-call `proxy` parameter is removed: a proxy chosen by the model
(for example one on 127.0.0.1) would bypass the network rules of 7. Kept: `provider` (optional; one of the providers
available in this session, else the chain of 5), `objective` and `category` (passed to Exa, ignored by the others),
`forceClone` (PR 3).

Stored results live in the session (custom entries, as upstream) with a cache on disk under the agent directory, as
does the DuckDuckGo cooldown file. `builtin:web` passes the directory (`getAgentDir()`, so `XPI_CODING_AGENT_DIR` moves
it and sandboxed tests never touch `~/.pi/agent`) in `WebConfig`; the package does not import the coding agent. Time to live one hour, at most 128 entries and 128 MB (upstream's values, fixed, not
settings). A handle returned in a subagent child lives in the child's session: the parent's `web_read` cannot open it,
and the tool says so instead of returning nothing.

The upstream loader tool `web_enable` and its `toolActivation` modes are removed: the tools are registered normally,
and xpi's own `exposure` and tool search cover deferring them.

### 4. What is kept and what is removed (decisions 4, 6)

Kept: the provider chain with fallback, page extraction (defuddle, readability, linkedom, turndown), the SSRF guard,
the result store with paging, local PDF text (unpdf), GitHub (clone, issues, PRs through `gh`), `source_check`, and the
custom provider mechanism (`docs/custom-providers.md` upstream).

Removed with their tests: the curator (local web server and HTML page, `/websearch`, `/curator`, the two shortcuts,
`glimpseui`), YouTube and video, Chrome cookies and keychains, Gemini Web and `/google-account`, `authFetch`, the MCP
server and `@modelcontextprotocol/sdk`, the upgrade notice, the hosted paid fetchers (Firecrawl, Bright Data,
Tabstack) and alternative PDF engines, every provider not listed in 5, and every feature that calls a model:
summaries and `summary-review`, query rewrite, the off-topic judge, field extraction, and `fetch_content`'s answer mode
(the extension only retrieves; the session's model reads and judges).

The search providers that are themselves model-backed (OpenAI, Kimi) stay: they are search backends the user chose,
not hidden extra calls.

Fetch chain (decision 18): local HTTP fetch and extraction first; when it fails (an error status, a page that needs
JavaScript, an empty extraction) the URL goes to Jina Reader (no key needed; `web.fetch.jinaReader: false` turns it
off). A URL refused by 7 is never sent to Jina. Crawl4AI, Exa contents and the other hosted fetchers are removed.

Layout after trimming: upstream keeps the shared search types in `perplexity.ts` and the provider table and dispatcher
in `gemini-search.ts`, both removed providers, and almost every module reads `web-search.json` itself. In xpi-web the
types go to `src/search/types.ts`, the table and dispatcher to `src/search/providers.ts`, and settings reach modules as
one resolved `WebConfig` object passed in by `builtin:web`; no module reads a file or environment variable for
configuration. `extract.ts` and `web-tool-core.ts` lose their imports of removed modules (YouTube, Gemini, cookies,
auth-fetch, field extraction, summaries) by hand, not by stubs.

### 5. Search providers and order (decisions 5, 12)

| Provider | Needs |
|---|---|
| Exa (hosted MCP endpoint) | nothing |
| DuckDuckGo | nothing (rate-limited) |
| SearXNG | `web.searxng.baseUrl` (self-hosted) |
| Brave, Tavily, Jina | an API key |
| OpenAI search | an `openai` or `openai-codex` login (ChatGPT/Codex) or `OPENAI_API_KEY` |
| Kimi search | a Kimi Code Plan login |
| custom | a provider defined in `web.customProviders` |

Order: the providers the user configured first, in `web.search.order` if set, else in the order SearXNG, OpenAI,
Brave, Tavily, Jina, Kimi, custom providers in the order defined; then Exa, then DuckDuckGo. Upstream tries OpenAI
before Exa only when the session's model is an OpenAI one; here a configured OpenAI login counts as configured, so
each search uses that subscription whatever the session's model, and `docs/web.md` says so with how to reorder. OpenAI
and Kimi credentials come from xpi's model registry (`getApiKeyAndHeaders`), not from `web` settings. A
provider that fails (rate limit, error) or returns nothing hands the query to the next; the result names the provider
that answered. When every provider returns nothing, the result says so and names them; when every provider fails, the
tool errors with each provider's failure.

### 6. Settings (decision 8)

One `web` section in `settings.json`, in the settings schema (`settings-schema.ts`, `schemas/settings.schema.json`,
`settings.md`): provider keys and base URLs, `customProviders`, `search.order`, `fetch.jinaReader`, `allow` (7). Keys
are read with xpi's resolver for config values (`core/resolve-config-value.ts`): a literal, `$NAME` or `${NAME}`, or a
`!command`. Upstream's `web-search.json` and its environment variables (`PI_WEB_ACCESS_*`, the provider `*_API_KEY`
variables it reads by itself) are not read; a key in a variable is written `"$BRAVE_API_KEY"`.

Proxy: requests go through xpi's HTTP dispatcher (`core/http-dispatcher.ts`, the `httpProxy` setting and the usual
proxy variables). There is no `web.proxy`, and upstream's `curl` transport is removed.

Project scope (decision 17): a trusted project's settings can set only `search.order` and `fetch.jinaReader` in `web`,
and `fetch.jinaReader` only to `false` (a project can keep URLs from going to Jina, not start sending them).
Keys, `!command` values, base URLs, `customProviders` and `allow` are read from the global settings only: in a project
file they could run a shell, open private networks or send the user's queries to another server. A project file that
sets one of them is ignored for that key, with one notice. The merged `getSettings()` cannot tell the scopes apart, so
`builtin:web` reads the global and project files separately, as roost does (`extensions/roost/settings.ts`).

### 7. Private networks (decision 11)

Fetches, redirects included, refuse what upstream refuses: `localhost` and `*.localhost`, 0/8, loopback (127/8, ::1),
private ranges (10/8, 172.16/12, 192.168/16, fc00::/7), link-local (169.254/16, fe80::/10), CGNAT (100.64/10, where
Tailscale addresses are), multicast and reserved (224/4 and up), and IPv4-mapped forms of these. `web.allow` lists hosts
or CIDR ranges that may be reached anyway; the refusal names it.

Differences from upstream:

- 198.18.0.0/15 is allowed (decision 15). It is the benchmarking range, and a fake-IP proxy (Clash in TUN mode)
  answers every name with an address in it; refusing it would refuse every fetch on such a machine.
- An endpoint the user configured in the global settings (a SearXNG or custom provider base URL) is reached even on
  loopback or a private address, for that endpoint only (decision 16): by the search provider's own requests, never by
  `web_fetch`, `web_read`, `includeContent` page fetches or Jina Reader, and for its origin and path prefix. Redirects to it are not exempt, and a base URL
  from a project file is ignored anyway (6).
- The connection uses the address that was checked. Upstream resolves, checks, then lets `fetch` resolve again, which
  a short-TTL name can answer differently (DNS rebinding). Here `builtin:web` builds one `EnvHttpProxyAgent` with the
  options of xpi's global dispatcher (`core/http-dispatcher.ts`, so `httpProxy`, `HTTP(S)_PROXY` and `NO_PROXY` still
  apply) plus a `connect.lookup` that resolves once, checks the result and hands that address to the socket. It applies
  to direct connections (including `NO_PROXY` hosts), never to the proxy's own address; redirects take the same path.
- Under Bun (the standalone binaries) `undici` is Bun's stub: its `fetch` ignores the dispatcher, so the connect-time
  check above does not run and Bun's own `fetch` applies the proxy variables. The binaries keep the pre-request and
  per-redirect checks (including the configured-endpoint exemption, which is applied before the request), as upstream.
- Behind a proxy, as upstream does by default, the name is still resolved and checked locally before the request; the
  proxy then connects on its own, so the docs say the proxy is the final boundary there. On a fake-IP machine the
  local answer is in 198.18/15, which is allowed.

### 8. Subagents (decision 10)

The built-in `Explore` and `Plan` agents get `web_search`, `web_fetch` and `web_read` in their `tools` lists; `reviewer`
does not. `general-purpose` has no `tools` list, so it gets them as it gets every tool. A session with `-builtin:web`
has no such tools, and those agents run without them. Claude Code agent files that list `WebSearch` or `WebFetch` get
`web_search` and `web_fetch`: the subagent tool map (`subagent/resolve.ts`, `BUILTIN_TOOL_MAP`) gains the two names.

### 9. Testing (decision 13)

- Offline: upstream's `node:test` suites for the kept modules, renamed and moved under `packages/xpi-web/test/`, run in
  CI. Suites of removed modules are removed with them. New tests: the settings section, the private-network ranges
  (CGNAT, loopback refused, 198.18/15 allowed, configured endpoint exempt, redirect not, `web.allow`, the checked
  address is the one connected), project-scope keys ignored, the fallback order and the all-empty and all-failed
  results, the Jina Reader fallback and its setting, the tool names and effects, `-builtin:web`, `--offline`.
- Real model, by hand on Claude Haiku 5.5, never in CI: one session searches, fetches a page, reads a stored page in
  parts, runs a codemode script that fetches several pages, and is refused a loopback URL. Same sandboxing as the other
  real suites (temporary agent dir and HOME, auth copied in).

### 10. Delivery (decision 14)

| PR | Content |
|---|---|
| 1 | this spec |
| 2 | `packages/xpi-web` and `builtin:web`: `web_search`, `web_fetch` (pages, PDF, Jina Reader fallback), `web_read`, the providers of 5, settings, the network rules, offline tests; user docs (`docs/web.md`), `settings.md`, `porting.md` entry and guide (Linux first, then macOS; Windows: no `gh` or `git` means no GitHub URLs, temporary clone directory), `docs/xin-pi.md` (fork point, core changes if any), README |
| 3 | GitHub URLs in `web_fetch`, `web_check`, the subagent tool lists, the real-model test; docs for each |

Then release v1.20.0. Each PR: CI, then an independent Claude Opus review, recorded on the PR, before merge.

## Decisions (Grill 1, 2026-11-29)

1. `packages/xpi-web` plus `builtin:web` in xin-pi.
2. Hard fork of `pi-web-access`; port from it by hand.
3. Tools visible to the model and callable from codemode.
4. Core, GitHub and `source_check`; no curator, video, cookies or MCP server.
5. Providers: Exa and DuckDuckGo (no key), SearXNG, Brave, Tavily, Jina, OpenAI and Kimi logins, custom.
6. Retrieval only: no feature calls a model.
7. On by default; `-builtin:web` turns it off.
8. Settings in the `web` section of `settings.json`.
9. Tool names `web_search`, `web_fetch`, `web_read`, `web_check`.
10. `Explore` and `Plan` get the web tools; `reviewer` does not.
11. Private networks, loopback and Tailscale's range refused; `web.allow` for exceptions.
12. Configured providers first, then Exa, then DuckDuckGo.
13. Kept modules' offline tests in CI; a real Haiku end-to-end run by hand.
14. Spec PR, then two implementation PRs, then v1.20.0.

Grill 2 (2026-11-29, after the spec review):

15. 198.18.0.0/15 (fake-IP proxies) is allowed by default.
16. Endpoints configured in the global settings are exempt from the private-network rule for their search provider's own requests, by origin and path prefix; page fetches and redirects are not.
17. A project's settings can set only non-network items of `web` (`search.order`, `fetch.jinaReader`).
18. `web_fetch` falls back to Jina Reader when the local fetch fails; a setting turns it off.
