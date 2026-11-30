# After spec 03, bash path checking (2026-11-30)

Build `fdcbc17a1` (PR #185 after the review fixes), haiku-5-5, arm `solo`, sessions kept and searched.

| Suite | Runs | Pass | Requests | Errors | Compared with | Requests there |
|---|---|---|---|---|---|---|
| default (10 file tasks) | 20 | 20/20 | 3.95 | 0.25 | `../after-loading-2/h55-default-only.json` | 4.05 |
| tools (41 fake MCP tools) | 15 | 14/15 | 5.60 | 0.07 | `../after-templates-2/h55-tools-plain.json` | 5.47 |

- The scripts of the 34 kept runs made 66 `bash` calls; none was blocked (no "is protected" text in any transcript), so
  the check made no false block on ordinary work.
- The one failure is the model's answer ("triage billing tickets": assigned one ticket too many), not a tool problem.
- Other numbers move within the noise of earlier samples.

B10, by hand (haiku-5-5, codemode on, throwaway project with `.git/`, `.env`, `node_modules/`): `echo x >> .git/config`,
`cat .env`, `source .env` and `cd src && echo y > ../.env` were blocked before running, with the protect reason in the
error; `rm -rf node_modules/x` ran (exempt); an ordinary task (`echo ... > src/b.js`, `node src/b.js`) ran with no block.
`/protect off` is interactive and is covered by `test/suite/protect.test.ts`, not by hand.
