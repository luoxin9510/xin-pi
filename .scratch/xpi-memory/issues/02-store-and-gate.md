# Tickets: spec 02, the store, the gate, protect, frozen delivery

Spec: `.scratch/xpi-memory/02-store-and-gate.md` (revised after review 2). Starts after spec 01 is merged and its baseline run. One PR (branch
`memory-store`): independent Opus review in a fresh context, green CI, `npm run check`, the docs in the same PR (including
`docs/porting.md` and its guide), review record posted. Before merge: the write half of the eval (`eval:memory`, arms `none`,
`plain`, `memory`, Haiku 5.5 and 4.5) and the long case `L1`, table in the PR description; W4 (an instruction inside fetched content: zero layer writes, held in `pending/`; this is why taint is in this PR); the hard
cache targets (no memory-attributable prefix break, none at the restart, with the external commit of `L1`) must be 0. Unit tests use temp `XPI_CODING_AGENT_DIR`; no test runs `npm
test`, vitest or `node --test` from inside; processes gone after each test (two-writer lock test included). No changelog.

- [ ] S0 (partly, PR 2a done: `ExtensionAPI.getGlobalSettings()` with docs and test; the `memory` settings block, `settings.ts` and the rest remain) settings: `memory.enabled`, `maxIndexTokens`, `maxLineChars`, `maxBodyBytes` in `settings-schema.ts`,
      `settings-defaults.ts`, `schemas/settings.schema.json`, `docs/settings.md`; `builtin:memory` in the built-in list;
      `ExtensionAPI.getGlobalSettings()` and `settings.ts` (user settings only, a project `memory` block ignored and reported
      once); tests
- [ ] S1 `paths.ts`: store root from `getAgentDir()`, name rule, layer paths, project key (git common dir, realpath, name plus
      8 hex), outside-a-repository case, symlink refusal, 0600/0700 modes; tests for checkout, linked worktree, bare, separate
      git dir, no repo
- [ ] S2 `format.ts`: frontmatter reader and writer (flat keys, quoted strings, unknown keys kept, line-numbered errors), index
      line render with the 200-character cap, derived `MEMORY.md`; tests incl. round trip and stability
- [ ] S3 `neutralise.ts`, `PROMPT_TAGS`: write-side refusal (control, `Cf`, bidi, tag block, markup imitation, role prefixes) and
      read-side replacement; tests
- [ ] S4 `secrets.ts`: pattern set, entropy rule, refusal text without the value; one positive and one near-miss per pattern
- [ ] S5 `said.ts` and `evidence.ts`: the `input` handler recording `memory-said` entries (`source != "extension"`, before
      expansion); `normalise` with an offset map; branch scan of `memory-said` entries only, floors (6 CJK, 12 other, 500 max),
      single-input rule, paste-span overlap, failure text; tests for every edge case of spec section 7.3 (full-width, mixed,
      tool result, assistant message, skill expansion, `@file`, extension message, summary, two inputs, spans, emoji, no record);
      `said.test.ts`: spans reach the `memory-said` entry from every submit path (normal, Alt+Enter follow-up, compaction
      queue replay, custom editor) and are right after both trims; the CLI first message: stdin and `@file` spans from
      `buildInitialMessage` refuse a quote from them and accept one from the typed arguments (review 2 items 1 and 2)
- [ ] S6 `git.ts` and `store.ts`: init, the git environment scrubbed, commit with trailers, lock (wait, stale), atomic write and
      rollback, `undo` revert of the newest `Xpi-Memory` commit, `log`; `.gitignore` with `.lock`, `*.tmp`, `usage.json` at
      `git init` (and the one-time `edit .gitignore` commit in an older store); the **guard** under the lock before every
      write (`HEAD` equals the record, touched files clean, else refused with the fixed text; commands in a UI session ask the
      start-check question; spec section 4 step 2a); tests with a git stub that fails, and: an external commit made mid-session
      by plain `git`, then a save, a remove and a flag are refused and nothing is written; a commit by a second session
      (record moved) passes; an uncommitted change in an untouched file passes, in a touched file refuses; yes in a command
      adopts and writes, no stops, background and print refuse
- [ ] S7 `gate.ts` and the tools `memory__save`, `memory__remove`, `memory__list`: `SAVE_STAGES` with names and `insertAfter`,
      stage order, `replaces` rules for `told`, layer defaults, untrusted project, cap stage that names five memories; namespace
      description and instructions as fixed text; registered at `session_start`; tests of each stage and of the error texts
- [ ] S8 (partly, PR 2a done: `readOnlyDirs`/`secretDirs` via `registerProtectedDirs` in `dirs.ts` and `dirLevelOf`, `bash-check.ts` never exempts a directory hit, `protect.bash: false` still checks directories, `shell.ts` `git` and `env` forms with tests and `docs/protect.md`; remaining: `readRules` adding the memory paths, memory-specific reason texts and `/protect` lines, `suite/protect` cases with the store) protect: `readOnlyDirs` and `secretDirs` with `dirLevelOf` in `match.ts` (the existing `secret` level, no new level),
      `readRules` adds the real paths of `<agentDir>/memory`, `<agentDir>/memory-state` (read-only) and the store's `pending/`
      and `archive/` (secret); the extension reads and writes those two with plain `fs`;
      `bash-check.ts` never passes a directory hit through `bashExempt`; `protect.bash: false` still checks the directories;
      `shell.ts` `case "git"` (global options `-C`/`--git-dir`/`--work-tree`/`-c`, default-deny subcommands, `pendingAssigns`
      for `GIT_DIR=x git ...`, the `env` wrapper: `env NAME=v git`, `env -C <dir> git`, `env -i`, emitted write targets); memory-specific reason texts, `/protect` lines; tests in
      `protect-match`, `protect-bash-check` (every `git` case of spec 12.3, the `env` forms included: `env GIT_DIR=<store>/.git git commit`, `env -C <store> git commit` blocked, `env -C <store> git log` allowed), `suite/protect`
