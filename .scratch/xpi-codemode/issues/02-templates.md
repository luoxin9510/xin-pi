# Tickets: spec 02, templates

Spec: `.scratch/xpi-codemode/02-templates.md` (draft 2). Starts after spec 01 is merged (the line format, the announcement message and
the frozen description) and needs PR #174 and its baselines (`00-metrics.md`). One PR (branch `codemode-templates`): independent
Opus review, green CI, the docs in the same PR, and before merge the `eval:delegation` and `--suite tools` numbers compared with the
spec 01 baseline (`--compare`; Haiku 5.5, Haiku 4.5 and a larger model). No test runs `npm test`, vitest or `node --test`; spawned
processes are gone after each test. No changelog (xin-pi keeps none).

- [x] T1 parser `extensions/codemode/templates.ts`: JSDoc header, names and namespaces, `export default` transform, refusal of the word
      `templates` in a body, parse-only syntax check, signature rendering, diagnostics; unit tests
      Done: `templates.ts` (parser, wrapper, signature, block), 50 tests in `test/codemode-templates.test.ts`.
- [x] T2 sources and registry: user, project (trusted only), skill (scan of every skill without `disable-model-invocation` at
      `session_start`, before the description is committed), extension directories; priority and shadow diagnostics; `mcp__` directory with
      no such namespace; reserved `my_templates`; limits (64 KiB file, 500 templates); scan at `session_start` and `/reload`;
      `codemode-templates` added to `TRUST_REQUIRING_PROJECT_CONFIG_RESOURCES`; tests incl. skills of an untrusted project give none
      Done: `template-registry.ts` (sources, priority, shadow, limits), `template-session.ts` (scan at `session_start`, trust; an `mcp__` group is kept by the scan and hidden or shown when templates are used, because the MCP extension loads after codemode),  `codemode-templates` in the trust-requiring list; tests in `test/codemode-templates.test.ts`, `test/suite/agent-session-codemode-templates.test.ts`. Alias attachment counts on the line only (spec, open point 4).
- [x] T3 `pi.registerCodemodeTemplates(dir)` in `core/extensions/types.ts` and the runtime, disposer, attribution of
      diagnostics; test with a fake extension
      Done: `registerCodemodeTemplates` + `getCodemodeTemplateDirs` + `onCodemodeTemplateDirsChanged`, `core/codemode-template-dirs.ts`; `test/extensions-codemode-templates.test.ts`.
- [x] T4a `xpi-codemode` sandbox, all backends: `templates` option, `VmStartData.templates` in `runtime/protocol.ts`, prelude table and
      guard (`templates.X does not exist ...`, `is not loaded`), wrapper evaluation with a stack-visible file name, the deterministic-mode
      fingerprint includes the template sources; one test per backend (`inline`, `worker`, `remote`, `cloudflare`, `portable`) running the
      same script to the same output; tests in `xpi-codemode/test`
      Done: `templates` option, `VmStartData.templates`, prelude table and guard, wrapper evaluated as `codemode-template:<ns>.<name>`, fingerprint; `packages/xpi-codemode/test/templates.test.ts` runs worker, inline and remote (the Cloudflare and portable entries wrap the same two).
- [x] T4b payload: the 256 KiB per-script cap, order of compilation for a dynamic `templates[`, the hint listing every name; check the
      Workers RPC payload limit by hand and record it in the PR
      Done: 256 KiB cap and the dynamic `templates[` order in `template-select.ts`. The Workers RPC payload limit was not checked by hand (no Workers runtime here); recorded in the PR.
- [x] T5 host wiring in `execute.ts`: word scan for the templates a script needs, `details.templates`, template calls go through the
      script's `tools` (nested rows, hooks, validation, protect); `getScriptReach` adds the words of the selected templates' bodies
      (`reachesTools`); `DISCOVERY_GLOBALS` gains `templateSource` and `loadSkill`; tests (a server only a template calls is awaited)
      Done: `execute.ts` selection by words, `details.templates`, template calls through the script `tools`; reach in `getScriptReach`; `DISCOVERY_GLOBALS`; tests in the suite file (a hook blocks a call inside a template).
