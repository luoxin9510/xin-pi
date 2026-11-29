# Web search and fetch

The built-in `web` extension gives every session four tools. They return the content itself, not a link list to chase:

| Tool | Does |
|---|---|
| `web_search` | One query or several (three run at a time). Result count, recency and domain filters. Titles, URLs and snippets; `includeContent: true` also fetches each result page. |
| `web_fetch` | One URL or several. A page becomes markdown, a PDF becomes text, a GitHub repository, file, issue or pull request is cloned or read with `gh` (see [GitHub URLs](#github-urls)). Long content is stored and the result shows the start with a `responseId`. |
| `web_read` | Reads stored content by `responseId`: `offset` and `limit` to page through it, or `findText` (with `findMode` `exact`, `case-insensitive` or `fuzzy`) to find passages. |
| `web_check` | Searches for a claim and returns the sources and the passages that share the most terms with it (see [Checking a claim](#checking-a-claim)). |

All four are read tools (they change nothing in your workspace), are visible to the model, and can be called from
codemode scripts, which get typed data (`structuredContent`). They work with no API key.

Not included: a results UI, browser cookies or logged-in fetches, video, an MCP server, and anything that calls a model
from inside the tools. The tools only retrieve; the session's model reads and judges.

## GitHub URLs

`web_fetch` reads a GitHub URL (`github.com` or `www.github.com`) itself instead of fetching the HTML page:

| URL | What the result is |
|---|---|
| `github.com/owner/repo`, `/tree/<ref>/<dir>`, `/blob/<ref>/<file>` | The repository is cloned (shallow, one branch) and shown from the clone: the structure and README, a directory listing, or the file (up to 100 000 characters). The result names the clone's path, so the `read` and `bash` tools can explore further. |
| A repository over 350 MB, or a commit URL (`/blob/<40-hex sha>/...`) | An API view: the tree and README, or the file. For a large repository the result says so; call `web_fetch` again with `forceClone: true` to clone it anyway (the model is told to ask you first). |
| `github.com/owner/repo/issues/N`, `/pull/N` (and `/files`, `/commits`, `/checks`, `/conversation`) | The issue or pull request as one document: state, author, labels, body, checks, review verdicts, files, commits, comments and review thread comments, read with `gh`. |

It needs `git` or `gh` on the `PATH`:

- `gh` (logged in with `gh auth login`) makes private repositories work, does the size check and the API views, and is
  required for issues and pull requests. Without `gh`, a repository is cloned with `git` over https from `github.com`, the
  size check and API views use the anonymous GitHub API (rate limited), and an issue or pull request URL is fetched as a
  page.
- With neither, every GitHub URL is fetched as an ordinary page, and the result ends with a note that says so.
- `gh` installed but not logged in (or failing for another reason) is not the end: a failed `gh repo clone` is retried
  with `git` when `git` is installed, and a failed `gh api` call is retried as an anonymous request to the GitHub API.
  Nothing is retried after a cancel or a timeout. Issues and pull requests have no such fallback: they need a working
  `gh`, otherwise the page is fetched.
- A clone that fails (private repository without a working `gh`, no such branch, timeout after 30 seconds) falls back to
  the API view, and then to the page.
- `web_search` with `includeContent` and `web_check` with `fetchContent` read GitHub repositories, directories and files
  through the API view only; they never clone. Only `web_fetch` clones.
- A README or file that is a symbolic link out of the clone is not read (only files inside the clone are shown; a link
  that stays inside the clone is followed). Clones are made with `gh repo clone --no-upstream`.
- `git` and `gh` children are registered with the same shutdown handling as `bash` children, and a session that ends while
  a clone runs stops it.

Clones live in `<agent dir>/web/github/runtime-*`, one directory per session, and are removed when the session shuts
down. A directory left behind by a process that died is removed the next time a session starts a clone. The commands
run without a shell, with owner, repository and ref checked first; the clone URL is always `https://github.com/...`
(`git`) or `gh repo clone`; the GitHub API is reached through `gh` or through the same network rules as every fetch. A
call that is cancelled kills the command and its helpers before it returns. `git` and `gh` run with your environment
(`gh` needs it for its login); prompts are turned off.

## Checking a claim

`web_check({ claim })` searches for the claim and then for each of `queries` (the same text once; up to eight searches in all), merges the results by URL (up to 20
sources), classifies each source (`official_docs`, `vendor_docs`, `repo_issue`, `blog`, `forum`, `news`, `unknown`) and
returns the search snippets as passages. With `fetchContent: true` it also fetches the top five pages and adds the three
sentences of each that share the most terms with the claim, with their position in the page. `numResults`,
`recencyFilter`, `domainFilter` and `provider` work as in `web_search`. It makes no model call and gives no verdict: a
snippet a provider wrote itself (OpenAI or Kimi search) is marked as a provider summary, not page text, and the session's
model reads the passages and decides. When every query fails the tool errors with each failure.

## Search providers and order

| Provider | Needs |
|---|---|
| Exa (hosted MCP endpoint) | nothing |
| DuckDuckGo | nothing (rate-limited) |
| SearXNG | `web.searxng.baseUrl` (self-hosted) |
| Brave, Tavily, Jina | an API key |
| OpenAI search | a login to `openai` or `openai-codex` (ChatGPT or Codex subscription), or `OPENAI_API_KEY` |
| Kimi search | a Kimi Code Plan login |
| custom | a provider in `web.customProviders` |

The chain tries the providers you configured first, in `web.search.order` if you set it, else SearXNG, OpenAI, Brave,
Tavily, Jina, Kimi, then your custom providers in the order you defined them; then Exa, then DuckDuckGo. A provider that
fails (rate limit, error) or returns nothing hands the query to the next, and the result names the provider that
answered. If every provider returns nothing, the result says so and names them; if every provider fails, the tool
errors with each provider's failure. The `provider` parameter asks one provider of this session instead of the chain.

OpenAI and Kimi use xpi's model registry for their credentials (your login, or the provider's key variable), not the
`web` settings. Note on OpenAI: a configured OpenAI login counts as configured, so every search uses that subscription
whatever the session's model is. To keep it for when you want it, put `exa` or `duckduckgo` first with
`"web": { "search": { "order": ["exa", "duckduckgo"] } }`, or ask for it with `provider: "openai"`.

## Settings

The `web` section of `settings.json` (see [Settings](settings.md#web-search-and-fetch)). Keys and headers are literals,
`$NAME` or `${NAME}` (an environment variable) or `!command` (its output), as everywhere in xpi. The environment
variables of pi-web-access (`PI_WEB_ACCESS_*`, `BRAVE_API_KEY` and so on) and its `web-search.json` are not read: write
a key from a variable as `"$BRAVE_API_KEY"`.

```json
{
  "web": {
    "brave": { "apiKey": "$BRAVE_API_KEY" },
    "tavily": { "apiKey": "!pass show tavily" },
    "searxng": { "baseUrl": "http://127.0.0.1:8888" },
    "search": { "order": ["searxng", "brave"] },
    "fetch": { "jinaReader": true },
    "allow": ["docs.internal.example", "10.20.0.0/16"],
    "customProviders": {
      "kagi-like": {
        "url": "https://search.example/api",
        "apiKey": "$KAGI_KEY",
        "apiKeyHeader": "Authorization",
        "apiKeyPrefix": "Bearer ",
        "query": { "q": "{query}", "limit": "{count}" },
        "results": "data",
        "fields": { "title": "title", "url": "url", "snippet": "snippet" }
      }
    }
  }
}
```

A key that cannot be resolved (variable not set, command failed) leaves its provider out and shows one notice at start.
A custom provider with an error is left out with a notice; the others still load.

### Project settings

A trusted project's `.pi/settings.json` may set only `web.search.order` and `web.fetch.jinaReader`, and
`jinaReader` only to `false`: a project can keep URLs from going to Jina Reader, not start sending them. Keys,
`!command` values, base URLs, `customProviders` and `allow` are read from your user settings only; in a project file
they could run a shell, open private networks or send your queries to another server. Anything else a project sets
under `web` is ignored, with one notice naming it.

## Private networks

`web_fetch`, and every redirect it follows, refuses: `localhost` and `*.localhost`, `0.0.0.0/8`, loopback (`127.0.0.0/8`,
`::1`), private ranges (`10/8`, `172.16/12`, `192.168/16`, `fc00::/7`), link-local (`169.254/16`, `fe80::/10`),
site-local (`fec0::/10`), carrier grade NAT (`100.64/10`, where Tailscale addresses are), multicast and reserved ranges
(`224/4` and up). IPv6 forms that carry an IPv4 address (mapped `::ffff:a.b.c.d`, translated `::ffff:0:a.b.c.d`,
compatible `::a.b.c.d`, NAT64 `64:ff9b::/96`, 6to4 `2002::/16`) are judged by the embedded IPv4 address, so a public one
stays reachable; the other NAT64 ranges (`64:ff9b:1::/48`) are refused whole. The refusal names the `web.allow` setting.

- `web.allow` lists hosts (`example.com`, `*.example.com`) or CIDR ranges (`10.0.0.0/8`, or one address) that may be
  reached anyway.
- `198.18.0.0/15` is allowed. It is the benchmarking range, and a fake-IP proxy (Clash in TUN mode) answers every name
  with an address in it; refusing it would refuse every fetch on such a machine.
- An endpoint you configured in your user settings (a SearXNG, custom provider or provider `baseUrl`) is reached even
  on loopback or a private address, but only by that search provider's own requests, and only for its origin and path
  prefix: with `web.searxng.baseUrl: "http://127.0.0.1:8888/searx"` the search reaches `/searx/...`, while `web_fetch`,
  `web_read` and `includeContent` page fetches of `http://127.0.0.1:8888/admin`, of `/searx` itself or of anything else on
  that host are refused (add the host to `web.allow` to read it as a page). A redirect to a configured endpoint is not
  exempt either.
- The connection uses the address that was checked: the name is resolved once, checked, and that address is handed to the
  socket, so a name that answers differently the second time (DNS rebinding) cannot reach a private address. This holds
  for direct connections, `NO_PROXY` hosts included, and for redirects, Jina Reader's included: every request, that
  of the reader too, is checked per hop, and a refusal at connect time is reported as the network rule, not as a
  failed fetch.
- Behind a proxy (the `httpProxy` setting or `HTTP_PROXY` / `HTTPS_PROXY`), the name is still resolved and checked
  locally before the request, but the proxy then connects on its own: the proxy is the final boundary there. On a
  fake-IP machine the local answer is in `198.18/15`, which is allowed.
- In the standalone binaries (built with Bun) the connect-time check does not run: Bun's built-in `undici` ignores the
  dispatcher. Every URL and every redirect is still resolved and checked before the request, as upstream pi-web-access
  does, but a name that answers differently at connect time is not caught. The npm package (Node) has the full check.

Requests use xpi's HTTP dispatcher settings (`httpProxy`, the proxy variables, `NO_PROXY`; in the binaries Bun's own
`fetch` applies the proxy variables, and `httpIdleTimeoutMs` does not apply). There is no `web.proxy` and
no per-call `proxy` parameter: a proxy the model could choose (for example one on `127.0.0.1`) would bypass these rules.

## Jina Reader fallback

`web_fetch` fetches and extracts locally first. When that fails (an error status, a page that needs JavaScript, an empty
extraction) the URL is sent to Jina Reader (`r.jina.ai`, no key needed), which renders it. Turn that off with
`"web": { "fetch": { "jinaReader": false } }`. Three cases never go to Jina: a URL the network rules refused, a `404` or
`410` answer (the page is gone; a renderer cannot bring it back), and content the tool will not read at all (an
unsupported type, a response that is too large). The page text then reaches a third party when it does go: if that is not
acceptable for your pages, turn the fallback off.

## Stored results

Search and fetch results are stored in the session (custom entries) with a cache of fetched pages under
`<agent dir>/web/` (time to live one hour, at most 128 entries and 128 MB; extracted PDF texts in `web/pdf/` live as
long). `/resume` finds them again while they are fresh. A `responseId` from a subagent's own call lives in that
subagent's session: `web_read` in the parent cannot open it and says so; ask the subagent to put what it found in its
answer. A stored GitHub result keeps the text it showed, but the clone it names is gone after the session ends.

## Subagents

The built-in `Explore` and `Plan` agents list `web_search`, `web_fetch` and `web_read` in their `tools`, so they can look
up documentation; `reviewer` does not, and `general-purpose` has every tool. An agent file written for Claude Code that
lists `WebSearch` or `WebFetch` gets `web_search` and `web_fetch` (the `subagent.toolMap` setting overrides this; see
[Subagents](subagent.md)). With `-builtin:web` in the `extensions` setting these tools do not exist and the agents run
without them. Because a child has its own extension instance, a handle from its search or fetch opens only in the child:
ask it to put what it found in its answer.

## Offline, turning it off, replacing it

- `--offline` and `XPI_OFFLINE=1`: the tools are not registered (they could only fail).
- `"extensions": ["-builtin:web"]` in `settings.json` turns the extension off. The command line cannot turn a built-in off
  (`-e -builtin:web` is an error); see [CLI](cli.md).
- The extension is replaceable: an installed extension that registers `web_search`, `web_fetch`, `web_read` or `web_check` takes its
  place instead of failing on a duplicate name.

## Origin

The code is a hard fork of [pi-web-access](https://github.com/nicobailon/pi-web-access) by nicobailon (MIT; its
`LICENSE` is kept in `packages/xpi-web/`) at commit `4427fb204`, trimmed to the parts above. Upstream is read and
ported from by hand, never merged; see [Keeping up with pi-web-access](https://github.com/luoxin9510/xin-pi/blob/main/docs/xin-pi.md#keeping-up-with-pi-web-access).
To take the feature to another harness, see [Porting the web tools](web-porting.md).
