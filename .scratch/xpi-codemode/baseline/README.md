# Baseline (2026-11-29)

Run on the build of `653d23c97` (the head of PR #174, same tree as its merge `5c50c1f35`), before any change of spec 01.
`eval:delegation`, arm `solo`. Means per run. `in` is input + cache read + cache write of the main model.

## Suite `tools` (41 fake MCP tools, 5 tasks, 3 runs each)

| Model | Mode | Pass | Requests | Lookup-only turns | Mixed | Errors | Scripts | Tool calls | Cache hit | in tokens | out tokens | Seconds |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| haiku-5-5 | on | 15/15 | 6.1 | 1.00 | 0.33 | 0.27 | 3.8 | 11.0 | 85.8% | 63364 | 1466 | 17 |
| haiku-5-5 | only | 14/15 | 5.1 | 1.13 | 0.07 | 0.13 | 4.1 | 9.9 | 83.0% | 52064 | 1364 | 12 |
| haiku-5-5 | no codemode | 15/15 | 3.7 | 0 | 0 | 0 | 0 | 6.5 | 89.0% | 40609 | 997 | 10 |
| haiku-4-5 | on | 14/15 | 12.8 | 3.27 | 0.00 | 1.53 | 6.5 | 12.8 | 88.1% | 107182 | 3295 | 32 |
| haiku-4-5 | only | 15/15 | 9.6 | 2.33 | 0.07 | 1.27 | 8.5 | 10.2 | 85.4% | 76663 | 2646 | 25 |
| haiku-4-5 | no codemode | 15/15 | 3.6 | 0 | 0 | 0 | 0 | 7.1 | 86.9% | 32537 | 1321 | 11 |

## Default suite (10 file tasks, 2 runs each), haiku-5-5

| Mode | Pass | Requests | Errors | Scripts | Tool calls | Cache hit | in tokens | out tokens | Seconds |
|---|---|---|---|---|---|---|---|---|---|
| on | 20/20 | 5.8 | 0.00 | 0.0 | 5.7 | 88.9% | 46234 | 2039 | 18 |
| only | 20/20 | 4.2 | 0.30 | 3.1 | 6.0 | 83.9% | 38712 | 1809 | 12 |

## What it says

- `only` beats `on` everywhere: fewer requests and tokens, same pass rate. In the file tasks the model never wrote a
  script in `on` (0 scripts in 20 runs): given both ways to call a tool it takes the direct one.
- With 41 tools, declaring them all directly (no codemode) is the cheapest: no lookup turn and no errors. Codemode pays
  one lookup turn per task on haiku-5-5 and two to three on haiku-4-5, and the tasks are too short for batching to win it
  back. The suite does not show what happens with hundreds of tools, where direct declaration stops being affordable.
- haiku-4-5 is much worse in codemode than haiku-5-5: 9.6 to 12.8 requests against 3.6 direct, and 1.3 to 1.5 errors per
  task. This is the gap spec 01 (everything about a namespace in one lookup, errors that carry the signature) and spec 02
  (templates) aim at.
- Two failures in 90 tool-suite runs, both wrong work by the model, none from the fixture; no run was invalid.
- Small samples (3 runs per task): differences under about one request per task are noise.

## Targets for spec 01, same suite

- haiku-4-5 `only`: lookup-only turns from 2.33 towards 1, errors from 1.27 to under 0.5, requests from 9.6 to under 7.
- haiku-5-5 `only`: requests not above 5.1; lookup-only turns stay at about 1.
- Default suite `only`: requests not above 4.2, pass rate 20/20.
- Cache hit rate not lower than the baseline of the same row.

Files: `<model>-<suite>-<mode>.json` in this directory (`h55` = haiku-5-5, `h45` = haiku-4-5, `nocm` = no codemode).
