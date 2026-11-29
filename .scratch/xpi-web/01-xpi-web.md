# Spec 01: xpi-web, web search and page fetch

Status: approved by the owner on 2026-11-29 (Grill 1, fourteen decisions, all as recommended; recorded below with
their numbers).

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
  `-builtin:web` in `extensions` (settings) or on the command line turns it off.
- Replaceable (`replaceable: true`, as `mcp` and `codemode`): an installed extension that registers one of its tool
  names, for example upstream `pi-web-access`, takes its place instead of failing on a duplicate name.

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
| `web_check` | `source_check` | searches for a claim and returns the sources for and against (PR 3) |

All four are visible to the model and callable from codemode scripts, with `outputSchema` and `structuredContent` so
scripts get typed data. Their effect (`ToolEffect`) is `read`. Parameters that only drove removed features
(`workflow`, `model`, `prompt`, `mode: answer|extract`, `fields`, `answerModel`, auth-fetch, `frames`, `timestamp`) are
removed, not kept as no-ops.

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

Order: the providers the user configured first, in `web.search.order` if set, else the upstream default order among
them; then Exa, then DuckDuckGo. A provider that fails (rate limit, error, empty result) hands the query to the next;
the result names the provider that answered.

### 6. Settings (decision 8)

One `web` section in `settings.json`, global and project, in the settings schema (`settings-schema.ts`,
`schemas/settings.schema.json`, `settings.md`): provider keys and base URLs, `search.order`, proxy, `allow` (5),
store limits. Keys are read with xpi's resolver for config values: a literal, an environment variable name, or a
`!command`. A project settings file cannot set a literal key (only a variable name or a command), so a cloned
repository cannot plant a key. Upstream's `web-search.json` and its environment variables `PI_WEB_ACCESS_*` are not
read.

### 7. Private networks (decision 11)

Fetches, redirects included, refuse loopback (127.0.0.0/8, ::1), private ranges (10/8, 172.16/12, 192.168/16, fc00::/7),
link-local (169.254/16, fe80::/10) and CGNAT (100.64.0.0/10, which is where Tailscale addresses are), checked after DNS
resolution. `web.allow` lists hosts or CIDR ranges that may be reached anyway. The refusal says which setting allows
it. Upstream's default allows loopback; xin-pi does not.

### 8. Subagents (decision 10)

The built-in `Explore` and `Plan` agents get `web_search`, `web_fetch` and `web_read` in their `tools` lists; `reviewer`
does not. A session started with `-builtin:web` has no such tools, and those agents run without them.

### 9. Testing (decision 13)

- Offline: upstream's `node:test` suites for the kept modules, renamed and moved under `packages/xpi-web/test/`, run in
  CI. Suites of removed modules are removed with them. New tests: the settings section, the private-network ranges
  (CGNAT, loopback refused, `web.allow`), the fallback order, the tool names and effects, `-builtin:web`.
- Real model, by hand on Claude Haiku 5.5, never in CI: one session searches, fetches a page, reads a stored page in
  parts, runs a codemode script that fetches several pages, and is refused a loopback URL. Same sandboxing as the other
  real suites (temporary agent dir and HOME, auth copied in).

### 10. Delivery (decision 14)

| PR | Content |
|---|---|
| 1 | this spec |
| 2 | `packages/xpi-web` and `builtin:web`: `web_search`, `web_fetch` (pages and PDF), `web_read`, the providers of 5, settings, the network rules, offline tests; user docs (`docs/web.md`), `settings.md`, `porting.md` entry and guide, `docs/xin-pi.md` (fork point, core changes if any), README |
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
