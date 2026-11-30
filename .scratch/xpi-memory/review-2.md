# Spec review 2 (incremental, Opus, 2026-11-30)

Blocker
- B1-r: a later write launders a foreign commit into the HEAD record. Fix: under the lock, before every store write,
  require HEAD == record and a clean tree for the touched files; otherwise refuse (commands may use the start-check
  confirm). Test: external commit mid-session, then a save, refused.

Should-fix
1. CLI stdin and `@file` content enter the first message with source "interactive" (cli/initial-message.ts:20-43,
   file-processor.ts:57): return spans from `buildInitialMessage` as `pastedSpans`; fix the wrong claim in 02 §7.1.
2. `pastedSpans` only on `submitValue`: also Alt+Enter follow-up (interactive-mode.ts:4715), the compaction queue
   (5040-5095), custom editor (3028) and `EditorComponent.onSubmit`; compute spans after both trims.
3. Compaction resend must decide from the latest `memory-index` (and `memory-changes`), not the earliest.

Nits: `env GIT_DIR=… git` and `env -C`; `audience` owned by spec 03 (fix 02 line 25); stale references (02 §9.2 stage
number, line 98, line 100; 01 line 269); op list in 02 §8.2; one-time `.gitignore` for `usage.json` in spec 02; say in
02 §10 that a 02-only release has no quote judgement.

Verified sound: B1 parts, B2 core, B3, should-fix 1–9 of review 1, decisions 26–33, cross-spec stage order, decision 25.
