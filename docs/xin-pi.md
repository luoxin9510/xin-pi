# xin-pi

xin-pi is an independent fork of [pi](https://github.com/earendil-works/pi) by earendil-works (MIT; the original
copyright notice is kept in `LICENSE`). It follows its own course: upstream is never merged, only read and ported from.
This document is the single place that says what differs from upstream pi and how to keep up with it. Paths are
relative to the repo root; `coding-agent/` stands for `packages/xpi-coding-agent/`.

## Product line

- Platform support: macOS and Linux. 2026-12-12: removed the Windows peripherals (the `packages/xpi-tui/native/win32`
  helper and its `build:native:win32` scripts, `xpi-test.bat`/`xpi-test.ps1`, and `bash-close-hang-windows`, the one test
  that runs only on Windows), the browser smoke check
  (`check:browser-smoke`, its entries and the pre-commit branch) and the GitHub `npm-audit.yml` workflow
  (`scripts/npm-audit.mjs` stays; run it with `npm run check:audit`). The win32 branches in shared source (`shell.ts`,
  `paths.ts`, keybindings and so on) and the win32 cases inside shared test files are kept on purpose: they are conflict
  hot spots when porting upstream commits, and deleting them only raises the porting cost. Without the win32 native
  module the clipboard falls back to the existing no-helper path.
- Command `xpi` (`bin.xpi` and `piConfig.name: "xpi"` in `packages/xpi-coding-agent/package.json`). The config directory
  stays the shared `~/.pi/agent` (and `.pi/` in projects); override the agent dir with `XPI_CODING_AGENT_DIR` and the
  session dir with `XPI_CODING_AGENT_SESSION_DIR`.
