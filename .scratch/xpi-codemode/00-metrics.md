# 00: measurement first (PR 0)

Status: approved by the owner on 2026-11-29 (decisions 1 to 28 in `decisions.md`). Built on `decisions.md` (decision 15). Specs 01, 02
and 03 take this as a precondition. `CA` is `packages/xpi-coding-agent`.

## PR 0 is PR #174

PR 0 is the open PR #174 (branch `codemode-metrics`, `test(coding-agent): codemode efficiency metrics and a find-the-tool
suite for the delegation eval`). It changes tests and docs only: `CA/test/delegation/metrics.ts`, `tool-fixture.ts`,
`tool-server.ts`, `tool-tasks.ts`, and `run.ts`/`tasks.ts`; the docs are the "Measuring codemode (the delegation eval)"
section of `CA/docs/subagent.md`, a pointer in `docs/codemode.md` and a row in `docs/xin-pi.md`. Its independent review
asked for four fixes; they are made in that PR, not here.

Precondition for every spec: PR #174 is merged, and the three baselines below have been run on the build of the commit
before spec 01's PR. Their result files are kept (the PR descriptions name the files). No spec PR is opened before that.

## Metrics

From the main session's jsonl (subagent sessions excluded), per run; the report shows the mean over runs.

| Metric | Definition |
|---|---|
| `requests` | requests of the main model |
| `lookupOnlyTurns` | assistant turns with a lookup (`searchTools`, `describeTool`, `describeNamespace`, `ALL_TOOLS` in a script, or `tool_search`) and no nested tool call and no other direct call |
| `lookupMixedTurns` | the same, with other calls in the turn |
| `toolErrors` | nested calls with `status: "error"`; `scriptFailures` counts codemode results that failed; the table also shows their sum |
| `cacheHitRate` | `cacheRead / (input + cacheRead + cacheWrite)` |
| `toolCalls` | calls by tool name, nested calls included |

Spec 01 adds `listNamespaces` and spec 02 adds `loadSkill` and `templateSource` to the lookup set: the same PR that adds a
global adds it to the pattern in `metrics.ts` (a mismatch with `DISCOVERY_GLOBALS` in `tool.ts` fails the selftest).
Spec 02 also adds the `details.templates` count to the report.

## The three baselines

Build first (`npm run build`), run from `CA`, the OAuth token needs more than 30 minutes left:

```
EVAL_SETTINGS='{"codemode":{"mode":"on"}}'   npm run eval:delegation -- --suite tools --arms solo --runs 3
EVAL_SETTINGS='{"codemode":{"mode":"only"}}' npm run eval:delegation -- --suite tools --arms solo --runs 3
npm run eval:delegation -- --suite tools --arms solo --runs 3 --no-codemode
npm run eval:delegation -- --compare <a>.json <b>.json
```

Each spec PR repeats the first two commands on its own build (for spec 01 also with the new default) and attaches the
`--compare` table. The default small suite is run once as a regression check.

## Which models (review 1)

The cache effect of a mid-session change depends on how the model's provider path treats system messages and tool
changes, so the suite runs on two models, one of each kind:

| Kind | Model id | Why (code) |
|---|---|---|
| native mid-conversation changes | `anthropic/claude-haiku-5-5` (the `HAIKU` default of `test/delegation/run.ts`) | `supportsClaudeMidConvoChanges` in `xpi-ai/catalog/families/anthropic.ts` matches `claude-(sonnet\|haiku)-5[.-]5`, and `catalog/providers/anthropic.ts` then sets `supportsMidConvoSystemMessages` and `supportsMidConvoToolChanges` |
| folds later system messages into the leading one | `anthropic/claude-haiku-4-5` (`EVAL_MAIN=anthropic/claude-haiku-4-5`) | no regex matches `claude-haiku-4-5`, so no flag is set and `collapseSystemMessages` applies; the subagent real tests already use this id |

Specs 01 and 02 said "Haiku, a model without native mid-conversation changes": that is wrong for the repository's default
Haiku, which is 5.5 and has them. The cache questions (late MCP server, announcements, resume) are answered by the 4.5
runs; `requests` and `toolErrors` are read on both. A larger model (spec 02) is a third column, not a replacement.

## Not covered

No new metric is added here. Counts that a spec needs beyond these (blocked bash calls in spec 03) are read from the
transcripts by hand and written in that PR's description.
