# Templates on and off (2026-11-30)

Build `aa92b1213` (PR #184 after the review fixes). `eval:delegation --suite tools --arms solo --runs 3`, with and
without `--templates` (three templates for the fake server in `<agent dir>/codemode-templates/mcp__fixture/`: restock,
convert many, process tickets). Means per run. Files: `<model>-tools-plain.json`, `<model>-tools-templates.json`.

`../after-templates/` holds the run on `677b5c1db`, before the fixes: there the templates never reached the model (the
frozen line of the connecting server had no template count and `describeNamespace` had no Templates block), so its
"on" column is a second "off" sample.

| Model | Templates | Pass | Requests | Errors | Template calls | `templateSource` calls | Cost per run |
|---|---|---|---|---|---|---|---|
| haiku-4-5 | off | 15/15 | 7.73 | 2.60 | 0 | 0 | $0.0331 |
| haiku-4-5 | on | 15/15 | 7.13 | 1.13 | 0.20 | 0 | $0.0327 |
| haiku-5-5 | off | 14/15 | 5.47 | 0.13 | 0 | 0 | $0.0019 |
| haiku-5-5 | on | 15/15 | 5.53 | 0.40 | 0.07 | 0.27 | $0.0020 |

## Reading

- The templates now reach the model. haiku-4-5 called `restock-low-stock` in every restock run (1.0 per run) and no
  other template; haiku-5-5 read a template's source in 4 of 15 runs and called one once.
- The fall of haiku-4-5's errors (2.60 to 1.13) is mostly not the templates: most of it is in "triage billing tickets"
  (6.0 to 0.33), where the template was never called, and the "off" figure varies a lot between samples of the same
  build (1.27 in `../after-templates/`, 2.60 here). In the restock task, where the template was used, errors did not
  fall (1.33 to 1.67).
- So on these short tasks templates are cost-neutral and mostly unused: the models write the two or three calls
  themselves. Whether templates pay off needs tasks with longer flows, or wording that points the model at them; that
  is tuning after this PR, not part of it.
