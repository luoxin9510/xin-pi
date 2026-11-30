# Tickets: spec 03, protected paths for bash commands

Spec: `.scratch/xpi-codemode/03-bash-paths.md` (draft 2). Needs PR #174 and its baselines (`00-metrics.md`). One PR (branch
`bash-paths`): independent Opus review, green CI, the docs in the same PR, and before merge the `eval:delegation` and `--suite tools`
numbers compared with the previous baseline (`--compare`; Haiku 5.5; expect no change, and zero blocked bash calls on the ordinary
suites). No test runs `npm test`, vitest or `node --test`; the glob tests use a temp directory and remove it; no test executes a
command it parses; no timing assertions (count tokenizer steps). No changelog (xin-pi keeps none).

- [x] B0 settings: `protect.bash` (default `true`) and `protect.bashExempt` (default `["node_modules/"]`) in schema, defaults,
      `schemas/settings.schema.json`; tests
- [x] B1 tokenizer in `extensions/protect/shell.ts`: quotes, escapes, comments, operators, heredoc bodies (an unclosed one runs to the
      end), recursion limit, a step counter, failure means allow; unit tests
- [x] B2 redirections (3.3, including `>&word`) and the write table (3.4, including macOS `sed -i ''`) producing `ShellAccess[]`; unit
      tests per row
- [x] B2b read table (3.5): `cat`, `grep` and the rest, `source`/`.`, `cp` sources, `curl @F`, input redirection, `access: "read"`; unit
      tests per row
- [x] B3 structure: compound commands, subshells, `$( )`, backticks, wrappers, `bash -c`, `eval`, `xargs`, `find -delete/-exec`;
      unit tests
- [x] B4 variables (literal assignments, `~`, `$HOME`, `$PWD`, partial paths) and `cd`/`pushd` tracking; unit tests
- [x] B5 globs and braces: walk with `readdirSync` and `minimatch` (no `fs.globSync`), `**` as `*`, dotfile rule, 2000-entry cap
      mid-walk, `brace-expansion`; unit tests in a temp directory
- [x] B6 handler in `protect/index.ts`: `bash` branch keyed by tool name, `protect.bash`, `/protect off`, `bashExempt` (readOnly only,
      never secret), reads block only at `secret`, `reasonForCommand` texts (write and read), notification, nested codemode calls,
      `powershell` unchecked; `test/suite/protect.test.ts` cases
- [x] B7 the conformance table (about 60 command lines with expected targets, reads included) as test data
- [x] B9 docs: `protect.md`, `settings.md#protect`, `security.md` if needed, `graph.md` sentence, `porting.md` (protect entry and Pick
      row), `xin-pi.md`, both READMEs, `subagent.md#protect-in-subagents`
- [ ] B10 real-model checks by hand (blocked `.git/config` and `.env` writes, `cat .env` and `source .env`, through codemode and after
      `cd`; an ordinary task with no false block; `rm -rf node_modules && npm install` allowed; `/protect off` lifting a block),
      recorded in the PR
- [ ] B11 measurement: `--compare` table, and the count of blocked bash calls per run from the transcripts, in the PR description

B10 and B11 stay open: they need a real model (Haiku 5.5) and the baselines' `--compare`, which the implementing session was not allowed to
run. B6's `powershell` case is covered by the handler being keyed on `event.toolName === "bash"` (no `powershell` call is made in a test).