- Packages are unscoped `xpi-*`, directory name equal to package name: `xpi-ai`, `xpi-agent-core`, `xpi-tui`,
  `xpi-coding-agent`, `xpi-codemode`, `xpi-mcp`, `xpi-schema`, `xpi-telemetry`, `xpi-roost`, `xpi-relay`, `xpi-graph`, `xpi-web`. All share one
  version. Only `xpi-coding-agent` (the CLI, a self-contained bundle) is published to npm; see [Releasing](#releasing).
- `xpi-roost` (private) is pi-roost's daemon, PTY host and library, ported for background sessions (specs:
  `.scratch/xpi-roost/01-roost-core.md`, and `02-schedules.md` for schedules and the login service). It imports nothing
  of xpi: the caller gives it the agent directory and the daemon and host entry files, and they travel to the daemon,
  hosts and sessions in `ROOST_*` variables. State is in `<agent dir>/xpi-roost/`, sockets in a runtime directory keyed
  by the agent directory, settings in the `"roost"` section of `settings.json`. Its README, `docs/protocol.md`,
  `docs/port-inventory.md` and `docs/porting.md` (how it works, phase 2's schedules, what was left out) describe it. The
  hub is its own entry, `xpi-roost/hub` (`src/hub/`, drawn with `xpi-tui`, the only xpi package xpi-roost imports, and
  only there): xpi supplies the daemon connection, the detach key, how sessions launch, models, presets and the command
  table (`AgentViewOptions`).
- `xpi roost <subcommand>` (user docs: [CLI](../packages/xpi-coding-agent/docs/cli.md#background-session-commands)) is
  dispatched in `coding-agent/src/main.ts` next to `xpi mcp`, through `src/extensions/roost/cli.lazy.ts`. The commands
  live in `xpi-roost/src/cli.ts` (`runRoostCli`); `src/extensions/roost/cli.ts` supplies the agent directory, the entry
  files (`getRoostEntries()` in `config.ts`), the detach key (a matcher over the user's `app.suspend` binding: the
  library has no key of its own) and the message for Windows. Without node-pty only what
  starts a session process is refused (`respawn`, `attach` to a session that is not running: xpi-roost's
  `ptyInstalled`). The daemon runs as `node <roost-daemon.js>`.
- Bundle: `scripts/build-coding-agent-bundle.mjs` builds `roost-daemon.js` and `roost-host.js` from xpi-roost's built
  `dist/daemon/main.js` and `dist/host/main.js` into the chunk directory, next to `config.ts`'s chunk, where
  `resolveRoostEntries` looks for them (like `codemode-worker.js`). Unbundled runs resolve `xpi-roost/daemon` and
  `xpi-roost/host` (their `dist`). xpi-roost is a `devDependency` of coding-agent and is inlined, `@xterm/headless` and
  `@xterm/addon-serialize` too (pure JS, in the host entry only). node-pty is the one external; the build fails if
  any output other than the host imports it. `npm run build` builds xpi-roost (`tsc -p tsconfig.build.json`) before
  coding-agent, and `check-entry-graphs.mjs` budgets its five entries (`.`, `./session`, `./hub`, `./daemon`, `./host`),
  each forbidden to pull in the others; `./session` may not reach the client or anything else that connects, `./hub`
  not the daemon, the host or the command line.
- node-pty is an `optionalDependencies` entry of `xpi-coding-agent` (pinned), so an install that cannot compile it on
  Linux still succeeds; `xpi roost respawn` and `attach` to a session that is not running then say how to get it. The install lock allows its install script
  (`allowedInstallScriptPackages` in `scripts/generate-coding-agent-install-lock.mjs`, with the reason: no Linux
  prebuild), and the generator marks packages reached only through `optionalDependencies` (node-pty, node-addon-api)
  `optional: true`.
- `xpi-graph` (private) is flow control by a graph: a flow's hard rules as nodes and edges, so that a model can
  leave a node only by a declared edge (spec: `.scratch/xpi-graph/01-graph.md`; `packages/xpi-graph/README.md`).
  The package holds the pure part: the file format (`parseGraph`), the checks at load (`checkGraph`), the
  state folded from the session branch (`readState`, `exits`) and the report of a run (`report`, `formatReport`,
  `mermaid`; spec: `.scratch/xpi-graph/02-observability.md`). It imports nothing of the workspace. The built-in
  `builtin:graph` runs a graph on it.
- `xpi-relay` (private, built into `xpi-coding-agent`) holds relay's control flow, records and prompts behind a host
  interface (spec: `.scratch/xpi-relay/01-package.md`; user docs: [relay.md](../packages/xpi-coding-agent/docs/relay.md);
  `packages/xpi-relay/README.md`). It builds after `xpi-ai` and `xpi-agent-core`, whose types it reads. The state
  diagram and the transition table in `relay.md` are generated from its rows (`npm run generate:relay-docs` in the
  coding agent; a test fails when they are stale).
- App-config environment variables carry the prefix `XPI_` instead of `PI_` (`XPI_OFFLINE`, `XPI_CODING_AGENT_DIR`,
  `XPI_PACKAGE_DIR`, `XPI_SKIP_VERSION_CHECK`, ...). The list of renamed names is `ENV_VARS` in `scripts/xpi-rename.mjs`.
  CI secrets, build constants and release tooling variables keep their names.
- Removed from the monorepo: `packages/chord`, `packages/durable`, `packages/env`, `apps/p2`, `apps/p3` (coding-agent, ai,
  agent-core and tui did not depend on them), together with their build, workspace, tsconfig and CI wiring. The
  version check is skipped by default (`XPI_SKIP_VERSION_CHECK ??= "1"` in `coding-agent/src/cli/setup.ts`).
- Six built-in extensions, registered in `coding-agent/src/extensions/index.ts` and not replaceable:
  - `subagent` (`src/extensions/subagent/`, off with `-builtin:subagent`): the `Agent`, `SendMessage` and `Workflow` tools
    for codemode scripts, the script helpers (`agent`, `parallel`, `pipeline`, `phase`, `log`), saved workflows
    (`/<name>`, `/workflows`), built-in workflows (`builtin/workflows/*.js`, found last by `discoverWorkflows`, runnable
    in untrusted projects; today `/review`, which runs the built-in read-only `reviewer` agent in `builtin/reviewer.md`),
    the `fork` agent type and `/subtask`, experimental agent teams (named teammates, mailboxes, a shared task list, `/tasks`; `agentTeams` setting), the panel, `/subagents`, the `--agents` flag. Settings namespace `subagent.*`, env `XPI_SUBAGENT_*`, branches `subagent/<id>`. It was the separate
    extension pi-pipipi. User docs: [subagent.md](../packages/xpi-coding-agent/docs/subagent.md); porting contracts:
    [subagent-porting.md](../packages/xpi-coding-agent/docs/subagent-porting.md), reached from the component menu
    [porting.md](../packages/xpi-coding-agent/docs/porting.md).
  - `graph` (`src/extensions/graph/`, off with `-builtin:graph`): `/graph`, the virtual model `graph/auto` and the
    `next` tool (deferred and unlisted, called from codemode). A graph file in `.pi/graphs/` is read as a literal
    (`src/utils/literal.ts`, the parser saved workflows read their `meta` with) and never run. The state is the
    session branch: the handlers read it with the `xpi-graph` package at each use and keep nothing in memory. A
    move is entered at `agent_before_settle`, so a node never changes in the middle of a turn. A command node is
    run by the extension with the runner of `checks` (`extensions/checks/runner.ts`); an `approve` edge asks the
    user with `ui.select`; the limits of a node (`limits.ts`: `deny` on command text, `readOnly` with the matcher
    of `protect`) are applied at `tool_call` and reach subagent children through `XPI_GRAPH_LIMITS`. Every graph
    entry carries its own time (`at`), and `/graph` is the report of the branch's last run (`--json` for programs).
    The
    repository's own flows are two graphs, `.pi/graphs/dev.js` (grill, spec, build, CI, review, merge) and
    `.pi/graphs/release.js` (the release up to the tag); `test/repo-graphs.test.ts` loads them. User docs:
    [graph.md](../packages/xpi-coding-agent/docs/graph.md).
  - `relay` (`src/extensions/relay/index.ts`, off with `-builtin:relay`): the virtual model `relay/auto` (a lead model
    plans and reviews, a worker model builds), the `handover` and `handback` tools, `/handover`, `/handback`, `/relay`.
    Settings namespace `relay.*`. The logic is the private package `xpi-relay` (`packages/xpi-relay`; it imports nothing
    of the coding agent); the built-in is the adapter that implements the package's `RelayHost` on the extension API.
    The hand tools are `deferred`, unlisted tools that each role calls from codemode; every phase change is a row of
    the pure table in `xpi-relay/src/definition.ts`, on a small internal graph engine, and every transition and repair
    is a `relay.*` entry and a notification. It uses the extension API (a virtual model, the `agent_before_settle` boundary with a compaction
    draft, `context_with_system`) and three core changes made for it, each general: `ToolDefinition.listed: false`
    (unlisted tools), a nested `terminate` that ends a codemode script (`extensions/codemode/execute.ts`), and
    `AgentLoopConfig.resolveUndeclaredTool` (a direct call of a tool only scripts can reach runs as a nested call, with a
    note). User docs: [relay.md](../packages/xpi-coding-agent/docs/relay.md).
  - `xsession` (`src/extensions/xsession/`, off with `-builtin:xsession`, `--no-xsession` or `xsession.enabled: false`;
    registered before `relay`): messages between this user's xpi sessions, the session side of
    `.scratch/xpi-xsession/01-xsession.md` (the daemon's side is in xpi-roost, `lib/xsession*.ts`). `ListAgents` and the
    session branch of `SendMessage`; the subagent extension owns `SendMessage` and the two meet in a process-wide slot
    (`Symbol.for("xpi.xsession")`, `slot.ts`) that both fill in their factory; with `-builtin:subagent` xsession registers a
    sessions-only `SendMessage`, and in a non-teammate subagent child it registers the sessions-only pair from a
    delegation (`child.ts`; a teammate gets nothing from it). A foreground session registers with the daemon
    (`register.ts`: a `stat` of the socket at start, else the first tool call or owner input; the client and its secret
    live in the slot so `/reload` keeps them); a background one joins through `Reporter`'s `xs` hooks (`roost/worker.ts`
    says the `xsession` capability and the worker's `ReplyQueue` calls `slot.xsession.ownerInput(text)` and `ownerSeen()`);
    `-p` and json mode register without an inbox. `deliver.ts` turns `xs-deliver` into one `xsession-message` custom message
    (steer when busy, turn when idle, waits for dialogs, compaction and a `/bg` hand-off, acked on `message_end`, a steer
    lost to an abort rejoins as `nextTurn` on the owner's next prompt); receipts are `nextTurn`, idle and ended notices are
    pushed. `wrap.ts` is the only place that builds the wrapper and notice bytes; `escape.ts` neutralises the tag at
    `context_with_system`, `tool_result` and `input` (the owner marks of the reply queue are a multiset with a 10 s lapse);
    `chain.ts` keeps the hop count and rebuilds it from `getBranch()`, reading `details.hops` only; `inbox.ts` is `/inbox`.
    No core file changes: it uses `context_with_system`, `tool_result`, `input`, `pi.sendMessage` with `deliverAs`, and
    `pi.appendEntry` for the `xsession-owner` marker. Outside the extension it touches `subagent/send-message-tool.ts`,
    `subagent/index.ts`, `subagent/runner.ts`, `roost/worker.ts`, `roost/foreground.ts`, `roost/commands.ts`, xpi-roost's
    `hub/agent-view.ts` (`✉ N`) and the `xsession` settings block. Prompt cache: messages, notices and receipts are only ever
    appended, the two tools and their descriptions are static for the session, nothing is added to the system prompt, and
    the wrapper has no timestamp, so a delivery leaves the receiver's request prefix byte-identical. Not ported: other
    machines and carriers, Claude Code interop, starting a session by message, `roost_spawn`, an MCP facade. Tests:
    `test/xsession-*.test.ts`, `test/suite/xsession-*.test.ts`; by hand on real models `test/xsession-eval/`. User docs:
    [roost.md](../packages/xpi-coding-agent/docs/roost.md#messages-between-sessions).
  - `loop` (`src/extensions/loop/`, off with `-builtin:loop` or `loop.enabled: false`): `/loop <interval> <prompt>`, `/loop list`,
    `/loop stop`, self-paced loops through the `loop_next` tool (Esc stops a waiting one; `quiet.ts` folds quiet checks). State is `xpi.loop` snapshots in the session file (`src/core/loops.ts`, which also holds the grammar the
    roost command line uses to refuse a loop start from inside a session); a timer in the open session sends one message per
    run (`xpi.loop.tick`), through the busy rules in `loop/index.ts` (never steered, one catch-up, skip while the previous run
    goes). Roost: `LOOP_EVENT` and `pendingLoopWake()` (`core/loops.ts`) feed `wakeNow()` in `roost/worker.ts`, which reports the loop's wake like a wait's (no daemon change). Core changes it needed: `pi.sendMessage`/`pi.sendUserMessage` return a `Promise<SendResult>`
    (`agent-session.ts` `_sendForExtension`, `core/extensions/types.ts`), `pi.registerSessionInfo` for a `/session` section
    (`runner.ts` `getSessionInfo`, `interactive-mode.ts`), the `xpi.session.blocked` event from `roost/foreground.ts`, and
    `RoostCliOptions.refuseText` (`xpi-roost/src/cli.ts`) wired in `roost/cli.ts` and `roost/background.ts`. Spec:
    `.scratch/xpi-loop/01-loop.md`; user docs `packages/xpi-coding-agent/docs/loop.md`.
  - `upstream` (`src/extensions/upstream/`, off with `-builtin:upstream`): `/upstream`, see below.
  - `commit` (`src/extensions/commit/`, off with `-builtin:commit`): `/commit [hint] [--yes]`. It builds a prompt from
    the staged diff (`context.ts`: lockfiles stat-only, diff capped at 60k characters, the commit section of
    `AGENTS.md`/`CLAUDE.md`, the last 20 subjects), asks `ctx.complete` for `{ type, scope?, summary, body? }` with the
    model of `commit.model` (default `haiku`), opens `ui.editor`, and runs `git commit -F <temp file>`. Extension API
    only; no core change besides the settings entry. Tests: `test/suite/commit.test.ts` (faux provider, temp repo).
  - `checks` (`src/extensions/checks/`, off with `-builtin:checks`): after a turn that changed something (a `write` or
    `exec` tool ran, noted at `tool_call` by id and counted at `tool_result`), it runs the `checks.commands` settings once
    at `turn_end` and returns the new errors as a `display: true` `custom_message` draft (identity `(command, file,
    message)`, baseline taken in the background at `session_start`, the first change waits for it). `runner.ts` (shell,
    process group kill, 1 MiB cap), `parse.ts` (tsc, GitHub annotations, mypy, `path:line:col`), `render.ts` (collapsed
    TUI line). Core change: `TurnEndEvent.terminated`, from `AgentTurnContext.terminated` set by the agent loop from the
    tool batch's `terminate`. Loads in subagents. User docs: [checks.md](../packages/xpi-coding-agent/docs/checks.md).
    Tests: `test/checks-runner.test.ts`, `test/checks-parse.test.ts`, `test/suite/checks.test.ts` (fake runner),
    `test/suite/checks-tsc.test.ts` (real `tsc`), `terminated` in `xpi-agent-core` `test/agent-loop.test.ts`.
  - `protect` (`src/extensions/protect/`, off with `-builtin:protect`): at `tool_call`, a `read` or `write` effect with a
    string `path` (no `name://` scheme) is resolved with `resolveToCwd`, matched with `ignore` as the project-relative path
    (or the absolute path without its leading `/` outside the project) in two forms, the resolved path and its real
    path, each also as a directory; `secret` blocks reads and writes, `readOnly` blocks writes. The effective lists are
    the defaults (`SETTINGS_DEFAULTS.protect`), then the user's, then the project's entries, read at each call. Blocked:
    `{ block, reason }` plus a warning notification with a UI. `/protect [off|on]` shows the lists and switches a
    session-only flag, reset at `session_start`. A `bash` call (matched by `event.toolName`, direct or a codemode nested
    call) is read by `shell.ts` (a hand-written tokenizer and walker, no new dependency: redirections, `tee`, `cp`, `mv`,
    `rm`, `sed -i` also macOS `sed -i ''`, ..., reads of secret paths by `cat`, `grep`, `source`, ...; variables, `cd`, globs
    walked with `readdirSync` and `minimatch`, braces with `brace-expansion`; step-counted, an unterminated quote parses to
    nothing, an unclosed heredoc runs to the end) and `bash-check.ts` matches each access with `protectLevel`: writes at both
    levels, reads at `secret` only; `protect.bashExempt` (default `node_modules/`) lifts `readOnly` for bash writes, never
    `secret`; `protect.bash: false` skips the pattern rules and the exemption list, not the registered directories.
    `dirs.ts` is a registry (`registerProtectedDirs({ readOnlyDirs, secretDirs })`) of absolute directories guarded by
    real path with the same two levels; settings and `bashExempt` cannot lift them. `dirs.ts` is internal (not exported). `memoryStoreDirs(getAgentDir())` gives the memory store's directories (`memory/`, `memory-state/` and the sessions directory read-only, `memory/pending/` and `memory/archive/` secret), which protect itself adds on each check, so they hold in subagent children and with memory off. Protect sets `isProtectEnforcing()` (module state, true from `session_start` until `session_shutdown` or `/protect off`); the memory tools refuse to write while it is false. `shell.ts` reads `git` (global options
    `-C`/`--git-dir`/`--work-tree`/`-c`, default-deny subcommands, `GIT_DIR` and friends from prefix assignments, `env` and
    `export`) and unwraps `env NAME=v` and `env -C dir`. `powershell` and codemode `exec` are not parsed. Core change:
    `mergeProtect` in `settings-manager.ts` concatenates the three lists across layers. Loads in subagents. User docs:
    [protect.md](../packages/xpi-coding-agent/docs/protect.md). Tests: `test/protect-match.test.ts`,
    `test/protect-shell.test.ts`, `test/protect-bash-check.test.ts`, `test/suite/protect.test.ts` (faux provider, nested
    codemode write, bash cases), `test/settings-manager.test.ts`.
  - `memory` (`src/extensions/memory/`, off with `-builtin:memory`, `memory.enabled: false` or `--no-memory`; returns at once when `XPI_SUBAGENT_DEPTH` is set): long-term memory (xpi-memory specs 02, 03 and 04). The index goes in as a `before_agent_start` message with `beforePrompt: true` (stored before the first user message). `/memory undo` restores only the files its commit touched (`store.revert`) and rebuilds `MEMORY.md`. `package-manager.ts` ignores a project `-builtin:memory`. `session_start` reads the user-only `memory` settings (`getGlobalSettings()`), checks `git`, derives the project key (`paths.ts`: `<basename>-<8 hex of sha256(realpath of the main checkout)>`) and, in a persisted session, registers the codemode tools `memory__save`, `memory__remove` and `memory__list` (`exposure: "codemode"`, namespace `memory`, so the model calls `tools.memory__save`). `gate.ts` is an array of stages (`SAVE_STAGES`, `insertAfter` for later specs): context, shape, index line, characters (`neutralise.ts`, `PROMPT_TAGS` shared by the write-side refusal and the read-side replacement), secrets (`secrets.ts`), evidence, replace rules, lint (`lint.ts`, `lint-words.ts`), audience (`audience.ts`; required for a project save, `everyone` refused with the instruction file's name from the `contextFiles` cached in `before_agent_start`), instruction-file overlap (`instruction-files.ts`: character 4-grams of `normalise`d text), duplicate check (`dedup.ts`: one `ctx.complete` call with `purpose: "memory"` that judges the owner's quote and the duplicate verdict, spec 03 section 5.2 prompt and schema; any failure falls back to `overlap.ts`, which only warns, and adds the note `no model check: <kind>` that lands in the commit's `Stages` trailer; except a `told` save in a tainted session, which is refused; fields travel in nonce-tagged blocks and lines that are one of the block tags are refused), taint routing, cap of the frozen text. `GateError` is in `errors.ts` so stage modules do not import the gate. `nomodel.ts` lists the memories whose latest commit has that note (`/memory review`, `/memory` header); `promote.ts` is `/memory promote` (append under `## Rules from memory`, then remove the memory with `Promoted-To`/`Evidence` trailers). The save guidance (namespace instructions and the frozen rules) tells the model to call `memory__save` in the same turn it says it will remember. Evidence (`evidence.ts`) is matched with an NFKC offset map against the `memory-said` entries that `said.ts` writes from the `input` event (`source != "extension"`, `event.pasted` spans stored; a match overlapping a span does not count, one input only, 6 or 12 character floor). `store.ts` is the git store: one lock file, atomic writes, one commit per write (trailers `Xpi-Memory: 1`, `Session`, `Origin`, `Stages`), rollback by restoring the old bytes, the HEAD record in `<agentDir>/memory-state/head`, and the guard (`transact` refuses unless `HEAD` equals the record and the touched paths are clean). `startcheck.ts` decides which commit the frozen text is built from (confirm in a UI session, recorded commit otherwise) and gives commands the same question (`reconcileForCommand`). `inject.ts` builds the frozen text, appends it once from `before_agent_start` when the branch has no `memory-index` custom message, re-sends the recorded text after `session_compact` only when the latest copy lies before `firstKeptEntryId`, and removes the three memory message types from the compaction input in place (`session_before_compact`). `claim.ts` (decision 54): `agent_start` clears `rt.savedThisRun` (set by a successful `memory__save`, held included), `agent_end` scans the run's assistant text against `CLAIM_PATTERNS` (quotes, code and negated clauses skipped) and, with nothing saved, shows one interface line and queues one `memory-reminder` message with `deliverAs: "nextTurn"` (appended after the next user message, never a rebuild of the index; read-only memory gets the line only). `taint.ts` appends one `memory-taint` entry at the first web, MCP or `openWorldHint` call; `pending.ts` and `commands.ts` hold the `pending/` inbox (`/memory review`) and `/memory` (list, show, edit, undo, log, purge, review, promote, adopt). Spec 04 (staleness): `anchors.ts` (path extraction at save, the `stat` check with a 200 budget), `review.ts` and `state-words.ts` (periods, `dueDate`, `archiveDate`; pure, every function takes the date), `staleness.ts` (marks and the report, used once at the build and live by `/memory review` and the status line in `live.ts`), `archive.ts` (one-commit archive at session start under the lock, `restore`), `verdicts.ts` (`memory__flag`, `memory__confirm`, the owner's confirm), `usage.ts` and `usage-hook.ts` (`usage.json`, git-ignored; a `tool_call` observer counts `read` of a memory file, never blocks), `tidy.ts` (`/memory tidy`: `ctx.complete` with `purpose: "memory-tidy"`, a `git worktree` of the store, ff-only merge). The gate gained the stages `review` (after `lint`) and `anchors` (after `cap`); the frozen text gained marks and the spec 04 presentation rules (`RULES` in `inject.ts`, pinned by a snapshot test). Protect guards the directories itself (`memoryStoreDirs`). User docs: [memory.md](../packages/xpi-coding-agent/docs/memory.md). Tests: `test/memory-staleness.test.ts`, `test/memory-tidy.test.ts`, `test/suite/memory-staleness.test.ts` (spec 04; injected clock, fake `ctx.complete`), `test/memory-units.test.ts`, `test/memory-claim.test.ts` (the claim table), `test/memory-checks.test.ts` (spec 03 stages with a fake `ctx.complete`), `test/memory-store.test.ts` (real `git`, temp agent directories, a two-process lock test), `test/suite/memory.test.ts` (faux provider: prefix identity across requests, resume and fork, compaction, taint, commands). Eval: `npm run eval:memory -- --arms none,plain,memory` (the `memory` arm's fixtures are `test/memory/fixtures.ts`).
  - `web` (`src/extensions/web/`, off with `-builtin:web`, replaceable, not registered under `--offline`): `web_search`,
    `web_fetch`, `web_read` and `web_check` over the private `xpi-web` package, a hard fork of pi-web-access (spec:
    `.scratch/xpi-web/01-xpi-web.md`). GitHub URLs in `web_fetch` are `github-extract.ts` (`GitHubClones`: shallow
    clones under `<agent dir>/web/github/runtime-*`, one directory per session, removed at `session_shutdown`, stale ones
    of dead owners swept), `github-api.ts` (`gh api`, else `fetchRemoteUrl`), `github-issue-pr.ts` and `github-run.ts`
    (`git` and `gh` spawned with argument arrays in their own process group, killed on abort, closed before the call
    returns); `source-check.ts` is `web_check` (retrieval only). The built-in `Explore` and `Plan` agents list the three
    web tools and `subagent/resolve.ts` maps `WebSearch` and `WebFetch` to them. `index.ts` builds one `ResultStore` and
    one `GitHubClones` under `<agent dir>/web`, resolves the
    `web` settings per session (`settings.ts`: the user's and the project's files apart, a project may set only
    `search.order` and `fetch.jinaReader: false`, one notice for what it ignored) and keeps one checked dispatcher
    (`createWebDispatcher`, built from `createHttpDispatcherOptions()` so `httpProxy`, the proxy variables and idle
    timeouts apply). `credentials.ts` gives OpenAI and Kimi search the model registry's key. The tools are `effect:
    "read"` with `outputSchema` and `structuredContent`; stored results go to the session as `web-search-results`
    custom entries and are restored on `session_start` and `session_tree`. Core changes: `core/http-dispatcher.ts`
    exports `createHttpDispatcherOptions` (the options `configureHttpDispatcher` always used) and
    `withUndiciErrorListener`; the `web` block in `settings-schema.ts`. A subagent child has its own extension
    instance, so its handles do not open in the parent (`web_read` says so). User docs:
    [web.md](../packages/xpi-coding-agent/docs/web.md). Tests: `packages/xpi-web/test/`,
    `test/web-extension.test.ts`, `test/web-subagent.test.ts`; by hand on Haiku 5.5, `npm run test:web:real`.
  - `roost` (`src/extensions/roost/`, off with `-builtin:roost`): the session side of background sessions. In every
    session (not in a subagent child) the session write lock, `<session file>.lock`, taken at `session_start` and
    released at `session_shutdown` (DM-8: the daemon refuses to start a session on a locked file). It imports only
    `xpi-roost/session` (files and the environment) and `messages.ts`: an ordinary start connects to nothing; the lock
    costs one `ps` for the process's start time (about 2 ms) and one small file. `--bg "<task>"` and `--bg-name`
    (`background.ts`, loaded only with the flag; the flag's `validate` gives the Windows and node-pty messages
    before the start): the task goes to the daemon as a `dispatch` with `buildLaunch` and the `"roost"` settings
    (`launchSettings` reads the files: the extension API's merged settings would let a project's environment keys
    through), then xpi exits and prints the hint. In a session the daemon started (`isRoostSession`: the host's
    `ROOST_JOB_*`), the worker role (`worker.ts`, loaded only then): reports through xpi-roost's `Reporter`, the
    `ReplyQueue`, `commands.json` for the hub's peek, the detach keys (`detach-keys.ts`, from the keybindings; the left
    arrow is AGENTS.md's exemption), the recap on attach (`recap.ts`; it installs the process's SIGUSR2 handler, and
    reports say `attachSignal: true` only once it is in) and the earlier history (`earlier-history.ts`, M53, xpi's own
    message components). In every other session the foreground role (`foreground.ts`): `/bg` (`/background`),
    `/bg-fork` and the left arrow on an empty prompt (`leftArrowOpensAgents`; AGENTS.md's exemption), which hand the
    session file to the daemon through a never-written scratch session (`<agent dir>/xpi-roost/scratch/`, not locked)
    and open the hub (the dispatch goes with `requestOnce`; a lost answer is checked against the daemon's list
    before going back to the file, `dispatchHandoff` in `handoff.ts`). In both, `/agents` (`open-view.ts`,
    `ctx.ui.custom`); the hub reads xpi's commands and event bus from the runtime that loaded the extension last
    (`view-state.ts`), since a `/bg` switch makes the earlier one stale. `foreground.ts` loads light: the client,
    the launch builder (`handoff.ts`) and the hub load through `hub.lazy.ts` when used. `hub-options.ts` is what the hub
    gets from xpi (launch, resume, presets and grouping written back with `SettingsManager.setRoostSetting`, the trust
    decision by `sessionTrust`'s rule); `commands.ts` classifies xpi's slash commands for the peek (T18,
    `test/roost-commands.test.ts`); `hub-main.ts` is `xpi roost hub [dir]` (`runRoostCli`'s `hub` option). One core
    change: `SettingsManager.setRoostSetting`. User docs: [roost.md](../packages/xpi-coding-agent/docs/roost.md).
- `coding-agent/package.json`: `copy-assets` also copies `src/extensions/subagent/builtin/*.md` to
  `dist/extensions/subagent/builtin` and `builtin/workflows/*.js` to `dist/extensions/subagent/builtin/workflows`.
- `review.js` keeps its pure helpers between `// BEGIN helpers` and `// END helpers`; a workflow file cannot import, so
  `test/subagent/faults/review-workflow.test.ts` evaluates that section from the file itself and also runs the whole body
  with a fake `agent()` against a temp repository. The real-haiku check is `test/subagent/real/23-review.test.ts`.
- Running it: `npm install && npm run build`, then `node packages/xpi-coding-agent/dist/bundle/cli.js`, or from sources
  `./xpi-test.sh`. Subagent children run the same build as their parent (`src/extensions/subagent/invocation.ts`).
- Installing a local build without publishing: `npm run xpi:pack` cleans, builds and writes `dist-pack/xpi-coding-agent-<version>.tgz`
  (gitignored); install it with `npm i -g ./dist-pack/xpi-coding-agent-<version>.tgz`. The tarball is self-contained: the
  bundle inlines `xpi-ai`, `xpi-tui`, `xpi-agent-core`, `xpi-codemode` and `xpi-mcp`, so they are `devDependencies` of
  `xpi-coding-agent` and only third-party packages (29 in all, plus the optional node-pty and node-addon-api) are installed. `npm run check` fails if the built bundle imports
  an `xpi-*` package at runtime. The same tarball is what npm gets, and it works as a library (SDK) too. The repository's
  package folder is not self-contained (its `dist/index.js` imports the workspace packages); the published package is made
  from it by `scripts/coding-agent-publish.mjs`: `main` and the `"."` import point at the
  self-contained `dist/bundle/index.js`, and the declaration files of the workspace packages it refers to are copied into
  `dist/vendor/<package>/` with every `xpi-*` specifier in the `.d.ts` files rewritten to a relative path. The repository's
  own `package.json` keeps the unbundled `dist/index.js`, so workspace consumers (tests) are unchanged.
  `npm run xpi:pack` and `npm run release:local` both pack this way; `release:local` imports the SDK from an isolated
  npm install. Type checking a consumer needs `skipLibCheck: true`: the declarations also refer to packages that are not
  installed (provider SDKs, the MCP SDK, `marked`) and import JSON without import attributes. Checked with a clean
  consumer (`module: nodenext`, `strict`), including the custom message roles that `declare module` adds. Development alternative: `npm link` in
  `packages/xpi-coding-agent` after `npm run build`. Verified with a private prefix (`npm i -g --prefix <tmp> <tarball>`, then `<tmp>/bin/xpi --version`,
  `--help`, `--list-models` from another directory with `XPI_CODING_AGENT_DIR` set to a temp dir).
- `npm run build` removes `packages/xpi-coding-agent/dist` first, so files of deleted sources are never packed.
- Self-update is disabled: `xpi update --self` (and plain `xpi update`) says to reinstall xpi the way it was installed
  (npm or a rebuild from source) and exits 1; `xpi update --extensions|--models|--all` work as before. The latest-version check never runs, so
  there is no update notice (`XPI_SKIP_VERSION_CHECK` is moot). `XPI_SELF_UPDATE_COMMAND` / `selfUpdateCommand` are unused.
- Extensions written for upstream pi import `@earendil-works/*`. There are no compatibility aliases (decision 29): such an
  extension may fail to load until it is translated, see the next section.

## Keeping up with pi

xin-pi does not merge upstream. The `upstream` remote stays for reading. The fork point is
`git merge-base main upstream/main`. Upstream commits that only touch Windows peripherals (the removed `native/win32`,
`bash-close-hang-windows`, `xpi-test.bat`/`.ps1`) are SKIP; win32 branches in shared files and their mocked tests (such as
`powershell-config`, `6596-taskkill-enoent`, which run on every platform) still port normally.

1. Ask for the list: run `/upstream` in xpi (details below). It fetches, lists upstream commits since the fork point, flags
   files changed on both sides, and recommends PORT / ADAPT / SKIP for each. Read-only.
2. Port what you chose, on a branch. For a small upstream commit:
   ```bash
   git format-patch -1 <sha> --stdout > /tmp/port/x.patch      # outside the repo
   node scripts/xpi-rename.mjs /tmp/port/x.patch               # packages/ai -> packages/xpi-ai, @earendil-works/pi-ai -> xpi-ai, PI_* -> XPI_*
   git apply --check /tmp/port/x.patch && git apply /tmp/port/x.patch
   ```
   For a larger change, cherry-pick, then run the script on the files it touched, or rewrite by hand. Where a changed
   file is one of the xin-pi core changes in this document, rewrite instead of resolving conflicts mechanically.
3. `node scripts/xpi-rename.mjs --check <paths>` must be clean, then `npm run check`, then the tests of the touched
   package (see Testing). No changelog entry: xin-pi keeps none (`AGENTS.md`).

`scripts/xpi-rename.mjs` is table-driven (`PACKAGES`, `NAMES`, `ENV_VARS`, `KEEP_SCOPED`): `node scripts/xpi-rename.mjs`
rewrites the whole repo, `<path>...` only the given files or directories, `--check` reports leftovers (exit 1),
`--dry-run` lists what would change. It is idempotent, and a line containing `xpi-rename-keep` is never touched. A new
upstream package or environment variable means a new table entry. Names under `@earendil-works/` that are not ours
(`gondolin`) stay. Files that are about upstream's own names (this document, the root README, `subagent-porting.md`, `/upstream`'s
`data.ts` and its tests) are listed in `SKIP_PREFIXES` and are neither rewritten nor checked.

Translating a third-party extension that targets upstream pi (pi-roost, critic-guy, pi-mobile, ...): copy it, run
`node scripts/xpi-rename.mjs <its directory>` (imports of `@earendil-works/pi-coding-agent`, `pi-ai`, `pi-tui` and
`pi-agent-core` become `xpi-coding-agent`, `xpi-ai`, `xpi-tui`, `xpi-agent-core`; `PI_*` names become `XPI_*`), fix its
`package.json` dependencies by hand, and load it with `xpi -e <dir>` to see if it works. Nothing does this at load time.

Ports so far (`/upstream` lists every upstream commit since the fork point, ported or not; start the next survey after
the last commit below):

| PR | Upstream range | Notes |
|---|---|---|
| #92, #93 | picks from the fork point to `d36266e06` (2026-11-13, v1.5.2 and main) | one commit per item |
| this port (2026-11-29) | everything in our packages from `d36266e06` to `b9aae3596` (v1.6.0, v1.6.1, v1.7.0 and main of 2026-11-29), plus the code commits of the earlier range that #92 and #93 had not taken | one squashed commit; the upstream SHAs are in its message |
| #216 (2026-12-05) | `f9570df6c` (DeepSeek mid-conversation system messages move from `deepseek-v4-pro` to `deepseek-flash`, closes #12658; the committed data snapshot got that one flag moved and its manifest hash updated, instead of a full refresh), `21c0fea6e` (`cross-spawn` 7.1.2, GHSA-ghv9-86vm-4v8m), `1808cda60` (`minimatch` 11.0.9, GHSA-cf2h-pxjq-68xw, GHSA-hqmv-qgp3-jx75, GHSA-c859-jr93-m5j4) | lockfile and `install-lock` regenerated; changelog entries not taken (xin-pi keeps none); partial pick: the next survey still starts after `b9aae3596` |
| this port (2026-12-11) | everything in our packages from `b9aae3596` to `85d8aa110` (v1.8.0, v1.9.0, v1.9.1) | one commit per upstream commit, each naming its upstream SHA; the three #216 picks were already in |
| this port (2026-12-12) | picks from `85d8aa110` to `23b38e60d` (v1.10.0): `70c123c53` (TUI wrap, truncate and compositing skip `Intl.Segmenter` for standalone characters, Greek and Cyrillic included), `c4c99adbc` (regular-mode frames reuse unchanged rows above the screen), `ab248388f` (`before_agent_start` and `getSystemPromptOptions()` name the current model after a switch), `ef78485a9` (context files, extensions and the file mutation queue dedupe by real path and platform casing) | one commit per upstream commit, each naming its upstream SHA; changelog entries not taken; partial pick: the next survey still starts after `85d8aa110` |

Left out on purpose in the 2026-11-29 port: upstream's apps and packages we removed (p2, p3, chord, durable, env), release and
changelog commits, the reverted first MCP `2026-07-28` attempt and the reverted "notices on by default", the
preferred-partner rows and tests of `/login` (`683a7a868`, not in xin-pi), `cacheWarming` defaulting to `"idle"`
(`7bcc15c92`), the self-update code and tests (`e72551e19`, `e3fa711f4`'s test; xpi does not update itself), and the
Windows `find` path matching through minimatch (`463b8f893`), which conflicts with our anchored patterns from #92 and is
open for a Windows-tested port.
Adapted rather than taken as is: retry and overflow patterns went into `xpi-ai/src/utils/error-kind.ts`; the resume
command (`--agent-dir`, OSC 7577) lives in `coding-agent/src/utils/resume-command.ts` so builtin:roost can use it;
`cacheWarming` keeps xin-pi's `"streaming"` default and `codemode` stays a default tool in the docs.

Left out on purpose in the 2026-12-11 port: model catalog and test churn for upstream's live catalog (new or retired
models, prices, Google AI Ultra, OpenCode/Baseten decision models, the `supportsTemperature` commit and its revert), the
Radius intro and its default model, the skill docs note that pi ignores `allowed-tools` (`30cbe55a2`; xin-pi reads it),
the Bun self-update shebang fix (`152dcc78f`), `b178f4d37` (Radius setting and a Copilot model our snapshot still has),
the Subscriptions docs page (`8a35b0d44`; it describes pi's own plans), upstream's root-level commits outside our
packages (p2, p3, p4, p4-mac, p4-windows, chord, durable, env and contributor-approval work), and the p2/p4/durable
halves of the codemode commits. From `4d1a0f0fa` only the lazy discovery catalog and the
dotted-name server wait were taken: xin-pi freezes the codemode description at the first request and announces later
namespaces with the `codemode-namespaces` message, so the namespace list does not move into the system prompt, and the
`on`/`only` branches of `3b308631d` have no counterpart. Adapted: the new retry and overflow patterns went into
`error-kind.ts`; the custom session directory goes through `utils/resume-command.ts` and roost's stale check; the
`model` section of the system prompt is the last section of the shared head when a prompt tail is set; `api()` sits
beside xin-pi's own discovery globals in codemode scripts; the OpenRouter data snapshot's chat image models were moved
to `openrouter-chat-images` by hand (manifest hashes updated), and models that only offer `/images` arrive with the
next refresh; the Groq snapshot's models were set to
`supportsStrictMode: false` by hand to match upstream `4240517b5`; `autoEnableCodemode` was left out of the `mcp.json` schema,
because xin-pi has no such setting; the Windows bash command variable is `XPI_BASH_COMMAND`.

Not taken in the 2026-12-12 picks (open for a later survey): codemode pending namespaces (`d3a56cf94`, `pi.registerPendingNamespace()`; touches xin-pi's own `execute.ts` and `mcp/index.ts`), the cache-miss check that compares served model IDs (`d71e7d693`), the Anthropic `claudeCodeToolNames` option (`4377bdf8c`) and llama.cpp thinking levels from the chat template (`266d816b6`, `6e65e748c`). Also not taken: the Qwen Token Plan thinking fix (`1685f685f`). Skipped: new models (left to the data refresh), the Radius intro switch, and the env, durable and plugins packages xin-pi does not have.

Removed on 2026-12-12 (upstream clutter; a later port skips upstream commits that only touch these): the `CHANGELOG.md` files
of every package and the "What's New" display with `/changelog`, the `collapseChangelog`, `lastChangelogVersion` and
`extensionChangelogVersions` settings and the package `changelogPath` metadata (`/upstream` still reads upstream's changelog
on GitHub); every example except the samples (`examples/extensions/hello.ts`, `examples/sdk/01-minimal.ts`,
`examples/rpc-client.ts`) and the ones a test imports (`custom-compaction`, `git-merge-and-resolve`,
`input-transform-streaming`, `jev-router`, `trigger-compact`, `built-in-tool-renderer`, `minimal-mode`, `plan-mode/`,
`subagent/`), with the four example workspace packages (`with-deps`, `custom-provider-anthropic`,
`custom-provider-gitlab-duo`, `gondolin`) and the Gondolin section of `containerization.md`; the 3D logo and Armin easter
eggs, the Earendil announcement and the `/arminsayshi` and `/dementedelves` commands (the plain-text header logo stays);
the `xpi-evals` package (the memory and delegation evals under `packages/xpi-coding-agent/test` stay; `/upstream` reports
upstream `packages/evals` as removed); the Windows, Termux and NVIDIA RTX docs. Public API removed with them: the
`ArminComponent` export, `getChangelogPath`, `SourceInfo.changelogPath`, `PiManifest.changelogPath` and the changelog
getters and setters of `SettingsManager`; a package manifest that still sets `changelogPath` loads and the field is
ignored. Old settings files that still hold the removed changelog keys load unchanged (unknown keys are kept).

Dry run of the procedure (2026-11-09, recorded in ticket 07): upstream had no commits after the fork point, so the
upstream commit `566344046` (a 3-line retry-pattern fix in `packages/ai`) was reverted in our tree on a throwaway branch,
then ported with the steps above. The renamed patch applied cleanly, `xpi-rename --check` was clean, the package's
retry test passed and `npm run check` was green. The branch was not merged.

## Keeping up with pi-web-access

`packages/xpi-web` and `builtin:web` are a hard fork of [pi-web-access](https://github.com/nicobailon/pi-web-access)
(nicobailon, MIT; the `LICENSE` is in `packages/xpi-web/`). The fork point is commit `4427fb204` (2026-11-26, version
0.48.0). Like pi, upstream is read and ported from by hand, never merged, and there is no remote for it in this repo:
read its releases and commits on GitHub, or a clone you keep outside the repository.

1. List what changed upstream since the last row of the table below (its commit log and `CHANGELOG.md`).
2. Port only what our trimmed package has a counterpart for: page extraction and PDF text, the provider modules we kept
   (Exa, DuckDuckGo, SearXNG, Brave, Tavily, Jina, OpenAI, Kimi, custom), the SSRF guard, the result store, content find.
   Everything removed on purpose stays removed (the curator, YouTube and video, cookies, Gemini Web, auth fetch, the MCP
   server, hosted fetchers, every other provider, every feature that calls a model). Rewrite by hand: the files differ
   (types in `src/search/types.ts`, the provider table in `src/search/providers.ts`, settings arrive as `WebConfig`).
3. Keep the properties the spec set: no module reads a file or an environment variable for configuration, requests go
   through `fetchRemoteUrl` and the checked dispatcher, nothing calls a model; `git` and `gh` are spawned only through
   `runCommand` (argument arrays, killed on abort).
4. `npm run check`, the package tests (`packages/xpi-web`, `npm test`), `test/web-extension.test.ts` and
   `test/web-subagent.test.ts`. No changelog entry.

Ports so far:

| PR | Upstream range | Notes |
|---|---|---|
| xpi-web PR 2 (2026-11-29) | the fork point `4427fb204` | the fork itself, trimmed per spec 01; GitHub URLs and `web_check` are PR 3 |
| xpi-web PR 3 (2026-11-29) | `4427fb204` | `github-extract.ts`, `github-api.ts`, `github-issue-pr.ts` and `source-check.ts`, trimmed: clones under the cache dir passed in `WebConfig`, no config file, `gh api` or `fetchRemoteUrl` for the API, no REST fallback for issues and pull requests, no appendix or anchors (the document is stored and read with `web_read`), no stored research artifact, no claim status |

## Releasing

One version for every package. Two steps, each from an up-to-date `main`:

1. `npm run release:patch` (or `release:minor`, `release:major`): `scripts/release.mjs bump` puts every package on the
   new version, refreshes the lockfile and the coding-agent install lock, and opens a PR from `release-vX.Y.Z`.
2. After that PR is merged and CI on `main` passed, `npm run release:tag` tags `main` `vX.Y.Z` and pushes only that tag.
   The tag starts `.github/workflows/release.yml`: a source tarball and `SHA256SUMS`, then the GitHub Release
   with generated notes. There are no standalone Bun binaries (decision 2026-12-12: releases no longer build them;
   `scripts/build-binaries.sh`, the `bun-binary` CI job, `--bun` of `release:local` and `src/bun/` were removed).

npm is not published by either step or by CI. The owner publishes by hand (2FA), from the repository root:
`npm run xpi:pack && npm publish ./dist-pack/xpi-coding-agent-<version>.tgz --access public`. So npm can be behind the latest GitHub Release. Publishing the package folder directly is refused by its
`prepublishOnly` (`scripts/refuse-folder-publish.mjs`): that folder is not the package npm users get.

The model catalog data (`packages/xpi-ai/src/providers/data/`) is a committed snapshot: builds, CI and the release
build use it and never fetch it, so an upstream change cannot break an unrelated PR. `npm run refresh:model-data` is
the command that fetches (models.dev, OpenRouter, Vercel AI Gateway, NVIDIA, Radius) and rewrites the data and the TS
shards; the output is pretty-printed and stable, so an unchanged upstream gives no diff. `refresh-model-data.yml` runs
it every Monday (and on demand, from `main` only) and, when something changed, force-updates the single branch
`bot/refresh-model-data`, opens or updates one PR, and starts `ci.yml` on that branch with `workflow_dispatch` (a push
made with `GITHUB_TOKEN` starts no workflow). The checks of that run sit on the PR's head commit but GitHub does not list
them in the PR's checks, so the workflow comments the run's link on the PR (or see `gh run list --repo
luoxin9510/xin-pi --workflow ci.yml --branch bot/refresh-model-data`). The PR is never merged automatically: it needs the normal independent
review, and a red CI on it means upstream retired or changed a model that the code still uses. Fixing it by committing
to `bot/refresh-model-data` is safe: when the open PR's branch has any commit whose author or committer is not
`github-actions[bot]` (an amend counts), the workflow does not force-push; it comments once on the PR that a newer
refresh is waiting. "Update branch" (merging `main` into the branch) counts as a human commit too and stops refreshes
for that PR, which is intended. The workflow also skips the push, and so a new CI run, when the open PR already holds
the same data. The repository setting "Allow GitHub Actions to create and approve pull requests" must be on for the PR
step.

The other workflow is `ci.yml` (the scheduled `npm-audit.yml` was removed on 2026-12-12; `npm run check:audit` runs the same script locally). `ci.yml` runs, in parallel on every PR and
push to `main`: `build-check` (build and `npm run check`), `test` (four parallel jobs: `coding-agent-node` runs
`test:subagent` and `test:upstream`, `coding-agent-vitest` runs `vitest --run`, together what `npm run test` of the
package runs; then `roost` and `other`), and `mcp-conformance`. On pushes to `main` only, a
`package-install` job runs `npm run check:package-install` (packs each package, installs it into a clean consumer with
`--ignore-scripts`, smoke-tests it; it rebuilds node-pty in the consumer). It is part of the ci.yml run on main, so a red
`package-install` blocks `release:tag` like any other job; when it failed on the npm registry (each consumer installs
third-party dependencies from it), rerun it with `gh run rerun <run-id> --failed` on the run for main's HEAD (`gh run list --workflow ci.yml --commit "$(git rev-parse origin/main)"`): ci.yml cancels in-progress runs per ref (`concurrency` with `cancel-in-progress`), so rerunning an older main run cancels the HEAD run that `release:tag` checks while it is still running. Every test command in the `test` jobs runs
through `./test.sh <command...>`: an empty environment (`env -i`; only PATH, CI, GITHUB_ACTIONS and NODE_EXTRA_CA_CERTS pass on), a temporary
HOME and TMPDIR, `TZ=UTC`, `LANG=C`, `XPI_NO_LOCAL_LLM=1`, no API keys, so a runner's credentials or `~/.pi/agent`
cannot reach the tests and CI behaves like a local run. node-pty is built (`npm rebuild node-pty`, the one
lifecycle step allowed in CI, also run by `check:package-install` in its consumer) only in `roost` and `coding-agent-vitest`; the `coding-agent-node` suites do not load it. The
`coding-agent-node` / `coding-agent-vitest` split must stay in step with the `test` script in
`packages/xpi-coding-agent/package.json` (`test:subagent`, `test:upstream`, `vitest --run`; JSON allows no comment
there): change one, change the other.

Decision (2026-12-12): releases no longer build Bun standalone binaries. xpi runs on Node; the npm package and the
local tarball are the only ways to install it.

## Core changes: codemode background controller

A codemode script can be moved to the background: the `codemode` call returns early, the script keeps running
detached from the turn's abort signal. The codemode built-in owns the mechanism; the `subagent` extension owns the
policy (when to move, the end message). The `codemode` tool is no longer wrapped or replaced.

- `src/extensions/codemode/scripts.ts` (new): `codemodeScripts` controller (`owner`, `list`, `background`,
  `backgroundAll`, `stop`, `stopAll`, `subscribe`, `provideBackground`, `canBackground`) and the `beginCodemodeScript` hook used by the executor. Exported
  from `src/index.ts`.
- `src/extensions/codemode/execute.ts`: `executeCodemode` is now a thin wrapper over the old body (`runCodemode`,
  unchanged). It registers the script, links the turn's signal only while foreground, races the script against "moved",
  and on a move returns `details.background` / `details.scriptId`; the real end is reported through `onEnd`. With a
  context-less call, or when nothing calls `background()`, the result is the old one.
- `src/extensions/codemode/tool.ts`: `CodemodeToolDetails` gains `background?` and `scriptId?`.
- `src/core/nested-tool-calls.ts`: `NestedToolCallRunner.detach(callerId)` / `release(callerId)`. A detached scope
  survives `takeRecord()` and `clear()` (`agent_end`), so nested ids keep counting (no repeated `<id>/1`) and later calls
  and their usage keep going into the same recorder until `release()`.
- `src/core/agent-session.ts`: backs the two new context actions; the runner is created by `_getNestedToolCalls()`.
- `src/core/extensions/types.ts`, `src/core/extensions/runner.ts`: `ExtensionToolContext.detachNestedCalls()` and
  `releaseNestedCalls()` (optional), and the matching `ExtensionContextActions`.
- `src/extensions/subagent/background.ts`: the `installBackground` wrapper and its `registerTool` proxy are gone. The
  script registry (panel rows, `agentStarting`, the end message) follows `codemodeScripts` through `connect()`.
- `src/extensions/subagent/index.ts`: connects the registry at `session_start`. `subagent.backgroundScripts: false`, or
  no UI (print mode), means scripts are neither tracked nor moved.
- Tests: `test/nested-tool-calls.test.ts` (detached scopes), `test/suite/codemode-scripts.test.ts` (controller).

### `run_in_background` and the script screen

The `codemode` tool takes optional `run_in_background` and `description`. The executor moves the script right after it
starts (`codemodeScripts.background()`) when `codemodeScripts.canBackground(sessionId)` says some provider serves the
session. The subagent extension is that provider: `scripts.connect()` registers one (`provideBackground`) whose
`enabled()` is `subagent.backgroundScripts !== false` and a UI, so the flag is ignored (the call waits) with the
extension off, the setting off, or in print mode. `CodemodeScriptInfo` carries `description` and `code`.

- `src/extensions/codemode/tool.ts`: the schema fields and the guidance in the description (more than about 30 s, result
  not needed this turn; never dev servers or watch; return a filtered result). The description is static: it says the
  flag is ignored where unavailable, since the loadout is built before the subagent extension knows its settings.
- `src/extensions/subagent/background.ts`: `ScriptRecord` gains `description`, `code`, `calls` (tool calls in order with
  status, times and the last 200 output lines), `logs` and `result`. `scripts.nested()` fills `calls` from the
  `tool_execution_*` events that carry `parentToolCallId` equal to the script's call id (`index.ts` subscribes). Memory
  only, nothing goes to the session file. The end message names the description.
- `src/extensions/subagent/script-screen.ts`: the script screen, opened from the panel (Enter on a script row). Fixed
  keys like the panel's: `Esc`, `x`, scrolling.
- Tests: `test/suite/codemode-run-in-background.test.ts` (vitest, the flag with and without a provider),
  `test/subagent/panel/script-screen.test.ts` (rows, calls, end message, screen). By hand with Haiku:
  `test/subagent/parent/05-codemode-run-in-background.test.ts`, `test/subagent/tui/13-script-screen.test.ts`.

### Calls that outlive the script (spec 09)

`Agent` and `SendMessage` calls still running when a script ends are released, not cancelled, and the agents a script
leaves running report to main in one message when all have ended. See [Agents that outlive their
script](../packages/xpi-coding-agent/docs/subagent.md#agents-that-outlive-their-script).

- `packages/xpi-codemode`: the sandbox option `outlives(target)` (`types.ts`, `runtime/execution.ts`); on every end but
  an abort the pending calls it names are not aborted and their records get the new status `released`. `start()` does
  not use it.
- `src/extensions/codemode/addons.ts`: add-on fields `outlives(target, sessionId)` and `describe(sessionId)`.
- `src/extensions/codemode/scripts.ts`: `keep(scriptId, kept)` / `release(scriptId)` (script ids: call ids can be
  reused) and the `onKeep` event; a kept script stays listed (state `ended`, `ended: <reason>`) and `onEnd` comes at
  `release`. `canBackground` ignores a provider that throws (a session that is gone).
- `src/extensions/codemode/execute.ts`: passes `outlives` from the add-ons, marks those calls `released` (not
  `cancelled`), hands them to `keep` with when each settles, detaches the nested-call scope before a foreground script
  with kept calls returns and releases it at `release`. `formatCallSummary` and `renderer.ts` show `released`.
- `src/extensions/codemode/tool.ts`, `index.ts`: the description's sentence `cancelledOnEnd` can be replaced per
  session (`getSessionId`, recorded at `session_start`); `CodemodeNestedCallStatus` gains `released`.
- `src/extensions/subagent/`: the add-on answers `outlives`/`describe` (`script-helpers.ts`); groups and the group
  message (`background.ts`: `join`, `ScriptState` `ended`); each agent of a script on its own `AbortController`, the
  `wake` argument and the description lines (`agent-tool.ts`); the panel's `N/M agents done` (`panel.ts`).
- Tests: `packages/xpi-codemode/test/sandbox.test.ts`, `test/deterministic.test.ts`;
  `test/suite/subagent-release-groups.test.ts` (vitest, faux model, fake children).
- Waiting for agents (spec 09, PR 2; see [Waiting for
  agents](../packages/xpi-coding-agent/docs/subagent.md#waiting-for-agents)): no core change but the setting
  `subagent.stallMs` in `src/core/settings-schema.ts`. In the extension: activity and stalls per child
  (`registry.ts`: `checkStalls`, `stalledFor`, `longestStallOf`), the line after a user message, the stall check and the
  `subagents` status (`waiting.ts`, wired in `index.ts`), `stalled Nm` on the panel row (`panel.ts`) and in the group
  message (`background.ts`). Tests: `test/suite/subagent-waiting.test.ts`, `test/subagent/panel/stalls.test.ts`; the
  eval's rpc driver `test/delegation/rpc-driver.ts` (`rpc-driver.test.ts`, `fake-rpc.mjs`).

## Core changes: workflows

Saved workflows (`docs/subagent.md`, "Workflows") start a codemode script from a slash command, with no model turn, and
add helpers to every script that can call `Agent`.

- `src/core/extensions/types.ts`, `src/core/extensions/runner.ts`: `ExtensionCommandContext.createToolContext(toolCallId,
  signal?)`, the tool context a command uses for work that calls tools (`executeTool` with ids `<toolCallId>/<n>`).
- `src/core/agent-session.ts`: a nested call with no assistant message in the session (a command's script, the usual
  case for a fresh session) runs against an empty assistant message (`_emptyAssistantMessage()`), where it used to
  fail with "No assistant message issued this call".
- `src/extensions/codemode/addons.ts` (new), `src/extensions/codemode/execute.ts`: `codemodeAddons.register({ name,
  applies(toolNames), prelude, globals(script) })`. A script whose callable tools an add-on applies to gets its
  one-line prelude on its first line (line numbers do not move) and its host globals, which may call the script's tools
  through `script.callTool` (a nested call row like `tools.<name>()`).
- Tests: `test/subagent/faults/workflows.test.ts` (commands, print and rpc mode), `test/subagent/faults/script-helpers.test.ts`
  (add-on, helpers in a real sandbox), `test/suite/subagent-workflow-tool.test.ts` (the Workflow tool on a session).

## Core changes: prompt cache layout

The Anthropic prompt cache reuses a request prefix only up to a cache breakpoint an earlier request set. Subagent
children used to send one system block that began with the agent's own text, so two agent types, or a child in a
worktree, shared nothing after the tools. Now a child's system prompt is two regions: a head that is the same for every
agent type and checkout (a fixed preamble, then the project context), and a tail with everything of its own (agent body,
preloaded skills, memory, working directory, date). The main agent's prompt has no tail and keeps its order.

- `xpi-ai` `src/types.ts`, `src/utils/text.ts`, `src/utils/transcript.ts`, `src/api/anthropic-messages.ts`:
  `SystemMessage.cacheBreakpoints` names the parts (`"content"` or a section) after which a region ends;
  `getSystemMessageRegions()` splits the rendered prompt there. The Anthropic adapter sends one system block per region
  and spends its four breakpoints in this order: last message, last tool, last hinted region, earlier hinted regions,
  OAuth identity block. Other providers ignore the hint. Only the leading system message carries it.
- `src/core/system-prompt.ts`: `BuildSystemPromptOptions.tail` puts a last section `<instructions>` after the project
  context and moves `cwd` behind the head; `buildSystemPromptCacheBreakpoints()` names the last head section and the
  last section. A skill that lives inside the project is listed with an absolute path, so with a tail the `skills`
  section follows `cwd` whenever such a skill exists. The `model` section (upstream `9a71cb569`) is the last head section, before `cwd`: children that share a head share the model too. `projectRoot` and `displayContextPath()`: a context file inside
  the project is shown relative to cwd (`AGENTS.md`, `../AGENTS.md`), one under home as `~/...`, never as an absolute
  project path. This also changes the main agent's `<project_instructions path>` lines.
- `src/core/resource-loader.ts`: `DefaultResourceLoaderOptions.systemPromptTail` (text or a file path) and
  `ResourceLoader.getSystemPromptTail()`.
- `src/cli/args.ts`, `src/main.ts`: `--system-prompt-tail <text or file>`.
- `src/core/agent-session.ts`: passes `tail` and `projectRoot` (the checkout holding cwd, from `findGitPaths`) to the
  builder and puts `cacheBreakpoints` on the leading system message. A later change of the tail is an ordinary section
  patch.
- `src/extensions/subagent/resolve.ts`, `runner.ts`: `ChildSpec.systemPrompt` is `{ head, tail }`; the runner passes
  the head as `--system-prompt` and the tail as `--system-prompt-tail`.
- `src/extensions/subagent/stagger.ts`, `exchange.ts`, `config.ts`: `subagent.staggerStart` (default false). After
  the concurrency slot, the first child with a `ChildSpec.prefixKey` (model, tool args, head preamble, git root of the
  parent's cwd) leads; later ones wait until a child with that key sees `message_start` of an assistant message that
  is not a failed request's error (the provider has begun to answer, so the prefix is cached), at most 5 s. For 4
  minutes after such a response nobody waits. No core file is touched for this.
- Tests: `test/system-prompt.test.ts`, `test/system-prompt-updates.test.ts`, `test/resource-loader.test.ts`,
  `test/args.test.ts`, `test/subagent/worktree/cache-layout.test.ts`, `test/subagent/faults/stagger.test.ts`; by hand
  on a real model: `npm run test:subagent:cache`.

## Core changes: stale-edit guard

`read`, `edit` and `write` share a per-session `FileStateStore` (`coding-agent/src/core/tools/file-state.ts`, created by
`AgentSession` and passed through `ToolsOptions.fileState`). `read` records a fingerprint of each text file (SHA-256 of
the content with trailing spaces, tabs and CR removed per line; a paged read fingerprints the whole file as it streams;
an image read records nothing). `edit` and `write` over an existing file verify it inside the per-path mutation queue
and throw `File <path> has not been read in this session. Read it before editing.` or `File <path> changed since you
last read it. Read it again before editing.` (`write` ends `before overwriting it`); recording continues while the
setting is off; a successful edit or write records the new content. Nothing is persisted,
so resume, fork and subagent children start empty. Setting `staleEditGuard` (default true) turns it off. Tools made
alone (`createEditTool(cwd)`) have no store and are unguarded; the multi-tool factories create one. This follows Claude
Code's rule; upstream pi has no such check. User docs: `settings.md#edit-and-write-safety`.
Tests: `test/stale-edit-guard.test.ts`, `test/suite/stale-edit-guard-session.test.ts`.

## Core changes: tool effects

Every tool has a static `effect` (`read` | `write` | `exec`; type `ToolEffect`, declared in `xpi-agent-core` on
`AgentTool` and on the extension `ToolDefinition`, carried by `wrapToolDefinition`). `resolveToolEffect`
(`coding-agent/src/core/tools/tool-definition-wrapper.ts`) is the one resolver: declared effect, else `exec`. The
`tool_call` event (`AgentSession._beforeToolCall`) and `getAllTools()` use it. The MCP adapter
(`src/extensions/mcp/tools.ts`) maps `readOnlyHint === true` to `read`, otherwise `write`. Upstream pi has no effects.
The subagent extension's read-only agents (Plan, Explore, memory) still list tool names. User docs:
`extensions.md#tool-effects`. Test: `test/suite/tool-effects.test.ts`.

## Core changes: stream interrupt

A `message_update` handler may return `{ interrupt: { inject } }` (`MessageUpdateEventResult`). Problem: `agent.abort()`
aborts the run's one signal, so an extension could not stop one request and try again. Changes:

- `xpi-agent-core`: `streamAssistantResponse` (`agent-loop.ts`) gives every request its own `AbortController`, linked to
  the run's signal, and passes it to `AgentLoopConfig.onRequestStart(abortRequest)` (`Agent.onRequestStart`). If the
  provider still completes a request that was aborted alone, the loop sets `stopReason: "aborted"` on the result.
  Tool calls run only after the assistant message ends, and an `aborted` or `error` result ends the loop before
  `executeToolCalls`, so no tool call of the abandoned attempt can start.
- `ExtensionRunner.emitMessageUpdate` returns the first interrupt. `AgentSession._emitExtensionEvent` stores it
  (`_pendingStreamInterrupt`, first of an attempt wins, ignored past `MAX_STREAM_INTERRUPTS_PER_PROMPT` = 3, count reset
  per user prompt) and calls the request abort. `_agentRunAbortRequested` is never set.
- `_handlePostAgentRun` handles it before the error-retry branch (`_retryAfterStreamInterrupt`): `_omitRecoveryAttempt`
  hides the attempt, `_appendCustomMessage` adds the hidden `stream_interrupt` message, `_failedResponse` is set like in
  error retry, the extension event and session event `stream_interrupted` fire, and the run continues. `_retryAttempt`
  is untouched; `_willRetryAfterAgentEnd` reports `willRetry: true`.

User docs: `extensions.md#interrupting-a-stream`, `json.md`. Test: `test/suite/stream-interrupt.test.ts`.

## Core changes: ctx.complete

`ctx.complete(options)` on `ExtensionContext` makes a side model call. Problem: every extension that wanted a second
opinion (a judge, a classifier) repeated model lookup, auth, retries and JSON parsing, and its cost never reached the
footer. Changes:

- `coding-agent/src/core/side-call.ts`: `runSideCall` holds the rules, `CompleteError` (`kind` = `ErrorKind` plus
  `aborted`, `no_model`, `no_auth`, `schema`) and the option and result types. It is a function over a `SideCallHost`,
  so it has no session dependency.
- `AgentSession.complete` wires the host. Model: `"inherit"` = `session.model`, else the shared `models` setting
  (`SettingsManager.getModelAliases`, schema entry `models`), else `resolveCliModel` (the `--model` resolver). Auth:
  `_getSummarizationRequestAuth`, the path compaction uses. Request: `cacheRetention: "none"`, a fresh `uuidv7`
  session id, the session's stream function. Retry: `retryAssistantCall` with `settingsManager.getRetrySettings()`
  (only `transient` and `rate_limit` retry, `retryAfterMs` honoured). Schema: the schema goes into the system prompt,
  the answer is parsed (fence tolerated) and checked with `validateToolArguments`, 2 retries that append the bad
  answer and the error; no tool choice, no prefill (both 400 on current Claude models).
- Usage: each billed attempt (inside the `retryAssistantCall` producer, so failed and retried ones too) goes to
  `sessionManager.appendUsage("ext:<purpose>", ...)`. `UsageEntry` already existed (cache warming); footer,
  `getSessionStats` and `getUsageCostBreakdown` already add every `usage` entry, so no totals code changed. They show
  under the entry's provider/model, not under the purpose.
- Cancellation: the call's signal is `AbortSignal.any` of the caller's signal, the run's `agent.signal` and a
  controller per call that `AgentSession.abort()` and `dispose()` trigger (`abortSideCalls`).
- The extension runner takes `complete` in `ExtensionContextActions`; interactive mode's hand-built shortcut context
  passes it too.
- Subagent: `readConfig(subagent, models)` merges `{ built-in aliases, models, subagent.models }`, so `subagent.models`
  wins, then the shared `models`.

User docs: `extensions.md#ctxcompleteoptions`, `settings.md`, `subagent.md`. Tests: `test/suite/ctx-complete.test.ts`,
`test/subagent/faults/model-aliases.test.ts`.

## Core changes: path schemes

`pi.registerScheme(name, handler)` lets an extension own `name://...` paths in the file tools. Problem: a package that
exposes a resource (a pull request, a skill) needed its own tool; `read pr://1` was the relative path `<cwd>/pr:/1` and
failed. Changes:

- Types: `SchemeHandler`, `SchemeContent` (`core/extensions/types.ts`). `core/schemes.ts`: `SchemeRegistry`
  (`ExtensionRuntime.schemes`, filled on commit like `mcpServers`), `validateScheme` (trust boundary: name regex,
  reserved `http`/`https`/`file`/`data`, exactly one of `resolve`/`locate`, `write` not with `locate`), the one-line
  `describe`. `loader.ts` `registerScheme` throws for a taken name, naming both extension paths; a failed load commits
  nothing.
- `core/tools/scheme-resolver.ts`: `SchemeResolver` (registry + context factory). `resolve(path)` returns undefined for
  an unregistered scheme (the path is untouched), `{ kind: "file", path }` after `locate`, or `{ kind: "virtual" }`.
  It is injected like the file-state store: `ToolsOptions.schemes` is wired into read, write, edit, grep, find and ls by
  `withFileState`, and `AgentSession._buildRuntime` creates one over `runtime.schemes`.
- Per tool: `read`, `write`, `edit` resolve first; a file target replaces the path (stale guard, mutation queue and the
  rest unchanged). `read` on a virtual target runs `selectLinesFromBuffer` on the resolved text and the shared
  `formatTextRead` (extracted from the file branch; no bash hint when `shellPath` is undefined). `edit` shares
  `applyEdits` (BOM, line endings, diff) between files and virtual text. `write`/`edit` run under
  `withUrlMutationQueue(url)` (same queue map, key `url:<url>`), call `SchemeResolver.assertWritable` first
  (`<scheme>:// is read-only`), then `handler.write`. `grep`, `find`, `ls` call `SchemeResolver.searchPath`: located path
  or `<url> is a virtual resource; use read`.
- Stale guard: `FileStateStore.recordUrl`/`verifyUrl` key virtual resources by `url:<url>`; the fingerprint is of the
  full resolved text. `write` over a virtual resource whose `resolve` throws counts as a new resource.
- System prompt: `BuildSystemPromptOptions.schemes` renders a `schemes` section (one line `name:// — describe` each,
  registration order, plus a bash note), also with a custom prompt. `_rebuildSystemPrompt` reads the registry.

Out of scope: built-in schemes, images from virtual schemes, schemes inside bash. User docs:
`extensions.md#path-schemes`. Tests: `test/path-schemes.test.ts`, `test/suite/path-schemes-session.test.ts`.

## Core changes: codemode is a default tool

Upstream pi starts with `read`, `bash`, `edit` and `write`; `codemode` is off unless settings, `--tools` or an MCP server
turns it on. xin-pi adds `codemode` to `DEFAULT_TOOL_NAMES` (`src/core/settings-manager.ts`), which the CLI, the SDK
and a session without a tool selection all start from. The codemode extension still registers the tool with
`defaultActive: false`, so a session whose selection leaves it out (`--tools read,bash`, `"defaultTools": ["-codemode"]`,
a resumed branch that removed it) does not get it back on registration. When merging upstream, keep `codemode` in that
list and keep `src/core/agent-session.ts` reading it instead of its own copy.

Codemode is on or off (the former `codemode.mode: "on"` was removed, decision 30 of `.scratch/xpi-codemode/decisions.md`;
spec `.scratch/xpi-codemode/04-remove-on.md`): with it on, the other tools are reached through scripts, and
the codemode description declares `codemode.coreTools` (`read`, `edit`, `write`, `bash`) and has one line per other
namespace. The description is frozen: `ToolLoadout.beforeRequest` and `recorded` (`src/core/extensions/types.ts`,
`_applyToolLoadout` and `_preparePromptAndToolLoadout` in `src/core/agent-session.ts`) let the extension commit it at
the first request and reuse the transcript's text on resume; later namespaces are a `codemode-namespaces` message
(`extensions/codemode/announce.ts`). A subagent child that is not codemode-only has codemode excluded (`--exclude-tools codemode`), and nothing turns it on
again: the MCP extension never activates `codemode`, it activates `tool_search` for the `codemode`-exposure servers of
a session without it. A transcript recorded under the removed `on` mode has a description without the core marker, so
it is recomputed once on resume. See `.scratch/xpi-codemode/01-loading.md` and `04-remove-on.md`.

## Core changes: codemode templates

Saved scripts that a codemode script calls as `templates.<namespace>.<name>(params)` (`packages/xpi-coding-agent/docs/codemode-templates.md`).
Files read from `<agent-dir>/codemode-templates/`, a trusted project's `.pi/codemode-templates/`, a skill's `codemode-templates/`
and directories an extension registers with `pi.registerCodemodeTemplates(dir)` (`src/core/codemode-template-dirs.ts`,
`src/core/extensions/types.ts`, `loader.ts`). The host compiles only the templates a script names into the script's own VM
(`extensions/codemode/template-select.ts`), through the `templates` option of the `xpi-codemode` sandbox (`CodemodeTemplate` in
`types.ts`, `templatesJson` in `runtime/prelude-source.ts`, `bindTemplate` in `runtime/vm.ts`; the template sources are part of the
deterministic fingerprint). A template calls the script's own `tools`, so hooks, validation, `protect` and permissions apply.
Other changes: `core/skills.ts` reads `allowed-tools` (`resolveSkillTools`) and `formatSkillsForPrompt` has a `codemode` hint;
`core/claude-tool-names.ts` holds the Claude-to-pi tool-name map that the subagent extension used to keep; `codemode-templates` joins
the project resources in `core/trust-manager.ts`; `protect.readOnly` gains `codemode-templates/` (unanchored, so it also covers the
user directory outside the project). The codemode extension adds `templateSource`, `loadSkill`, the Templates block of
`describeNamespace`, `/codemode-template` and `details.templates` on the `codemode-namespaces` message and on the tool result.
When merging upstream, keep these seams. Tests: `packages/xpi-codemode/test/templates.test.ts`; in coding-agent `test/codemode-templates.test.ts`, `test/codemode-template-command.test.ts`, `test/codemode-template-announce.test.ts`, `test/extensions-codemode-templates.test.ts`.

## Core changes: extension flag validation

An error thrown by a `session_start` handler is only reported, so an extension could not stop a run whose flag value is
unusable. xin-pi adds `validate(value, cwd)` to string flags (`registerFlag`, `ExtensionFlag` in
`src/core/extensions/types.ts`, kept by `loader.ts`). `applyExtensionFlagValues` (`src/core/agent-session-services.ts`)
calls it for a command-line value with the session cwd; a returned message or a throw becomes an `error` diagnostic,
which stops the start in every mode, as an unknown option does. The services are created again for `/new`, a resume or
a fork, whose diagnostics are not shown: there the value is set anyway, so the extension's `session_start` reports the
problem. `--agents` (subagent) and `--mcp-config` (MCP) use it.
User docs: `extensions.md#piregisterflagname-options`. Tests: `test/extension-flag-validate.test.ts`,
`test/subagent/faults/cli-agents.test.ts`.

## Core changes: --strict-extensions

Upstream pi starts without an `-e` package (`npm:`, `git:`) that fails to install and only warns; a missing `-e` path
or an extension that throws while loading is already an error that stops the start. xin-pi adds `--strict-extensions`
(`src/cli/args.ts`, passed by `main.ts` as `DefaultResourceLoaderOptions.strictExtensions`). With it the resource
loader (`src/core/resource-loader.ts`, `reload()` and the pre-trust pass) reports install failures of
`additionalExtensionPaths` as extension errors instead of warnings, and any such source that yields no extension
resource (skipped offline, not an extension, or a string the package manager does not read as a source), so the start
stops. The subagent extension passes
it to a child whose agent has `extensions`. User docs: `cli.md#resource-options`, `subagent.md#extensions-as-hooks`.
Tests: `test/strict-extensions.test.ts`.

## Core changes: agent teams

Experimental (`agentTeams` setting or `XPI_EXPERIMENTAL_AGENT_TEAMS=1`, TUI and saved sessions only). Nearly all of it is
in the `subagent` extension (`src/extensions/subagent/team*.ts`); the core touches are small:

- `src/core/settings-schema.ts`: the `agentTeams` schema (`true`, or `{ enabled, maxTeammates, taskRetentionDays }`), with
  `schemas/settings.schema.json`.
- `src/core/keybindings.ts`: `app.team.tasks` (no default key, since `Ctrl+T` is the thinking toggle), with
  `schemas/keybindings.schema.json`.
- Data lives under the agent dir: `teams/session-<session id>/` (removed at session end) and `tasks/session-<session id>/`
  (kept, then removed by age). Formats, locks and the deliverer's watch rules are in
  [subagent-porting.md](../packages/xpi-coding-agent/docs/subagent-porting.md#agent-teams); behaviour in
  [subagent.md](../packages/xpi-coding-agent/docs/subagent.md#agent-teams); the porting menu entry in
  [porting.md](../packages/xpi-coding-agent/docs/porting.md#subagents-agent-teams).
- Tests: `test/subagent/teams/*.test.ts` (offline, in `npm run test:subagent`: files and locks, the team and its watcher in
  worker processes, messages, start, tasks, hooks, UI). By hand on Haiku, part of `npm run test:subagent:tui`:
  `test/subagent/tui/14-teams.test.ts` (rows, Esc, `x`, typing, `/tasks` in a pty) and `15-teams-flow.test.ts` (a lead with
  two teammates, a dependent task, messages, an approved shutdown and the end of the session, checked on the task files,
  `config.json` and the session files).

## Testing

Everything below runs from `packages/xpi-coding-agent/`. Tests assert on structure and side effects (result fields,
files, the child's session file), never on model wording, and never start a test runner from inside a test.

| script | what | needs |
|---|---|---|
| `npm test` | `test:subagent`, `test:upstream`, then the vitest suite. Root `npm test` and `./test.sh` run it | the vitest part skips what needs keys |
| `npm run test:subagent` | offline `node:test`: `faults` (scripted fake child), `panel`, `worktree`, `memory`, `teams` (agent teams) | `npm ci` and `npm run build` once (the `node:test` suites import the workspace packages from `dist/`, as CI does); no auth, no network, git identity set inside the tests |
| `npm run test:upstream` | offline `node:test` for `/upstream`: temp git repos with a fake `upstream` remote, a stubbed fetch, a fake pi API, a temp agent dir | nothing |
| `npm run test:subagent:real` | `real/*`: the extension in-process, children are the built xpi on real haiku | `npm run build`, auth |
| `npm run test:subagent:parent` | `parent/*`: a real `xpi --mode rpc` parent, background scripts, `/subagents stop` | `npm run build`, auth |
| `npm run test:subagent:tui` | `tui/*`: interactive xpi in a pty (node-pty + headless xterm): panel, screen, keys, workflows, agent teams (`14-teams`, `15-teams-flow`) | `npm run build`, auth |
| `npm run test:subagent:evals -- --runs 3` | `evals/`: 22 cases on haiku, graded on structure | `npm run build`, auth |
| `npm run test:subagent:stress -- --calls 20 --limit 20` | `stress/`: 20 concurrent children | `npm run build`, auth, about 4 GB of memory |
| `npm run test:subagent:cache` | `cache/`: what the provider's prompt cache reuses between agent types, a worktree child and a memory edit, siblings at once with `staggerStart` off and on, plus a payload dump | `npm run build`, auth |
| `npm run eval:delegation -- --suite tools` | `test/delegation/`: the delegation eval; with codemode metrics (requests, lookup turns, tool errors, cache hit rate), `--no-codemode`, `--compare`, and the "find the tool" suite on a fake MCP server (`--templates` adds codemode templates for it); `--selftest` and `--compare` are offline. See `docs/subagent.md`, "Measuring codemode" | `npm run build`, auth (not for `--selftest`, `--compare`) |
| `npm run eval:memory -- --arms none,plain` | `test/memory/`: the memory eval; scripted owner conversations (27 cases, English, Chinese and mixed) over `xpi --mode rpc` on both Haikus, judged by string and file checks: saves right and wrong, reads right and wrong, and the prompt-cache numbers (hit rate, cache write, request-log prefix check, long session with a save, a resume and a compaction); arms `none`, `plain` (a notes directory) and, when the product exists, `memory`; `--selftest` and `--compare` are offline. See `docs/subagent.md`, "Measuring memory" | `npm run build`, auth (not for `--selftest`, `--compare`) |
| `npm run test:upstream:real` | `/upstream` on the built xpi in rpc mode, Claude Haiku 5.5 | `npm run build`, auth |
| `npm run test:web:real` | the web tools on the built xpi in print mode, Claude Haiku 5.5: a search, a fetch, a stored page read in parts, a codemode script that fetches two pages, a loopback URL refused (reads the session file for tool calls) | `npm run build`, auth, network |

The real-model scripts are run by hand, never in CI. They use the built bundle (`dist/bundle/cli.js`);
`XPI_SUBAGENT_TEST_PI` points them at another build. Every sandbox sets `XPI_CODING_AGENT_DIR` to a temp dir holding a copy
of `~/.pi/agent/auth.json` and nothing else, so the user's agent dir is never written, and a temp `HOME`. The copy is
refused when its Anthropic OAuth token expires within 30 minutes (`test/subagent/user-auth.ts`): a copy that refreshes the
token would leave the user's file with a dead refresh token. Send one message in xpi, then run again. Only Claude Haiku
5.5 is used. `XPI_SUBAGENT_COST_LOG=<file>` makes each file append its cost on exit.

`packages/xpi-roost` is tested on its own: its tests start real daemons, hosts and PTYs (shell commands and fake
workers, no model), so the package has no `test` script and root `npm test`, `./test.sh` and CI's `test (other)` skip it.
Run `npm run test:roost` in `packages/xpi-roost` (about a minute); CI runs it in the `test (roost)` job on Linux after
`npm rebuild node-pty`. The suite sweeps what a killed run leaves, before and after (test processes are marked by
`ROOST_PARENT_PID` and a home under `<tmp>/xroost-*`); check for leftovers after a run anyway. The tests of
`builtin:roost` are in `packages/xpi-coding-agent/test/roost-*.test.ts` (vitest, no model: a fake xpi and a fake
daemon socket); the one that starts a real daemon and a session (`roost-session.test.ts`, `xpi --bg under a real
daemon`) needs xpi-roost's `dist` and a built node-pty: it is skipped without them, except under `CI`, where it fails
instead (the `test (coding-agent-vitest)` job runs `npm rebuild node-pty` for it). `npm run release:local`
also runs a roost smoke on the packed install (`smokeTestRoost` in `scripts/coding-agent-smoke.mjs`, skipped on
Windows, `npm rebuild node-pty` first on Linux): `xpi roost ls` starts the daemon, `daemon status` reports node-pty, a
shell-command session runs in a PTY host and its screen is read with `logs`, a manual schedule is added, listed,
paused and removed with `xpi roost schedule`, then the daemon is stopped.

The codemode controller is exercised through `codemodeStandIn` in `test/subagent/helpers.ts` (a stand-in `codemode` tool
whose scripts are JS functions, driving `beginCodemodeScript` the way `executeCodemode` does) in the fault suite, and
through the real tool in `parent/` and `tui/`. Root-level checks: `npm run check` (lint, format, pinned and runtime deps, TS imports, types, entry graphs,
install lock, generated schemas and relay docs, roost's command table) and `node scripts/xpi-rename.mjs --check`.

## `/upstream`: what upstream pi has that xin-pi does not

`/upstream` is a built-in extension (`packages/xpi-coding-agent/src/extensions/upstream/`, name `upstream`, disabled with
`-builtin:upstream`). xin-pi no longer merges upstream; the command tells you what to port. It gathers the facts itself,
writes them to a data file, and injects a short prompt into the main agent (no dedicated subagent), which writes the report.

- **Setting:** `upstream.sourceDir` in settings.json, default `~/Developer/xin-pi`.
- **Git mode:** the source dir is a git checkout with an `upstream` remote. It runs `git fetch upstream` (with `GIT_TERMINAL_PROMPT=0`; a failed fetch is a
  note, not an error), takes the upstream branch to be the remote's default branch (`refs/remotes/upstream/HEAD`, else
  `git ls-remote --symref upstream HEAD`, else `main`; a missing branch falls back to CHANGELOG mode with a notice), takes the
  fork point `git merge-base main upstream/<default branch>`, and lists the upstream commits since then
  (subject, date, author, files capped at 8 per commit), our diff stat against the fork point per package in `xpi-*`
  names, the files changed on both sides (conflict candidates), commits that look related to subagents, background or
  codemode, and the new upstream `packages/coding-agent/CHANGELOG.md` lines. Upstream `packages/<x>` is mapped to
  `packages/xpi-<x>` (`agent` is `xpi-agent-core`); `chord`, `durable`, `env` and `apps/*` are flagged "removed in xin-pi".
- **Fallback mode:** no checkout, or no `upstream` remote. It reads upstream's CHANGELOG from GitHub raw and keeps the
  sections newer than this build's coding-agent version (plus Unreleased). The request times out after 15 s with a clear error. The data file and the prompt say it is partial.
  A notice names the mode that ran.
- **Files:** `~/.pi/agent/upstream/<YYYY-MM-DD-HHMMSS>-data.md` (facts) and `<YYYY-MM-DD-HHMMSS>.md` (the report, written by
  the agent). The prompt names both paths.
- **Report:** four `##` sections: Upstream changes (features / fixes / breaking), Conflicts with our changes, Overlap with
  xin-pi built-ins (take upstream's or keep ours), Recommendations (PORT / ADAPT / SKIP with reason and risk), ending with
  a suggested next step such as "port commits X and Y on a branch". Porting is a separate request: cherry-pick, then
  `node scripts/xpi-rename.mjs <paths>`, or rewrite.
- **Delivery:** `pi.sendUserMessage(prompt, { deliverAs: "steer" })`: an idle main starts a turn, a busy one is steered.
  The prompt says read-only: no edits other than the report, no merge.

Tests: see Testing above.
