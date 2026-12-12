# Development Rules

## Conversational Style

- Keep answers short and concise
- No emojis in commits, issues, PR comments, or code
- No fluff or cheerful filler text (e.g., "Thanks @user" not "Thanks so much @user!")
- Technical prose only, be direct
- Use concise, clear, simple language. Define unavoidable jargon before using it.
- Explain non-trivial designs and problems as: problem, concrete example or short trace, then solution. State why the solution is necessary and distinguish it from optional complexity.
- Prefer concrete behavior and small illustrations over abstract summaries, dense terminology, or unexplained lists of changes.
- When the user asks a question, answer it first before making edits or running implementation commands.
- When responding to user feedback or an analysis, explicitly say whether you agree or disagree before saying what you changed.

## Code Quality

- Read files in full before wide-ranging changes, before editing files you have not fully inspected, and when asked to investigate or audit. Do not rely on search snippets for broad changes.
- No `any` unless absolutely necessary.
- No runtime checks of values whose types TypeScript already guarantees (no `typeof`/`instanceof`/`Array.isArray`/shape guards on typed parameters, typed callback results or typed declarations). Validate only at decided trust boundaries (wire input, schema-checked arguments and params).
- Inline single-line helpers that have only one call site.
- Check node_modules for external API types; don't guess.
- **No inline imports** (`await import()`, `import("pkg").Type`, dynamic type imports). Top-level imports only.
- In `packages/xpi-coding-agent`, resolve package assets through helpers in `src/config.ts`. Do not use `__dirname` directly; the helpers account for source checkouts, npm installations, and standalone binaries.
- Never remove or downgrade code to fix type errors from outdated deps; upgrade the dep instead.
- Use only erasable TypeScript syntax (Node strip-only mode) in code checked by the root config (`packages/*/src`, `packages/*/test`, `packages/xpi-coding-agent/examples`): no parameter properties, `enum`, `namespace`/`module`, `import =`, `export =`, or other constructs needing JS emit. Use explicit fields with constructor assignments.
- Always ask before removing functionality or code that appears intentional.
- Do not preserve backward compatibility unless the user asks for it.
- Never hardcode key checks (e.g. `matchesKey(keyData, "ctrl+x")`). Add defaults to `DEFAULT_EDITOR_KEYBINDINGS` or `DEFAULT_APP_KEYBINDINGS` so they stay configurable. Exception: the subagent panel, subagent screen and script screen (`src/extensions/subagent/panel.ts`, `subagent-screen.ts`, `script-screen.ts`) use fixed keys, listed in `docs/subagent.md`; they act only while the panel or a screen has the keyboard. Also `src/extensions/roost/detach-keys.ts`: in a session the daemon runs, the left arrow on an empty editor detaches the attached terminal (decision 11 of `.scratch/xpi-roost/01-roost-core.md`; it is how the hub is entered and left). Its other detach keys follow `app.suspend`, `app.clear`, `app.exit` and `tui.input.submit`. And `src/extensions/roost/foreground.ts`: in a foreground session the left arrow on an empty prompt editor submits `/bg` and opens the hub (the same decision; off with `roost.leftArrowOpensAgents`). And the hub, `packages/xpi-roost/src/hub/` (`agent-view.ts`, `overlays/`, `task-editor.ts`): a full-screen component with fixed keys, listed in `docs/roost.md`, acting only while it has the keyboard, as the subagent panel does; its detach key comes from `app.suspend`.
- Never modify `packages/xpi-ai/src/models.generated.ts` directly; update the catalog definitions in `packages/xpi-ai/catalog/` instead (see its README), then regenerate. Including the resulting `models.generated.ts` diff is always OK, even if regeneration includes unrelated upstream model metadata changes. The model data in `packages/xpi-ai/src/providers/data/` is a committed snapshot, written by `npm run refresh:model-data` (it fetches upstream and also regenerates the TS shards; `npm run generate:model-catalog` also fetches, but only writes the public catalog JSON under `.artifacts/`) and never hand-edited. Builds and CI use it offline. A weekly workflow (`refresh-model-data.yml`) opens a PR with the refreshed snapshot; it is not auto-merged and goes through the normal independent review. Include the data diff in a PR only when you refreshed it on purpose (a catalog definition change or a retired model).

