# Spec 04: remove the `on` mode of codemode

Status: approved by the owner on 2026-11-30 (decision 30); details below are the author's, flagged for review. Built on
`decisions.md` (decision 7, closed by decision 30) and on the baseline (`baseline/README.md`). Code read at `origin/main`
`dca43c0c2` (after the loading PR, #178). `CA` below is `packages/xpi-coding-agent`.

## Problem

`codemode.mode` has two values. `only` (the default of the main session and of subagents): the tools are reached only
through scripts, and the description declares the core tools and lists the rest. `on`: tools are declared to the model
and a script can also call them. The baseline measured `on` against `only` on a real model: with both ways of calling a
tool the model wrote no script in the file tasks and used more requests and more tokens than with `only`. `on` has no
advantage, and it costs code: a note appended to the description of every declared callable tool, a frozen copy of those
notes, a second branch in the description builder, a mode read back from the committed text, and a mode in the
subagent, MCP and settings paths.

Example of what the mode costs today. A session with `codemode.mode: "on"` and `read` declared: the `read` declaration
is `Read a file. Codemode: tools.read(args) resolves to { ... }`, the codemode description has no core block, and
`describeNamespace` has to know which of the two the session is in (`getCommittedMode`) to know whether `read` is
repeated in the index.

## Goal

Two states only: codemode on (what `only` was), or codemode off (tools declared directly, no `codemode` tool). Nothing
is in between, and nothing turns codemode on again once it was turned off.

## Design

### 1. The `codemode.mode` setting

The key is removed: from `SETTINGS_DEFAULTS.codemode`, from the settings schema (`core/settings-schema.ts`, so from
`schemas/settings.schema.json`), from `docs/settings.md`. The type `CodemodeMode`, the option `mode` of
`createCodemodeExtension`, and `getMode`/`getCommittedMode` of `CodemodeToolOptions` go too.

Old settings. Checked in code: settings files are not validated when they are loaded (`core/settings-manager.ts`: "Settings files are not validated; a malformed value replaces instead of
throwing here"), and the codemode extension reads only the keys it knows (`coreTools`, `inlineBudget`, `indexBudget`,
`describeBudget`). So `"codemode": { "mode": "only" }` or `"mode": "on"` stays in the file, is never read and cannot stop
the start. No migration and no warning (the repository keeps no compatibility, `AGENTS.md`); a test checks that a session
with a leftover `mode: "on"` starts as a normal codemode session. The documentation says that `on` was removed and that
direct calls mean turning codemode off: `defaultTools: ["-codemode"]`, or `--tools -codemode` for one run.

### 2. Codemode off, with MCP servers of `codemode` exposure

Today the MCP extension activates `codemode` when a server has `codemode` exposure and codemode is not active
(`ensureDiscoveryActive`; `autoEnableCodemode`, default true, turns it off). With `on` gone, the session it would
produce is the mode this spec removes, and a user who turned codemode off gets a session that hides the direct tools
again: not acceptable.

First choice, taken: codemode is never activated again. The tools of `codemode`-exposure servers are reached like the
ones of `deferred` servers, through `tool_search`. This is feasible, checked against the code:

- Tools of MCP servers with `codemode` exposure are already registered with the tool exposure `deferred`
  (`extensions/mcp/tools.ts`, `toToolExposure`), which `tool_search` can load (`isSearchable` in
  `extensions/tool-search/tool.ts`). Nothing about the tools changes.
- `tool_search` is a built-in extension, registered inactive (`defaultActive: false`). In a session without a `--tools`
  allowlist it is always registered, whether codemode is on or off, so the MCP extension can activate it
  (`setActiveTools`). The existing `deferred` path does exactly that.
- With an explicit `--tools` list, `tool_search` is registered only when the list names it (`_isAllowedTool`); `codemode`
  is registered only when it names it either. So the case "codemode off and `tool_search` missing" is only the one of an
  explicit list that names neither. It was the same before (codemode was not registered either, nothing could activate
  it), and the existing warning stays: "MCP tools are only reachable from the codemode or tool_search tool, but neither is
  active".
- Subagent children. A child without a `tools` list has `tool_search` registered and activates it for its servers. A
  child with a `tools` list gets the tools of the servers it names by name in `--tools` (`serverTools`), so they are
  declared directly and need neither. A child with `codemode: false` and no `tools` list but MCP servers used to get
  codemode back in `on` mode from its MCP extension; it now has `tool_search` instead.

Changes: `ensureDiscoveryActive` activates `tool_search` when a server has `deferred` tools, or `codemode` tools while
`codemode` is not active; it never activates `codemode`. The setting `autoEnableCodemode` is removed (`mcp.json` keys are
read one by one, so a leftover key is ignored and is no error; the existing test for the key's validation is changed to
check that). The `mcp_servers` section of the system prompt, which exists only while codemode is not active, names every
server as a `tool_search` server (it could say `codemode` for servers of that exposure, which no longer helps the model
without codemode); its closing line says "find their tools with tool_search" instead of `searchTools()`.

Not changed: with codemode active, `tool_search` is not activated for `codemode`-exposure servers (codemode lists them in
its description); `deferred` servers still activate it, as before.

### 3. Subagents

Values and their meaning after the change:

- `subagent.childCodemode: "only" | "inherit"` keeps its two values and now just reads on/off: `"only"` (default) codemode
  on in children, `"inherit"` codemode off (direct tools). The name `inherit` was never "the parent's mode"; renaming the
  values would break existing settings files (the config check throws on another value) for no gain, so they stay and the
  description in the schema and the docs say what they mean.
- The agent field `codemode: false` is unchanged: that agent has codemode off.
- `XPI_SUBAGENT_CHILD_CODEMODE` is removed. It existed to pick the mode in the child (`only`, or `on` to beat the
  child's own settings), and for the `only` value the subagent extension registered its own `createCodemodeExtension({
  mode: "only" })` in the child. Without a mode there is nothing to pick: the child's tool selection decides. A
  codemode child gets `+codemode` (or `codemode` first in a `--tools` list); every other child gets
  `--exclude-tools codemode`, with or without MCP servers (before, with servers it only got `-codemode` so that the MCP
  extension could turn it on again; that case is gone). `teamCodemode` in `resolve.ts` becomes the plain `codemode`.

### 4. Frozen text and resume

Removed: the frozen copy of the notes of declared tools (`FrozenSession.notes`), the `mode` of the committed text, the
per-mode `listedTools`, `describeScriptCall` with the output-type helpers only it used (`describeOutput`,
`describeFields`, `describeUnionFields`, `followRef`), and the mode check in `describeNamespace`'s index (`core` is always
the configured core tools).

Kept: `alwaysIndexed`. A committed description with nothing to list still carries both lead-in markers, with `(none)`
as the content of the core block and the index, or a resume would take it for an old text.

Resume of a session recorded under `on` (the cached prefix has the notes on the tool descriptions and a description
without a core block). A text counts as the current format only when it has both markers: `isIndexedDescription` now
requires the core marker as well as the index marker, and an `on` text has the index marker only. Such a text is treated
like any text in an old format: the description is computed again at the first request and appended, and the notes on
the declared tools are gone, so the next request has a changed tool list. The cache of such a session is invalid once, on
the first request after the resume. The documentation says so. There is no special parsing of the `on` text.

### 5. Measurement and documentation

The delegation eval (`test/delegation/run.ts`) already has the two states: codemode on (default) and `--no-codemode`.
`docs/subagent.md`, "Measuring codemode", goes from three baselines to two. The key `autoEnableCodemode` in
the eval's `--mcp-config` is removed (the eval passes `--tools +codemode` or `-codemode` itself). Result files and the
specs under `.scratch/xpi-codemode/` are history and stay as they are; only `01-loading.md` gets a line after its Status
pointing here.

Documents changed: `README.md`, `docs/xin-pi.md`, and in `packages/xpi-coding-agent`: `README.md`, `docs/codemode.md`,
`docs/settings.md`, `docs/cli.md`, `docs/mcp.md`, `docs/extensions.md`, `docs/subagent.md`, `docs/subagent-porting.md`,
`docs/porting.md`, `examples/sdk/14-codemode-mcp.ts`.

## Tests

Removed (they test `on`): the notes on declared tools and their output-type summaries (two tests in
`test/suite/agent-session-codemode.test.ts`), the env variable test, the on-mode notes tests and the mode of a recorded
text (`test/codemode-loading.test.ts`), the `on` case of `createCodemodeDescription` (`test/tool-search.test.ts`), the
`autoEnableCodemode` test and the "directly exposed MCP tools resolve to" test (`test/suite/agent-session-mcp.test.ts`).

Changed or added:

- `test/codemode-loading.test.ts`: a text recorded under `on` (index marker, no core marker) is not current; it is
  recomputed once, declarations are hidden again, and the recomputed text is then kept; the markers stay on a committed
  text with nothing to list.
- `test/suite/agent-session-codemode.test.ts`: reuse of a recorded text across resume and fork (the loop over two modes
  is one case now), and a leftover `codemode.mode` in the settings is ignored.
- `test/suite/agent-session-mcp.test.ts`: with codemode off, `codemode`-exposure servers activate `tool_search` and
  codemode stays off, a tool loads and runs through it; the `mcp_servers` section calls them `tool_search` servers;
  a warning when neither tool exists; another extension's `codemode` tool is counted only when it declares `reachesTools`.
  The test setup starts codemode active, as the default tool selection does.
- `test/mcp-extension.test.ts`: a leftover `autoEnableCodemode` in `mcp.json` is no error and has no effect; the section
  text.

## Review follow-up (PR 182)

- Resume of a session recorded in a pre-current format (the `on` mode or older) while the current tool selection
  (`defaultTools`, `--tools`, `--exclude-tools`, agent definition) leaves `codemode` out: `codemode` is dropped from the
  restored tool set (`_restoreToolsFromTranscript`), so the direct tools are declared. An older version could have
  switched codemode on by itself (`autoEnableCodemode`), which would hide the direct tools of a user who turned codemode
  off. When the selection includes `codemode`, the old-format recompute above applies unchanged; sessions already in
  the current format are restored as recorded.
- Open: a fork child always gets `--tools +codemode` (`extensions/subagent/fork.ts`), even if the main session has
  codemode off. Pre-existing, not changed here; to decide later.

## Open points (for the owner)

1. `childCodemode: "inherit"` stays as a name for "codemode off". The alternative is a boolean (`childCodemode: false`),
   which breaks settings files that name the string values.
2. A session recorded under `on` loses its cache once on resume; no attempt is made to keep the old text, because it would
   need the notes code this change removes.
3. Not checked on a real model: how well a small model finds MCP tools through `tool_search` compared with codemode's
   index. The eval (`--no-codemode --mcp-exposure codemode`) can measure it; no real-model run was made for this change.