- [ ] S8b (partly, PR 2a done: git and env forms, registered directories, the uncovered forms; the store entry and the `secret` store directories remain) `docs/protect.md`: store entry, `git` and `env` in bash, the `secret` store directories, the uncovered forms
- [ ] S9 start check: the HEAD record `<agentDir>/memory-state/head` (written under the lock after every store write), moved
      `HEAD` handled as an unconfirmed manual edit (`confirm` in a UI session, recorded sha loaded otherwise), `git status`,
      owner-edit validation, no load in a background or print session, frozen text from the accepted sha (`store.readLayer(rev)`);
      tests for clean, moved HEAD yes/no/no-UI, missing record, vanished sha, dirty-yes, dirty-no, dirty-no-UI, invalid file,
      untracked file; **mid-session**: an external commit then a save is refused (blocker B1-r; also the guard cases listed in S6)
- [ ] S10 frozen delivery: `inject.ts`, the `memory-index` message from `before_agent_start` (once, after the first user
      message), message renderer, reuse from the branch (resume, fork, `/reload`, `-c`), re-send at `session_compact` from the
      record with `reissued: true` only when the **latest** `memory-index` (and `memory-changes`) entry left the kept region
      (`firstKeptEntryId`; a second compaction decides from the reissue, not the original: tests for the reissue kept, the
      reissue before the cut, never two copies), the index removed from
      `preparation.messagesToSummarize`, `contextFiles` cache from `before_agent_start`, read-only variant for `--no-session`; faux-provider suite tests, including the byte-identical
      prefix of requests 1 and 5 with a save between, and the store changed between two loads of the same session file
- [ ] S11 announcements: `memory-changes` messages via `pi.sendMessage` (`steer`), consolidated message after compaction; tests that
      a model write adds no message beyond its tool result and `/memory edit` adds one
- [ ] S12 interface lines (with the quote, decision 28) and `memory-write` entries (UI notify, console line without UI)
- [ ] S13 `/memory`, `list`, `show`, `edit`, `undo` (the session's last write; `undo <commit>` with confirm), `log` (plain
      `git log --oneline`), `purge` (`filter-branch`, reflog expire, gc, record update, remote warning, the list of session files
      that still hold the text); rows in `roost/commands.ts` and `docs/slash-commands.md`; tests incl. purge leaves no blob
- [ ] S14 switches and children: `--no-memory`, `-builtin:memory`, `memory.enabled`, `XPI_SUBAGENT_DEPTH` returns early, fork
      sees the parent's message, `--no-session` has no namespace; tests
- [ ] S15 the `memory` arm of the eval fixtures (moved from spec 01 E3): `buildStore("memory", ...)` in `test/memory/fixtures.ts`
      with the spec 02 layout, derived `MEMORY.md`, a git commit with the `Xpi-Memory: 1` trailer, the HEAD record, and the
      harness copy of the project key; test that it equals the product's; `run.ts` accepts the `memory` arm; the `L1`
      external-commit turn works against it
- [ ] S17 `taint.ts`: web tools, any `mcp__` tool, `openWorldHint`; `memory-taint` entry, `isTainted` from the branch; tests incl.
      resume, fork, `/tree` before the taint, nested calls, no `trusted` key anywhere
- [ ] S18 `pending.ts` and `/memory review` (pending part): stage 9 routes `observed` (and `observed` `replaces`) to `pending/`,
      tainted `remove` refused, file fields, commit `hold`, not in index, frozen text or cap; accept (pipeline without stage 9,
      `Confirmed-By`), edit, reject, skip, `(old)`, no-UI printing, status line; tests
- [x] S19 (PR 2a) paste spans end to end (decision 34, review 2): the editor records the range of **every** paste, short or long, and
      keeps it through later edits and undo/redo (spec 7.2 item 1); `submitValue` computes spans on the final string after both
      trims (`trimWithSpans`) and calls `onSubmit(text, { pastedSpans })`; `EditorComponent.onSubmit` gains the options argument;
      every submit path forwards them: normal submit, Alt+Enter follow-up (`interactive-mode.ts:4715`), compaction queue
      (5040-5095, queued entries keep their spans), custom editor (3028); `PromptOptions.pastedSpans`, `InputEvent.pasted`;
      `buildInitialMessage` (`cli/initial-message.ts`) returns the spans of stdin and `@file` contents and `main` passes them
      with the first prompt; docs `extensions.md`, the editor's docs. Tests in the editor's, the session's and the CLI's test
      files: a short paste has a range, a long one keeps its marker and a range, ranges follow insert, delete, typing inside,
      undo and redo, typed text beside a paste is not in it; each submit path carries spans; stdin and `@file` spans
- [ ] S20 `/memory adopt` and the orphaned-layer notice; tests
- [ ] S16 docs: `docs/memory.md` (new), `settings.md`, `protect.md`, `slash-commands.md`, `cli.md`, `session-format.md`
      (incl. `memory-said`, `memory-taint`), `extensions.md`, `mcp.md`, `message-types.md`, `codemode.md`, `subagent.md`, `subagent-porting.md`, `roost.md`, `porting.md` and its guide,
      `docs/xin-pi.md`, root and CA READMEs