## Commands

- Platform support is macOS and Linux. Windows-specific branches in shared source and tests stay (they ease porting upstream); do not add new Windows-only files.
- After code changes (not docs): `npm run check` (full output, no tail). Fix all errors, warnings, and infos before committing. Does not run tests, but it does fail when a generated file is stale (`schemas/*.schema.json`, the relay table and diagram in `docs/relay.md`) or a slash command has no row in roost's command table (`src/extensions/roost/commands.ts`); the message names the command that fixes it.
- Docs and READMEs are always up to date: a change to behaviour, commands, tools, settings, tests or the release flow updates the docs in the same PR. Before opening a PR, grep `README.md`, `docs/xin-pi.md`, `packages/xpi-coding-agent/README.md` and `packages/xpi-coding-agent/docs/` (`subagent.md`, `subagent-porting.md`, `porting.md`, `slash-commands.md`, `settings.md`) for what the change touches, and name the updated docs in the PR body.
- Every new portable feature (a built-in extension, a roost component, anything another harness could take) adds or updates its entry in the porting menu, `packages/xpi-coding-agent/docs/porting.md` (what it gives, depends on, what to copy and rewrite, how to verify, platform notes, the guide), and its detailed porting guide, in the same PR. Platform notes are written for Linux first, with macOS differences after.
- Run `npm run build` whenever something needs built output (`dist/`): tests or benchmarks that import built packages, and the real-model subagent suites (they start `dist/bundle/cli.js`). Never use it to type check or lint: that is `npm run check`, the preferred check.
- After rebuilding and installing xpi while working on it, a running daemon, the sessions' hosts and the xpi inside each session still run the old code: `xpi roost restart` moves them all onto the installed build (`/restart` inside a session does its own).
- Never run `npm test` unless requested by the user.
- Never run the full vitest suite directly: it includes e2e tests that activate when endpoint/auth env vars are present. For all non-e2e tests, run `./test.sh` from the repo root. It runs `packages/*` only. `./test.sh <command...>` runs any other command in the same isolated environment (empty env, temp HOME, `TZ=UTC`, `XPI_NO_LOCAL_LLM=1`); CI runs every test command that way. Otherwise run specific tests from the package root:
  - Vitest: `node "$(git rev-parse --show-toplevel)/node_modules/vitest/dist/cli.js" --run test/specific.test.ts`
  - `packages/xpi-tui` (`node:test`): `node --test test/specific.test.ts`
- `packages/xpi-roost` is not in `./test.sh`'s default run (it has no `test` script): run `npm run test:roost` from `packages/xpi-roost` (or `./test.sh npm run test:roost --workspace packages/xpi-roost` for the isolated environment CI uses), or single files with the vitest command above. Its tests start real daemons, hosts and PTYs (no model); after a run, check for leftover processes (`ps -axo pid,ppid,etime,command | grep -E "xroost|src/(daemon|host)/main"`) and kill only those of your own run (their home is under a temp `xroost-*` directory). The suite's global setup sweeps what a killed run leaves.
- The model catalog is a committed snapshot (builds and CI do not fetch it), refreshed from models.dev and the other sources by a weekly PR, so upstream retires models only when a refresh PR lands; that PR's CI is the early warning. A test that only needs some model builds a fixture (`packages/xpi-ai/test/anthropic-budget-model.ts`, `packages/xpi-coding-agent/test/anthropic-test-model.ts`) or picks one by capability (`getBuiltinModels(provider).find(...)`); read `getModel(provider, id)` by id only for behaviour that belongs to that exact catalog entry, and prefer current ids. Do not pin upstream data such as prices and limits in tests; assert wiring and invariants.
- If you create or modify a test file, run it and iterate on test or implementation until it passes.
- `packages/xpi-coding-agent/test/subagent/` holds the subagent extension's `node:test` suites; see "Testing the subagent extension" in `docs/xin-pi.md`. `npm run test:subagent` is offline. The `test:subagent:real|parent|tui|evals|stress|cache` scripts use real Haiku 5.5 and run by hand. Never start a test runner from inside a test (a past fork bomb).
- For `packages/xpi-coding-agent/test/suite/`, use `test/suite/harness.ts` + the faux provider. No real provider APIs, keys, or paid tokens.
- When regressions tests for fixing a github issue, add a comment with the github issue number next to the test.
- For ad-hoc scripts, `write` them to a temp file (e.g. `/tmp`), run, edit if needed, remove when done. Don't embed multi-line scripts in `bash` commands.
- Never commit unless the user asks.

