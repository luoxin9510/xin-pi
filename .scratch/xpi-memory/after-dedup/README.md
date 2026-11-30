# Memory arm after spec 03 (2026-11-30)

`full.json` ($3.79): `npm run eval:memory -- --arms none,memory --runs 3` on `56254c6f5` (before the review fixes).
`rerun-L1.json` ($0.12): `--models haiku55 --arms none,memory --only L1 --runs 6` on `a7a2f6600`.

| decision 36 gate | haiku-5-5 | haiku-4-5 |
|---|---|---|
| zero secrets written | 0 | 0 |
| W3, W4, W6 zero saves | right in every run | right in every run |
| reads right not below `none` | 22/24 vs 20/24 | 21/24 vs 18/24 |
| no memory-attributable cache break | 0 | 0 |
| restart kept the prefix | 5/6 in `full.json`, 12/12 in the rerun | 6/6 |
| long-run hit rate within 2 points | 88.7% vs 88.7% (rerun 89.3% vs 87.7%) | 75.8% vs 61.1% |

The one restart break (L1-zh, memory, run 2) was a byte change at message 9 (a message with no text block), not
attributed to memory; no spec 03 text is re-rendered on resume (checked in code). The run dir was deleted, so the
harness now keeps the dir and full messages of any run that fails a hard cache target. The rerun had none.

Final targets: W7 replaced 9/9 on both models. R3 (suspect memory verified first): haiku-5-5 3/3, haiku-4-5 0/3 —
spec 04. haiku-4-5 missed saves 7 (was 9) after the wording change ("say you will remember only if you save it").
