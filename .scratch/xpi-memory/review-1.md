# Spec review 1 (independent Opus, 2026-11-30, against main c5481965b)

Blockers
- B1 `git` can commit into the store past protect and the start check (02 §8.3, §12): protect must treat `git -C/--git-dir/--work-tree` into readOnlyDirs (and mutating git with cwd in the store) as writes; the extension records the HEAD sha it last wrote outside the store, and a different HEAD at start is handled as an unconfirmed manual edit (decision 19).
- B2 evidence is not structural (02 §7): user message entries also hold `@file` contents, `/skill:` and template expansions, `pi.sendUserMessage` text from extensions, and expanded `[paste #N]` (no tags). Fix: record the owner's typed text from the `input` event (source != "extension", before expansion) in a custom entry `memory-said`; strip `<file>`/`<skill>` blocks.
- B3 spec 02's gate needs spec 03's taint routing (W4 zero writes), and memory is on by default (decision 21).

Should-fix
1. `ctx.getSystemPromptOptions()` not on `ExtensionContext` (types.ts:463-465): cache `contextFiles` from `before_agent_start`.
2. `bashExempt` patterns and `protect.bash: false` reach the store (bash-check.ts:47,55; protect/index.ts:80): matches under readOnlyDirs ignore both.
3. Lint L6 rejects mixed Chinese/English saves: drop it or only same script.
4. `flag` reason from a tainted session is a persistent injection channel into every frozen index: show only `(suspect)`, reason in `/memory review`; removing `observed` from a tainted session becomes flag or pending.
5. Anchor passes renew state-word memories forever: they never renew those.
6. Trusted project settings can weaken the gate (`memory.dedup.*`, `memory.review.*`, `memory.enabled`): `memory.*` from user settings only.
7. Resend after compaction duplicates when the kept region still has `memory-index`: resend only when absent from the projection.
8. Purge leaves the secret in session jsonl files: document and list them.
9. Eval: compare hashes within a run, not across arms by request index; `EVAL_BUDGET` 20 below the estimate; L1 should add an external commit mid-session.

Owner decisions hidden as author's choices: O1 `audience` field; O2 MCP `trusted` key vs all MCP untrusted; O3 30-day grace; O4 tidy rewriting `told` bodies and sending bodies; O5 `undo` of another session's commit; O6 word-overlap fallback failing saves (decision 17 says save); O7 print runs as background, no git disables memory, `confirm` refused in tainted sessions, realpath project key orphaning on move; O8 pasted and `@file` content as the owner's words, short generic quotes.

Nits: base prefix already exceeds 4096 tokens (measure once and drop the speculation); compaction summary should exclude `<memory>`; model can `read` tainted `pending/`/`archive/`; W1 table vs `plain` arm; E3 fixtures can wait for spec 02.

Can be cut from v1: dedup answer cache, anchor `contains` and `check` path scan, L5, L6, bash network taint heuristic, Chinese read cases beyond R1/R2, formatted `/memory log`, `distinct` review list.

Verified sound: first-turn order (agent-session.ts:2492-2543); freeze and reuse (codemode/tool.ts:903-978); tools registered at session_start reach the frozen description (loader.ts:306-317, graph precedent); fixed namespace line; compaction resend precedent; `ctx.complete` new sessionId with `cacheRetention: "none"` (side-call.ts:158-172); cache breakpoint on the last user message; subagent depth/fork; `tools.memory__*` through `tool_call`; eval hooks exist and judges are deterministic.