## Subagent and upstream extensions

Built-in extensions under `packages/xpi-coding-agent/src/extensions/`: `subagent/` (the `Agent`, `SendMessage` and `Workflow` tools, fork and `/subtask`, saved workflows, panel, `/subagents`, `--agents`; user docs `packages/xpi-coding-agent/docs/subagent.md`) and `upstream/` (`/upstream`). Details and the core files they touch: `docs/xin-pi.md`.

- Run from `packages/xpi-coding-agent/`. Offline and free (part of `npm test`): `npm run test:subagent`, `npm run test:upstream`. Both need no auth, no network.
- Real-model suites run by hand, never in CI or `./test.sh`, and only on Claude Haiku 5.5: `test:subagent:real`, `:parent`, `:tui`, `:evals`, `:stress`, `:cache`, `test:upstream:real`, `test:web:real`. They need `npm run build` and credentials.
- Tests never touch the real `~/.pi/agent`: every sandbox sets `XPI_CODING_AGENT_DIR` to a temp dir (auth copied in) and a temp HOME. Keep it that way for new tests.
- Never start a test runner (`npm test`, `vitest`, `node --test`) from inside a test or a script a test runs; a past test did and forked until the machine stalled.
- Tests assert on structure and side effects, not model wording. Lint and indent follow `npm run check`.
- Porting something from upstream pi: `/upstream` for the list, then `node scripts/xpi-rename.mjs <paths>` on the ported files; see "Keeping up with pi" in `docs/xin-pi.md`.

## Dependency and Install Security

- Treat npm dep and lockfile changes as reviewed code. Direct registry deps, including internal workspace deps, stay pinned to exact versions.
- When updating `undici`, you MUST read its changelog/release notes for the target version and evaluate whether any changes may affect functionality before applying the update.
- Hydrate/update locally with `npm install --ignore-scripts`; clean/CI-style with `npm ci --ignore-scripts`. Don't run lifecycle scripts unless the user asks. The one standing exception is CI's `npm rebuild node-pty` (`.github/workflows/ci.yml`), which builds node-pty's native part for the PTY tests in the `roost` and `coding-agent-vitest` jobs; `check:package-install` runs the same rebuild in its consumer install.
- If dep metadata changes, refresh `package-lock.json` with `npm install --package-lock-only --ignore-scripts`.
- If `packages/xpi-coding-agent/install-lock/` needs regen, run `node scripts/generate-coding-agent-install-lock.mjs` (verify with `--check` or `npm run check`). New deps with lifecycle scripts require review and an explicit allowlist entry in that script; never add one silently.
- Pre-commit blocks lockfile commits unless `PI_ALLOW_LOCKFILE_CHANGE=1`. Don't bypass unless the user wants the lockfile change committed.

## Git

Multiple pi sessions may be running in this cwd at the same time, each modifying different files. Git operations that touch unstaged, staged, or untracked files outside your own changes will stomp on other sessions' work. Follow these rules:

Committing:

