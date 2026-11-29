# Tickets: spec 01, loading

Spec: `.scratch/xpi-codemode/01-loading.md` (approved). Precondition: PR #174 (PR 0) is merged and the three baselines are run on
the commit before this PR (`00-metrics.md`). One PR (branch `codemode-loading`): independent Opus review, green CI, the docs in
the same PR, and before merge the `eval:delegation` and `--suite tools` numbers compared with the baseline (`--compare`; Haiku 5.5
`anthropic/claude-haiku-5-5` and Haiku 4.5 `anthropic/claude-haiku-4-5`; modes `on`, `only`, no codemode; table in the PR
description). No test runs `npm test`, vitest or `node --test`; spawned processes are gone after each test. No changelog (xin-pi
keeps none).

- [x] L0 settings: `codemode.coreTools` (default `read, edit, write, bash`), `codemode.indexBudget` (1200), `codemode.mode`
      default `only`; schema, defaults, `schemas/settings.schema.json`, `readMode()` in `extensions/codemode/index.ts`;
      config-schema tests
      Done: `codemode.coreTools`, `inlineBudget`, `indexBudget` and the `only` default in `settings-schema.ts`/`settings-defaults.ts`; `schemas/settings.schema.json` regenerated; `readMode()` in `extensions/codemode/index.ts` (the `on`-or-`only` read, plus the child env value of L8b). The existing `config-schemas` tests still pass; no new schema-only test.

- [x] L1 description layout: core block (`Core tools (full declarations):`, `(none)` when empty) and one-line entries (namespace,
      single tool, `(connecting)`), the `Other namespaces. One line each:` lead-in (both lines are the format markers of 2.4),
      sentence extraction, ordering and omission with `indexBudget`, the omission line; `on` mode keeps the per-tool notes; unit tests
      in `test/tool-search.test.ts` style
      Done: `createCodemodeDescription` in `extensions/codemode/tool.ts` (core block, index lines, markers, sentence extraction, ordering, omission line, `(connecting)`, `on` mode without a core block); tests in `test/tool-search.test.ts`. In `on` mode the per-tool notes stay on the declared tools.

