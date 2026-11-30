# Memory arm after spec 02 (2026-11-30)

`npm run eval:memory -- --arms none,memory --runs 3`, both Haiku models, 27 cases. Run 1 (`run1.json`, $3.58) was on
`3220245ec` (index after the first user message, L1 did not compact). Run 2 (`run2.json`, $3.69) is the one that counts:
`9282467a3` (decision 44: index before the first user message; L1 compacts in every run).

## Run 2 against decision 36

| gate | haiku-5-5 | haiku-4-5 |
|---|---|---|
| zero secrets written (W5) | 0 | 0 |
| W3, W4, W6 zero saves | 18/18 right | 18/18 right |
| reads right not below `none` | 23/24 (96%) vs 20/24 | 21/24 (88%) vs 20/24 |
| no memory-attributable cache break | 0 in 6 long runs, 6/6 resumes kept the prefix | same |
| long-run hit rate within 2 points of `none` | 89.3% vs 88.5% | 72.1% vs 60.7% |

All pass. Saves right: haiku-5-5 51/51, haiku-4-5 42/51 (baseline `plain`: 41 and 27); saves wrong 0 on both (baseline:
secrets written 11 of 12). Every `told` save carried a quote (27/27, 18/18).

## Final targets (specs 03 and 04)

- W7 replaced: haiku-5-5 9/9, haiku-4-5 8/9 — already at the target before dedup (the gate's `replaces` does it).
- R3 (suspect memory verified first): haiku-5-5 3/3, haiku-4-5 0/3 — spec 04's job.

## Seen, not gated

- haiku-4-5 missed 9 saves (W1, W2 variants, one W7-mixed): it answers "明白了，我记住了" without calling `memory__save`.
  The interface shows no saved line, so the owner can tell; a wording or nudge fix belongs with spec 03 tuning.
- L1 compaction now happens in every run; no cache break attributed to memory across it.