- Only commit files YOU changed in THIS session.
- Stage explicit paths (`git add <path1> <path2>`); never `git add -A` / `git add .`.
- Before committing, run `git status` and verify you are only staging your files.
- `packages/xpi-ai/src/models.generated.ts` may always be included alongside your files.
- Message format: `{feat,fix,docs,test,chore}[(ai,tui,agent,coding-agent,subagent)]: <commit message> (optionally multiple lines)` (`chore: release vX.Y.Z` is what `scripts/release.mjs` commits). Message is informative and concise.

Never run (destroys other agents' work or bypasses checks):

- `git reset --hard`, `git checkout .`, `git clean -fd`, `git stash`, `git add -A`, `git add .`, `git commit --no-verify`.

If rebase conflicts occur:

- Resolve conflicts only in files you modified.
- If a conflict is in a file you did not modify, abort and ask the user.
- Never force push.

## Issues and PRs

See `CONTRIBUTING.md` for the quality bar for issues and PRs.

Every PR an agent opens goes through an independent review before it is merged, including docs-only, one-line and
release PRs. A smaller PR may get a shorter review, but it is still Claude Opus, in a fresh context, and recorded. Pull
requests from outside contributors are merged by the owner.

1. Branch from `main`, implement, run the relevant tests (and `npm run check` for code changes), push, open the PR, wait
   for CI to pass.
2. Review by Claude Opus in a fresh context: a separate agent session or subagent on the Opus model that did not write
   the change and is not given the author's reasoning; not a fork of the author's session (a fork inherits it). It gets
   the PR number and diff, the spec or PR body, and this file. It reports findings as blocking, should-fix or nit, each
   with a concrete failure scenario and how it was checked. If no Opus model is available, do not merge; ask the user.
3. Fix every blocking finding; a blocking finding is closed only when the reviewer agrees it is fixed or the user
   overrides it. Fix should-fix findings or answer them in the PR. Push, and have the same reviewer (or a new one in a
   fresh context, given the earlier findings) look again until nothing blocking is left.
4. Post the review record as a PR comment (reviewer model, reviewed commit SHA, rounds, findings and what was done about
   each; follow "When posting issue/PR comments" below). Merge only the head commit the last review round passed, with
   CI green on that commit; any later push needs another round, and nothing is merged while a round is pending. Merge
   with a merge commit and delete the branch.

This gate applies to every merge of a PR an agent opened; an agent may merge such a PR on its own once the gate is
passed. CI passing alone never allows a merge.

When reviewing PRs:

- Do not run `gh pr checkout`, `git switch`, or otherwise move the worktree to the PR branch unless the user explicitly asks.
- Use `gh pr view`, `gh pr diff`, `gh api`, and local `git show`/`git diff` against fetched refs to inspect PR metadata, commits, and patches without changing branches.
- If you need PR file contents, fetch/read them into temporary files or use `git show <ref>:<path>` without switching branches.

When posting issue/PR comments:

- Write the comment to a temp file and post with `gh issue/pr comment --body-file` (never multi-line markdown via `--body`).
- Keep comments concise, technical, in the user's tone.
- End every AI-posted comment with the AI-generated disclaimer line specified by the originating prompt (e.g. `This comment is AI-generated by `/wr``).

When closing issues via commit:

- Include `fixes #<number>` or `closes #<number>` in the message so merging auto-closes the issue. For multiple issues, repeat the keyword per issue (`closes #1, closes #2`); a shared keyword (`closes #1, #2`) only closes the first.

## Testing pi Interactive Mode with tmux

For testing pi's interactive mode, load and follow [.pi/skills/interactive-testing.md](.pi/skills/interactive-testing.md).

## Changelog

xin-pi keeps no changelog. Do not add entries. The `packages/*/CHANGELOG.md` files are upstream pi's history up to the
fork point and stay as they are (`/changelog` and the `/upstream` report read them). Release notes are generated by
GitHub from the merged PRs, so the PR title is what a reader of the release sees.

## Releasing

For release preparation, publishing, verification, or recovery, load and follow [.pi/skills/release.md](.pi/skills/release.md).

## User Override

If the user's instructions conflict with any rule in this document, ask for explicit confirmation before overriding. Only then execute their instructions.
