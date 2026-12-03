# Porting xpi features

This page is a menu for taking xpi's features into another agent harness, read like a kernel configuration: pick the
components you want, follow each one's dependencies, and port only that set. Two levels, as in a kernel:

- A **unit** is what you copy. Its files import each other, so a unit comes whole: you cannot copy half of it and build.
  There are twelve: [codemode](#codemode), [subagents](#subagents) (which needs codemode), [relay](#relay) (the `xpi-relay` package),
  [graph](#graph) (the `xpi-graph` package; it needs codemode), [wait](#waits) (it needs codemode), [loops](#loops) (nothing required),
  [roost](#roost) (the `xpi-roost` package), the [roost adapter](#roost-adapter) (which needs roost),
  [checks](#checks), [protect](#protect), [memory](#memory) (it needs protect) and [web](#web) (the `xpi-web` package).
- An **option** is a feature inside a unit. It comes with the unit's files; you turn it off by a setting, or by removing
  the line that wires it in (named in each option), not by leaving files out.

Every entry has the same parts: what it gives the user, what it depends on, what to copy, what to rewrite, how to
verify it, the platform notes, and the detailed guide. The file lists come from the import graph of each unit's entry
file.

Two kinds of host are meant:

- **A pi-based agent** (a fork, a rebranded build, an app on pi's SDK): it has pi's extension API, rpc mode and TUI. The
  extension units (codemode, subagents, relay, the roost adapter) port as directories plus the core changes and renames
  their entries list; they also import the host's own `core/`, `modes/` and `config.ts` files, which a pi-based agent
  has.
- **Any other harness**: the roost core (daemon, PTY host, command line) imports nothing of xpi and talks to sessions
  over unix sockets and environment variables, so it ports to any agent that runs in a terminal. The extension
  components need the host capabilities their entries list.

Linux is the reference platform. Platform instructions are written for Linux; macOS differences follow them. Windows is
not supported by the components that need a PTY, unix sockets or a service manager.

Agent teams (a lead session and its named teammates, with messages and a shared task list inside one session) are an
option of the subagents unit: [subagents: agent teams](#subagents-agent-teams).

## Dependency overview

```mermaid
graph TD
  codemode[unit: codemode]
  subagents[unit: subagents]
  relay[unit: relay]
  graph[unit: graph]
  roost[unit: roost]
  adapter[unit: roost adapter]
  checks[unit: checks]
  protect[unit: protect]
  web[unit: web]
  wait[unit: wait]
  loop[unit: loops]
  subagents --> codemode
  relay -. hand tools, soft .-> codemode
  graph --> codemode
  wait --> codemode
  adapter --> roost
  xsession[unit: xsession]
  xsession --> adapter
  xsession --> subagents
  codemode -. options .- o9[templates]
  subagents -. options .- o1[Agent tool, names and SendMessage, background, panel and screens, workflows, fork]
  roost -. options .- o2[schedules, login service, hub]
  checks -. options .- o5[commands, timeouts, error cap, subagents]
  protect -. options .- o6[pattern lists, /protect]
  web -. options .- o7[search providers, Jina Reader fallback, allow list, custom providers]
  wait -. options .- o8[wait, at, check, /continue]
  loop -. options .- o12[fixed interval, list, stop, caps, restore, /session lines, start gate]
  adapter -. options .- o3[--bg, /bg, /agents, hub wiring, scheduleLaunch]
  xsession -. options .- o10[settings, /inbox, notifyCommand]
  claudeskills[core change: Claude skills]
  claudeskills -. options .- o11[user skills, plugin skills, exclude, substitution, prompt paragraph]
```

| Pick | Port these units | Host must have | Turn off what you do not want |
|---|---|---|---|
| [codemode](#codemode) | codemode | tool registration, worker threads (Node or Bun), WebAssembly; for the frozen description, `ToolLoadout.beforeRequest` and `recorded`, `pi.sendMessage` with `deliverAs` and `registerMessageRenderer` (without them the description is rebuilt as the registry changes); for templates (see the Templates option of [codemode](#codemode)), the file system, `pi.registerCommand` and a skills list with file paths | `codemode.coreTools`, `codemode.indexBudget`, `codemode.describeBudget`; templates (see the Templates option of [codemode](#codemode)) by removing the lines in `extensions/codemode/index.ts` that create the template session and register `/codemode-template` |
| [Agent tool](#subagents-agent-tool) | codemode, subagents | rpc mode with xpi's flags, child processes, session files, the core changes listed under [subagents](#subagents) | the other subagent options, by settings or wiring lines |
| [names and SendMessage](#subagents-names-and-sendmessage), [background](#subagents-background), [panel and screens](#subagents-panel-and-screens), [workflows](#workflows) | codemode, subagents | as the Agent tool, plus what each option lists | the options you do not want |
| [relay](#relay) | relay, codemode | virtual models (`core/virtual-models.ts`), the `agent_before_settle` boundary with compaction drafts, `context_with_system`, and four core changes for codemode-only tools (unlisted tools, a nested `terminate`, repair of a direct call, the hand-off signal) | `-builtin:relay`; with codemode off its tools fall back to direct tools |
| [graph](#graph) | graph, codemode | virtual models (`core/virtual-models.ts`), tools that only a codemode script reaches (`exposure: "deferred"`, unlisted) with a nested `terminate`, the `agent_before_settle` boundary with `custom` and `custom_message` drafts, `before_agent_start` with a message, `context_with_system`, `session_compact`, `model_select` with its source, tool effects and `{ block, reason }` on `tool_call`, `ui.select` | `-builtin:graph`; it does nothing until `/graph start` |
| [roost core](#roost-core) | roost | node-pty, unix sockets, detached child processes, a CLI that starts a session from argv with a session file | [schedules](#schedules) (no `scheduleLaunch`), [login service](#login-service) (remove its `cmdDaemon` branch); the hub is a separate entry point, unused unless wired |
| [waits](#waits) | wait, codemode | the two core hooks of the entry (`ctx.runTool`, `continue_request`) and `blocked` on a tool call's outcome; a nested `terminate`; the `agent_before_settle` boundary with `custom` drafts; `input`, `session_start`, `agent_settled`, `pi.sendMessage` with `triggerTurn`, `pi.registerCommand` | `-builtin:wait` |
| [loops](#loops) | loop | `pi.sendMessage` and `pi.sendUserMessage` that return a `Promise<SendResult>` (core change, see the entry), `pi.registerCommand`, `pi.getCommands()`, `pi.appendEntry`, `agent_before_settle` with `custom` drafts, `agent_settled`, `ui_prompt_start`/`end`, `ctx.ui.onTerminalInput`, `ctx.ui.getEditorText()`, `ctx.model`, `ctx.runTool()` (the wait unit's core change, for `--until`/`--while`), `registerTool` with `renderShell: "self"`, `ctx.isIdle()`, `ctx.isBashRunning()`, `ctx.sessionManager.getEntries()`, `ctx.ui.setStatus`, `registerMessageRenderer`; optionally `pi.registerSessionInfo` for the `/session` lines | `-builtin:loop`, `loop.enabled: false` |
| [checks](#checks) | checks | tool effects on `tool_call`, the `turn_end` boundary with `custom_message` drafts and its `terminated` field (core change, see the entry), `registerMessageRenderer`, `ctx.signal`, `ui.setStatus` | nothing to turn off but the `checks.commands` setting |
| [protect](#protect) | protect | tool effects, `toolName` and `input` on `tool_call` with `{ block, reason }` (for the bash check, the `command` input of the bash tool), `pi.getSettings()`, `pi.registerCommand`, `ctx.ui.notify`; a settings layer merge that concatenates the `protect` lists (core change, see the entry); `minimatch` and `brace-expansion` for the bash check | the two `protect` lists emptied, `protect.bash: false` or the `shell.ts` and `bash-check.ts` files and the `bash` branch left out for file tools only, or the wiring line left out |
| [memory](#memory) | memory, protect | `pi.registerTool` with `exposure`, `effect`, `namespace` and `outputSchema`, `ctx.complete` (`core/side-call.ts`: a side model call with its own session id and `cacheRetention: "none"`; without it the duplicate check is word overlap only, and in a session that took in outside content a `told` save is refused), `pi.getGlobalSettings()`, `pi.registerFlag`, `before_agent_start` with a `message` and `systemPromptOptions.contextFiles`, `session_start`, `session_compact` and `session_before_compact` (with `preparation` mutable), `input` with `pasted`, `tool_call`, `pi.sendMessage` with `deliverAs`, `pi.appendEntry`, `registerMessageRenderer`, `ctx.sessionManager.getBranch()`, `ctx.ui.confirm`/`select`/`editor`, `git` on the `PATH`; the [pasted spans](#pasted-spans) core change for evidence outside the typed text; a host with a frozen-appended-message mechanism like codemode's | `memory.enabled: false`, `-builtin:memory`, `--no-memory`; the evidence rule degrades to "pasted counts as typed" without pasted spans |
| [Claude skills](#claude-skills) | core change (skills loader, system-prompt builder, command lists) | a file system, a skills loader with file paths, a system-prompt builder, `/skill:` expansion, a user-settings reader that tells the user's file from the project's | `claudeSkills` (both sources default off); the paragraph and the substitution by leaving out the lines that call `claudeToolNamesParagraph()` and `substituteClaudeSkillBody()` |
| [pasted spans](#pasted-spans) | core change (editor, session, runner) | `xpi-tui`'s editor or an editor of your own that can record ranges, the `input` event, a first message built from stdin and files | nothing to turn off: spans are absent when nothing was pasted |
| [web](#web) | web (`xpi-web`) | tool registration with `effect`, `outputSchema` and `structuredContent`, `pi.appendEntry` with `session_start` and `session_tree`, a settings reader that gives the user's and the project's files apart, undici as the HTTP client, optionally a model registry for OpenAI and Kimi search, and for GitHub URLs `git` and `gh` on the `PATH` | `-builtin:web`; Jina Reader by `web.fetch.jinaReader`; each provider by leaving its key out; GitHub URLs by not having `git` and `gh` (the page is fetched) |
| [xsession](#xsession) | xsession, roost, roost adapter, subagents (for `SendMessage`) | unix sockets, a custom message added at the end of the conversation as a steer, as a new turn and for the next turn, `tool_result`, `input` and request-time (`context`, `context_with_system`) hooks that can rewrite text, a way for the worker's reply queue to tell the extension that the owner replied | `-builtin:xsession`, `--no-xsession`, `xsession.enabled: false`; leave `notifyCommand` unset |
| [roost session side](#roost-session-side), [hub](#roost-hub) | roost, roost adapter | extension events, flags and commands; a TUI library like `xpi-tui` for the hub | `/agents` and the hub, by removing their registrations |

A pick never needs a unit outside its row: the import graphs of `extensions/relay/index.ts` (with the `xpi-relay` package),
`extensions/graph/index.ts` (with the `xpi-graph` package, `utils/literal.ts`, `projectDirs` of `extensions/subagent/discovery.ts`, `extensions/checks/runner.ts` and `extensions/protect/match.ts`),
`extensions/codemode/index.ts`, `extensions/subagent/index.ts`, `extensions/roost/index.ts`, `extensions/checks/index.ts`, `extensions/protect/index.ts`, `extensions/memory/index.ts` (plus `extensions/protect/dirs.ts` for the store's directories), `extensions/web/index.ts` (with the `xpi-web` package) and xpi-roost's three
process entries reach only the files listed in their units (plus the host's own `core/`, `modes/`, `utils/`,
`cli/args.ts` and `config.ts`, and, for subagents, the MCP built-in's `config.ts` named in its entry).

Paths below are relative to the repository root; `coding-agent/` stands for `packages/xpi-coding-agent/`.

## codemode

- **Gives**: the `codemode` tool: the model writes a JavaScript script that calls the other tools; only the script's
  output enters the context. See [Codemode](codemode.md).
- **Depends on**: tool registration with a tool namespace (`ToolDefinition`, `ToolLoadout`), Node or Bun worker threads,
  the QuickJS WebAssembly file. Upstream pi has codemode; xpi adds the script controller (`scripts.ts`) and add-ons
  (`addons.ts`), which the subagents unit imports.
- **Copy (one unit)**: `packages/xpi-codemode/` (no pi dependency); `coding-agent/src/extensions/codemode/`
  (`index.ts`, `tool.ts`, `execute.ts`, `execute.lazy.ts`, `worker.ts`, `scripts.ts`, `addons.ts`, `renderer.ts`, plus the template files named under Templates below);
  `coding-agent/src/extensions/tool-search/tool.ts` (its BM25 ranker, imported by `execute.ts`), plus `announce.ts` in the same directory. Core:
  `ExtensionToolContext.detachNestedCalls()` / `releaseNestedCalls()` (`src/core/nested-tool-calls.ts`,
  `src/core/agent-session.ts`, `src/core/extensions/types.ts`, `runner.ts`); optional to the host (the call is
  `ctx.detachNestedCalls?.()`), but without it a script moved to the background loses its nested-call ids at
  `agent_end`.
- **Frozen description** (spec 01 of `.scratch/xpi-codemode`): the description declares `codemode.coreTools` and gives
  every other namespace one line, computed once at the session's first request and reused from the transcript on resume.
  The host provides: `ToolLoadout.beforeRequest` (true only when the loadout is applied right before a run's first
  request: `_preparePromptAndToolLoadout` in `_prepareRun`, `src/core/agent-session.ts`) and `ToolLoadout.recorded`
  (the descriptions `getCurrentTools` finds in the branch's system messages) in `src/core/extensions/types.ts`;
  `pi.sendMessage(..., { deliverAs: "steer" })` and `registerMessageRenderer` for the `codemode-namespaces` message
  (`announce.ts`); the `mcp:pending-namespaces` event-bus channel the MCP extension publishes (servers shown as
  `(connecting)`, `src/extensions/mcp/index.ts`; optional) and its companion `mcp:connected-namespaces` (names that
  connected, so "connected, no tools" is told apart from a failure); and the `signature` and `namespace` fields of
  `xpi-codemode`'s `toolsJson` (`packages/xpi-codemode/src/runtime/prelude-source.ts`, `execution.ts`, `protocol.ts`),
  which put the signature in the error for a wrong tool name. A host without `beforeRequest`/`recorded` keeps the
  description following its registry, as before. Codemode has no `on` mode (removed, decision 30 of `.scratch/xpi-codemode`): it is on or off, and a session recorded under `on` recomputes its description once on resume.
- **Usage by model** (optional to the host, spec 03 section 7): `usageByModel` on `AgentToolResult` /
  `AfterToolCallResult` (`packages/xpi-agent-core/src/types.ts`), `ToolResultMessage` and the `ModelUsage` type
  (`packages/xpi-ai/src/types.ts`) and the `tool_result` event and result (`src/core/extensions/types.ts`,
  `runner.ts`: a handler's `usage` without it drops it); `agent-loop.ts` copies it with `usage`; the nested-call
  recorder keeps it per model (`src/core/nested-tool-calls.ts`); `agent-session.ts` merges it into the result message
  and writes one `nested_tool_calls` usage entry per model at `releaseNestedCalls()`, the rest under
  `unknown/unattributed`; `getUsageCostBreakdown` (`src/core/usage-totals.ts`) reads it, with `Tools/unattributed`.
  Codemode's `models.*` (`execute.ts`) and the subagent runner (`extensions/subagent/runner.ts`, from each assistant
  message's `provider` and `responseModel`, else `model`) fill it. A host without it counts the same totals, all
  unattributed.
- **Calls that outlive the script** (host requirements, spec 09; the subagents unit relies on them): the sandbox
  option `outlives` (`packages/xpi-codemode`: on every end but an abort, the pending calls it names are not aborted and
  are recorded `released`); the add-on fields `outlives(target, sessionId)` and `describe(sessionId)` (`addons.ts`),
  which `execute.ts` asks for a script's calls and `tool.ts` for the description (the replaceable sentence
  `cancelledOnEnd`, `CODEMODE_DESCRIPTION_SENTENCES`), with the session id the extension records at `session_start`
  (`getSessionId` in `index.ts`); and the kept script record: `codemodeScripts.keep(scriptId, ...)` at a script's end
  with calls still running (the record stays, state `ended`, `onKeep` instead of `onEnd`) and
  `codemodeScripts.release(scriptId)`, which the add-on's extension calls when those calls are over (`onRelease`, then
  `onEnd`). A host without them cancels every pending call at the end, as before.
- **Templates** (option, spec 02 of `.scratch/xpi-codemode`; user guide [Codemode templates](codemode-templates.md)): scripts
  call saved functions as `templates.<namespace>.<name>(params)`, and `loadSkill()` loads a skill with its templates.
  Files (all in the codemode unit, imported by `index.ts`, `tool.ts` and `execute.ts`): `extensions/codemode/templates.ts` (parse
  the header, wrap the source), `template-registry.ts` (scan the directories, priority and shadowing), `template-session.ts`
  (the sources of a session, the `loadSkill` lookup), `template-select.ts` (which templates a script compiles),
  `template-command.ts` (`/codemode-template`). The `templates` option of the sandbox is part of `packages/xpi-codemode`
  (`CodemodeTemplate` in `src/types.ts`, `templates` in `runtime/protocol.ts` and `execution.ts`, the frozen `templates`
  global in `runtime/prelude-source.ts`, and in `runtime/vm.ts` the host evaluates each wrapper `(tools, console) => template`
  in the same QuickJS VM, under the script's limits); template sources are part of the deterministic fingerprint. The option
  is in the sandbox base, so it reaches every backend (worker, inline, remote, cloudflare, portable) with no change of
  their own. Core: `registerCodemodeTemplates` (`pi.registerCodemodeTemplates`, `getCodemodeTemplateDirs`,
  `onCodemodeTemplateDirsChanged` in `src/core/extensions/types.ts` and `loader.ts`, the registry in
  `src/core/codemode-template-dirs.ts`); `src/core/skills.ts` (`allowed-tools` parsing, `resolveSkillTools`, the `codemode`
  hint of `formatSkillsForPrompt`, chosen in `system-prompt.ts`); `src/core/claude-tool-names.ts` (the Claude-to-pi tool-name
  map, moved out of the subagent extension; skills and `resolve.ts` import it); `codemode-templates` in
  `TRUST_REQUIRING_PROJECT_CONFIG_RESOURCES` (`src/core/trust-manager.ts`); and the `protect` default,
  `codemode-templates/` in `SETTINGS_DEFAULTS.protect.readOnly` (`src/core/settings-defaults.ts`, unanchored so it also
  covers the user directory outside the project; if you port templates without the protect unit, the model can rewrite them).
  The `codemode-namespaces` message gains `details.templates` (`announce.ts`). A host without skills or without extensions
  that own a directory still works: pass fewer sources to `scanTemplateSources`.
  **Verify**: `packages/xpi-codemode/test/templates.test.ts`; in coding-agent `test/codemode-templates.test.ts`,
  `test/codemode-template-command.test.ts`, `test/codemode-template-announce.test.ts` and
  `test/extensions-codemode-templates.test.ts`. **Linux** first: nothing specific; **macOS**: the same.
- **Rewrite**: `getCodemodeWorkerSpecifier()` and `getQuickJSWasmPath()` (`coding-agent/src/config.ts`): where your
  build puts the worker and the wasm file. xpi also lists `codemode` in `DEFAULT_TOOL_NAMES`
  (`coding-agent/src/core/settings-manager.ts`); keep that if you want it on by default.
- **Verify**: `npm test` in `packages/xpi-codemode` (`outlives` is in `test/sandbox.test.ts` and
  `test/deterministic.test.ts`); `test/codemode-loading.test.ts`, `test/tool-search.test.ts`, `test/suite/agent-session-codemode.test.ts`, `test/suite/codemode-scripts.test.ts`,
  `test/suite/codemode-background-nested.test.ts` in coding-agent (vitest, singly).
- **Linux**: nothing specific. **macOS**: the same.
- **Guide**: [`packages/xpi-codemode/README.md`](../../xpi-codemode/README.md); the core changes are in
  [xin-pi.md](../../../docs/xin-pi.md) ("codemode background controller", "workflows", "codemode is a default tool").

## subagents

The unit behind every subagent option. Its files import each other across the options: `agent-tool.ts` imports
`background.ts`, `runs.ts` and `script-helpers.ts`; `background.ts` and `runs.ts` import codemode's `scripts.ts`;
`background.ts` imports `workflow-run.ts`, which loads codemode's executor (`execute.lazy.ts`); `script-helpers.ts`
imports codemode's `addons.ts`; `resolve.ts` imports `xpi-mcp`, the MCP built-in's `config.ts` and
`core/mcp-servers.ts`. So the Agent tool alone already brings background, runs, workflow-run and the MCP pieces, and
needs the codemode unit.

- **Depends on (hard)**: the codemode unit, including its controller and add-ons; `extensions/mcp/config.ts`
  (`loadMcpConfig`, `parseMcpConfigFlag`) and `core/mcp-servers.ts` (`validateMcpServerConfig`) with `xpi-mcp`; a child
  CLI in rpc mode that takes xpi's flags, among them `--system-prompt` and `--system-prompt-tail` (`runner.ts`, a xin-pi
  core addition: `src/cli/args.ts`, `src/main.ts`) and `--mcp-config`; `ExtensionCommandContext.createToolContext()`
  (`workflow-run.ts` calls it; `src/core/extensions/types.ts`, `runner.ts`) and a nested call with no assistant message
  running against an empty one (`src/core/agent-session.ts`). The core changes are listed in
  [xin-pi.md](../../../docs/xin-pi.md) ("workflows", "prompt cache layout", "codemode background controller").
- **Copy (one unit)**: `coding-agent/src/extensions/subagent/`, all of it, `index.ts` (the wiring) included, and
  `builtin/` (agent files and `workflows/review.js`).
- **Rewrite**: the child command (`subagent.piCommand`; unset, a child runs the same build as the parent:
  `invocation.ts`); flag names in `resolveChild` (`resolve.ts`) and the system prompt flags in `runChild`
  (`runner.ts`); the model aliases (`subagent.models`); import paths (`xpi-*`).
- **The child**: a subagent is your agent's CLI with the same subagent extension loaded. It gets
  `XPI_SUBAGENT_DEPTH=1` (the extension then registers no `Agent` tool), and a tool selection that has `codemode` for
  codemode-only children and excludes it for the others (`resolve.ts`). Your agent must pass the variable through to
  extensions.
- **Linux**: each child runs in its own process group (`process-tree.ts`), so stopping it or the parent's exit signals
  its whole tree; `git` on the PATH for worktree isolation. **macOS**: the same.
- **Guide**: [Porting the subagent extension](subagent-porting.md).

The options below come with the unit. Each says how to turn it off.

### subagents: Agent tool

- **Gives**: the `Agent` tool (Claude Code-compatible agent files, model selection, structured output, worktree
  isolation, agent memory, inline MCP servers, resume). See [Subagents](subagent.md).
- **Wiring**: `pi.registerTool(agent)` in `index.ts`, at `session_start`. It is the base of every other option.
- **Turn off**: `-builtin:subagent` (the whole unit).
- **Notes**: `Agent` is registered with `exposure: "codemode"` (`agent-tool.ts`): the model reaches it from codemode
  scripts. Making it a direct tool means changing `exposure` in `agent-tool.ts`, `send-message-tool.ts` and
  `workflow-tool.ts`; that path is not tested, and the codemode unit is still needed to build.
- **Verify**: `npm run test:subagent` (offline); with your binary,
  `XPI_SUBAGENT_TEST_PI=<binary> npm run test:subagent:real` (Haiku).

### subagents: names and SendMessage

- **Gives**: `name` on an `Agent` call and the `SendMessage` tool: main talks to a named running subagent, or continues
  a finished one. See [Names and SendMessage](subagent.md#names-and-sendmessage).
- **Depends on**: the Agent tool; rpc `steer` in the child (a running one) and resume (a finished one).
- **Files**: `send-message-tool.ts` (it imports `agent-tool.ts` and `registry.ts`).
- **Wiring / turn off**: remove `pi.registerTool(sendMessageTool(agent))` in `index.ts`.
- **Verify**: `test/subagent/faults/send-message.test.ts` (in `npm run test:subagent`),
  `test/subagent/real/19-names-and-messages.test.ts` (Haiku).

### subagents: agent teams

- **Gives**: experimental agent teams (off by default): a named `Agent` call starts a teammate that messages the lead and
  other teammates through mailbox files, with idle notices, a loop cap and shutdown requests, plus a shared task list
  (`TaskCreate`, `TaskGet`, `TaskList`, `TaskUpdate`: dependencies, claims, liveness, retention) and three extension events
  (`teammate_idle`, `task_created`, `task_completed`) that can block with feedback, and the UI: teammate rows in the panel that
  never hide, typing and Esc on the teammate's screen, `x` in any state, `/tasks` and the `app.team.tasks` key. Everything
  is built; teams are on only for `ctx.mode === "tui"` in a saved session. See [Agent teams](subagent.md#agent-teams).
- **Depends on**: names and `SendMessage`, the Agent tool and its exchanges, `registry.ts` (watch, steer, stop),
  `pi.events` (the hooks go through it; `emit` must call handlers synchronously, so they can answer in it), `ctx.mode` (teams are on only for `"tui"`), a custom message with `triggerTurn`, the
  `before_agent_start` event with mutable `systemPromptOptions.sections`, and a file system with exclusive create and
  atomic rename within one directory. The child needs a way to learn it is a teammate: `XPI_TEAM`, `XPI_TEAM_MEMBER`,
  `XPI_TEAM_DIR`, `XPI_TEAM_TOOLS`.
- **Files**: `team.ts` (the team, `config.json`, the deliverer, exchange hooks), `team-files.ts` (locks, atomic writes,
  mailboxes), `team-send.ts` (`SendMessage` between members; the teammate's tools), `team-tasks.ts` (the task list: files,
  dependencies, the status rules, retention), `team-task-tools.ts` (the four tools), `team-lead-tasks.ts` (the lead's side:
  its environment, the assignment message), `team-hooks.ts` (the events, `block` and `hold`), `team-start.ts` (the named call and its
  refusals), `team-text.ts` (envelope, prompt sections), `team-config.ts` (the setting), `team-ui.ts` (teammate states, the `/tasks` overlay); small edits in `agent-tool.ts`,
  `send-message-tool.ts`, `exchange.ts` (hooks, no typing note for teammates), `resolve.ts` (environment, tool list, prompt
  section, `prefixKey`), `talk.ts` (`continueAgent`), `registry.ts` (meta fields, `interrupt`, `markStopped`, a `keep` filter on `visible`), `panel.ts` and
  `subagent-screen.ts` (rows, keys, typing, Esc, `✉` lines), `index.ts` (wiring, `/tasks`), `core/keybindings.ts` (`app.team.tasks`), and the
  `agentTeams` schema in `core/settings-schema.ts`.
- **Trust**: mailboxes are plain files any team process can write, `from: "lead"` included; they are not an authentication
  boundary, and teams run with the lead's trust. Do not port this to a setting where teammates are less trusted than the
  lead without adding authentication.
- **Wiring / turn off**: by setting, leave `agentTeams` unset or `false` (and `XPI_EXPERIMENTAL_AGENT_TEAMS` unset): `teamsOn`
  is then false, the `teams.configure(...)` call at `session_start` in `index.ts` gets `undefined`, and no team tool, prompt
  section or `/tasks` exists. To leave the code out, remove in `index.ts` the team imports (`teams`, `readTeamSettings`, `teamsAllowed`, `leadTaskEnv`, `registerTeamTools`, `taskTools`, `markLead`,
  `tasksRoot`, `LEAD_PROMPT`, `openTasksScreen`), the `registerTeamTools(pi)`
  line (child branch), the `teams.beginClose()` and `await teams.finishClose()` calls at shutdown, the `teamSettings`/`teamsOn`
  computation and the `markLead(...)` line in `session_start`, the `tasks` command registration (`tasksCommand`), the
  `teams.configure(...)` call, the `teamsOn` arguments of `describeAgents(...)`, `agentTool(...)` and `sendMessageTool(...)`,
  the lead's task-tool registration (`if (teamsOn)` after `pi.registerTool(sendMessageTool(agent, teamsOn))`) and the
  `if (teams.on) ... sections["agent-teams"] = LEAD_PROMPT` line in `before_agent_start`; the teammate rows are
  inert without a team. The rest of subagents does not need any of it.
- **Verify**: `test/subagent/teams/*.test.ts` (in `npm run test:subagent`, offline; the watcher scenarios in `team.test.ts`
  are the ones to watch on a new OS). By hand on Haiku after `npm run build`: `test/subagent/tui/14-teams.test.ts` (UI) and
  `15-teams-flow.test.ts` (lead, two teammates, dependent task, messages, approved shutdown, end of session).
- **Linux**: `fs.watch` on a directory is inotify, which does not coalesce: every create and remove of a lock or temporary
  file in `inboxes/` is an event, so the watcher must react only to `*.json`, ignore the lead's own writes for 200 ms and
  debounce 50 ms, or it busy-loops on its own writes. Keep the one-second poll next to the watch. Locks are lock files
  (`wx` create, stale takeover under `<lock>.takeover`), not `flock`; pid liveness is `kill(pid, 0)`.
  **macOS**: `fs.watch` is FSEvents, which coalesces events and may report them late or without a file name, so the poll does
  the delivering when it must; the rest is the same. Windows is not covered.
- **Guide**: [Porting the subagent extension](subagent-porting.md#agent-teams).

### subagents: background

- **Gives**: codemode scripts that move to the background (on the first `Agent` call, ctrl+b, or
  `run_in_background`) and report to main when they end; `run_in_background: true` agents; agents that outlive their
  script, grouped into one message per script, and `wake: "each"`. See [Background work](subagent.md#background-work)
  and [Agents that outlive their script](subagent.md#agents-that-outlive-their-script).
- **Depends on**: codemode's controller `codemodeScripts`, with `keep`/`release` and `onKeep`; codemode's add-on fields
  `outlives` and `describe` (the add-on in `script-helpers.ts` answers them from `codemodeScripts.canBackground`);
  `ctx.detachNestedCalls()` / `releaseNestedCalls()`; `pi.sendMessage(..., { triggerTurn: true, deliverAs: "steer" })`;
  `session_shutdown` to stop what is left; a UI (print mode keeps scripts in front). The groups live in
  `background.ts` (`join`, the group and its message) and `agent-tool.ts` (each agent of a script on its own
  `AbortController`, detached from the call's signal when the script ends). [Waiting for
  agents](subagent.md#waiting-for-agents) also needs `before_agent_start` with `messageType` and a custom `message`
  result (the line after a user message), `ctx.ui.setStatus` (the `subagents` status) and `ctx.ui.notify` (stalls).
- **Files**: `background.ts`, `runs.ts`, `waiting.ts` (in the unit either way).
- **Wiring / turn off**: the setting `subagent.backgroundScripts: false` (read in `index.ts` by `runsInBackground` and
  by the `enabled()` of `scripts.connect()`); scripts then stay in the foreground. Waiting for agents is wired apart
  from that setting, in `index.ts`: `watch(ctx)` at the end of `session_start` (the 30 s stall check and the
  `subagents` status; remove the call to drop both) and `pi.on("before_agent_start", ...)` (the line after a user
  message; remove it to drop the line). `subagent.stallMs: 0` turns stall marks and notices off. Without groups (with
  `backgroundScripts: false`) the line is never added.
- **Verify**: `test/suite/codemode-scripts.test.ts`, `test/suite/codemode-background-nested.test.ts`,
  `test/suite/codemode-run-in-background.test.ts`, `test/suite/subagent-release-groups.test.ts`,
  `test/suite/subagent-waiting.test.ts` (vitest, singly); `test/subagent/panel/stalls.test.ts` (in
  `npm run test:subagent`); `npm run test:subagent:parent` (Haiku).

### subagents: panel and screens

- **Gives**: the panel under the editor, the subagent screen (talk to a subagent, `/model`, `/stop`), the script
  screen and `/subagents`. See [Watching and talking to subagents](subagent.md#watching-and-talking-to-subagents).
- **Depends on**: `ctx.ui.setWidget`, `ctx.ui.onTerminalInput`, `ctx.ui.custom` overlays, pi's message components and
  `xpi-tui`.
- **Files**: `panel.ts`, `subagent-screen.ts`, `script-screen.ts`, `subagents-command.ts`, `talk.ts` (steer or
  continue from the screen), `stop-all.ts`, `live.ts`, `color.ts`.
- **Wiring / turn off**: remove the `installPanel(...)` call (inside `if (ctx.hasUI)` at `session_start`) and
  `pi.registerCommand("subagents", ...)` in `index.ts`. Without a UI the panel is never installed. A web front end
  uses the registry instead (`list`, `subscribe`, `watch`, `stop`, `setModel`).
- **Verify**: `test/subagent/panel/` (in `npm run test:subagent`); `npm run test:subagent:tui` (Haiku, in a PTY).
- **Linux / macOS**: the terminal must pass 256-colour SGR escapes; kitty key releases are ignored.

### workflows

- **Gives**: the script helpers (`agent`, `parallel`, `pipeline`, `phase`, `log`), the `Workflow` tool, saved
  workflows run as `/<name>` with no model turn, `/workflows`, and the built-in `/review`. See
  [Workflows](subagent.md#workflows).
- **Depends on**: codemode add-ons; `createToolContext()` for `/<name>`; the panel and background are optional (a saved
  workflow then runs in the foreground).
- **Files**: `workflows.ts`, `workflow-run.ts`, `workflow-tool.ts`, `workflow-save.ts`, `workflows-command.ts`,
  `script-helpers.ts`, `builtin/workflows/`. Directories read: `.pi/workflows`, `<agent dir>/workflows`, and Claude
  Code's `.claude/workflows` (`workflows.ts`).
- **Wiring / turn off**: remove `codemodeAddons.register(scriptHelpers)` (the helpers), `pi.registerCommand("workflows",
  ...)`, and the `registerWorkflows` function's `pi.registerCommand(meta.name, ...)` and
  `pi.registerTool(workflowTool(...))` calls in `index.ts`.
- **Verify**: `test/subagent/faults/workflows.test.ts`, `test/subagent/faults/script-helpers.test.ts` (in
  `npm run test:subagent`); `test/suite/subagent-workflow-tool.test.ts` (vitest).
- **Guide**: this entry and [Porting the subagent extension](subagent-porting.md) ("4. Codemode", "3. Extension API");
  there is no separate workflow porting guide.

### subagents: fork and /subtask

- **Gives**: the `fork` agent type (a child that continues a copy of this conversation) and `/subtask`.
- **Depends on**: `SessionManager.forkFrom` and a child that continues a forked session (`fork.ts`).
- **Wiring / turn off**: the setting `subagent.fork: false`; `/subtask` is `pi.registerCommand("subtask", ...)` in
  `index.ts`.
- **Verify**: `test/subagent/faults/fork.test.ts` (in `npm run test:subagent`).

## relay

- **Gives**: the virtual model `relay/auto`: a strong lead plans and reviews, a cheap worker builds, with `handover` and
  `handback` tools (called from codemode scripts) and `/handover`, `/handback`, `/relay`. Every phase change and repair
  is a `relay.*` entry and a notification. See [Relay](relay.md).
- **Depends on**: the codemode unit for the hand tools (without it, or with codemode not active, they fall back to
  direct tools, so the unit is a soft dependency). The package `xpi-relay` imports nothing of the host: it needs
  `xpi-ai` (message and model types), `typebox`, and a type-only `xpi-agent-core` (`AgentMessage`). The host implements
  `RelayHost` (append an entry, read the `relay` settings, send a message, read and set the active tools, register the
  two tools) and builds a `RelayCall` per handler call (the branch as `RelayEntry[]`, the selected model, the cwd, the
  abort signal, a model lookup, a notification line, whether the session is idle); `extensions/relay/index.ts` is that
  adapter. The package keeps its own copy of the virtual-model state entry's name (`"pi.virtual-model-state"`), so the
  host's router state must be stored under it, as `core/virtual-models.ts` does (a test pins the two). The adapter uses
  `pi.registerVirtualModel` (a
  `route` that picks the physical model per request, returns the context limit of the phase and has no side effects); `pi.on("request_start")` (the commit
  point of a request, fired after the routed state is stored on the branch and before compaction and the context
  transforms, with the router states; relay appends its `relay.transition` and `relay.limit` entries there, so a host must fire it once
  per request, not when routing or resolving the physical model fails, and again on a retry);
  `pi.on("agent_before_settle")` returning `{ entries, continue: true }` with a compaction draft (the
  hand-back record); `context_with_system` (it sets the `relay` section of the leading system message, from the stored
  router state, and in a worker phase replaces the conversation up to the handover with a quote, `Relay.quoteLead`, from
  the messages as the provider would get them, `convertToLlm` applied; the host must run it after routing, as
  `prepareRequest` does); `model_select`, `session_start`,
  `before_agent_start`, `tool_call` (`parentToolCallId` tells a direct call from a nested one); `pi.registerTool` at
  runtime with `exposure` and `listed`; `pi.setActiveTools` / `getActiveTools`; `pi.appendEntry`; `pi.sendMessage`;
  `ctx.ui.setWidget` (the step list above the editor, from `Relay.stepsWidget`, set again at `request_start`,
  `tool_execution_end`, `agent_end`, `session_start` and `model_select`; a host without such a place leaves it out);
  `ctx.ui.notify`; `ctx.modelRegistry.find`. It runs the acceptance commands through a shell and reads `git` for the
  diff the lead sees (optional: outside a repository, or in one without commits, there is no snapshot to diff against).
- **Core change for a route context limit** (relay uses it for the worker's context limit): `ModelRoute.contextLimit` in
  `src/core/virtual-models.ts`, carried and validated in `ModelRuntime.resolveModel`; `AgentSession.prepareRequest`
  compacts above the smaller of the limit and the threshold (`_routeCompactionTrigger`), prunes first with a 90 percent
  target (`_pruneToolOutputBeforeCompaction`), and `appendCompaction` writes `CompactionEntry.contextLimit`;
  `session_before_compact` carries the limit. A host that routes must pass `contextLimit` through its route adapter.
  See [Compaction](compaction.md#a-route-context-limit). Relay's side: the adapter returns `RelayRoute.contextLimit` as
  the route's `contextLimit` (leaving it out drops the limit at the host boundary) and implements
  `RelayHost.keepRecentTokens()` as `compaction.keepRecentTokens` resolved for the relay model (its
  `compaction.modelOverrides` entry first), so that relay can refuse a limit a compaction cannot get under. The stuck
  guard needs nothing more of the host: it counts compaction entries with `contextLimit` on the branch, and it steers
  the worker through `sendMessage` with `deliverAs: "steer"`.
- **Core change for a held prefix** (relay uses it to keep the lead's prefix warm during a worker phase):
  `ModelRoute.cache` (`key`, `holdPrefix`) in `src/core/virtual-models.ts`, validated in `ModelRuntime.resolveModel`
  and ignored for `direct`. `AgentSession.prepareRequest` hands the route's `cache` to the warmer after the route is
  committed (`CacheWarmer.setRouteCache`); the stream function in `sdk.ts` passes the session request to
  `CacheWarmer.start`, which consumes the label, remembers the request under its key and begins or ends the hold. The
  hold is a slot of its own in `src/core/cache-warmer.ts` (`evaluateHeldPrefix` in `xpi-ai` has the economics), ended
  by `onAgentSettled`, `setModel`, a branch that no longer holds the request, and `cancel` on dispose. The refresh is a
  new request with the remembered leading system message (which declares the tools) and one short user message, a
  `cache_warm` usage entry with the note `held prefix: <key>`, and a `cache_warming_decision` event with `key`. The
  host must put `cache` on the route it returns (leaving it out drops the label) and set `RelayHost.settings()`'s
  `relay.warmLead`; relay's `route()` returns `RelayRoute.cache`, and `/relay` counts the usage entries with the note.
  A host without a prompt cache lifetime for the lead's model, or with `cacheWarming` off, simply holds nothing.
- **Core changes for codemode-only tools** (the hand tools need all four; each also works for MCP tools):
  - *unlisted tools*: `ToolDefinition.listed: false` (`src/core/extensions/types.ts`, `ToolInfo.listed`,
    `ToolLoadout.isListed` in `agent-session.ts`), honored by codemode (`execute.ts`: `searchTools()`, `describeTool()`,
    the `unlisted` flag of `CodemodeTool` in `packages/xpi-codemode`, which keeps a tool out of `ALL_TOOLS`) and by
    `tool_search`;
  - *a nested `terminate`* ends the codemode script and the codemode result asks to terminate, with the terminating
    call's text last (`extensions/codemode/execute.ts`), through `CodemodeExit` in `packages/xpi-codemode` (a tool's `execute` returns it and the VM ends the script like `exit()`, keeping `store()` writes);
  - *the hand-off signal*: `AgentToolResult.signal` and `ToolResultMessage.signal` (`{ type, data? }`, in `packages/xpi-agent-core/src/types.ts` and `packages/xpi-ai/src/types.ts`), kept on the tool result message in the session and never sent to the model: the native provider converters build payloads from named fields and leave it out, while the pi-messages and proxy backends receive the message as stored, like `details` and `nestedCalls`. The host must carry it from a tool result to the router: `createToolResultMessage` in `agent-loop.ts` copies it onto the message (the `afterToolCall` merge spreads the result, so it stays), the `tool_result` event shows it read-only and `emitToolResult` returns no `signal` so a handler cannot drop it, codemode copies the signal of the call that ended the script onto its result (`execute.ts`), the direct-call repair keeps it, and the adapter passes `ToolOutcome.signal` on from `execute`. Without it a handover is never seen (a host that cannot carry it must instead put a marker line last in the result, as sessions before this change did; the router still reads that line);
  - *direct-call repair*: `AgentLoopConfig.resolveUndeclaredTool` and the note on the result
    (`packages/xpi-agent-core/src/agent-loop.ts`, `agent.ts`), set by `AgentSession` for `codemode` and `deferred` tools.
- **Copy (one unit)**: the package `packages/xpi-relay/` whole (`src/`: `relay.ts`, `host.ts`, `definition.ts`,
  `graph/`, `view.ts`, `entry.ts`, `router.ts`, `prompts.ts`, `facts.ts`, `limit.ts`, `record.ts`, `workspace.ts`, `config.ts`,
  `docs.ts`, `index.ts`), then write the adapter after `coding-agent/src/extensions/relay/index.ts` (the one file of
  the extension; no import from other extensions). The state diagram and table of the docs come from
  `relayDiagram()` and `relayTable()`.
- **Rewrite**: the provider and model ids (`relay`, `auto`), the settings namespace `relay.*` (`config.ts`), the
  adapter.
- **Verify**: `packages/xpi-relay/test/` (`machine.test.ts`: every row of the transition table; `exhaustive.test.ts`:
  every combination of overlays and events; `graph.test.ts`; `host.test.ts`: `createRelay` against a fake host; `context-limit.test.ts`: the limit, the stuck guard, the facts),
  `test/suite/relay.test.ts` (vitest, offline), `test/suite/codemode-terminate.test.ts` and `test/suite/tool-result-signal.test.ts` (the codemode seams and the signal) and the `resolveUndeclaredTool` tests in
  `packages/xpi-agent-core/test/agent-loop.test.ts`; `npm run test:relay:real` (real models).
- **Linux**: the acceptance commands run with `shell: true` in their own process group, which is killed on timeout or
  abort. **macOS**: the same.
- **Guide**: this entry and [Relay](relay.md) (settings, the record, limits); there is no separate relay porting guide.

## graph

- **Gives**: flow control by a graph. A file gives a flow nodes and edges; the model works freely inside a node
  and leaves it only by a declared edge, with the `next` tool, so a step cannot be skipped; each node can have its
  own model. A command node is a command the host runs itself (a check, a merge); an edge can ask the user to
  approve; a node can carry commands it may not run and paths it may not write. `/graph` (the report of the last
  run: time, cost and cache per visit, approvals, blocks, the graph as Mermaid; `--json`), `/graph start <name>`,
  `/graph goto <node>`, `/graph stop`, the virtual model `graph/auto`. See [Graph](graph.md).
- **Depends on**: codemode (the model reaches `next` only from a script; a graph does not start without it). The
  package `xpi-graph` imports nothing: it reads a parsed literal and a list of session entries and answers whether
  the graph is valid, where the session is and where it may go, and folds the last run into a report (`report`,
  `formatReport`, `mermaid`). Its entry shapes are what the host's session entries must be assignable to:
  `GraphEntry` (a `type`, and for custom entries `customType` and `data`, for custom messages `customType`, for
  messages a `message` with a `role`) and, for the report, `ReportEntry` (also a `timestamp`, a custom message's
  `details`, a usage record's `kind`, `provider`, `model` and `usage`, and a message's `provider`, `model`, `usage`
  and `content`).
- **Host must have**: a virtual model whose router gets the extension context (it reads the session branch, no
  router state); a tool that is unlisted and reachable only from codemode, whose result can end the script and ask
  to end the turn; `agent_before_settle` that takes `custom` and `custom_message` drafts and can ask for one more
  request (a move is entered there); `before_agent_start` that can return a message (a move whose turn never
  settled is entered there); `context_with_system` with named sections of the leading system message;
  `session_compact`; `model_select` with a source that tells a restore from a choice; `tool_call` with the tool's
  effect, its input and `{ block, reason }`, fired for the calls a codemode script makes too (the limits);
  `ui.select` (the approval); `appendEntry`, `persistSession` (the session file written before a command's `graph.run`; a
  host that always writes its sessions at once makes it a no-op), `sendMessage` with `triggerTurn` and `details`, `setModel`, `setThinkingLevel`,
  `ui.setStatus`, `ui.setWidget` (a running command's last lines), `pi.events` (the `graph:*` events),
  `session_tree` and `agent_settled` (when the events are told, and a command node's command starts; its `aborted`),
  `session_shutdown` with its `reason` (a quit without a UI waits for a running command), `ctx.isIdle()`, `ctx.waitForIdle()`, `ctx.signal`; child processes that inherit the environment (the limits of a
  node reach a subagent child through `XPI_GRAPH_LIMITS`).
- **Copy (one unit)**: the package `packages/xpi-graph/` whole (`src/`: `types.ts`, `parse.ts`, `check.ts`,
  `state.ts`, `report.ts`, `index.ts`), `extensions/graph/` (`index.ts`, `files.ts`, `limits.ts`) and `utils/literal.ts`. Three
  files of other units come with it; copy them if you do not port those units: `projectDirs` of
  `extensions/subagent/discovery.ts` (the directories from the cwd up to the repository root),
  `extensions/checks/runner.ts` (it runs a command node: its own process group, a timeout, an abort, and `onOutput`
  for the live view) and
  `extensions/protect/match.ts` (it matches a node's `readOnly` patterns; the bash reader `shell.ts` is not used there).
- **Rewrite**: the provider and model ids (`graph`, `auto`), the tool name `next`, the directories
  (`.pi/graphs/`, `<agent dir>/graphs/`), and the texts the model reads (`SECTION_TEXT` and `enterText` in
  `index.ts`).
- **Verify**: `packages/xpi-graph/test/` (the file format, each check, the state fold, the report), `test/graph-files.test.ts`,
  `test/suite/graph.test.ts` and `test/suite/graph-controls.test.ts` (vitest, offline, faux provider, a fake
  command runner).
- **Linux**: a command node's command runs with `shell: true` in its own process group, which is killed on
  timeout or abort. **macOS**: the same.
- **Guide**: this entry, [Graph](graph.md) and `packages/xpi-graph/README.md`.

## run markers and /continue

- **Gives**: the core records when each model run starts and ends (hidden `xpi.run` entries). A session whose process ended mid-run is shown as cut off on reopening; the next message or `/continue` repairs the branch (interrupted tool results, an `xpi.interrupted` note, a `recovered` end marker) and goes on. Nothing is re-run. Forks close open runs as `aborted`. See [Sessions](sessions.md#after-the-process-ends-mid-run) and [Session File Format](session-format.md#run-markers-and-interrupted-runs).
- **Depends on**: no other unit. The session file and its custom entries and custom messages. The subagent unit adds one line per interrupted `Agent` call (`callId` in the meta file, `interruptedAgentLines` and a `tool_result` handler in `extensions/subagent/index.ts`); it is optional.
- **Copy (core change)**: `core/interrupted-run.ts` (markers, `findInterruptedRun`, constants); in `core/agent-session.ts` the run start and end writes (`_writeRunStart`), `interruptedRun()`, `_recoverInterruptedRun`, `continueRun()`, and the `/continue` check in `prompt()`; in `core/session-manager.ts` `createBranchedSession` closing open runs as `aborted`; in `core/extensions/types.ts` the `"continue"` case of `BeforeAgentStartEvent` and the `continue_skipped` event (fired by `_promptContinue` when `/continue` sent as a prompt runs nothing).
- **Rewrite**: the surfaces: the open notice in `modes/interactive/interactive-mode.ts` (`renderInitialMessages`), `/continue` in `modes/print-mode.ts` (reason to stderr, exit 0 when nothing runs; with arguments, exit 1), and in rpc `get_state.interruptedRun` and `data.continue` of the `prompt` response (`modes/rpc/rpc-mode.ts`, `rpc-types.ts`).
- **Verify**: `test/suite/interrupted-run.test.ts`, `test/print-mode.test.ts` and `test/rpc-prompt-response-semantics.test.ts` (vitest, singly).
- **Linux**: no platform difference. **macOS**: the same.
- **Known limit**: the core does not check whether another process is running the session; one process per session is assumed (roost's write lock warns).
- **Roost**: the roost core restarts a crashed or failed session with `/continue` (`xpi-roost/src/lib/resume.ts`, `CONTINUE`); a run it stopped on purpose (a restart onto a new build, `/bg`) is restarted with the text `Continue where you left off.` (`CARRY_ON`), since its run ended aborted; so is a session file with no `xpi.run` entries (`marksRuns`). A harness without `/continue` sets `CONTINUE` to a message of its own. The worker (`extensions/roost/worker.ts`) settles its row as done on `continue_skipped`, with the reason as its summary (`WorkerTracker.commandNote`); a harness without the event leaves the row to the first-prompt rule.
- **Guide**: this entry; there is no separate porting guide.

## waits

- **Gives**: `tools.wait({ after | at, reason, check?, every? })` from codemode ends the run with a wait, written as `xpi.wait` when the run ends; a timer in the open session and a check through the session's tool hooks; the end as `xpi.wake` and the `xpi.woke` note, then a run; `/wait`, `/wait cancel`; `/continue` wakes it; reopening finds it again; graph model nodes may wait; forks cancel a pending wait. See [Waits](wait.md) and [Session File Format](session-format.md#waits).
- **Depends on**: codemode (the tool is called from a script; a nested `terminate` ends the script). Graph reads its draft at `agent_before_settle`, so `wait` is wired before graph.
- **Copy**: `extensions/wait/` (`index.ts`, `parse.ts`), `core/waits.ts`.
- **Copy (core change)**: `ctx.runTool()` (`core/extensions/types.ts` `RunToolOptions`, `runner.ts` `runToolFn`, `agent-session.ts` `runExtensionToolCall`, and the shortcut context in `modes/interactive/interactive-mode.ts`); the `continue_request` event (`types.ts`, `runner.ts` `emitContinueRequest`, `agent-session.ts` `continueRun` split into `_continueCore`); `blocked` on `AgentToolCallOutcome` (`xpi-agent-core` `types.ts`, `agent-loop.ts`); `createBranchedSession` cancels a pending wait (`core/session-manager.ts`); graph's `agent_before_settle` skips its reminder for a run that ended with a wait (`extensions/graph/index.ts`).
- **Rewrite**: the wiring line in `extensions/index.ts` (before graph).
- **With roost**: the extension emits `WAIT_EVENT` on `pi.events` (`core/waits.ts`); the roost session side reports
  the pending wait (`waitingFor: "wake"`, `wake`), and the daemon lets the process go and wakes it (see "roost core").
  Without roost nothing listens.
- **Verify**: `test/suite/wait.test.ts` and `test/suite/graph-controls.test.ts` (vitest, singly).
- **Linux**: no platform difference (the check runs with the bash tool's shell). **macOS**: the same.
- **Known limit**: one process per session is assumed; two processes on one session can both run checks until one writes the wake. A process that is not open (print mode, a closed terminal) does not wake; the next time the session opens, a due wait wakes at once.
- **Guide**: this entry and [Waits](wait.md).

## loops

- **Gives**: `/loop <interval> <prompt>` runs a prompt again every interval inside the session, with its whole conversation (`--max N`, `--for <duration>`); `/loop list`, `/loop stop`. State is `xpi.loop` snapshots in the session file; a timer in the open session sends one message per run (`xpi.loop.tick`, or the skill or template expanded), never steered into a turn, anchored slots, one catch-up for what a closed session missed, a skip while the previous run still goes; caps by default (1 minute, 1 loop, 24 hours, 100 runs, `loop.*` settings, a project can only tighten); a footer and `/session` lines; `xpi roost reply`, `xpi --bg` and a schedule's task refuse a loop start from inside a session. See [Loops](loop.md) and [Session File Format](session-format.md#loops). Self-paced loops (`loop_next`, the cache guidance, Esc, quiet-check folding), the roost wake and `--until`/`--while` (a shell check judged after each run, `extensions/loop/index.ts`) are included.
- **Depends on**: nothing required. With roost: the adapter's `foreground.ts` says on `pi.events` when a `/bg` hand-off is moving the conversation (`SESSION_BLOCKED_EVENT`), and the loop holds its runs meanwhile; the start gate needs `RoostCliOptions.refuseText`.
- **Copy**: `extensions/loop/` (`index.ts`, `parse.ts`, `settings.ts`, `tick.ts`, `render.ts`, `quiet.ts`), `core/loops.ts` (it imports `parseDuration` and `clockTime` from `extensions/wait/parse.ts`: copy those two functions with it if the host has no wait).
- **Copy (core changes)**: `source` on the `before_agent_start` user event (`types.ts`, `runner.ts` `BeforeAgentStartTrigger`, `agent-session.ts` `_preparePrompt`); `ctx.isBashRunning()` (`core/extensions/types.ts` `ExtensionContext` and `ExtensionContextActions`, `runner.ts`, the `agent-session.ts` wiring, the shortcut context in `modes/interactive/interactive-mode.ts`, and the test fakes that build a context); a zero-line renderer must leave no spacer (`modes/interactive/components/custom-message.ts` `render`); `pi.sendMessage`/`pi.sendUserMessage` returning `Promise<SendResult>` (`core/extensions/types.ts` `SendResult`, the two handler types and `ExtensionAPI`; `loader.ts` the two action methods; `core/agent-session.ts` `_sendForExtension`, `_prompt`, `_sendCustomMessage`, `_sendUserMessage` and the `bindCore` wiring; every `ExtensionAPI` implementer and test fake); `pi.registerSessionInfo` (`types.ts`, `loader.ts`, `runner.ts` `getSessionInfo`, `modes/interactive/interactive-mode.ts` `handleSessionCommand`); settings (`core/settings-defaults.ts`, `settings-schema.ts`, the generated schema).
- **Rewrite**: the wiring line in `extensions/index.ts` (after wait), the `/loop` row in `extensions/roost/commands.ts`, the `settings` block name, the tick wording (it names `/loop` and the user); for the start gate, `refuseLoopStart` in `extensions/roost/background.ts` (the env variable `XPI_SESSION_ID` is what xpi's bash tool puts in a session's shell; use your host's equivalent) wired into `runRoostCli` (`refuseText`) in `extensions/roost/cli.ts`, and the `--bg` call in `backgroundAndExit`.
- **With roost**: `SESSION_BLOCKED_EVENT` emitted by `extensions/roost/foreground.ts`; the loop extension says `LOOP_EVENT` (`{ id, next }` when armed, `{ id, running: true }` when a tick is sent, `{ id, ended: true }`), `core/loops.ts` `pendingLoopWake()` gives the wake (`at` = the expiry, `next` = the next run, `every` = the period or a self-paced loop's last delay, `reason` = `loop L1 · run 8 of 100`), and `extensions/roost/worker.ts` `wakeNow()` reports the wait's wake, or with no wait pending the loop's (none from the moment a tick is sent until its run has settled, none while an `--until`/`--while` check runs, none while the session is busy, none without the `loop_next` tool). No daemon change: the daemon lets the process go when `every` is at least 2 minutes (`ROOST_LET_GO_EVERY_MS`) and starts it at `next` (`ROOST_WAKE_RETRY_MS` for a locked retry).
- **Verify**: `test/loop-parse.test.ts`, `test/loop-gate.test.ts`, `test/suite/loop.test.ts`, `test/suite/loop-next.test.ts`, `test/loop-render.test.ts` and `test/suite/send-result.test.ts`, `test/loop-wake.test.ts`, `test/suite/loop-until.test.ts` (`--until`/`--while`, real tiny shell commands), `test/suite/loop-roost.test.ts` (worker and loop together) and the loop cases of `test/roost-worker-wiring.test.ts` (vitest, singly); `npm run test:roost` for the `refuseText` case in `xpi-roost/test/cli.test.ts` and the loop wake case in `xpi-roost/test/daemon.test.ts`.
- **Linux**: no platform difference. **macOS**: the same.
- **Known limits**: an until or while check needs the session's bash tool (`ctx.runTool("bash", ...)`; without it the loop ends as an error), its verdict is the command's exit code only (no output parsing), and a check stopped with Esc leaves the loop paused (marked by `lastCheck.exit === null`) until `/loop stop` or its expiry, also across reopening; with `-builtin:wait` a wait left in the session file is not reported as a wake, but the loop still defers its runs to it, so a roost session woken for the loop stays up doing nothing until the wait is cancelled; one process per session is assumed (as for waits); a loop runs only while its session is open (print mode does not arm it); a prompt typed during async preflight may be overtaken by a due run (the person's message then waits or steers as usual); the start gate stops accidents and a model that tries, not one that unsets the variables.
- **Guide**: this entry and [Loops](loop.md).

## checks

- **Gives**: after a turn that changed something, the project's own check commands (`checks.commands`: type checker,
  linter) run once and the model gets the errors that are new since the last check, before its next request. See
  [Checks after edits](checks.md).
- **Depends on**: no other unit. The extension API: `tool_call` events carrying the tool's `effect` and `toolCallId`,
  `tool_result`, `session_start` and `session_shutdown`, the `turn_end` boundary returning `custom_message` drafts
  (`{ entries: [...event.entries, draft] }`), `pi.registerMessageRenderer`, `pi.getSettings()`, `ctx.signal`,
  `ctx.ui.setStatus`. One core change: `TurnEndEvent.terminated` (true when every tool result of the turn asked to end the
  run, so no request follows), filled from `AgentTurnContext.terminated`, which the agent loop sets from the tool
  batch's `terminate` result (`xpi-agent-core` `agent-loop.ts`, `types.ts`; `core/agent-session.ts`
  `_dispatchTurnEndBoundary`; `core/extensions/types.ts`). Without it the extension would also check on a turn that ends
  the run, and the message would reach no model.
- **Copy (one unit)**: `coding-agent/src/extensions/checks/` (`index.ts`, `runner.ts`, `parse.ts`, `render.ts`). It
  imports `core/settings-defaults.ts`, `utils/shell.ts` (`killProcessTree`) and `xpi-tui` (`Box`, `Text`, for the renderer).
- **Rewrite**: the settings namespace `checks.*` (`core/settings-schema.ts`, `core/settings-defaults.ts`).
- **Verify**: `test/checks-runner.test.ts`, `test/checks-parse.test.ts`, `test/suite/checks.test.ts` and
  `test/suite/checks-tsc.test.ts` (vitest, singly); in xpi-agent-core, the `terminated` tests in `test/agent-loop.test.ts`.
- **Linux**: each command runs through the shell in its own process group, which is killed on timeout, abort and shutdown.
  **macOS**: the same (the group is stopped first, then killed, by `killProcessTree`). Windows: `taskkill /T`.
- **Guide**: this entry and [Checks after edits](checks.md); there is no separate checks porting guide.

## protect

- **Gives**: the file tools cannot read secrets (`.env`, private keys) or write protected paths (`.git/`,
  `node_modules/`); patterns are gitignore patterns in the `protect.secret` and `protect.readOnly` settings; `/protect`
  shows the rules and switches them off and on for a session. Before `bash` runs, the command text is read for the usual
  ways of writing a file (redirections, `tee`, `cp`, `mv`, `rm`, `sed -i`, ...) and, for secrets, of reading one (`cat`,
  `grep`, `source`, ...), and a call with a protected target is blocked; `protect.bash` switches that part off and
  `protect.bashExempt` (default `node_modules/`) lets bash write read-only paths. A guard against mistakes, not a security
  boundary. `git` is read too (a subcommand that is not known to only read counts as a write to the directory git runs
  in, to `--git-dir`/`--work-tree` values and to `GIT_DIR` and friends, also through `env` and `export`), and a
  built-in extension can register whole directories with `registerProtectedDirs` that the settings cannot lift (protect adds the
  memory store's directories itself). See
  [Protected paths](protect.md).
- **Depends on**: no other unit. The extension API: `tool_call` events carrying `effect`, `toolName` and `input` (the
  bash tool's string `command`) and returning `{ block: true, reason }`, `session_start`, `pi.getSettings()`,
  `pi.registerCommand`, `ctx.ui.notify`. One core change in `core/settings-manager.ts`: `deepMergeSettings` concatenates
  the `protect.secret`, `protect.readOnly` and `protect.bashExempt` lists of the user and project layers (user first)
  instead of the project replacing the user's list (`mergeProtect`, like `mergeDefaultTools`). Without it a project's
  list would drop the user's.
- **Copy (one unit)**: `coding-agent/src/extensions/protect/` (`index.ts`, `match.ts`, `dirs.ts` (the registry of protected
  directories: leave it out and drop the three lines of `readRules`, `directoryRules` and `/protect` that use it if no
  extension registers directories), and for the bash check `shell.ts` and `bash-check.ts`). It imports `core/settings-defaults.ts` (the default lists), `core/tools/path-utils.ts`
  (`resolveToCwd`) and the `ignore`, `minimatch` and `brace-expansion` packages. Leave `shell.ts`, `bash-check.ts`, the
  `bash` branch of the `tool_call` handler and the `protect.bash*` settings out to port the file-tool protection alone.
- **Rewrite**: the settings namespace `protect.*` (`core/settings-schema.ts`, `core/settings-defaults.ts`). If your shell
  tool is not named `bash` or has no `command` input, change the `event.toolName === "bash"` branch.
- **Verify**: `test/protect-match.test.ts`, `test/protect-shell.test.ts` (the command reader, pure), `test/protect-bash-check.test.ts`,
  `test/suite/protect.test.ts` and the `protect` cases of `test/settings-manager.test.ts` (vitest, singly).
- **Linux**: the real path of a symlink is matched too; the bash reader targets POSIX shell text (the reference platform).
  **macOS**: the same, with case-insensitive matching, the `/tmp` to `/private/tmp` real path handled by matching the real
  path against the real project root, and `sed -i '' ...` (BSD sed takes the suffix as a separate word) understood. Windows:
  case-insensitive; drive, UNC and `\\?\` paths are rewritten to `/` paths without a colon before matching; the `bash` tool
  runs Git Bash there and is read the same way, `powershell` is not read.
- **Guide**: this entry and [Protected paths](protect.md); there is no separate protect porting guide.

## memory

- **Gives**: long-term memory kept in a git repository under the agent directory (`memory/`): the model saves, replaces, removes and lists memories through a codemode namespace (`tools.memory__save`, `memory__remove`, `memory__list`); every write passes a gate (shape, index line cap, forbidden characters and prompt markup, secrets, evidence: a `told` memory must quote text the owner typed, recorded from the `input` event outside pasted spans), is one commit with trailers, and is undoable; the index is delivered once as a frozen appended message that resume, fork and compaction reuse from the transcript, so the prompt cache prefix never moves; a session that took in outside content (web tools, any MCP tool) cannot save `observed` memories, they wait in `pending/` for `/memory review`; before the write, spec 03's stages check the save against what is known: lint (a feedback memory needs Why and How to apply, a project memory that states the present an absolute date, no relative time, no progress log in a project memory), `audience` (a rule for everyone is refused and pointed at the instruction file), the loaded instruction files (4-gram coverage, no tokeniser), and one `ctx.complete` call (`memory.dedup.model`, default `haiku`) that judges whether the owner's quote supports the memory and whether it repeats or contradicts a saved one (`replaces` or `distinct` to proceed), with word overlap as a warn-only fallback tagged `no model check` (a `told` save of a session that read outside content is refused instead when the judgement did not run); a store guard (a HEAD record outside the store checked before every write) refuses writes after a commit made behind the extension's back; `/memory` (list, show, edit, undo, log, purge, review, restore, tidy, promote, adopt), where `promote` moves a proven memory into an instruction file; and spec 04's staleness: anchors (paths a memory names, checked with `stat` when a new session builds its index), review dates by memory type with state words shortening them, the marks `(unverified: ...)`, `(review due)` and `(suspect)` frozen with the index, `memory__flag` and `memory__confirm`, a notice (and one appended `memory-reminder` message) when the model says it will remember and saves nothing (needs `before_agent_start`, `agent_end` with `willRetry`, `message_end` and an append-after-next-prompt message path), an archive of unconfirmed `observed` memories at session start, `usage.json` fed by a `read` hook, and `/memory tidy` (merges and removals proposed by a model into a worktree of the store, merged fast-forward by the owner). See [Long-term memory](memory.md).
- **Depends on**: protect (the store's directories are guarded by protect itself, and its `git`/`env` reading of bash commands keeps the model from committing into the store) and, for the evidence rule, the [pasted spans](#pasted-spans) core change. `git` on the `PATH` (`/memory tidy` also needs `git worktree`, git 2.5 or later; the archive date uses `git log --format=%cs`, git 2.21 or later). The staleness features need a host `tool_call` event that carries the tool name and input (the usage hook counts `read` calls of memory files; it never blocks) and a way to stat paths of the session's checkout.
- **Copy (one unit)**: `coding-agent/src/extensions/memory/` (`index.ts`, `paths.ts`, `format.ts`, `neutralise.ts`, `secrets.ts`, `evidence.ts`, `said.ts`, `git.ts`, `store.ts`, `gate.ts`, `lint.ts`, `lint-words.ts`, `audience.ts`, `instruction-files.ts`, `dedup.ts`, `overlap.ts`, `nomodel.ts`, `promote.ts`, `errors.ts`, `startcheck.ts`, `taint.ts`, `pending.ts`, `inject.ts`, `commands.ts`, `settings.ts`, `runtime.ts`, `claim.ts`, `anchors.ts`, `review.ts`, `state-words.ts`, `staleness.ts`, `archive.ts`, `verdicts.ts`, `usage.ts`, `usage-hook.ts`, `live.ts`, `tidy.ts`); the `memory` block of `core/settings-defaults.ts` and `core/settings-schema.ts`; the registration line in `extensions/index.ts`; the `memoryStoreDirs` function of `extensions/protect/dirs.ts` with the protect reason texts for it; the `/memory` row of `extensions/roost/commands.ts`.
- **Rewrite**: the agent directory (`getAgentDir()`), the settings namespace `memory.*` (read from user settings only: use your host's user-only accessor), the namespace text if your host names tools differently, and the interface lines (`ctx.ui.notify`).
- **Verify**: `test/memory-units.test.ts`, `test/memory-store.test.ts`, `test/memory-claim.test.ts`, `test/memory-staleness.test.ts`, `test/memory-tidy.test.ts`, `test/suite/memory.test.ts`, `test/suite/memory-staleness.test.ts`, the memory cases of `test/suite/protect.test.ts` and `test/protect-bash-check.test.ts` (vitest, singly); the measuring tool is the memory eval (`npm run eval:memory -- --selftest` offline; real models by hand).
- **Linux**: the reference platform: POSIX `sed` and `grep` are used by `/memory purge` (`git filter-branch --tree-filter/--msg-filter`), and `process.kill(pid, 0)` decides whether a lock is stale. **macOS**: the same (BSD `sed -E` is used). Windows: not verified; `purge` needs a POSIX shell (Git Bash).
- **Known limits**: the evidence rule does not know text pasted inside `$EDITOR`; a shell that fetches (`curl`) does not taint; a purged memory's text stays in session files (the command lists them); a store with a remote keeps the old history there; an anchor proves only that a path exists (a renamed identifier inside the same file is not noticed); a long session works from the marks and ages of its first request; `grep`, `ls` and `bash cat` of a memory file are not counted as reads; an unreadable `usage.json` is never rewritten (counts pause until it is removed); in a session that took in outside content the flag of a `told` memory is held in `pending/` until accepted; `/memory tidy` sends memory bodies to its model.
- **Guide**: this entry and [Long-term memory](memory.md); there is no separate porting guide.

## Claude skills

- **Gives**: with `claudeSkills` on, the skills the user already has in Claude Code (`~/.claude/skills` and the skills of enabled plugins) are listed and loaded like native ones: native skills win name clashes, plugin skills are renamed `<plugin>-<name>` when theirs is taken, `user-invocable`, `when_to_use` and `argument-hint` are honoured, `/skill:<name>` replaces `$ARGUMENTS`, `$N`, `${CLAUDE_SKILL_DIR}` and the other variables (no shell is ever run), and one static paragraph tells the model what Claude tool names mean here. See [Skills from Claude Code](skills.md#skills-from-claude-code).
- **Depends on**: no other unit. A core change, not an extension: the skills loader, the system-prompt builder, `/skill:` expansion and the command lists.
- **Copy (core change)**: `coding-agent/src/core/claude-skills.ts` (discovery, settings merge, substitution; it imports only `utils/paths.ts`, `core/diagnostics.ts`, `core/source-info.ts` and `core/footer-data-provider.ts` for the git root); in `core/claude-tool-names.ts` `CLAUDE_ONLY_TOOLS` and `claudeToolNamesParagraph()`; in `core/skills.ts` the `Skill` fields (`userInvocable`, `argumentHint`, `claude`), `loadSkillFromFile`'s Claude branch, `addClaudeSkills` in `loadSkills`, the listing `<note>` and `skillCommandDescription`; in `core/system-prompt.ts` the paragraph appended to the skills section; in `core/agent-session.ts` the `user-invocable` gate and the substitution in `_expandSkillCommand`; in `core/resource-loader.ts` the `claudeSkills` option of `loadSkills` (not passed under `--no-skills`); `claudeSkills` in `core/settings-schema.ts`, `settings-defaults.ts` and `getClaudeSkills()` in `settings-manager.ts`; the `user-invocable` filter and the description in `modes/interactive/interactive-mode.ts` and `modes/rpc/rpc-mode.ts`.
- **Rewrite**: the settings namespace and where the user's and the project's settings are kept apart (the project can only switch a source off); the tool names in `BUILTIN_TOOL_MAP` and the paragraph if your tools are named differently.
- **Verify**: `test/claude-skills.test.ts`, `test/claude-skills-order.test.ts`, `test/claude-skills-commands.test.ts`, `test/suite/agent-session-claude-skills.test.ts` (vitest, singly; they use a fake home and `CLAUDE_CONFIG_DIR`, never the real `~/.claude`).
- **Linux**: `~/.claude` is read as plain files; `CLAUDE_CONFIG_DIR` overrides it. **macOS**: the same. Windows: the home directory differs; nothing else.
- **Guide**: this entry and [Skills from Claude Code](skills.md#skills-from-claude-code); there is no separate porting guide.

## pasted spans

- **Gives**: an extension's `input` handler can tell what the user typed from what they pasted. The editor records the range of every paste (short or long), the ranges follow edits and undo, and they travel with the message on every way of sending it (Enter, Alt+Enter, queued during streaming or compaction, submitted during startup); Ctrl+V pastes, history recall, yanks, `setEditorText`, fork and tree text count as pasted too as `PromptOptions.pastedSpans` to `InputEvent.pasted`; the first message of the command line marks its stdin and `@file` parts the same way. `pi.getGlobalSettings()` gives the user-level settings only, for a setting a repository must not change. See [Extensions](extensions.md#input).
- **Depends on**: no other unit. A core change, not an extension: the editor (`xpi-tui` `Editor`), the session and the extension runner.
- **Copy (core change)**: `xpi-tui/src/paste-spans.ts` (span arithmetic) and the paste tracking in `xpi-tui/src/components/editor.ts` (`shortPastes`, `syncPasteRanges`, `expandWithSpans`, `getExpandedSubmission`, `setText(text, { pastedSpans })`, `insertPastedText`, the `onSubmit(text, { pastedSpans })` call and the snapshots of undo); `onSubmit` and `getExpandedSubmission` in `xpi-tui/src/editor-component.ts`; in `core/agent-session.ts` `PromptOptions.pastedSpans`, the `pastedSpans` argument of `_runInputHandlers` and the options of `steer()`/`followUp()`; in `core/extensions/runner.ts` the `pasted` argument of `emitInput`; `InputEvent.pasted` and `getGlobalSettings` (types, `loader.ts`, `runner.ts`, `agent-session.ts` action wiring) in `core/extensions/`; in `modes/interactive/interactive-mode.ts` the submit handler (`trimWithSpans`), `handleFollowUp`, the compaction queue, the dequeue, the external editor and editor swap, and `getUserSubmission`; `cli/initial-message.ts` and the first-message wiring in `main.ts` and `modes/print-mode.ts`.
- **Rewrite**: how your editor records ranges (any structure works that keeps ranges through edits, undo and the submit trim), and the submit paths of your front end.
- **Verify**: `packages/xpi-tui/test/editor-paste-spans.test.ts` (`node:test`), `test/interactive-mode-pasted-spans.test.ts`, `test/suite/pasted-spans-session.test.ts` (which also covers `getGlobalSettings`), `test/initial-message.test.ts`, `test/print-mode.test.ts` (vitest, singly).
- **Linux**: no platform difference. **macOS**: the same.
- **Known limit**: a draft that goes through `$EDITOR` keeps its ranges only conservatively (a touched range grows to cover its replacement, text pasted inside `$EDITOR` is not recognised); a replacement editor component that ignores `setText(text, { pastedSpans })` loses them; rpc and SDK callers set `pastedSpans` themselves.
- **Guide**: this entry and [Extensions](extensions.md#input); there is no separate porting guide.

## web

- **Gives**: `web_search` (a provider chain with fallback, keyless by default), `web_fetch` (page to markdown, PDF to
  text, GitHub repositories, files, issues and pull requests through `git` and `gh`, Jina Reader fallback, private networks
  refused), `web_read` (stored content by handle, paged or searched) and `web_check` (sources and passages for a claim).
  Read tools for the model and for codemode scripts. See [Web search and fetch](web.md).
- **Depends on**: no other unit. Host capabilities: tool registration with `effect`, `outputSchema`, `structuredContent`
  and `prepareArguments`; `pi.appendEntry` and `ctx.sessionManager.getEntries()`; `session_start`, `session_tree`,
  `session_shutdown`; a settings reader that gives the user's and the project's files apart; a resolver for `$NAME` and
  `!command` values; a model registry for OpenAI and Kimi search (optional); the host's HTTP dispatcher options (for
  `httpProxy`). Two small core changes in `core/http-dispatcher.ts`: `createHttpDispatcherOptions` (the options of the
  global dispatcher, now one function) and the exported `withUndiciErrorListener`. On Node, `xpi-web` calls undici's
  own `fetch`, so the process's `fetch` can be anything. On Bun, `undici` is Bun's stub (agents without `close`,
  `dispatcher` ignored): no dispatcher is created, the connect-time address check does not run, and Bun's own `fetch`
  applies the proxy variables.
  For GitHub URLs, optionally: `git` and `gh` on the `PATH`, and a process API that starts a command without a shell and
  kills its process group.
- **Copy (one unit)**: `packages/xpi-web/` (`src/`, `LICENSE`; dependencies `defuddle`, `@mozilla/readability`,
  `linkedom`, `turndown`, `unpdf`, `p-limit`, `undici`, pinned) and `coding-agent/src/extensions/web/` (`index.ts`,
  `settings.ts`, `credentials.ts`, `tools.ts`; the Explore and Plan agent files and the tool map in the subagent unit name the tools), registered in `src/extensions/index.ts` as `builtin:web`
  (`replaceable: true`). The `web` block of `src/core/settings-schema.ts` and `schemas/settings.schema.json`.
- **Rewrite**: the settings namespace `web.*`, the cache directory (`<agent dir>/web`), the `XPI_OFFLINE` check, the
  tool names and their prompt snippets, the package name in imports.
- **Verify**: `npm test` in `packages/xpi-web`, `test/web-extension.test.ts` and `test/web-subagent.test.ts` in coding-agent (vitest, singly; all
  offline). A real-model run is by hand: `npm run test:web:real` after `npm run build`.
- **Linux**: the reference; no native dependency (PDF text is pdfjs in JavaScript). **macOS**: the same; fake-IP proxies
  answer in `198.18.0.0/15`, which the network rules allow. GitHub URLs need `git` or `gh`: on Linux and macOS they are
  usually there (`brew install gh` on macOS); on Windows they are often missing, and then a GitHub URL is fetched as a page
  with a note. A clone goes under `<agent dir>/web/github`; a stale one is recognised through `/proc` on Linux and
  `kill(pid, 0)` elsewhere. Windows: pages work the same. **Bun binaries** (all platforms): linkedom's optional
  `require("canvas")` is left external (`--external canvas` in `scripts/build-binaries.sh`); the network rules are the
  pre-request and per-redirect checks only (no DNS rebinding check), as upstream.
- **Guide**: [Porting the web tools](web-porting.md) (the package API, the extension files, host capabilities, what to
  rewrite, verification, bundling) and [Web search and fetch](web.md) (the user docs).

## roost

The `packages/xpi-roost` package, one unit: the daemon (`src/daemon/main.ts`), the PTY host (`src/host/main.ts`), the
command line (`src/cli.ts`) and their library (`src/lib/`), plus the hub (`src/hub/`, its own entry point
`xpi-roost/hub`). Schedules and the login service are part of it: `daemon/main.ts` imports `lib/schedules.ts`, and
`cli.ts` imports `lib/schedule.ts` and `lib/service.ts`. It imports nothing of xpi outside `src/hub/`.

### roost core

- **Gives**: background sessions: a daemon per agent directory that runs sessions in PTYs held by host processes, and
  the `xpi roost` command line (`ls`, `attach`, `logs`, `log`, `reply`, `stop`, `rm`, `respawn`, `restart`, `daemon ...`). See
  [Background Sessions](roost.md). Waiting rows (spec 02): a report with `waitingFor: "wake"` and `wake` stores `wakeAt`
  (state, durable), the daemon ends the worker meanwhile and starts it again at `wakeAt` (`armWake`/`fireWake`/`noteWake`
  in `daemon/main.ts`, rebuilt in `loadJobs`); see [A session that waits](roost.md#a-session-that-waits). The daemon also
  has an event sink (`lib/sink.ts`) and a notifier (`lib/notify.ts`: `roost.notifyCommand`, see [Notify me](roost.md#notify-me))
  and the daemon's part of cross-session messaging (`lib/xsession*.ts`, the `xs-*` ops: xsession, the guide's
  "Phase 3"), whose session side is the [xsession](#xsession) unit.
- **Depends on**: no other unit, and nothing of the host agent. Host capabilities: node-pty, unix sockets, detached
  child processes, and a CLI that can start a session from an argv with a session file (`buildLaunch`,
  `lib/dispatch.ts`).
- **Copy (one unit)**: `packages/xpi-roost/` (`src/lib`, `src/daemon`, `src/host`, `src/cli.ts`, `src/hub`,
  `src/index.ts`, `src/session.ts`).
- **Rewrite**: the names that carry the host (state dir `<agent dir>/xpi-roost/`, runtime dir names, `ROOST_*`
  variables, the worker's argv and flags), listed in "What to copy and what to rewrite" of the roost guide; the caller
  of `runRoostCli` (agent directory, daemon and host entries, detach key).
- **Verify**: `npm run test:roost` in `packages/xpi-roost` (real daemons and PTYs, no model).
- **Turn off the notifier**: leave `roost.notifyCommand` unset (the default). The `xs-*` ops stay in the daemon and are idle
  until a session joins.
- **Linux**: node-pty has no Linux prebuild and compiles at install (python3, make, a C++ compiler); CI runs
  `npm rebuild node-pty` after an install that skipped scripts. Sockets go to `$XDG_RUNTIME_DIR/xpi-roost-<key>`
  (`/run/user/<uid>` under systemd-logind), else `/tmp/xpi-roost-<uid>/<key>`; socket paths are kept to 100 bytes.
  **macOS**: there is no `XDG_RUNTIME_DIR`, so sockets go under `/tmp`; node-pty ships a prebuild whose `spawn-helper`
  can lose its execute bit, which the host sets again (`fixSpawnHelper`, `src/host/main.ts`).
- **Guide**: [Porting roost](../../xpi-roost/docs/porting.md), steps 1 to 8, "Phase 3: xsession" (the daemon's part) and "Platform notes".

### schedules

- **Gives**: `xpi roost schedule add|edit|list|run|pause|resume|rm` and the hub's `/schedule`: a task started as a new
  background session on a time rule, with catch-up, skips and retention of old runs.
- **Depends on**: the host's launch builder, given as `scheduleLaunch` to `runRoostCli` and to the hub's
  `AgentViewOptions` (the executable, the filtered environment, the stored trust decision, the model, the session
  directory with `{{run}}`).
- **Files**: `src/lib/schedule.ts`, `src/lib/schedules.ts`, `src/lib/clock.ts`, `src/hub/overlays/schedules.ts` (in the
  unit either way).
- **Wiring / turn off**: do not pass `scheduleLaunch`: `schedule add` and `edit` then refuse ("schedules cannot be made
  here", `src/cli.ts`) and the hub does not take `/schedule` (`agent-view.ts` checks `scheduleLaunch`). The daemon still
  reads `schedules.json` and runs only what is already there (none, on a new install).
- **Verify**: `test/schedule.test.ts`, `test/schedules.test.ts`, `test/schedules-overlay.test.ts` (in
  `npm run test:roost`).
- **Linux / macOS**: local time, including DST; nothing else.
- **Guide**: [Porting roost](../../xpi-roost/docs/porting.md#phase-2-schedules), "Phase 2: schedules".

### login service

- **Gives**: `xpi roost daemon install|uninstall`: the daemon starts at each login, so schedules run with no xpi open;
  `daemon status` says whether it is installed.
- **Depends on**: a per-user service manager. Useful with schedules.
- **Files**: `src/lib/service.ts`. The files are made by pure functions; the `launchctl` and `systemctl` calls are
  injected.
- **Wiring / turn off**: remove the `if (sub === "install" || sub === "uninstall")` branch and the `serviceLine()`
  calls in `cmdDaemon` (`src/cli.ts`), and the two usage lines; nothing is installed unless a user runs
  `daemon install`.
- **Rewrite**: the service names `xpi-roost-<key>.service` and `dev.xpi.roost.<key>` (`serviceName()`).
- **Verify**: `test/service.test.ts` (fakes, never the real service manager); then once by hand: `daemon install`,
  `daemon status`, `daemon uninstall`.
- **Linux**: a systemd user unit in `~/.config/systemd/user` (`Type=simple`, no `Restart=`, `KillMode=process`,
  `WantedBy=default.target`), enabled with `systemctl --user enable` and started only when no daemon runs. A user unit
  starts at login and stops when the last session ends, and logind then removes `/run/user/<uid>` with the sockets;
  `loginctl enable-linger <user>` keeps both without a login. The unit keeps the runtime directory of the terminal
  that installed it (`ROOST_RUNTIME_DIR`, else `$XDG_RUNTIME_DIR`); a shell without `XDG_RUNTIME_DIR` (some `su` or
  `ssh` sessions) looks under `/tmp` and is told `other_runtime_dir`. **macOS**: a launchd agent in
  `~/Library/LaunchAgents` (RunAtLoad, no KeepAlive, AbandonProcessGroup) loaded with `launchctl bootstrap gui/<uid>`;
  `launchctl bootout` stops the daemon it started, so uninstall starts it again outside the service.
- **Guide**: [Porting roost](../../xpi-roost/docs/porting.md#phase-2-schedules), "The login service", and
  "Platform notes".

## roost adapter

`coding-agent/src/extensions/roost/`, one unit (it imports only its own files, `xpi-roost`, `xpi-roost/session`,
`xpi-roost/hub`, `xpi-tui` and host files: `cli/args.ts`, `config.ts`, `core/`, `modes/`). It needs the roost unit.
`index.ts` is the wiring; the hub, the client and the `--bg` path load lazily (`hub.lazy.ts`, `cli.lazy.ts`,
`background.ts`), so an ordinary session loads only `xpi-roost/session` (the session write lock).

### roost session side

- **Gives**: `xpi --bg "<task>"`, `/bg`, `/background`, `/bg-fork`, `/agents`, the left arrow into the hub, the worker
  role that reports a session's state to the daemon, and the session write lock.
- **Depends on**: the roost unit. Extension events (`session_start`, `session_shutdown`, `session_info_changed`,
  `session_tree`, `agent_start`, `agent_settled`, `message_end`, `tool_execution_start`/`end`,
  `ui_prompt_start`/`end`, `session_before_compact`, `session_compact`, `session_compact_failed`, `model_select`,
  `thinking_level_select`, `continue_skipped`), `pi.registerFlag` (`--bg`, `--bg-name`), `pi.registerCommand`, `pi.sendUserMessage`,
  `pi.events` (`WAIT_EVENT` from the waits unit; `core/waits.ts` for the pending wait it reports).
- **Copy (one unit)**: `coding-agent/src/extensions/roost/`, `index.ts` included; `getRoostEntries()` in `config.ts`.
- **Rewrite**: the whole adapter is host code; keep its contracts (the job identity variables, the report ops, the
  session lock next to the session file).
- **Wiring / turn off**: `pi.registerFlag("bg", ...)` and `pi.registerFlag("bg-name", ...)` in `index.ts` (`--bg`);
  `registerForeground(pi)` (`/bg`, `/background`, `/bg-fork`, the left arrow).
- **Verify**: `test/roost-*.test.ts` in coding-agent, one file at a time with vitest.
- **Linux / macOS**: as roost core; on Windows the commands say background sessions are not supported.
- **Guide**: [Porting roost](../../xpi-roost/docs/porting.md), steps 2 to 5 and "What the host agent must have".

### roost hub

- **Gives**: the full-screen hub (`/agents`, `xpi roost hub`): every session, peek, reply, attach, start new ones,
  presets, the log, `/schedule`.
- **Depends on**: the roost unit's `xpi-roost/hub` entry and a TUI library with what `xpi-tui` gives it (or a rewrite
  against `RoostPort`, `src/hub/roost-port.ts`); the session side for xpi sessions' states (working, waiting) and the
  slash commands in peek. Everything about the host comes in `AgentViewOptions`: `connect`, `launch`, `launchShell`,
  the detach key, models, presets, resume, `builtins`, `scheduleLaunch`.
- **Files**: `packages/xpi-roost/src/hub/`; in the adapter `hub-options.ts`, `open-view.ts`, `hub-main.ts`,
  `hub.lazy.ts`.
- **Wiring / turn off**: `pi.registerCommand("agents", ...)` in `index.ts`, the `hub` option of `runRoostCli` (none:
  `xpi roost hub` is not available), and the left arrow in `foreground.ts`.
- **Verify**: `test/agent-view.test.ts` in xpi-roost; `test/roost-hub-pty.test.ts` and `test/roost-hub-options.test.ts`
  in coding-agent.
- **Linux / macOS**: as roost core.
- **Guide**: [Porting roost](../../xpi-roost/docs/porting.md), step 6.

### xsession

- **Gives**: `ListAgents` and `SendMessage` between this user's xpi sessions on one machine, the inbound setting and
  `/inbox`, receipts and idle notices, and the daemon's `notifyCommand`.
- **Depends on**: the roost unit (daemon, `xpi-roost` client), the roost adapter's worker role (it carries `xs-join`),
  and the subagent unit's `SendMessage` (the tool it extends, through the process-wide slot `Symbol.for("xpi.xsession")`).
  Host capabilities: unix sockets, a way to add a custom message at the end of the conversation as a steer, as a new
  turn, and for the next turn, and a `tool_result` hook, an `input` hook and a request-time hook that sees every message
  of the conversation (the `context` event) and can rewrite text, and a way for the worker's reply queue to tell the
  extension that the owner replied.
- **Files**: `xpi-roost/src/lib/xsession*.ts`, `sink.ts`, `notify.ts`, the `xs-*` ops of `daemon/main.ts`, `callers.ts`;
  `coding-agent/src/extensions/xsession/` (`index.ts`, `settings.ts`, `register.ts`, `tools.ts`, `slot.ts`, `wrap.ts`,
  `escape.ts`, `deliver.ts`, `chain.ts`, `inbox.ts`, `render.ts`, `child.ts`, `link.ts`, `preview.ts`); the touch points
  in `subagent/send-message-tool.ts` (the session branch and the union output schema), `subagent/index.ts` (publishes
  agents and the resolver in the slot), `subagent/runner.ts` (the child's delegation), `roost/worker.ts` (join, the
  `xsession` capability and the owner-input signal in `ReplyQueue`), `roost/foreground.ts` (the `/bg` hand-off blocks
  deliveries), `roost/commands.ts` (`/inbox`), the hub row (`xpi-roost/src/hub/agent-view.ts`, `✉ N`), and
  `core/settings-schema.ts`, `settings-defaults.ts`. It must be registered before the relay built-in in
  `extensions/index.ts`.
- **Wiring / turn off**: `-builtin:xsession`, `--no-xsession` or `xsession.enabled: false` removes the tools, the
  registration and the escape handlers (`context_with_system`, `tool_result` and `input`); the daemon's ops stay and are
  idle. Drop `notifyCommand` by leaving it unset.
- **Rewrite**: the tag names, `roost:` addresses, the settings block name, the trust paragraph (it names xpi, `AGENTS.md`
  and protect), `SendMessage`/`ListAgents` if the host has other tool names. To add an MCP facade, wrap the ops
  `xs-list`, `xs-send`, `xs-inbox`, `xs-release` in tools; nothing else needs to change.
- **Verify**: `npm run test:roost` (the daemon tests), the coding-agent files `test/xsession-*.test.ts` and
  `test/suite/xsession-*.test.ts` one at a time with vitest, and by hand the real-model script under
  `test/xsession-eval/` (never run in CI).
- **Linux**: sockets as roost core; nothing else. **macOS**: nothing else.
- **Guide**: [Porting roost](../../xpi-roost/docs/porting.md), "Phase 3: xsession".

## Adding a component

A new portable feature adds its entry here, in the same shape and with Linux first, and updates its detailed guide in
the same change (see `AGENTS.md`). Say whether it is a unit or an option of one, and name its wiring lines.