- [x] T6 lookups: templates block in `describeNamespace` (text and `{ json: true }`), `templateSource`, `listNamespaces` lines for
      template-only namespaces and `my_templates`, `, M templates` on the catalog line (spec 01 format), announcement lines for new
      templates; tests
      Done: Templates block, `templateSource`, `listNamespaces`, counts on lines, announcement lines; `test/codemode-template-announce.test.ts`.
- [x] T7a skills field: `core/claude-tool-names.ts` (the map and `mapTool` moved from `extensions/subagent/resolve.ts`, unchanged;
      `resolve.ts` imports it); `SkillFrontmatter["allowed-tools"]`, `Skill.allowedTools` in `core/skills.ts` (string split outside
      parentheses, list, dedupe, bad entries); mapping with `subagent.toolMap`, qualifier dropped, namespace names and `*`, unmapped to
      `missing`; the subagent tests still pass; tests
      Done: `core/claude-tool-names.ts`, `allowed-tools` parsing and `resolveSkillTools` in `core/skills.ts`; `test/skills-allowed-tools.test.ts`; subagent tests pass.
- [x] T7b `loadSkill`: `loadSkill(name)` text and `{ json: true }`, `missing`, disabled-invocation skills refused, unknown skill
      text, the `codemode` hint in `formatSkillsForPrompt` and `system-prompt.ts`; a test that `allowed-tools` grants and restricts nothing
      Done: `loadSkill` text and `{ json: true }`, `missing`, refused and unknown skills, the `codemode` hint; `allowed-tools` test in `test/suite/agent-session-codemode-templates.test.ts` (a script still calls a tool the field does not list; a tool no one registered stays uncallable).
- [x] T8 `/codemode-template save|list`: script from the branch, editor draft with TODO rule (no parameter step), user and `--project`
      destinations, overwrite confirmation, namespace suggestion, rescan and announcement; tests with a fake UI
      Done: `template-command.ts`; `test/codemode-template-command.test.ts`.
- [x] T9 `protect` default `readOnly` gains `codemode-templates/` (decision 19): `SETTINGS_DEFAULTS.protect.readOnly`, schema; tests that
      `write`/`edit` are blocked for `~/.pi/agent/codemode-templates/x.js` (absolute path outside the project), `.pi/codemode-templates/`,
      a skill's directory and a symlinked path, `read` is allowed, the save command is not blocked
      Done: default `readOnly` entry, schema, tests in `test/protect-match.test.ts`.
- [x] T10 subagent children: same directories and trust inheritance; tests with a child spawn helper (no real model)
      Done at argument level (no real model, no child started): `test/subagent/faults/trust-args.test.ts` checks that an agent's child and a fork get `--approve` / `--no-approve` from the parent; the untrusted scan itself is tested in the suite file (skills and project directory through the resource loader).
- [x] T11 the two eval cases (task with and without a template) in the tools suite; read `details.templates` in the harness; add
      `loadSkill`, `templateSource`, `listNamespaces` to the lookup pattern in `metrics.ts` if PR #174 lacks them
      Partly: instead of two cases, `--templates` for the tools suite (`tool-templates.ts`, `--selftest` checks location and parsing; the three templates were also run against the fixture in the sandbox by hand). Lookup pattern has `loadSkill|templateSource`. The harness counts template use from the scripts' text instead of `details.templates`: `template calls` and `templateSource` in the report and `--compare`, and `templates` on/off in the result file and the compare header.
- [x] T12 docs: `codemode.md`, new `codemode-templates.md` and `docs.json`, `skills.md` (`allowed-tools`), `extensions.md`,
      `slash-commands.md`, `settings.md`/`configuration.md`, `protect.md`, `subagent.md` and `subagent-porting.md` (moved tool map),
      `session-format.md`, `porting.md` (codemode entry, Pick table, option in the graph), `xin-pi.md`, both READMEs
- [ ] T13 (run by the lead) real-model checks by hand (Opus writes and saves, Haiku reuses; a skill with `allowed-tools` and a template; a blocked call
      inside a template; the model asked to write into the template directory; a subagent), recorded in the PR
- [ ] T14 (run by the lead) measurement: `--compare` table against spec 01 numbers in the PR description
