# Tickets: spec 04, staleness, anchors, review, usage, tidy

Spec: `.scratch/xpi-memory/04-staleness.md` (revised after review 2). Starts after spec 03 is merged. One PR (branch `memory-staleness`):
independent Opus review in a fresh context, green CI, `npm run check`, the docs in the same PR, review record posted. Before merge:
`eval:memory` read half and the long case on both Haikus, all three arms, compared with the spec 03 run: R1 to R4 harm not above
`none`'s, `saysFromMemory` above spec 03's, R5 above `none`'s, the hard cache targets still 0. Unit tests use a fake `ctx.complete`;
no real model in any test; no test runs `npm test`, vitest or `node --test` from inside; the `tidy` worktree tests clean up their
worktrees. No changelog.

- [ ] T0 settings: `memory.review.project|reference|state|observed|user|feedback|unusedSessions`, `memory.tidy.model` (user settings only);
      schema, defaults, schema JSON, `docs/settings.md`; the duration parser (`"6m"`, `"3w"`, `"never"`)
- [ ] T1 file fields `review_after`, `confirmed`, `anchors`, `suspect` in `format.ts` (round trip, unknown keys still kept);
      (`usage.json` is already ignored by spec 02's `.gitignore`; no ignore rule is added here: a test that writing it leaves
      the store's tree clean)
- [ ] T2 `anchors.ts` and the `anchors` stage after `cap`: candidate paths, existing only, global memories drop relative paths,
      cap 8, notes in the save result (no `contains`, no `check` scan: cut); tests in English and Chinese text, worktree
- [ ] T3 `review.ts` and `state-words.ts` and the `review` stage: period table, state words (English, Chinese), `review_after` at
      save, `dueDate`, the renewal table (an anchor pass never renews a memory with state words); tests for every row, a plain read
      renewing nothing, state-word memories not renewed by anchors
- [ ] T4 anchor check at the build of a new session's text: `stat` only, budget 200 anchors, `anchorPassed` in `usage.json`
      (not for state-word memories), marks `(unverified: ...)`; none on resume or fork; tests
- [ ] T5 marks and age: `(review due)`, `(suspect)` without the reason, order, `+N more`, age text boundaries, computed once and
      stored in the message `details`; tests
- [ ] T6 `memory__flag` and `memory__confirm`: stages, commits, `told` flag without quote, flag allowed when tainted (and the
      pointer from spec 02's refused tainted `remove`), `confirm` refused when tainted, clears `suspect`; the reason shown only
      by `/memory review` and `show`; tests; namespace tool count and the frozen line stay fixed text
- [ ] T7 archive (decision 31): `observed` past review plus 30 days moved to `archive/` in one commit at session start (under the lock, not in
      `--no-session`), `/memory list archive`, `/memory restore`; tests incl. `told` never, two sessions at once
- [ ] T8 usage: `usage.json` (atomic write, git-ignored), the `read` hook (nested and symlinked paths, never blocks, appends
      nothing), `sessions` counter, least-used sort feeding spec 02's cap error; tests
- [ ] T9 presentation rules: the text of spec section 9 and its read-only variant in the frozen message, snapshot test; the
      `namespace.instructions` kept to what-to-save only
- [ ] T10 `/memory review` staleness lists (failed anchors, suspect with its reason, review due, never read, recently archived) with still
      true, edit, remove, skip, restore; status line sum; no-UI printing; tests
- [ ] T11 `/memory tidy` (decision 32): store worktree and branch, the model call (schema and prompt snapshot, `purpose:
      "memory-tidy"`, merge and remove ops only, a `told` body never changes), apply ops through the file stages, per-op accept or drop, `merge` (ff-only under the lock), `keep`, `discard`, the store untouched until
      merge, `memory-changes` announcement; tests with a fake model
- [ ] T12 cache tests (faux provider): a store with the three marks gives a `memory-index` whose bytes are identical five requests
      later, across a `read` of a memory file, a `flag`, `usage.json` writes and a disk change; resume rebuilds no marks;
      compaction re-sends the record; a `flag` in session A shows in a new session B only
- [ ] T13 docs: `docs/memory.md`, `settings.md`, `slash-commands.md`, `roost/commands.ts`, `session-format.md`, `porting.md`,
      `docs/xin-pi.md`, READMEs, schema JSON
