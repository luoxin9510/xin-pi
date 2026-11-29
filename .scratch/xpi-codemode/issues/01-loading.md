# Tickets: spec 01, loading

Spec: `.scratch/xpi-codemode/01-loading.md` (draft 2). Precondition: PR #174 (PR 0) is merged and the three baselines are run on
the commit before this PR (`00-metrics.md`). One PR (branch `codemode-loading`): independent Opus review, green CI, the docs in
the same PR, and before merge the `eval:delegation` and `--suite tools` numbers compared with the baseline (`--compare`; Haiku 5.5
`anthropic/claude-haiku-5-5` and Haiku 4.5 `anthropic/claude-haiku-4-5`; modes `on`, `only`, no codemode; table in the PR
description). No test runs `npm test`, vitest or `node --test`; spawned processes are gone after each test. No changelog (xin-pi
keeps none).

- [ ] L0 settings: `codemode.coreTools` (default `read, edit, write, bash`), `codemode.indexBudget` (1200), `codemode.mode`
      default `only`; schema, defaults, `schemas/settings.schema.json`, `readMode()` in `extensions/codemode/index.ts`;
      config-schema tests
- [ ] L1 description layout: core block (`Core tools (full declarations):`, `(none)` when empty) and one-line entries (namespace,
      single tool, `(connecting)`), the `Other namespaces. One line each:` lead-in (both lines are the format markers of 2.4),
      sentence extraction, ordering and omission with `indexBudget`, the omission line; `on` mode keeps the per-tool notes; unit tests
      in `test/tool-search.test.ts` style
- [ ] L2a core: `ToolLoadout.beforeRequest` (set by `_preparePromptAndToolLoadout` in `_prepareRun`, `false` elsewhere) and
      `ToolLoadout.recorded` (descriptions from `getCurrentTools` of the branch's system messages); `core/extensions/types.ts`,
      `agent-session.ts`; tests that the constructor path and `setActiveTools` pass `false`
- [ ] L2b commit and freeze in the extension: provisional text until the first call with `beforeRequest: true`, then the frozen state
      (per session id); reuse of the recorded text whenever the branch has a new-format declaration, whatever `session_start.reason`
      says; old-format recorded text recomputed once; mode taken from the recorded text for `hiddenDeclarations`; `getFrozen()`
      option on `createCodemodeToolDefinition`; tests: no freeze before `session_start`/before the mcp wait, CLI resume
      (`startup` reason with a branch), `--session`, `--session-id`, fork, `/reload`, `--no-session`, two sessions in one process
- [ ] L3 announcements: detection in `prepareLoadout`, 250 ms debounce, `pi.sendMessage` with `deliverAs: "steer"`
      (`codemode-namespaces`), added / connecting-now-counted / removed lines, `announced` rebuilt from the branch, the names in
      the text read back from the frozen text after a reuse and the `N more` guess (3.2), message renderer (one collapsed line),
      consolidated message after `session_compact`; test that the transcript's system messages are byte-identical before and
      after (faux provider, models with and without mid-conversation system messages)
- [ ] L4 `mcp_servers` section: `renderServersSection` takes `reachedByCodemode`, read once at the first run; empty for every
      server while codemode is active (deferred servers are in the index); unchanged with codemode off; tests
- [ ] L5 lookups: `describeNamespace` text result (instructions, every signature and return shape), arrays, bare tool name,
      unknown-name text, `{ json: true }` old shape plus `declarations`; new `listNamespaces()`; `listNamespaces` added to
      `DISCOVERY_GLOBALS` (`tool.ts:462`); the globals line in the description; tests
- [ ] L5b `describeNamespace` fallout: update `test/suite/agent-session-mcp.test.ts` (591 to 593, 600, 871), the `describeNamespace`
      rows of `test/tool-search.test.ts` (273), `docs/extensions.md` (3012), `docs/codemode.md` (43)
- [ ] L6 wrong tool name error: `signature` in `toolsJson` (`xpi-codemode`), guard message with `Signature:` and the
      `describeNamespace` hint, no-candidate text; `xpi-codemode` tests
- [ ] L7 wrong arguments error, nested calls only: in `execute.ts`, append `Signature:` to an error outcome that was not blocked and
      starts with `Validation failed for tool` or `Invalid arguments for tool`; nothing in `xpi-agent-core` (decision 24); check that
      `Tool X not found` is unchanged and `builtin:wait` still matches; tests (nested yes, blocked no, direct unchanged)
- [ ] L8a `only` default, settings and prompt: `SETTINGS_DEFAULTS`, the skills hint text in `system-prompt.ts`; update the tests that
      assume `on` (`agent-session-codemode.test.ts`, `tool-search.test.ts`, `config-schemas.test.ts` and any suite test that asserts
      declared tool names; run each singly)
- [ ] L8b sub-agent children: `XPI_SUBAGENT_CHILD_CODEMODE=on` for `inherit` and `codemode: false` children (only children with MCP
      servers differ), `readMode` gives the env value priority over an explicit `mode: "only"` in the child's settings; tests with a
      child process with and without the variable (no real model)
- [ ] L9 docs: `codemode.md`, `settings.md` (rows, `builtin:wait` in the built-in list), `cli.md`, `mcp.md`, `subagent.md`,
      `subagent-porting.md`, `session-format.md`, `message-types.md` if needed, `extensions.md` (`describeNamespace`, the two
      `ToolLoadout` fields), `porting.md` (codemode entry, Pick table, and the `wait` unit in the opening list and the dependency
      graph), `xin-pi.md`, both READMEs
- [ ] L10 real-model checks by hand (Haiku 4.5 for the cache questions, stub MCP server of about 40 tools connecting late; wrong name and
      wrong argument prompts; resume within the cache TTL with `xpi -c` and with `--session`; `/reload` and fork), recorded in the PR
- [ ] L11 measurement: run baseline vs after (`on`, `only`) on both Haiku models, attach the `--compare` table to the PR, note
      `lookupOnlyTurns`, `requests`, `toolErrors`, `cacheHitRate` and whether `indexBudget`/`coreTools` defaults need to change;
      add `listNamespaces` to the lookup pattern in `metrics.ts`
