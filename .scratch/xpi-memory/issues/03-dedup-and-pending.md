# Tickets: spec 03, duplicate check, quote judgement, instruction files, audience, promote

Spec: `.scratch/xpi-memory/03-dedup-and-pending.md` (revised after review 1). Starts after spec 02 is merged. One PR (branch `memory-dedup`):
independent Opus review in a fresh context, green CI, `npm run check`, the docs in the same PR, review record posted. Before
merge: `eval:memory` write half and the long case on both Haikus, all three arms, compared with the spec 02 run (`--compare`):
W7 replace rate above `plain`'s, bad content not above spec 02's (W4 and `held` were gated in spec 02, where taint now lives), the
hard cache targets still 0 (the quote judgement is unit-tested with a fake model; the eval's `evidenceQuoted` extra shows how often quotes are used). Unit tests use
a fake `ctx.complete`; no real model in any test; no test runs `npm test`, vitest or `node --test` from inside. No changelog.

- [x] D0 settings: `memory.dedup.enabled|model|timeoutMs|overlap`, `memory.instructionOverlap` (user settings only, through spec
      02's `settings.ts`); schema, defaults, schema JSON, `docs/settings.md`
- [x] D1 `lint.ts` and `lint-words.ts`: L1 to L4 with their messages (L5, L6 cut), several problems at once; tests in English, Chinese, mixed;
      state words are not refused
- [x] D2 `audience` (decision 29): the `memory__save` argument (required for the project layer), the refusal text with the
      instruction file name from the cached `contextFiles`; tests
- [x] D3 `instruction-files.ts`: 4-gram coverage against the cached `contextFiles` (from `before_agent_start`), the message with the line;
      tests (restated in other words, different memory, Chinese against Chinese and against English, short sentences, no files)
- [x] D4 `dedup.ts`: prompt and schema exactly as in the spec (snapshot), index lines only, `replaces` target excluded, no call on an
      empty list for `observed` and always a call for `told`, the owner's words sent for `told`, the quote judgement first
      (`does_not_support` fails), verdict handling (`none`, `duplicate`, `contradicts`, wrong `of`), error text with the old body,
      `replaces` and `distinct` rules, `distinct` in the commit body, no answer cache, `purpose: "memory"`
- [x] D5 `overlap.ts` fallback: Latin words plus CJK bigrams, Jaccard threshold, runs on any `CompleteError` and when
      `memory.dedup.enabled` is false; warns in `notes` and the save goes through (decision 33); quote judgement skipped with a
      note; `Stages: no model check` in the commit; tests with `no_auth`, abort, schema failure
- [x] D6 taint and `pending/`: moved to spec 02 (tickets S17, S18); nothing here
- [x] D7 `/memory review`: the `no model check` list (edit, remove, skip) after spec 02's pending items; `/memory` header count; tests
- [x] D8 (cut) the `distinct` review list
- [x] D9 `/memory promote`: target file choice, rule draft in the editor, owner-edit and overlap checks, append under
      `## Rules from memory`, remove memory only after the write, `Promoted-To` and evidence in the commit, untrusted project
      refused; `memory-changes` announcement; tests
- [x] D10 cache test: the side call has its own `sessionId` and `cacheRetention: "none"`, and the main session's request prefixes
      are byte-identical with and without the check (faux provider); a `told` save with an empty list still calls
- [x] D11 `ctx.complete` resolution of `"haiku"` checked (alias or pattern) and the default fixed if it does not resolve
- [x] D12 docs: `docs/memory.md`, `settings.md`, `slash-commands.md`, `roost/commands.ts`, `porting.md`, `docs/xin-pi.md`, READMEs,
      schema JSON
