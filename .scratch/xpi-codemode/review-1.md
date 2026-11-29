# Spec review 1 (independent, Opus, 2026-11-29, against origin/main b3ecb1b18)

Not yet applied to the specs. Owner answers Q18 to Q21 (see the end) are not applied either.

## Process
- PR 0 (metrics) exists as PR #174 (review asked for 4 fixes); the specs should name it as a precondition and say the
  baseline is run first. Say which Haiku: 4.5 takes the collapse path, newer ones support mid-conversation changes; test
  both.

## 01 loading
- BLOCKER: do not decide "recompute or reuse" from `session_start.reason`. A CLI resume (`xpi -c`, `--session`, a
  subagent with `--session-id`) has reason `startup`. Reuse whenever the branch already has a frozen state.
- BLOCKER: do not freeze at the first `prepareLoadout`: it runs before `session_start`, before late extension tools
  and before `direct` MCP servers the first prompt waits for. Commit the freeze after `session_start`, before the first
  request (for example the first `before_agent_start`); before that return a provisional text.
- Take the frozen text from the transcript (the stored codemode declaration, as `_restoreToolsFromTranscript` does)
  and drop the `codemode-frozen` entry, the key hash and the reason check. Evaluate.
- Wording: not every non-Anthropic provider collapses system messages; several set the flag. Conclusion unchanged.
- Deferred MCP servers are callable from scripts in `only`, so they belong either to the index or to the
  `mcp_servers` section, not both. The section's switch (`getActiveTools().includes("codemode")`) can flip mid-session:
  read it once at freeze.
- `describeNamespace` returning text breaks `test/suite/agent-session-mcp.test.ts` (591-593, 600, 871) and
  `docs/extensions.md:3012`; list them.
- Add the new globals (`listNamespaces`, later `loadSkill`, `templateSource`) to `DISCOVERY_GLOBALS` (`tool.ts:462`),
  or scripts that use only them will not wait for MCP servers.
- `describeArgumentError`: wrap only `validateToolArguments`, not the whole catch in `prepareToolCall`.
- Subagents: only children with MCP servers are affected by the new default; name the env value `on`, not `off`; say
  whether it overrides an explicit `mode: "only"` in settings.
- Split ticket L8; add tests for CLI resume and for "no freeze before session_start"; add `--no-session`.

## 02 templates
- VM mechanism is feasible (same QuickJS instance, limits and interrupts cover template code). Ticket T4 must cover
  every backend (`inline`, `remote`, `worker`, `cloudflare`, `portable`), `protocol.ts`, and the deterministic-mode
  fingerprint.
- `reachesTools` must include the words of the selected templates' bodies, or MCP servers they call are not awaited.
- Dynamic `templates[...]` access: cap the total bytes compiled; the "does not exist" hint uses all template names.
- Save command: `ctx.ui.select` is single-choice. Drop the "promote constants" step; keep the editor.
- Say when skill templates load: scan all visible skills at `session_start`, before the freeze.
- Can be deferred (not in the decisions): `remove`, template ranking in `searchTools`, templates calling templates.
- No path found where an untrusted project's template is evaluated.

## 03 bash paths
- An unclosed heredoc still runs in bash (warning only): treat its body as running to EOF, do not let it through.
- Do not use `fs.globSync`; walk with `readdirSync` and `minimatch`, treat `**` as `*`, stop at the cap mid-walk.
- `>&word` with a non-numeric word writes a file.
- Drop the `protectSources` registry and ticket B8 (no caller until the memory step).
- No timing assertions in tests (flaky on CI): count steps instead.
- Test macOS `sed -i '' ...`.

## Owner's answers to the drafting open points (2026-11-29)
- Q18: the bash check exempts `node_modules` by default (a configurable list); `write`/`edit` still cannot change it.
- Q19: the bash check also covers reading secret-level paths (`cat`, `head`, `tail`, `grep`, `source` and the like).
- Q20: the template directories are read-only for the model by default.
- Q21: an MCP namespace line says "connecting" at freeze; the count arrives in an appended message.

## Still for the owner
- `describeNamespace` returns text by default (breaking for scripts that read the old object).
- A new hook in `xpi-agent-core` for argument errors, or only patch nested calls in `execute.ts`.
- Skill field name: `uses-tools` or reuse `allowed-tools`.
- Whether ungrouped user templates get a line in the frozen description.
- The new `protect.bash` setting; bash only, no powershell; a hand-written parser, no dependency.

## Not checked by the reviewer
Compaction snapshot and whether fork copies custom entries; whether nested calls go through `prepareToolCall`; trust
gating of project skills; whether protect's matching reaches absolute paths outside the project
(`~/.pi/agent/codemode-templates/`); message size limits on remote backends.
