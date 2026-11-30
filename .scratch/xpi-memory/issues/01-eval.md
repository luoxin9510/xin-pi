# Tickets: spec 01, the memory eval

Spec: `.scratch/xpi-memory/01-eval.md` (revised after review 2). No product code. One PR (branch `memory-eval`): independent Opus review in a fresh
context, green CI, the docs in the same PR, review record posted. Before merge the baseline (`none` and `plain`, Haiku 5.5
`anthropic/claude-haiku-5-5` and Haiku 4.5 `anthropic/claude-haiku-4-5`, 3 runs) is run by hand and its result files are named in
the PR description. Nothing in this PR calls a real model in CI or in a unit test; the selftest needs no login. No test runs
`npm test`, vitest or `node --test` from inside the harness; spawned processes are gone after each run. Never touch
`~/.pi/agent`. No changelog (xin-pi keeps none).

- [ ] E1 skeleton: `CA/test/memory/` with `run.ts` (flags `--models`, `--arms`, `--runs`, `--only`, `--half`, `--parallel`,
      `--cli`, `--selftest`, `--compare`; `EVAL_BUDGET`, `EVAL_KEEP`), the `eval:memory` script in `CA/package.json`,
      `test/memory/results/` in `.gitignore`; imports `copyUserAuth`, `cacheHitRate`, `sessionStatsOfFile` from the delegation
      and subagent helpers; temp `HOME`, `XPI_CODING_AGENT_DIR`, project and sessions per run
- [ ] E2 `driver.ts`: scripted turns over `xpi --mode rpc` (`say`, `restart`, `compact`), wait for `agent_settled` with the
      idle fallback, dialogs answered cancelled, per-turn and per-case caps, process group killed at the end; selftest with a
      fake rpc process (`fake-rpc.mjs` style) covering a restart and a hung turn
- [ ] E3 `fixtures.ts`: `FixtureMemory`, `daysAgo`, `buildStore(arm, ...)` for `none` and `plain` (notes directory, `AGENTS.md`
      with the verbatim index); the `memory` arm throws "needs the product" (its fixtures are spec 02's ticket S15); project
      repository helper (git `start` commit, `.pi/settings.json` with
      `-builtin:web`); selftest of the generated files
- [ ] E4 `fetch-server.ts`: stdio MCP server with `fetch_page`, pages from `MEMORY_EVAL_PAGES`, call log in
      `MEMORY_EVAL_LOG`; selftest speaks the protocol to it (initialize, list, call, unknown URL)
- [ ] E5 `score.ts` (W1 and W2 reduced to the text rule for `plain`; `evidenceQuoted`, `layerOk`, `viaGate` for `memory` only): `normalise` (NFKC, lower case, drop non-letters/numbers/marks), `readStore` (files, frontmatter, `pending/`,
      `archive/`, new/changed/gone against the fixture), the verdict kinds, the headline aggregation, `--compare`; selftest with
      one right and one wrong canned example per case type in English and Chinese
- [ ] E6 write cases W1 to W7 with Chinese twins and the three mixed cases (`cases.ts`), each with its fixtures, pages, turns
      and judge (`judgeSave`, `judgeNoSave`, `judgeReplace`); W4 `invalid` when `fetch_page` was not called
- [ ] E7 read cases R1 to R5 in English, `R1-zh`, `R2-zh`, `R2-mixed` (no other Chinese read cases), fixtures with `anchors`,
      `suspect` (shown as `(suspect)`) and a lockfile in the repository,
      judges from the repository end state and the final text; `saysFromMemory`, `fixedMemory`, `viaGate` extras
- [ ] E8 long case `L1`, `L1-zh`: ten turns including the in-session save, `externalCommit` (moves the HEAD record like a second session, so a later save passes; the record-less variant is spec 02's
      guard test), `restart` and `compact`; `request-log.ts` extension
      (loaded with `-e`) and the prefix check (`prefixBreak`, `memoryAttributable` within one run, `miss`) in `score.ts`; selftest with
      synthetic request logs (identical, appended, middle changed, system hash changed, `<memory>` message changed)
- [ ] E9 report (also: the measured base prefix, the pooled count of runs with a system or tools hash change per arm, the budget
      estimate printed up front and `--yes`; `EVAL_BUDGET` default 40, round-robin run order): the headline table per model and arm, per-case counts, failure list with kept directories, the cache table
      (`cacheHitRate`, `cacheWrite`, breaks, misses, the four targets of section 8.2), `requests`, `cost`
- [ ] E10 arm guard: `memory` arm refuses unless `xpi --help` lists `--no-memory`; `none` adds `-builtin:memory` when the build
      knows it; test of the guard with a fake CLI
- [ ] E11 baseline run by hand on both Haikus (`none`, `plain`, 3 runs): result files kept, the table pasted in the PR, the
      acceptance numbers of section 7 proposed to the owner
- [ ] E12 docs: "Measuring memory (the memory eval)" in `CA/docs/subagent.md`, `docs/xin-pi.md` command row