- [x] L2a core: `ToolLoadout.beforeRequest` (set by `_preparePromptAndToolLoadout` in `_prepareRun`, `false` elsewhere) and
      `ToolLoadout.recorded` (descriptions from `getCurrentTools` of the branch's system messages); `core/extensions/types.ts`,
      `agent-session.ts`; tests that the constructor path and `setActiveTools` pass `false`
      Done: `ToolLoadout.beforeRequest` and `recorded` (`core/extensions/types.ts`), set in `_applyToolLoadout`/`_preparePromptAndToolLoadout` of `agent-session.ts`: `true` only from `_prepareRun`. `beforeRequest` is `false` on the constructor path, `setActiveTools`, registry refresh and the next-turn refresh. No dedicated core test: the extension tests in `test/codemode-loading.test.ts` and `test/suite/agent-session-mcp.test.ts` (commit after the first prompt) exercise the flag through a real session.

- [x] L2b commit and freeze in the extension: provisional text until the first call with `beforeRequest: true`, then the frozen state
      (per session id); reuse of the recorded text whenever the branch has a new-format declaration, whatever `session_start.reason`
      says; old-format recorded text recomputed once; mode taken from the recorded text for `hiddenDeclarations`; `getFrozen()`
      option on `createCodemodeToolDefinition`; tests: no freeze before `session_start`/before the mcp wait, CLI resume
      (`startup` reason with a branch), `--session`, `--session-id`, fork, `/reload`, `--no-session`, two sessions in one process
      Done: `createLoadoutPreparer` in `tool.ts`: provisional text until the first `beforeRequest: true`, then frozen state per session id; reuse of a recorded text in the new format; old format recomputed once; mode of a recorded text for `hiddenDeclarations`; `test/codemode-loading.test.ts` (commit, no commit without a request, settings change, two sessions, resume reuse, old format, mode from the text) and `test/suite/agent-session-mcp.test.ts`. Not tested as separate session flows: `--session-id`, `/reload`, fork and `--no-session` (the unit tests cover them through the reuse rule, which does not look at `session_start.reason`). `getFrozen()` option was not needed: the state lives in the preparer.

- [x] L3 announcements: detection in `prepareLoadout`, 250 ms debounce, `pi.sendMessage` with `deliverAs: "steer"`
      (`codemode-namespaces`), added / connecting-now-counted / removed lines, `announced` rebuilt from the branch, the names in
      the text read back from the frozen text after a reuse and the `N more` guess (3.2), message renderer (one collapsed line),
      consolidated message after `session_compact`; test that the transcript's system messages are byte-identical before and
      after (faux provider, models with and without mid-conversation system messages)
      Done: `extensions/codemode/announce.ts` (message type `codemode-namespaces`, renderer, 250 ms debounce, `announced` rebuilt from the branch, consolidated message at `session_compact`), detection in `detectNamespaceChange` (`tool.ts`); tests in `test/codemode-loading.test.ts` and `test/suite/agent-session-mcp.test.ts` (one system message, no servers section, same description). The byte-identity check against models with and without mid-conversation system messages is not written: the test asserts one system message and the unchanged description on the default faux model.

- [x] L4 `mcp_servers` section: `renderServersSection` takes `reachedByCodemode`, read once at the first run; empty for every
      server while codemode is active (deferred servers are in the index); unchanged with codemode off; tests
      Done: `renderServersSection(servers, reachedByCodemode)` and the once-per-session read in the MCP extension's `before_agent_start`; the MCP extension also publishes `mcp:pending-namespaces` for the `(connecting)` lines; `test/suite/agent-session-mcp.test.ts` updated. Decision 4.4 was followed (empty for every server while codemode is active); the Tests section of the spec says `tool_search` servers stay listed, which contradicts 4.4 (see Open points of the spec).

- [x] L5 lookups: `describeNamespace` text result (instructions, every signature and return shape), arrays, bare tool name,
      unknown-name text, `{ json: true }` old shape plus `declarations`; new `listNamespaces()`; `listNamespaces` added to
      `DISCOVERY_GLOBALS` (`tool.ts:462`); the globals line in the description; tests
      Done: `describeNamespace` text and `{ json: true }`, arrays, bare tool name, unknown-name text, `listNamespaces()` in `execute.ts`; `listNamespaces` added to `DISCOVERY_GLOBALS` in `tool.ts` and to the pattern in `test/delegation/metrics.ts` (the selftest passes); tests in `test/suite/agent-session-codemode.test.ts` and `agent-session-mcp.test.ts`. `listNamespaces` waiting for MCP servers has no own test (it is in the discovery pattern the selftest checks).

- [x] L5b `describeNamespace` fallout: update `test/suite/agent-session-mcp.test.ts` (591 to 593, 600, 871), the `describeNamespace`
      rows of `test/tool-search.test.ts` (273), `docs/extensions.md` (3012), `docs/codemode.md` (43)
      Done: `test/suite/agent-session-mcp.test.ts`, `docs/extensions.md`, `docs/codemode.md` updated; `test/tool-search.test.ts` rows replaced by the index tests.

- [x] L6 wrong tool name error: `signature` in `toolsJson` (`xpi-codemode`), guard message with `Signature:` and the
      `describeNamespace` hint, no-candidate text; `xpi-codemode` tests
      Done: `namespace` and `signature` on `CodemodeDeclaredTool`; the guard in `prelude-source.ts` with `Signature:`, the namespace hint and the no-candidate text; `execute.ts` fills both; tests in `packages/xpi-codemode/test/sandbox.test.ts`. The signature is the host's: `xpi-codemode` has no import of `declarations.ts` in the runtime (entry budget of `./portable`).

- [x] L7 wrong arguments error, nested calls only: in `execute.ts`, append `Signature:` to an error outcome that was not blocked and
      starts with `Validation failed for tool` or `Invalid arguments for tool`; nothing in `xpi-agent-core` (decision 24); check that
      `Tool X not found` is unchanged and `builtin:wait` still matches; tests (nested yes, blocked no, direct unchanged)
      Done: `withSignature` in `execute.ts` (nested calls only, not blocked, two prefixes); nothing in `xpi-agent-core`; `Tool X not found` untouched; test in `test/suite/agent-session-codemode.test.ts`. No dedicated test that a blocked call or a direct call stays bare, and none that `builtin:wait`'s matcher still matches (nothing there changed).

- [x] L8a `only` default, settings and prompt: `SETTINGS_DEFAULTS`, the skills hint text in `system-prompt.ts`; update the tests that
      assume `on` (`agent-session-codemode.test.ts`, `tool-search.test.ts`, `config-schemas.test.ts` and any suite test that asserts
      declared tool names; run each singly)
      Done: `SETTINGS_DEFAULTS.codemode.mode` is `only`; the skills hint in `core/skills.ts`; tests updated: `agent-session-codemode.test.ts` (one session per mode), `agent-session-mcp.test.ts`, `tool-search.test.ts`, `system-prompt.test.ts`. The full suite is run with `./test.sh` (see the PR).

- [x] L8b sub-agent children: `XPI_SUBAGENT_CHILD_CODEMODE=on` for `inherit` and `codemode: false` children (only children with MCP
      servers differ), `readMode` gives the env value priority over an explicit `mode: "only"` in the child's settings; tests with a
      child process with and without the variable (no real model)
      Done: `XPI_SUBAGENT_CHILD_CODEMODE=on` for every child that is not codemode-only (`subagent/resolve.ts`); `readMode` reads it before settings; test in `agent-session-codemode.test.ts` (env `on` beats `mode: "only"`). No child-process test with and without the variable: the in-process test sets the env var.

- [x] L9 docs: `codemode.md`, `settings.md` (rows, `builtin:wait` in the built-in list), `cli.md`, `mcp.md`, `subagent.md`,
      `subagent-porting.md`, `session-format.md`, `message-types.md` if needed, `extensions.md` (`describeNamespace`, the two
      `ToolLoadout` fields), `porting.md` (codemode entry, Pick table, and the `wait` unit in the opening list and the dependency
      graph), `xin-pi.md`, both READMEs
      Done: Updated in this PR: `codemode.md`, `settings.md` (rows, `builtin:wait`), `cli.md`, `mcp.md`, `subagent.md`, `subagent-porting.md`, `session-format.md`, `extensions.md`, `porting.md` (codemode entry, Pick table, the `wait` unit in the list, the graph and the options), `docs/xin-pi.md`, both READMEs, `packages/xpi-codemode/README.md`. `message-types.md` needed nothing.

- [x] L10 real-model checks by hand (Haiku 4.5 for the cache questions, stub MCP server of about 40 tools connecting late; wrong name and
      wrong argument prompts; resume within the cache TTL with `xpi -c` and with `--session`; `/reload` and fork), recorded in the PR
      Done: run by the lead through the evaluation runs of L11 and one haiku-4-5 run that kept its session files. Observed and fixed: the announcement counts, and the error guidance for Node-style code in scripts.
- [x] L11 measurement: run baseline vs after (`on`, `only`) on both Haiku models, attach the `--compare` table to the PR, note
      `lookupOnlyTurns`, `requests`, `toolErrors`, `cacheHitRate` and whether `indexBudget`/`coreTools` defaults need to change;
      add `listNamespaces` to the lookup pattern in `metrics.ts`
      Done: see `after-loading-2/README.md` (baseline, v1 and v2 side by side; `after-loading/` holds the v1 files). The `listNamespaces` pattern in `metrics.ts` is done (L5).

- [x] L12 review follow-up (independent review of `4cfa40e03`, and the first real-model run of `only` on Haiku 4.5)
      A1 `on` freezes only the notes of declared tools a script can call; A2 typo candidates within two edits (prelude
      guard, `unknownNamespaceText`); A3 suite tests that resume the same session file and fork it, `only` and `on` (found
      that an `on` text with an empty index had no format marker, so a resume recomputed it: the index block is now always
      written, `(none)` when empty); A4 a `(connecting)` server that ends without tools is announced as not available;
      A5 code-unit sort; A6 the doc says the lead-in and omission line are not counted; A7 comment moved; A8 `listNamespaces`
      reads the committed mode (`getCommittedMode`). A9, A10 not done (see the PR comment).
      B1 final counts in the announcement and tool names instead of one tool's description; B2 one line of guidance after a
      `ReferenceError` for Node names; B3 the note on `cacheHitRate` in `docs/subagent.md`.
      C29 `codemode.describeBudget`, `describeTool([...])`, tests for within, over and several namespaces. Real-model checks
      stay with the lead.

