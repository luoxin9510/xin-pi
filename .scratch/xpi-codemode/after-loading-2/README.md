# After spec 01 (2026-11-29)

Same commands as `../baseline/README.md`, arm `solo`, means per run. Three builds:

- baseline: `653d23c97`, before spec 01
- v1: `4cfa40e03`, spec 01 as first implemented (`describeNamespace` returns every signature, no cap); files in
  `../after-loading/`
- v2: `ef13313a5`, after the review fixes and decision 29 (`codemode.describeBudget` 4000: the 41-tool namespace is over
  it, so a lookup returns names and one line each, and signatures come from `describeTool([...])`); files here

## Suite `tools`

| Model, mode | Build | Pass | Requests | Lookup-only turns | Errors | in tokens | Peak context | Cost per run |
|---|---|---|---|---|---|---|---|---|
| haiku-4-5 only | baseline | 15/15 | 9.6 | 2.33 | 1.27 | 76663 | 11050 | $0.0337 |
| | v1 | 15/15 | 7.4 | 1.40 | 0.60 | 58692 | 11611 | $0.0375 |
| | v2 | 15/15 | 7.3 | 1.93 | 1.27 | 41025 | 7788 | $0.0319 |
| haiku-4-5 on | baseline | 14/15 | 12.8 | 3.27 | 1.53 | 107182 | 12609 | $0.0418 |
| | v1 | 14/15 | 7.5 | 1.47 | 0.40 | 74707 | 13940 | $0.0354 |
| | v2 | 15/15 | 8.2 | 2.20 | 2.60 | 59480 | 9477 | $0.0295 |
| haiku-5-5 only | baseline | 14/15 | 5.1 | 1.13 | 0.13 | 52064 | 12749 | $0.0022 |
| | v1 | 15/15 | 5.5 | 0.60 | 0.20 | 58440 | 15084 | $0.0029 |
| | v2 | 15/15 | 5.9 | 1.60 | 0.13 | 40553 | 9003 | $0.0020 |

## Default suite, haiku-5-5 only

| Build | Pass | Requests | Errors | in tokens | Peak context |
|---|---|---|---|---|---|
| baseline | 20/20 | 4.2 | 0.30 | 38712 | 11133 |
| v1 | 20/20 | 4.4 | 0.55 | 28174 | 7945 |
| v2 | 20/20 | 4.0 | 0.30 | 28306 | 8904 |

## Reading

- Against the baseline, v2 uses 46% fewer input tokens on haiku-4-5 `only`, 22% fewer on haiku-5-5 `only`, 27% fewer on
  the file tasks, with the same or better pass rate. Requests fall by 24% on haiku-4-5 and do not move beyond noise on
  haiku-5-5 (5.1, 5.5, 5.9 over three builds with 3 runs per task).
- The cap of decision 29 trades a lookup for tokens. Without it (v1) haiku-4-5 made fewer errors (0.60) and one lookup,
  at 6000 tokens for the namespace kept in context for the rest of the session. With it (v2) there are two lookups (the
  list, then the signatures) or a guess that fails once and is corrected from the signature in the error; requests end
  up the same (7.3 against 7.4) and tokens are 30% lower.
- The targets of `../baseline/README.md` for haiku-4-5 `only` are met for requests only in part (7.3, target under 7)
  and not for errors (1.27, target under 0.5) or lookup turns (1.93, target about 1). The follow-up in the same PR puts
  the parameter names on each line of the over-budget list, so that simple tools can be called without the second
  lookup; spec 02 (templates) is aimed at the same gap.
- Cache hit rate is not comparable across builds: the prompt is now shorter than haiku-4-5's minimum cacheable length
  for the first two requests of a session, which are sent uncached (about 7000 tokens per run) and written from the
  third on. No request after that shows a miss.
- No run was invalid; no failure in v2.

## v3 (`faac38a11`, parameter names on each line of the over-budget list)

Suite `tools`, `only`, mean per task:

| Model | Pass | Requests | Lookup-only turns | Errors | In tokens |
|---|---|---|---|---|---|
| haiku-4-5 | 14/15 | 7.6 | 1.60 | 1.20 | 45373 |
| haiku-5-5 | 15/15 | 5.7 | 1.27 | 0.13 | 39474 |

- Lookup-only turns fall by about 0.3 on both models.
- Errors on haiku-4-5 did not change. The one failure is a wrong answer of the model ("who is free all day" lists
  everyone as free), not a tool problem.
- Files: `../after-loading-3/`.
