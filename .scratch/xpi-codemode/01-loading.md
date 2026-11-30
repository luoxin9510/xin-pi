# Spec 01: loading, a frozen index of namespaces in the codemode description

Status: approved by the owner on 2026-11-29 (decisions 1 to 28 in `decisions.md`). Built on `decisions.md` (decisions 1 to 7, 20, 21, 24
to 28, and the two documentation gaps taken as defaults). Precondition: PR 0 (PR #174) is merged and the baselines are run
(`00-metrics.md`). Code read at `origin/main` `b3ecb1b18a71c86817c275c30aba775603ac1df4` (package version 1.20.1), and
re-checked for this revision at `97e806efc` (no change in the files this spec touches). `CA` below is
`packages/xpi-coding-agent`.
Update 2026-11-30: the `on` mode this spec handles is removed (decision 30); see `04-remove-on.md`.

## Problem

The codemode description is rebuilt before every request (`prepareCodemodeLoadout`, called from `_applyToolLoadout`),
and it lists full declarations for as many tools as fit a 3000-token budget, cheapest first. Three things follow:

- A small model does not know what exists. With the default `codemode.mode: "on"` the direct tools are declared
  natively and MCP namespaces appear only in the separate `mcp_servers` system prompt section. Anything beyond a few
  declarations is found by `searchTools()` guesses.
- The description can change in the middle of a session. When it does, `declareToolChanges` (agent-loop.ts) turns the
  difference into a `toolsAdded` redefinition. Only Claude models with `supportsMidConvoSystemMessages` and
  `supportsMidConvoToolChanges` (opus 4.8 and 5.x, sonnet and haiku 5.5, fable, mythos: `catalog/families/anthropic.ts`)
  send that as an appended message. A model without the flags (Haiku 4.5, and every provider whose catalog does not set
  `supportsMidConvoSystemMessages`; several do set it) has the transcript's system messages folded into the leading
  message (`collapseSystemMessages`), so any change rewrites the cached prefix. The `mcp_servers` section has the same problem when a server connects late.
- A wrong tool name or wrong arguments produce an error that does not say what is right: `tools.X does not exist ...
  Did you mean ...` names candidates without a signature, and `Validation failed for tool "X"` lists the schema errors
  and the received arguments only. In `only` mode the declarations are not in the request at all, so the model has
  nothing to compare with.
- A lookup of a namespace (`describeNamespace`) returns names only; the model needs a second round of
  `describeTool()` calls to see signatures.

## Goal

The codemode description holds full declarations for a short list of core tools and one line for every other
namespace. It is computed once at the start of a session and then never changes. Namespaces that appear later are
announced by a message appended to the end of the conversation. One lookup returns everything about a namespace. Both
kinds of error carry the correct signature. In the main session `codemode.mode` defaults to `"only"`.

Not in this spec: templates, `loadSkill` and the template counts in the lines (spec 02); usage-based ordering and usage-chosen core tools (memory step,
decisions "left for the memory step"); deleting `on` (decision 7: after the baseline); changing the tool-search
extension; MCP prompts.

## Design

### 1. Settings (decisions 2, 4, 7)

```json
{
  "codemode": {
    "mode": "only",
    "coreTools": ["read", "edit", "write", "bash"],
    "inlineBudget": 3000,
    "indexBudget": 1200,
    "describeBudget": 4000
  }
}
```

- `mode` (decision 7): default `"only"` (was `"on"`). `on` stays valid. Applies while the `codemode` tool is active;
  with codemode off (`--tools` or `defaultTools` without it, `-p --tools read,bash`) nothing changes and the tools are
  declared directly.
- `coreTools` (decision 2): array of tool names, default `["read","edit","write","bash"]`. Names that are not
  registered are skipped (so `bash` on a host without it, or `powershell` listed on Linux, is harmless). Order is the
  order of display. Patterns are not accepted (an exact name keeps the frozen text predictable).
- `inlineBudget` (existing, default 3000 estimated tokens, characters / 4): now covers only the core declarations. If
  they do not fit, the existing cheapest-first selection (`selectCatalog`) applies to them as before. With the default
  list the four declarations are well under it.
- `indexBudget` (new, default 1200 estimated tokens, about 40 lines of 110 characters): the budget of the one-line
  entries (section 4). `0` shows no lines, only the count of namespaces that can be looked up. The lead-in and the
  omission line are not counted.
- `describeBudget` (new, decision 29, default 4000 estimated tokens): how many tokens of signatures one namespace may
  spend in a `describeNamespace()` result (5.1).
- Schema next to `CodemodeSettingsSchema` in `CA/src/core/settings-schema.ts`, defaults in `settings-defaults.ts`,
  regenerated `CA/schemas/settings.schema.json`. `readMode()` in `extensions/codemode/index.ts` currently returns `on`
  for anything but `"only"`; it now reads `pi.getSettings().codemode?.mode === "on" ? "on" : "only"`, and
  `SETTINGS_DEFAULTS.codemode.mode` becomes `"only"`. All three settings are read when the description is committed
  (section 2); a change applies to the next new session. A session that already has its description keeps it (2.3).

### 2. Freezing the description (decisions 3, 26, 27)

#### 2.1 What changes the text today

`prepareCodemodeLoadout` runs on every `_applyToolLoadout` (`setActiveTools`, tool registry refresh, restore from the
transcript, `tool_search` loads). Its inputs, and what each does to the text:

| Input | Effect today |
|---|---|
| Tools registered late (extension, MCP server connecting) | in `only`, a listed non-deferred tool appears or vanishes; deferred (MCP default) tools never appear |
| `loadout.declared` (active set) | in `on`, the per-tool "Codemode: ..." note of each active tool; in `only`, `callable` includes active direct tools, so activating or deactivating one changes the listing |
| `codemode.mode`, `inlineBudget` | whole listing |
| Add-ons' `describe(sessionId)` | replaced sentence (`cancelledOnEnd`) and appended lines; the subagent add-on's answer depends on background settings |
| Namespace metadata (`description`, `instructions`) | an MCP server's description and instructions after it connects |
| Tool descriptions and prompt guidelines | any change by an extension |
| `models` flag | constant per session |

#### 2.2 The rule

Once committed (2.3), the extension returns the same text from every later `prepareLoadout` call. Inputs that would have
changed it are dropped for the text, and handled as follows:

| Input | After the commit |
|---|---|
| New or removed namespace or tool | announced (section 3); the text is not changed |
| Mode, `coreTools`, budgets, add-on answers | read once, at the commit; a change applies to the next new session |
| Active set | ignored for the text. In `only`, `hiddenDeclarations` stays dynamic (it is not part of the cached prefix: a hidden tool is simply not sent), so a direct tool that is activated later is hidden and announced instead of being declared |
| Namespace metadata, tool descriptions | the frozen lines keep the old words; `describeNamespace()` and `describeTool()` read live data |
| `on` mode per-tool notes | frozen with the rest: `descriptions` returned by `prepareLoadout` is the frozen map, not recomputed; only for the declared tools a script can call, the tools the loadout annotates (a model-only tool, or one that stopped being callable, keeps the core's description). When a declared tool stops being script-callable mid-session in `on`, its frozen note is dropped and its description changes; that happens only together with a loadout change that already changes that tool |

#### 2.3 When the text is committed (review 1, blocker 2)

The first `prepareLoadout` of a session is too early: it runs while the `AgentSession` is built, before `session_start`,
before extensions register their late tools, and before the first prompt waits for MCP servers with `direct` tools
(`waitForDirectServers`, a `before_agent_start` handler of the mcp extension; codemode is registered before mcp in
`extensions/index.ts`, so a codemode handler of the same event would run first). Freezing there would freeze a text
that lacks tools the first request has.

- `ToolLoadout` (`core/extensions/types.ts`) gains `beforeRequest: boolean`. `_preparePromptAndToolLoadout` in
  `_prepareRun` sets it: it applies the loadout after `session_start`, after every `before_agent_start` handler, and just
  before the run's first request. Every other caller (constructor, `setActiveTools`, registry refresh, `tool_search`)
  passes `false`.
- Before the first call with `beforeRequest: true` the extension returns a provisional text, computed as today and not
  stored. At that call it computes the text, stores it as the frozen state and returns it; from then on it returns the
  frozen state. A session that never sends a prompt never commits.
- Late MCP servers after the commit are announced (section 3); servers with `direct` tools are registered by then because
  the first prompt waited for them.

#### 2.4 Reuse: the transcript is the frozen state (review 1, blocker 1; decision 27)

Deciding "recompute or reuse" from `SessionStartEvent.reason` is wrong: a CLI resume (`xpi -c`, `--session`, a subagent
started with `--session-id`) has reason `startup`. The rule is about the branch, not the reason: if the branch already
has a codemode declaration, it is reused.

The review suggested taking the frozen text from the transcript, as `_restoreToolsFromTranscript` restores the tool
set, and dropping the `codemode-frozen` entry, the key hash and the reason check. Evaluated against the code: it works,
for these reasons.

- The text is already stored. Before every request `declareToolChanges` (`xpi-agent-core/src/agent-loop.ts`) turns the
  difference between the executable tools and the transcript's declarations into `toolsAdded` on a system message, with
  the description that `prepareLoadout` produced. `getCurrentTools(branch system messages)` returns the last declaration of
  `codemode` (and, in `on`, of every tool whose note was replaced). That is exactly the prefix the provider has cached.
- A fork keeps it: `getBranch()` returns the system messages of the path, and `_restoreToolsFromTranscript` already
  reads them for the same purpose. Compaction does not drop them: the restore reads all system messages of the branch,
  including those before a compaction (comment in `_restoreToolsFromTranscript`).
- If the extension returns the recorded text, `declareToolChanges` finds no difference and writes nothing; resume, fork and
  `/reload` need no redefinition.

The cost is one core addition: the extension cannot reach the branch when `prepareLoadout` runs in the constructor
(`_restoreToolsFromTranscript` is called there, before extensions are bound). `ToolLoadout` therefore gains
`recorded: ReadonlyMap<string, string>`, the descriptions of the declared tools from `getCurrentTools` of the branch's system
messages (empty for a new session). Both additions are small and in `CA`, none in `xpi-agent-core`.

The rule, in the extension:

- `recorded` has a `codemode` text in the new format: that text, and for `on` the recorded descriptions of the other
  tools, are the frozen state (`descriptions` returns them). Nothing is recomputed or written. The new format is
  recognised by the line `Other namespaces. One line each:` (section 4.1), which every new text has.
- Otherwise (a new session, or a session from before this change): compute at the commit (2.3). For an old session this
  is one redefinition, once, as any description change is today.
- The mode of a recorded text is recognised the same way: `only` texts start the core block with the line `Core tools
  (full declarations):` (printed even when none of `coreTools` is registered, followed by `(none)`). `hiddenDeclarations`
  uses the mode of the text, not the live setting, so a changed `codemode.mode` does not hide declarations from a text
  that lists them.
- There is no settings-changed notice: with no key there is nothing to compare. The docs say that settings apply to new
  sessions.

What the transcript cannot give: the names a text omitted (4.3) and the namespaces that were in it. Section 3.2 says how
the announcement baseline is rebuilt from the text's lines.

#### 2.5 Edge cases

- A namespace in the frozen text that disappears later (an MCP server disabled with `/mcp`, a tool unregistered) stays
  in the text. A call to it fails with the existing not-found error; section 3 announces the removal so the model
  learns it.
- A server still connecting at the commit has no tools yet. Its line comes from its configuration (name,
  `description`) and says `(connecting)` instead of counts (decision 20); section 3 announces it when it connects, with
  the counts. A server that is configured but never connects never gets counts. The first prompt does not wait for it
  (unchanged; only servers with `direct` tools are waited for).
- `-p` (print mode): one prompt, so nothing is announced after the commit unless a server connects during the run; the
  same code path serves it.
- `getSessionId` is recorded at `session_start` today; the frozen state is keyed by it so that two sessions in one
  process (roost hosts, SDK users) do not share text.
- A subagent child is its own session with its own `startup`: its text is committed at its first request. The child's
  tools are what its flags give it (`XPI_SUBAGENT_CHILD_CODEMODE` and `--tools`), so its text lists only those. A child
  started with `--session-id` on an existing session reuses that session's text (2.4).

### 3. Announcing later changes (decision 3)

#### 3.1 Mechanism: a custom message, appended

Not the `mcp_servers` mechanism and not `toolsAdded`. Both of those are system messages in the transcript. On a model
without `supportsMidConvoSystemMessages` the transcript's system messages are folded into the leading system message
(`collapseSystemMessages`), which changes the cached prefix; the `mcp_servers` section already behaves this way when a
server connects. A custom message (`pi.sendMessage`) becomes a user-role message at the tail of the conversation on
every provider: the prefix is untouched. It is also stored in the session, so resume replays it and the model still
sees it.

```ts
pi.sendMessage(
  { customType: "codemode-namespaces", content: text, display: true, details: { added, removed } },
  { deliverAs: "steer" },
);
```

`steer` while the agent is running (delivered after the current tool batch, before the next request); when idle the
message is stored and goes with the next request (docs/extensions.md: an idle session stores the message without
starting a turn). `display: true` with a message renderer (`registerMessageRenderer("codemode-namespaces", ...)`)
that shows one collapsed line, `codemode: 2 new namespaces`, expandable.

#### 3.2 Detecting a change

`prepareLoadout` is called whenever the registry changes, so it is the detection point. It compares the namespaces
and tools it sees now with the names in the frozen text plus the names already announced (`announced`, rebuilt on a
restart from the `details` of the branch's `codemode-namespaces` messages). The names in the text are kept in memory
after a commit; after a reuse (2.4) they are read back from the text: the `- <name>:` lines of the other-namespaces
block and the `### \`name\`` headings of the core block. Omitted lines (4.3) are not in the text. The text says how many
(`N more`), so after a reuse the first `N` registered names that are neither in the text nor announced, in the 4.3
order, are taken as the omitted ones and not announced. If a namespace was added while the session was closed and sorts
among them, the guess can be wrong by one line, once; it only happens when the index overflowed. The difference is queued and sent from a microtask
(sending from inside `prepareLoadout` would re-enter session code). A debounce of 250 ms merges the servers that
connect together into one message. Detection has three outcomes:

- a name not in the text and not announced: added;
- a name in the text with `(connecting)` that now has tools: added (with counts);
- a name in the text or announced that is no longer registered: removed.

#### 3.3 Text

```
New in codemode since the session started:
- mcp__tickets: Issue tracker for the ENG project (14 tools)
- mcp__docs: Search the team docs (6 tools)
No longer available: mcp__calendar.
Look one up with `await describeNamespace("mcp__tickets")`.
```

Lines use the same format as section 4 (`- name: sentence (counts)`), no budget (a message of this kind is short; capped
at 20 lines, then `and N more; await listNamespaces() lists them`).

Two refinements after the first real run and the review:

- The counts are final. A server registers its tools one by one and each registration refreshes the registry, so the
  first detection saw one tool. Detection also reports a changed count of a name that was added in this process
  (`NamespaceChange.updated`); a line still waiting to go out takes it, one that went out does not. The timer restarts on
  every change (250 ms, at most 2 s after the first).
- A server that was `(connecting)` in the text and ends without tools (its connection failed or timed out, it needs a
  sign-in, it was disabled) never registers anything, so no registry refresh reports it. The MCP extension's pending
  list (`mcp:pending-namespaces`) is the signal: a name that left it and has no tools one second later is announced as
  `Not available (the connection failed or needs a sign-in): <name>.` (`NamespaceChange.unavailable`). A name that
  left the list while the host says it is connected (`mcp:connected-namespaces`) is a server that connected with no
  tools: `Connected, no tools: <name>.` (`NamespaceChange.empty`). The check looks only at the session the tool
  definition serves now, and `session_shutdown` cancels it with its waiting timer, so nothing calls the announcer
  after it is disposed. The connect
  timeout of the MCP client turns a stuck connection into this case.

#### 3.4 After compaction and in subagents

At `session_compact`, if `announced` is not empty, one message with the whole announced list (same text, title
`Namespaces added since the session started:`) is sent, so the information survives the summary. A subagent's
transcript is its own; it announces its own late namespaces the same way.

### 4. The description (decisions 1, 2, 4)

#### 4.1 Layout

The intro and the globals list stay (the globals list gains `listNamespaces()`; section 5 changes `describeNamespace`).
`Nested tools:` is replaced by two blocks.

```
Core tools (full declarations):

### `read`
Read the contents of a file. ...
codemode tool declaration:
...
### `edit` ...
### `write` ...
### `bash` ...

Other namespaces. One line each: name, what it is for, how many tools. `await describeNamespace("<name>")` returns
every signature, return shape and instruction of a namespace in one result; call a tool as `tools.<name>(args)`.
- grep: Search file contents with ripgrep (1 tool)
- find: Find files by glob pattern (1 tool)
- mcp__tickets: Issue tracker for the ENG project (14 tools)
- mcp__docs: Search the team docs (6 tools)
- mcp__metrics: (connecting)
- ... 12 more namespaces not listed here. `await listNamespaces()` lists all of them; `searchTools(query)` finds a tool by topic.
```

The two lead-in lines, `Core tools (full declarations):` (`only` only; `(none)` follows when no core tool is registered)
and `Other namespaces. One line each:`, are fixed texts: section 2.4 uses them to recognise a recorded text and its mode.
The core block keeps the current per-tool section (`renderToolSection`, with prompt guidelines). Core tools are
exactly the names in `coreTools` that are callable and listed. In `on` mode the core block is empty (declared tools
are described natively and carry their own "Codemode:" note, as today) and the other-namespaces block lists the
callable tools that are not declared.

#### 4.2 Entries

- **A namespace** (a `ToolNamespace` of any registered tool, in practice an MCP server): `- <name>: <sentence>
  (<n> tools)`. `n` counts the listed tools of the namespace (`isListed`), `1 tool` when one. Spec 02 adds
  `, <m> templates` when `m > 0`.
- **A tool with no namespace that is not in `coreTools`** (`grep`, `find`, `ls`, `web_search`, `web_fetch`, `Agent`,
  task tools, extension tools): its own entry, `- <name>: <sentence> (1 tool)`. `describeNamespace("grep")` accepts a
  bare tool name and answers as for a one-tool namespace (section 5).
- **`<sentence>`**: the namespace's `description` if set, else the first sentence of its instructions
  (`mcpServerSummary`), else (decision 29's follow-up) its first three tool names without the `<namespace>__` prefix,
  `a, b, c, …`, because one tool's description does not say what the namespace is for. A tool with no namespace is
  described by its own first sentence. First sentence: up to the first `. ` or line break, collapsed whitespace, cut at
  100 characters with `…`.
- A namespace that is configured but not connected: `- <name>: <sentence from config> (connecting)` or, without
  a description, `- <name>: (connecting)`.
- Names are printed as the script identifier (`toCodemodeIdentifier`), which is also what `describeNamespace` and
  `tools.<name>` accept.

#### 4.3 Budget and omission order (decision 4)

Cost of a line is `ceil(chars / 4)`, the same estimate as `CHARS_PER_TOKEN`. The lines are ordered, then lines are kept
from the front while they fit `indexBudget`; the first line that does not fit and everything after it are left out.
The order is fixed, with no usage data:

1. namespaces whose configuration or definition carries a `description` (MCP servers with a description first),
2. other namespaces,
3. single tools with no namespace.

Inside a group, by name in code-unit order (not `localeCompare`: the order must not depend on ICU or the locale, and not on
registration order). The
omission line is `- ... <N> more namespaces not listed here. ...` (as in 4.1; `N` counts namespaces and single tools
together). With `indexBudget: 0` only that line is shown. Nothing is dropped from the core block by this budget.

#### 4.4 `mcp_servers` section (merge)

Today `renderServersSection` lists every enabled server whose tools are `codemode` or `deferred`, in the system prompt,
and pi diffs it into the conversation whenever it changes. Both kinds are callable from a script in `only` (and in `on`:
`listed` there is every callable tool that is not `direct`), so both are in the codemode index. Listing them in the
section too would be a duplicate that changes mid-session (review 1). Decision: while the `codemode` tool is active, the
section is empty for every server; MCP namespaces appear in the codemode index, frozen. With codemode off the section is
as today.

- `renderServersSection` gets a parameter `reachedByCodemode: boolean`; `before_agent_start` of the mcp extension passes
  it. The value is read once, at the first run of the session, and kept: `pi.getActiveTools().includes("codemode")` can
  flip mid-session (`/tools`, `setActiveTools`), and a section that appears or vanishes later would rewrite the prefix on
  folded models. When codemode was off at the first run, the section stays as today for the session.
- The `tool_search` intro text of the section (how to load deferred tools) is no longer shown with codemode active; the
  index lines and `describeNamespace` replace it. `tool_search` itself is unchanged.
- The change of the section during a session, for a session without codemode, still rewrites the prefix on folded models;
  that is an existing behaviour and out of scope (Open points).

### 5. Lookups (decisions 5, 6)

#### 5.1 `describeNamespace` (decision 21)

Current shape, `{ name, description?, instructions?, tools: string[] }` or `undefined`, gives names only. The new
default is text, because the result is read by a model (JSON-escaped TypeScript with `\n` is hard for small models),
so the old object is kept behind an option rather than extended:

```ts
describeNamespace(name: string | string[], opts?: { json?: false }): Promise<string>
describeNamespace(name: string | string[], opts: { json: true }): Promise<NamespaceInfo | NamespaceInfo[] | undefined>
```

- A direct change of the default return (a string), not a compatible extension. Internal consumers: none (`execute.ts`
  only). The docs and `describeNamespace` tests are updated; scripts that read `.tools` use `{ json: true }`, which
  returns the old shape plus `declarations: string` and (spec 02) `templates`. Tests and docs that read the object and
  must change: `test/suite/agent-session-mcp.test.ts` (lines 591 to 593, 600, 871: they compare `describeNamespace` results
  with `JSON.stringify` and read `.name`; they pass `{ json: true }` or assert on the text) and `docs/extensions.md:3012`
  (says scripts read `instructions` with `describeNamespace(name)`); `docs/codemode.md:43` documents the shape.
- An array queries several at once; the result concatenates the sections in the order asked, separated by `---`.
- A name is resolved as today (`isNamespaceName`: name, alias, same identifier), then as a bare tool name (a one-tool
  namespace). Unknown: the string `No namespace or tool "x". Namespaces: a, b, c ... (await listNamespaces() lists
  all).` listing at most 20 names, closest first (the matching helper of the prelude guard, shared).
- Text for one namespace, everything in one result while the signatures fit `codemode.describeBudget` (decision 29):

```
Namespace mcp__tickets (14 tools): Issue tracker for the ENG project

Instructions:
<namespace.instructions, as given by the server>

Tools (call as tools.<name>(args)):
<for each tool, renderToolSample(declaration with guidelines): its description, then the ts declaration with the input type and the return shape>
```

  Over the budget the `Tools` part is one line per tool, `- <name>(<top-level parameter names>): <first sentence>`
  (optional parameters end in `?`, nested types are not expanded, more than six names end in `…`, e.g.
  `inventory_request_restock(warehouse, sku, quantity): Order more of one item`; `renderToolListLine`), so a tool with
  simple parameters needs no second lookup. A closing line says that for an object parameter or the exact types the
  script uses `await describeTool(["<name>", ...])`; the instructions stay. Each name of
  an array is judged by itself; `{ json: true }` is not limited. `describeTool` takes a name or an array of names (one
  text, `---` between, `No tool "x".` for an unknown one).

  The instructions come before the tools (they say how to use them). `renderToolSample` is what `describeTool` returns
  now, so the signatures and return shapes (`renderToolOutputType`) are the same text. The result is not cut by the
  description budget; a very large namespace is bounded by the script's `max_output_tokens` as any output. Tools are in
  registration order.
- Only tools the script may find are included (`isListed`).

#### 5.2 `listNamespaces()` (new)

`await listNamespaces()` returns text, one line per namespace or single tool in the section 4 format, **all of them**,
including the omitted ones, in the section 4.3 order. `{ json: true }` returns `{ name, summary, tools, templates }[]`.
It exists because the description may omit lines and the model needs a way to see the rest without guessing queries.
Registered as a host global next to `searchTools` in `createDiscoveryGlobals`. `listNamespaces` is added to
`DISCOVERY_GLOBALS` (`tool.ts:462`, with `loadSkill` and `templateSource` in spec 02), otherwise a script that uses only
it does not wait for the MCP servers it lists (`getScriptReach` would return the words of the code, not `"all"`).

#### 5.3 Error for a wrong tool name

The guard in `xpi-codemode/src/runtime/prelude-source.ts` (`guard`) builds the message. `toolsJson` entries gain a
`signature` (from `renderToolSignature`, which `declarations.ts` already exports); the guard takes a `describe(name)`
callback.

```
tools.mcp__tickets__creat_issue does not exist. Did you mean tools.mcp__tickets__create_issue?
Signature: tools.mcp__tickets__create_issue({ project: string, title: string, body?: string }): { id: string, url: string }
Look up the whole namespace with: await describeNamespace("mcp__tickets")
```

- Candidates: the comparable-name substring match as before, else the names within two edits of it, nearest first (at
  most 5 named in the first line). The same rule orders the names of `describeNamespace`'s unknown-name text. The `Signature:` line is added for
  the first candidate only, to keep the text short. With no candidate: `tools.X does not exist. Namespaces: ...
  (await listNamespaces() lists all).` (names of namespaces, not tools, at most 20).
- The namespace in the `describeNamespace` hint is the candidate's namespace; with none, the hint is
  `await describeTool("<name>")`.
- The old trailing `Check for a member with "X" in tools.` and `ALL_TOOLS lists every tool; searchTools(query) finds
  tools by topic.` lines are dropped (the new lines replace them). Tool names that are unlisted (`listed: false`) are
  never offered as candidates (unchanged; they are not in `names`).
- `toolsJson` already carries each tool's full sample as `description`; the extra `signature` is the same declaration
  without its prose, a small addition.

#### 5.4 Error for wrong arguments (decision 24)

Argument errors come from `validateToolArguments` (`xpi-ai/src/utils/validation.ts`): `Validation failed for tool
"X":\n  - path: message\n\nReceived arguments:\n{...}` and `Invalid arguments for tool "X": ...`. A nested call of a
script runs through `ctx.executeTool`, which ends in `runToolCall` and so in `prepareToolCall` (`xpi-agent-core`,
`agent-loop.ts`): checked, the same preparation, validation and hooks as a model-issued call. The outcome comes back to
`execute.ts` with `isError: true`.

The signature is added there, and only there: in `execute.ts` (the nested-call wrapper around `ctx.executeTool`, where
`outcome.isError` is turned into the script's error), when the outcome is an error that was not blocked by a hook and the
text starts with one of the two prefixes above, the wrapper appends a blank line and `Signature: tools.<id>(<params>):
<return>` from `renderToolSignature(toCodemodeDeclaration(tool))`. Nothing changes in `xpi-agent-core` or `validation.ts`
(no `describeArgumentError` hook: decision 24). A tool failing for another reason is unchanged. The text:

```
Validation failed for tool "mcp__tickets__create_issue":
  - title: must have required property 'title'

Received arguments:
{
  "project": "ENG"
}

Signature: tools.mcp__tickets__create_issue({ project: string, title: string, body?: string }): { id: string, url: string }
```

A direct call of a tool whose declaration the request leaves out (the model calls `read` natively in `only`) keeps the
bare validation text, as does a direct call of a deferred tool: the existing note `(Call read from codemode next time: ...)`
applies where it does today. The `Tool X not found` text is not changed (`builtin:wait` matches it).

### 6. Defaulting to `only` (decision 7)

What is affected, and what the PR does about each:

- **Sub-agents.** Children get `XPI_SUBAGENT_CHILD_CODEMODE=only` (`resolve.ts`) and the subagent extension then
  registers `createCodemodeExtension({ mode: "only" })` itself; with `childCodemode: "only"` (default) nothing changes.
  Only children that have MCP servers are affected by the new default; others behave the same either way. With
  `childCodemode: "inherit"` or an agent definition with `codemode: false` the child gets no env var and loads the
  built-in codemode extension, which would now read the `only` default: the child would be codemode-only although the
  setting is documented as direct tools. The PR passes `XPI_SUBAGENT_CHILD_CODEMODE=on` for those children (not `off`:
  `off` would read as "no codemode"), and `readMode` gives that env value priority over the `settings.codemode.mode` of
  the child's own project settings, including an explicit `mode: "only"` there: the parent chose "direct tools" for this
  child, and the env var is the parent's choice. Whether `readMode` can honour the env var without touching the main
  session's setting is a code change in `extensions/codemode/index.ts` and a test (a child process with the variable
  set, one without).
- **System prompt.** `system-prompt.ts` chooses the file-reading hint for skills: `read` or `bash` if declared, else
  `indirect` if either is merely selected. In `only` neither is declared, so every default session now takes the
  `indirect` branch and the text says only `Load a skill's file when the task matches its description.` The PR
  changes the `indirect` text to name the route: `Load a skill's file when the task matches its description: in a
  codemode script, \`await tools.read({ path })\`.` (spec 02 replaces this with `loadSkill`). Tool snippets
  (`promptSnippet`) and rules for hidden tools are already dropped by `hiddenTools`.
- **Direct tools hidden.** `grep`, `find`, `ls`, `web_search`, `web_fetch`, task tools, `Agent` and others that are
  `direct` are no longer declared; they become index lines (4.2). The model needs one lookup before the first use of
  them. `coreTools` is the lever: a user who calls `web_fetch` all day adds it. This is the cost the baseline numbers
  (`lookupOnlyTurns`) show.
- **`-p` and rpc modes.** No special case: `only` applies when `codemode` is an active tool. `-p` runs with the default
  tools, so it is `only` too.
- **Tools that are never hidden.** `model-only` tools (not callable from scripts) stay declared, as today.
- **Docs and tests that assume `on`.** `docs/codemode.md` ("With `on` (default)..."), `docs/settings.md` (the
  `codemode.mode` and `inlineBudget` rows), `docs/cli.md#enable-codemode`, the settings schema description and
  `SETTINGS_DEFAULTS`; `docs/subagent.md` and `docs/subagent-porting.md` (the `childCodemode` text). Tests:
  `test/suite/agent-session-codemode.test.ts` ("presents callable tools per codemode.mode", the `inlineBudget: 0`
  case; both set the mode explicitly in places and assume `on` as the default in others), `test/tool-search.test.ts`
  (the `createCodemodeDescription` cases), `test/config-schemas.test.ts`, and every suite test that asserts the declared
  tool names of a default session. The implementer finds them by running the suite files singly after the change.
  `examples/sdk/14-codemode-mcp.ts` sets `mode: "on"` explicitly and is unaffected.

### 7. Documentation gaps (the two defaults)

- `docs/porting.md`: the `waits` entry has no `wait` unit in the opening list ("There are nine") or in the dependency
  graph. Add `wait[unit: wait]` and `wait --> codemode` to the mermaid graph, `wait -. options .- o8[wait, at, check, /continue]`
  (a line like the other options), and `[wait](#waits)` to the unit list; count becomes ten.
- `docs/settings.md` line ~182: the built-in extension list lacks `builtin:wait`; add it.

## Tests

Unit (vitest, one file at a time, never `npm test` from a test):

- Description: core block lists exactly `coreTools` that are callable, in order; unknown names skipped; entry format
  for a namespace, for a single tool, for `(connecting)`; sentence extraction (first sentence, 100-character cut);
  omission order with a budget that fits k lines (groups 1, 2, 3 then name), omission line count, `indexBudget: 0`;
  `on` mode has no core block and keeps the per-tool notes.
- Freeze: a second `prepareLoadout` after a tool registers returns the identical string; a changed `mode` or
  `coreTools` after the commit does not change it; **no freeze before the first request**: calls with `beforeRequest:
  false` (constructor, registry refresh) return a provisional text that follows a late extension tool, and the commit
  happens at the first call with `beforeRequest: true`, after `session_start` and after the mcp extension's
  `before_agent_start` wait (a server with `direct` tools registered during the wait is in the text); a session that
  sends no prompt never commits; **CLI resume** (`startup` reason with a branch that has a declaration, as `xpi -c`,
  `--session` and `--session-id` start it) reuses the recorded text and writes no `toolsAdded`; fork and `/reload` the
  same; a recorded text without the `Other namespaces. One line each:` line (old format) is recomputed once; the mode of
  a recorded text decides `hiddenDeclarations` when the live setting differs; `--no-session` (no branch, so a normal
  commit); two sessions in one process do not share state.
- Announcements: a namespace registered after the freeze produces one `codemode-namespaces` message (steer while
  running, stored when idle); two servers connecting within 250 ms are one message; removal text; a `(connecting)`
  line announced with counts when connected; nothing announced for a name already in the text; `announced` rebuilt
  from the branch after resume (no second message for the same namespace); the consolidated message after
  `session_compact`; the transcript's system messages are byte-identical before and after an announcement (no
  `toolsAdded`, no section diff), checked for a model with and without `supportsMidConvoSystemMessages` using the faux
  provider's recorded request prefix.
- `mcp_servers`: with codemode active only `tool_search` servers are listed; with it off the section is unchanged.
- Lookups: `describeNamespace` string layout (instructions first, every signature, return shapes), several names,
  alias, bare tool name, unknown name text, `{ json: true }` old shape plus `declarations`; `listNamespaces` includes
  omitted entries.
- Errors: wrong tool name text with a signature (close match, no match, unlisted tool not offered); a validation error
  in a nested call gets `Signature:`, a blocked call and a tool's own failure do not; a direct call keeps the bare text;
  `Tool X not found` unchanged (a test that `builtin:wait`'s matcher still matches).
- Discovery: a script that only calls `listNamespaces()` waits for the MCP servers (`DISCOVERY_GLOBALS`).
- Existing tests that change with `describeNamespace` returning text: `test/suite/agent-session-mcp.test.ts` (591 to 593, 600,
  871) and the `describeNamespace` rows of `test/tool-search.test.ts` (273).
- Defaults: `SETTINGS_DEFAULTS.codemode.mode` is `only`; `coreTools` schema; a `childCodemode: "inherit"` child still has
  direct tools (env value `on` beats an explicit `mode: "only"` in the child's settings).

Real model (by hand, the built bundle, an isolated agent directory, a tiny stub MCP server with about 40 tools, as
spec 01 of checks did):

1. Haiku 4.5 (`anthropic/claude-haiku-4-5`, a model that folds system messages; Haiku 5.5 has native changes: `00-metrics.md`),
   `only`, 40-tool server connecting late: ask for a task that needs one of its tools. Expect: index line seen, `describeNamespace` called once, the tool called with correct
   arguments; the provider request log shows the same leading system text and tool list before and after the server
   connected, and the announcement as a trailing user message.
2. A deliberately wrong tool name and a missing argument in a prompt: the next script uses the signature from the error.
3. Resume the session from 1 within the cache TTL, once with `xpi -c` and once with `--session <file>`: first request after resume has a cache read of the previous prefix
   (`cacheHitRate` on that request above 0.5).
4. `/reload` and a fork in the middle of a session: the description text is unchanged.

## Measurement

Precondition: PR #174 (PR 0) is merged and the baselines are run on the commit before this PR (`00-metrics.md`: `on`,
`only` and no codemode, `--suite tools`, three runs). Tools: `eval:delegation` (requests, lookupOnlyTurns, lookupMixedTurns,
toolErrors, cacheHitRate), `--suite tools` with the fake 40-tool MCP server, `--compare`. Two models, as in
`00-metrics.md`: Haiku 5.5 (`anthropic/claude-haiku-5-5`, native mid-conversation changes) and Haiku 4.5
(`anthropic/claude-haiku-4-5`, folds system messages). After: `only` with the new description, and `on`.

| Metric | Reads as |
|---|---|
| `lookupOnlyTurns` | the cost of the index: turns that only look things up. Expect up on first use of a non-core tool, down overall against today's `only` because lookups are one result, not two |
| `lookupMixedTurns` | lookups mixed with real work; should not rise |
| `requests` | total requests per task; the number the owner cares about for small models |
| `toolErrors` | wrong names and wrong arguments; should fall because errors carry signatures (nested calls only for arguments) |
| `cacheHitRate` | must not fall when namespaces appear late (the commit and appended announcement); on the late-server case it should be higher than the baseline `only` on Haiku 4.5, and unchanged on 5.5 |

The change helps when `requests` and `toolErrors` fall on the tools suite at equal or better task success and
`cacheHitRate` holds; it hurts if `lookupOnlyTurns` grows without `requests` falling on tasks that use only core tools
(then `coreTools` or the default needs a second look). The PR description carries the `--compare` table against the
baseline for all three modes.

## Docs

- `docs/codemode.md`: the description paragraph ("The `codemode` description lists tools..."), the `mode` paragraph
  (default `only`), `describeNamespace` (string result, several names, `{ json: true }`), `listNamespaces`, the two
  error texts, a short "The description is frozen" section with the announcement message.
- `docs/settings.md`: `codemode.mode` default, `codemode.coreTools`, `codemode.indexBudget`, `codemode.inlineBudget`
  text; add `builtin:wait` to the built-in list.
- `docs/cli.md` (Enable codemode), `docs/mcp.md` (the `mcp_servers` section is empty for codemode servers; where the
  servers appear now; late connection announcement), `docs/subagent.md` and `docs/subagent-porting.md` (`childCodemode`,
  `XPI_SUBAGENT_CHILD_CODEMODE=off`), `docs/session-format.md` (`codemode-namespaces` message; the frozen
  text is the transcript's own declaration), `docs/message-types.md` if it lists custom types, `docs/extensions.md`
  (`describeNamespace` at line 3012; the new `beforeRequest` and `recorded` fields of `ToolLoadout`).
- `docs/porting.md`: the codemode entry (the `signature` field in `xpi-codemode`'s `toolsJson`, `ToolLoadout.beforeRequest` and
  `recorded`, `pi.sendMessage` with `deliverAs`, `registerMessageRenderer`; "Host must have" in the Pick table), plus the `wait` unit fix of
  section 7.
- `docs/xin-pi.md` (the codemode and default-mode text), the root `README.md` and `packages/xpi-coding-agent/README.md`
  feature lists where they say codemode lists tools, `schemas/settings.schema.json`. No changelog: xin-pi keeps none
(`AGENTS.md`).

## Open points

1. **Omitted lines after a resume (2.4, 3.2).** The transcript has the text, not the names the text left out. After a
   resume of a session whose index overflowed, which namespaces were omitted is a guess (the first `N` by the 4.3 order). The
   exact alternative is to keep a small custom entry with the names, which the review dropped. The guess costs at most one
   redundant or missing announcement line, only in the overflow case.
2. **Two small core additions in `CA`** (`ToolLoadout.beforeRequest` and `recorded`, 2.3 and 2.4). `ToolLoadout` is part
   of the extension API in `core/extensions/types.ts`; the owner may want these kept off the public type (for example a
   second argument to `prepareLoadout`).
3. **`readMode` and the child env value `on` (section 6)** was not run against code: the PR's test settles whether the
   built-in extension in a child honours it without touching the main session's setting.
4. **The `mcp_servers` section of sessions without codemode** still changes mid-session and rewrites the prefix on
   folded models (an existing behaviour). Out of scope here; it could use the same custom-message mechanism.
5. **Default `indexBudget` 1200 and the `coreTools` order are guesses**; the baseline numbers should set them.

6. **Found while implementing (decisions unchanged).**
   - 4.4 and the Tests section disagree: 4.4 says the `mcp_servers` section is empty for every server while codemode is
     active, the Tests list says `tool_search` servers stay listed. The code follows 4.4 (decision 3 and the review).
   - (Changed after the first real run) The sentence of a namespace without a `description` is the first sentence of its
     instructions, then its first tool names (see 4.2); a tool's own description was a poor, misleading summary of a server.
   - (Fixed after review 2) Candidate matching also takes names within two edits, so `creat_issue` finds
     `create_issue` and the example in 5.3 is right.
   - `xpi-codemode` cannot import `declarations.ts` in its runtime (the `./portable` entry budget), so the host puts the
     rendered signature and the namespace on each tool (`CodemodeDeclaredTool.signature`, `.namespace`).
   - The unknown-name text of `describeNamespace` uses the same rule (substring, then two edits), as a host copy of the
     prelude's function, not a shared helper.
   - A namespaced core tool (a user puts an MCP tool in `coreTools`) is named by its tool id in the text and by its namespace in
     the registry, so it can be announced once although it is in the text. Not handled.
   - `describeNamespace(name, ...)` of a bare tool prints `Namespace <tool> (1 tool)` like a one-tool namespace.

## Changes since draft 1

Review 1 (`review-1.md`) applied in full; the owner's answers recorded in `decisions.md` (Grill 2).

- Status, precondition (PR #174 merged, baselines run), models: two Haiku models, 5.5 and 4.5 (`00-metrics.md`). The text of
  draft 1 called Haiku "a model without native mid-conversation changes"; Haiku 5.5, the repository's default, has them.
- Problem: wording on providers (several set the flag).
- Section 2 rewritten: commit right before the first request (2.3, review blocker 2) with `ToolLoadout.beforeRequest`;
  reuse decided from the branch, not `session_start.reason` (2.4, blocker 1); the frozen text read from the transcript, so
  the `codemode-frozen` entry, the key hash, the reason table and the settings-changed notice are gone (decision 27;
  the review's "Evaluate" item: adopted, with `recorded` and the omitted-names guess as the cost).
- 4.1: fixed lead-in lines as format markers. 4.4: the `mcp_servers` section is empty for every server while codemode is
  active (deferred servers are in the index too), the switch is read once. Decision 20: `(connecting)` then an appended count.
- 5.1: `describeNamespace` text default is decided (21); the tests and docs that break are listed; `listNamespaces` joins
  `DISCOVERY_GLOBALS`. 5.4: the signature is added to nested-call errors in `execute.ts` only; the `describeArgumentError`
  hook is deleted (24).
- 6: only children with MCP servers are affected; the env value is `on`; it beats an explicit `mode: "only"`.
- Tests: no freeze before the first request, CLI resume, `--no-session`, recorded old format. Docs: no changelog.
- Open points: kept only what is still open; old points 1 to 5 are decided (owner or review).

Checks the review listed as not done, answered from the code: (a) compaction: `_restoreToolsFromTranscript` reads every
system message of the branch, including those before a compaction, so the declaration survives; (b) fork: `createBranchedSession`
copies the path's entries (only labels are filtered), so system messages and custom entries both travel; (c) nested calls:
`ctx.executeTool` ends in `runToolCall` and `prepareToolCall`, so validation and the `tool_call` hooks apply (5.4).
