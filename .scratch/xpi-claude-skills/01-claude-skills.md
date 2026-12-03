# 01: read Claude Code skills

Status: draft, written 2026-12-03 from the 15 decisions of `decisions.md` (Grill 1). Not built. Where a decision leaves a
detail open the spec proposes one and marks it **Proposed, for review**; they are collected in
[Open points for review](#open-points-for-review). "Decision N" is the numbering of `decisions.md`.

Research this rests on: `research/01-claude-skills.md` (what Claude Code does, what xpi does, what is on the owner's
machine). Paths below are relative to `packages/xpi-coding-agent` unless they start with `docs/` or `.scratch/`.

## Problem

The owner has eight personal Claude Code skills in `~/.claude/skills` and 44 skills in four Claude Code plugins. xpi lists
none of them. Four are linked by hand into `~/.pi/agent/skills`; `uvm-study`, `swiftui-study`, `godot`, `herdr` and all
plugin skills are Claude-only. The same user runs both agents and expects one skill set.

A naive fix (`"skills": ["~/.claude/skills"]`) would also load `~/.claude/skills/synced/<uuid>/*`, 15 claude.ai
account skills for tools xpi does not have, and it would ignore plugins, `when_to_use`, `user-invocable`, and
`$ARGUMENTS`/`${CLAUDE_SKILL_DIR}` in the body.

## Goals

1. With one setting on, xpi lists and loads the user's Claude personal skills and enabled plugin skills (decisions 1, 2, 5).
2. Native xpi skills are never shadowed; clashes are visible once (decisions 3, 4).
3. `/skill:<name>` on a Claude skill expands its variables the way Claude Code would, without ever running a shell
   command (decision 6).
4. A model that reads a Claude skill is told what the Claude-specific parts mean in xpi (decisions 7, 8).
5. The system prompt stays byte-stable within a session (cache rule).
6. Default off: nothing changes for anyone who does not opt in (decision 2).

## Non-goals

- Project `.claude/skills`, nested `<subdir>/.claude/skills`, `--add-dir` skills (decision 1; later, behind project trust,
  with a `TRUST_REQUIRING_PROJECT_CONFIG_RESOURCES` entry in `src/core/trust-manager.ts`).
- claude.ai `synced/` skills, enterprise managed skills (decision 1).
- `` !`cmd` `` / ```` ```! ```` shell injection (decision 6).
- `context: fork`, `hooks`, `model`, `paths`, `shell`, `disallowed-tools`, `effort` behaviour (warned only).
- A `Skill` tool (decision 7, 8), bare `/<name>` aliases (decision 9), a file watcher (decision 11).
- Rewriting skill bodies. `.claude/commands/` (not skills).
- Honouring `allowed-tools` as a pre-approval. It stays a signature hint (`docs/skills.md`).

## Decisions

| # | Decision | Where it lands |
|---|---|---|
| 1 | User + plugin skills; project later; `synced/` never | Sources, Discovery |
| 2 | New default-off core setting, per-source switches, `exclude` | Setting |
| 3 | Native wins; one startup diagnostic; real-path dedupe | Collisions |
| 4 | Plugin skill: plain name, `<plugin>-<name>` on collision, original in description prefix | Collisions |
| 5 | `installed_plugins.json` + `enabledPlugins` | Plugins |
| 6 | Honour three fields, substitute variables, no injection, warn on unsupported | Frontmatter, Substitution |
| 7 | Listing notes `${CLAUDE_SKILL_DIR}`; no tool | Listing note |
| 8 | One system-prompt paragraph, generated from the tool map | System prompt |
| 9 | `/skill:<name>` only | Command |
| 10 | One aggregated warning line per source | Diagnostics |
| 11 | No watcher; `/reload` | Reload |
| 12 | Docs suggest removing the 4 manual links | Docs |
| 13 | Docs in the same PR | Docs |
| 14 | Haiku check + fixture tests | Tests, Acceptance |
| 15 | Spec PR, then one implementation PR | Process |

## Design

### Setting

A new core setting, global (user) settings only in effect (see the project rule below):

```jsonc
"claudeSkills": {
  "user": false,      // ~/.claude/skills (direct children, symlinks followed)
  "plugins": false,   // skills of enabled Claude Code plugins
  "exclude": []       // skill names (the name xpi gives the skill, see Collisions) to leave out
}
```

Default in `src/core/settings-defaults.ts`: `claudeSkills: { user: false, plugins: false, exclude: [] }`. Schema in
`src/core/settings-schema.ts` next to `enableSkillCommands` (`:1130`), `Type.Object` with the three optional fields,
`additionalProperties: false`. Accessor `getClaudeSkills()` in `src/core/settings-manager.ts` (next to
`getEnableSkillCommands`, `:1238`), deep-merged over defaults the way `xsession` is. "On" means `user || plugins`; the
paragraph and the listing note appear only then.

**Proposed, for review:** a project `.pi/settings.json` cannot switch a source on or shrink `exclude`; it can switch a
source off and add names to `exclude` ("a project can only tighten", as `xsession.inbound`, decision 6 of xpi-xsession). Reason: a cloned repo must not be able to put
the owner's `~/.claude` content (or a plugin's) into the prompt, and the setting reads files outside the project.

`--no-skills` / `-ns` (`src/cli/args.ts`) also turns Claude skills off for that run (`noSkills` in `resource-loader.ts:928`
is checked before the Claude sources are added). **Proposed, for review.**

### Sources and discovery order

`loadSkills` (`src/core/skills.ts:527`) gets a new option `claudeSkills?: ClaudeSkillsOptions` carrying the resolved
setting, the home directory and the session facts needed later (none are needed for loading). `ResourceLoader.
updateSkillsFromPaths` (`resource-loader.ts:928`) passes it from `this.settingsManager.getClaudeSkills()`.

Order of the existing sources is unchanged: explicit paths and packages as `skillPaths`, native user dir, native
project dir (`skills.ts:571-572`), standard `~/.agents/skills` etc. as today. The Claude sources are added **last**, in
this order, so that first-wins (`addSkills`, `skills.ts:530`) makes every native skill win (decision 3):

1. User: direct children of `~/.claude/skills`, if `claudeSkills.user`.
2. Plugins: each enabled plugin's skill roots, if `claudeSkills.plugins`, in the order of `installed_plugins.json`.

The home directory is `os.homedir()` unless `CLAUDE_CONFIG_DIR` is set; **Proposed, for review:** honour
`CLAUDE_CONFIG_DIR` (Claude Code's own variable, omp does the same via `resolveClaudePaths`) so a user with a moved config
dir gets the right place; the doc says so.

**User source rule.** Reuse `loadSkillsFromDirInternal` (`skills.ts:179`): a `SKILL.md` makes the directory a skill and
the walk stops there; dot directories and `node_modules` are skipped; symlinks are followed. On top, two rules for this
source only: (a) the directory named `synced` directly under the root is skipped, with everything below it (decision 1);
(b) a skill directory that is a symlinked repository with a root `SKILL.md` (the owner's `cs-101`, `ink-study`...) is one
skill and its subdirectories are not scanned for more (the existing behaviour for a `SKILL.md`; a test pins it). The
walk is the existing one otherwise, so `.trash/` stays skipped as a dot directory. Implementation: a `skipDirs` option on
`loadSkillsFromDirInternal` (set of absolute real paths), set to `{<root>/synced}`.

**Plugin source rule** (decision 5; shape from `~/Developer/oh-my-pi/packages/coding-agent/src/discovery/helpers.ts`,
`loadClaudePluginRoots`, `:1317` and below):

1. Read `<claudeDir>/plugins/installed_plugins.json` (`{ version, plugins: { "<name>@<marketplace>": [ { scope,
   installPath, version, ... } ] } }`). Unreadable or unparsable: one warning, no plugin skills.
2. Id format `name@marketplace` (split at the last `@`); an id without `@` is skipped with a warning (omp does the same).
3. An entry without a string `installPath`, or whose directory does not exist, is skipped with a warning. `installPath` is
   authoritative: the cache directory is never globbed, so stale versions are not loaded.
4. An entry with `enabled === false` is skipped.
5. `enabledPlugins` in `<claudeDir>/settings.json` (`{ "<id>": boolean }`): `false` skips the plugin; a missing key or
   `true` loads it. omp also reads project and local settings files; **Proposed, for review:** only the user's
   `settings.json` is read (project `.claude/settings*.json` is a project source and out of scope, decision 1).
6. Only entries of scope `user` are loaded. **Proposed, for review:** a `project` or `local` scope install is bound to a
   project directory, and project sources are out of scope.
7. Skill root of a plugin: `<installPath>/skills`. **Proposed, for review:** `.claude-plugin/plugin.json` is not read to
   redirect `skills` (research section 5 left this unchecked; the four plugins here all use `skills/`). The plugin name used
   in naming is the part of the id before `@`.
8. Scan the root with the same walk as the user source (the mattpocock plugin nests skills under
   `engineering/<skill>/`; the walk already finds them).

A plugin with multiple entries (versions/scopes) loads each user-scope entry once; real-path dedupe removes repeats.

### Collisions and names (decisions 3, 4)

First discovered wins; the Claude sources come last, so a native skill always wins. The existing `collision` diagnostic
(`skills.ts:530-565`) is reused; for a Claude loser it is not printed per skill but folded into one line (see
Diagnostics). Real-path dedupe (`getResourcePathKey`) stays and is silent: `~/.pi/agent/skills/cs-101` and
`~/.claude/skills/cs-101` are the same file.

Between the Claude sources: user skills come before plugin skills, so a user skill wins over a plugin skill of the same name.

A plugin skill keeps its plain name. When its name is already taken by any earlier skill (native, Claude user, or an
earlier plugin), `addSkills` renames it to `<plugin>-<name>` and retries once:

- the new name is `<pluginName>-<skillName>` (plugin name from the id; both are the lowercase-hyphen strings Claude
  uses, so the validator passes; no change to `validateName`, `skills.ts:98`);
- the description gets the prefix `[<pluginName>:<skillName>] ` ahead of the original text (the original, Claude-style
  namespaced name, so a "call the Skill tool with `mp:tdd`" instruction can still be matched by the model);
- if `<plugin>-<name>` is also taken, it is a normal collision (first wins, loser reported).

The rename is deterministic from file contents and settings, so the listing is stable across a session.
`claudeSkills.exclude` matches the **final** name; **Proposed, for review:** it also matches the unrenamed name and the
`plugin:name` form, so `"exclude": ["docx", "mp:tdd"]` both work. A skill excluded this way is dropped before the
collision check, so an excluded plugin skill does not rename a later one.

### Frontmatter handling

`parseFrontmatter` and `SkillFrontmatter` (`skills.ts:69`) already return every key. `Skill` (`skills.ts:78`) gains:

| Field of `Skill` | Meaning |
|---|---|
| `userInvocable: boolean` | `false` when `user-invocable: false` |
| `argumentHint?: string` | from `argument-hint` |
| `claude?: { origin: "user" \| "plugin"; plugin?: string; originalName?: string; usesSkillDir: boolean }` | set only for Claude-sourced skills; `usesSkillDir` is true when the body contains `${CLAUDE_SKILL_DIR}` |

| Frontmatter key | Status | Behaviour |
|---|---|---|
| `name`, `description` | honoured (as today) | description still required; missing/empty: not loaded |
| `disable-model-invocation` | honoured (as today) | hidden from the listing, `/skill:` still works |
| `allowed-tools` | honoured as a hint (as today) | signatures for codemode `loadSkill`; no pre-approval |
| `user-invocable` | honoured (new) | `false`: not registered as a `/skill:` command (`agent-session.ts:4197`); typing it explicitly still fails as unknown. It stays in the listing. Applies to all sources, native too, since the field means the same everywhere (**Proposed, for review**) |
| `when_to_use` | honoured (new) | appended to the description as `<description> <when_to_use>` for the listing, capped at 1,536 chars total with `…` (Claude's cap, research 1.2). Replaces the 1,024 description warning for this combined text on Claude sources |
| `argument-hint` | honoured (new) | shown in the `/skill:` command description in the autocomplete list (`SlashCommandInfo.description`, `agent-session.ts:4197`) as `<hint> - <description>` |
| `metadata`, `license`, `compatibility` | ignored, silent | Agent Skills spec fields, no behaviour |
| `agent`, `background` | ignored, silent | only meaningful with `context: fork`, which already warns |
| `arguments` | warned | **Proposed, for review:** not implemented; `$name` placeholders stay literal and one warning is given |
| `context` (`fork`), `hooks`, `model`, `paths`, `shell`, `disallowed-tools`, `effort` | warned (once per skill) | skill loads, field has no effect; see Diagnostics |
| any other key | ignored, silent | Claude Code does the same |

`user-invocable: false` plus `disable-model-invocation: true` leaves a skill nobody can use; it is loaded and left alone.

### Substitution in `/skill:` expansion (decision 6)

`_expandSkillCommand` (`src/core/agent-session.ts:2850`) keeps its structure: read the file, strip frontmatter, wrap in
`<skill name location>`. New step between strip and wrap, **only for skills with `skill.claude` set** (native skills'
bodies are unchanged: no new behaviour for them): `substituteClaudeSkillBody(body, ctx)` in a new
`src/core/claude-skills.ts`.

`ctx`: `args` (the text after the skill name, already trimmed as today), `skillDir` (`skill.baseDir`), `sessionId`
(`this.sessionId`, `agent-session.ts:2010`), `projectDir` (the project root the session already knows, falling back to
`cwd`), `pluginRoot` (`<installPath>` of the plugin; set for plugin skills).

| Token | Replaced by |
|---|---|
| `$ARGUMENTS` | the full argument text |
| `$ARGUMENTS[N]`, `$N` | the Nth argument, empty when absent. **Proposed, for review:** zero-based, like `$ARGUMENTS[N]`; to be checked against Claude Code's doc page when implementing, and the doc and tests follow whatever it says |
| `${CLAUDE_SKILL_DIR}` | `skill.baseDir`, absolute |
| `${CLAUDE_SESSION_ID}` | the xpi session id |
| `${CLAUDE_PROJECT_DIR}` | the project root |
| `${CLAUDE_PLUGIN_ROOT}` | the plugin's `installPath` (plugin skills; left literal for user skills) |

Rules:

- **Argument splitting** for `$N`: shell-like words, double and single quotes group, backslash escapes inside double
  quotes; the unquoted rest of the line splits on whitespace. An unterminated quote takes the rest of the text.
  **Proposed, for review** (Claude's exact tokenizer is not in the research).
- **Single pass, no rescan.** Substituted text is never scanned again, so an argument containing `$ARGUMENTS` or
  `${CLAUDE_SKILL_DIR}` stays as typed.
- **Escaping.** `\$` produces a literal `$` (Claude: `\$1.00`); `\\` stays two characters. Only the tokens above are
  matched: `$` followed by anything else is left as is. `$1.00` is read as the
  token `$1` followed by `.00`; the escape is how to avoid it, as in Claude Code.
- **Left literal:** `${CLAUDE_EFFORT}`, `${CLAUDE_PLUGIN_DATA}`, `$name`, `` !`cmd` `` and ```` ```! ```` blocks, `${CLAUDE_PLUGIN_ROOT}` in a user skill, any `${...}` not listed. Nothing is executed and no environment variable is read.
- **No placeholder consumed the arguments:** unchanged xpi behaviour, the text is appended after the block (Claude
  appends `ARGUMENTS: <value>`; xpi keeps its own form, the model sees the same information). If `$ARGUMENTS` or `$N`
  appears anywhere in the body, the arguments are not appended again.
- Paths with spaces are inserted as is, unquoted (Claude does the same); the body's quoting is the skill author's business.

When the model reads `SKILL.md` itself nothing is substituted; the listing note below covers it.

### Listing note (decision 7)

`formatSkillsForPrompt` (`skills.ts:466`) already prints `<location>` per skill. For a Claude skill with `usesSkillDir`
true it adds one element after `<location>`:

```
    <note>In this skill, ${CLAUDE_SKILL_DIR} means /abs/path/to/skill-dir.</note>
```

(escaped with `escapeXml`). Skills without the variable get nothing, so the common listing is unchanged in size. The text
is a pure function of the file contents at load time, so it is stable for the session. `usesSkillDir` is computed when the
skill is loaded (the file is already read there, `loadSkillFromFile`, `skills.ts:382`); other variables
(`$ARGUMENTS`, `${CLAUDE_SESSION_ID}`...) get no note, since they only make sense in `/skill:` expansion
(**Proposed, for review**: a skill read by the model that says `$ARGUMENTS` is rare and ambiguous).

### System prompt additions (decision 8)

`buildSystemPrompt` in `src/core/system-prompt.ts` gets an option `claudeSkillsNote: boolean` (true when
`claudeSkills.user || claudeSkills.plugins` and at least one Claude skill is in the list; so a user with the switch on
and no Claude skills sees no change). When true, one more block is appended **inside the `skills` section string**, right
after `</available_skills>` (the `formatSkillsForPrompt` result, `system-prompt.ts:248`), so the head/tail ordering logic
for `tail` is untouched and it moves with the list. Text (static except the generated tool lines):

```
Some of these skills were written for Claude Code. To use one, read its SKILL.md with the read tool; a user can also run /skill:<name>. Where a skill says to call the Skill tool, read that skill's SKILL.md instead. Claude Code tool names in skills mean: Read = read, Write = write, Edit = edit, Bash = bash, Grep = grep, Glob = find, LS = ls, WebSearch = web_search, WebFetch = web_fetch. These Claude Code tools do not exist here: AskUserQuestion, TaskCreate, TaskUpdate, TaskList, TodoWrite, Skill, NotebookEdit, ExitPlanMode; do the step another way or ask the user in plain text. Task and Agent mean the Agent tool when it is available.
```

Generation, in `src/core/claude-tool-names.ts`: a new `claudeToolNamesParagraph(): string` builds the mapping part from
`BUILTIN_TOOL_MAP` (iteration order of the object, so adding a tool to the map changes the text and a unit test pins the
exact output). A second exported constant `CLAUDE_ONLY_TOOLS = ["AskUserQuestion", "TaskCreate", "TaskUpdate",
"TaskList", "TodoWrite", "Skill", "NotebookEdit", "ExitPlanMode"]` lists names with no xpi equivalent; a test asserts none of them is a key of
`BUILTIN_TOOL_MAP`, so the two cannot drift. **Proposed, for review:** the exact list of "no equivalent" names, and the sentence
"Task and Agent mean the Agent tool when it is available" (xpi has `Agent`, `docs/porting.md:203`, but the subagent extension may be off; whether it is on is a
runtime fact and the text must stay static, so the wording says "when it is available"). The `web_search`/`web_fetch`
mapping is present only when the tools exist (note in `claude-tool-names.ts`); the paragraph is still static ("when the
tool exists" is not added: the model sees its own tool list).

The paragraph contains no date, no path, no session value, so it is byte-identical for every session with the switch on.

### Cache safety

The skill list is built in `ResourceLoader.reload()` (`resource-loader.ts:568`) and `getSkills()` returns that snapshot.
No code path re-scans the Claude sources outside `reload()` and `extendResources`. The list order is the discovery order
(directory listing sorted by name; the existing walk's order is kept, a test asserts determinism with shuffled
`readdir` results). `installed_plugins.json` and `settings.json` are read once per reload. Collision renames depend only on the discovered set. Therefore the
prompt changes only on `/reload` or a new session. The listing note and the paragraph are pure functions of load-time data.

### Diagnostics (decision 10)

All go through the existing `ResourceDiagnostic` list returned by `loadSkills` and shown at startup by
`interactive-mode.ts:2111` (`formatDiagnostics`), rpc and print mode as today.

- **Per-source aggregate.** Per-skill validation warnings (name charset, description length, `allowed-tools`, missing
  description) of Claude-sourced skills are not emitted one by one; they are folded into one `warning` per source:
  `Claude skills (user): 6 warnings, e.g. <first message> (<path>); /reload with claudeSkills.exclude to hide.`
  `Claude skills (plugin <name>)` is one line per plugin. Warnings of native skills are unchanged.
- **Collision, once.** `Claude skills: 2 skipped because a native skill has the same name: deploy, docx. Native wins.`
  and, for renamed plugin skills, `Claude skills: 3 plugin skills renamed to <plugin>-<name>: tdd, ...`. Informational
  (`warning` type), one line each, never repeated on `/reload` unless the set differs (they are rebuilt, so shown again;
  that is the existing behaviour for all diagnostics).
- **Unsupported fields, once per skill:** `Claude skill "<name>": field "context: fork" is not supported here, the skill runs inline.` One per skill,
  all unsupported keys of that skill in one message: `Claude skill "<name>" (plugin <p>): not supported here and ignored: context, hooks.` These are **not** folded into the per-source aggregate, so the user knows
  which skill behaves differently (decision 6 says "per skill"). Text for `` !`cmd` `` found in a body: `Claude skill "<name>": !`cmd` injection is never run; the line is shown to the model as written.` **Proposed, for review** (decision 6 says never implement it; the warning is the proposal).
- **Setting problems.** `claudeSkills.user is on but ~/.claude/skills does not exist` is silent (a fresh machine);
  plugin registry unreadable or an entry without `installPath`: `warning` with the path.

Foreign-skill loading failures never abort startup.

### Command (decision 9)

`/skill:<name>` only. The `/skill:` list (`agent-session.ts:4197`) includes Claude skills with `argument-hint` text and
omits `user-invocable: false` ones. `enableSkillCommands: false` hides them like any other. A skill renamed
`<plugin>-<name>` is invoked by the new name.

### Reload (decision 11)

`/reload` calls `ResourceLoader.reload()`, which re-runs `loadSkills` with the Claude sources, re-reading
`installed_plugins.json` and `settings.json`. No watcher. A setting changed in `settings.json` is picked up by the same
reload.

### Security

- Plugin and personal skills are files the owner installed into Claude Code, trusted like `~/.agents/skills`; no trust
  prompt (user-level, decision 1 excludes project sources).
- Substitution only inserts paths, ids and the user's own typed arguments; no shell, no environment reads, no file reads.
- `allowed-tools` stays non-granting. Foreign `hooks`/`model`/`disallowed-tools` are never executed.
- A project setting cannot enable the sources (see Setting).
- A symlink escaping `~/.claude/skills` is followed (the owner made it); the skill's `baseDir` is the real target, shown in the listing `<location>`.

## Files to change

| File | Change |
|---|---|
| `src/core/skills.ts` | `Skill` fields; `loadSkills` option `claudeSkills`; Claude user source with `skipDirs`; plugin renaming in `addSkills`; `usesSkillDir`; listing `<note>`; `when_to_use`, `user-invocable`, `argument-hint` parsing; unsupported-field and aggregate diagnostics |
| `src/core/claude-skills.ts` (new) | `listClaudePluginSkillRoots`, `substituteClaudeSkillBody`, argument splitter, unsupported-field list, diagnostics aggregation |
| `src/core/claude-tool-names.ts` | `claudeToolNamesParagraph()`, `CLAUDE_ONLY_TOOLS` |
| `src/core/system-prompt.ts` | `claudeSkillsNote` option, paragraph appended to the skills section |
| `src/core/resource-loader.ts` | pass `claudeSkills` (+ `noSkills` check) in `updateSkillsFromPaths` (`:928`); report note flag |
| `src/core/agent-session.ts` | `_expandSkillCommand` calls the substitution for Claude skills (`:2850`); `/skill:` list: `argument-hint`, `user-invocable` (`:4197`); pass `claudeSkillsNote` to the prompt builder |
| `src/core/settings-schema.ts`, `settings-defaults.ts`, `settings-manager.ts` | the `claudeSkills` setting, accessor, project tighten-only merge |
| `docs/skills.md`, `docs/settings.md`, `docs/porting.md`, `README.md` if it lists skill sources | see Docs |
| `test/claude-skills.test.ts` (new), `test/skills.test.ts`, `test/system-prompt*.test.ts` | see Tests |

## Tests

Unit tests with fixtures in a temp directory (a fake home; `CLAUDE_CONFIG_DIR` or an injected `homeDir` option on the
new code, so no real `~/.claude` is touched). No test executes a test command or a skill command.

1. `synced/` under `~/.claude/skills` is not read; `.trash/` is not read; a sibling real skill is.
2. A symlinked repo whose root has `SKILL.md` and sibling `.md` files with descriptions loads as exactly one skill.
3. Plugin roots from a fake `installed_plugins.json`: `installPath` used (a stale version directory in the cache is not
   read), nested `engineering/<skill>/` found, `enabledPlugins: {"x@y": false}` removes it, `enabled === false` removes it,
   a missing `installPath` and an id without `@` give warnings, project-scope entries are skipped, unparsable registry gives
   one warning.
4. Collisions: native beats Claude user; Claude user beats plugin; plugin vs plugin renames the second to `<plugin>-<name>`
   with the description prefix; a rename that also collides is reported; real-path dedupe (the `cs-101` pair) is silent;
   `exclude` by final name, plain name and `plugin:name`; excluded plugin skill does not trigger a rename.
5. Setting: default off loads nothing and changes nothing (existing tests stay green); per-source switches; project
   settings cannot turn a source on but can turn it off and extend `exclude`; `--no-skills` wins.
6. Frontmatter: `user-invocable: false` leaves the `/skill:` list; `when_to_use` appended and capped at 1,536;
   `argument-hint` in the command description; each unsupported key yields one warning per skill, `metadata`/`license` none.
7. Substitution: every token in the table; `$N` zero-based, quoted arguments, unterminated quote; `\$` escape; single
   pass (an argument holding `${CLAUDE_SKILL_DIR}` stays); `${CLAUDE_PLUGIN_ROOT}` left literal for a user skill;
   `${CLAUDE_EFFORT}`, `$name`, `` !`cmd` `` untouched; arguments appended only when no placeholder used them; native skills'
   expansion byte-identical to today.
8. Prompt: `claudeToolNamesParagraph()` exact string snapshot; no `CLAUDE_ONLY_TOOLS` key in `BUILTIN_TOOL_MAP`; the
   paragraph and listing are byte-identical across two builds of the same session; they change after a changed fixture
   and `reload()`; the `<note>` appears only for skills using `${CLAUDE_SKILL_DIR}`; with the switch on and no Claude
   skills, the prompt equals the switch-off prompt.
9. Aggregation: 10 skills with bad names in one source give exactly one warning line for that source.

## Acceptance

1. `npm run check` and the new tests pass.
2. Real Haiku check on the owner's machine with the built `xpi` (the owner's OAuth, `xpi-oauth-keepalive` note: a real Haiku run
   only, no other model): `claudeSkills.user` on in a temp agent dir with `~/.claude/skills` as fixture or the real one.
   a. A Claude-only skill (`godot` or `swiftui-study`) is present in the model's available skills (ask it to list the skill
      names it was given) and a task matching its description makes it `read` that SKILL.md.
   b. `/skill:<fixture>` with arguments on a fixture skill whose body uses `$ARGUMENTS`, `$0`, `${CLAUDE_SKILL_DIR}`,
      `${CLAUDE_SESSION_ID}`: the model's echo of the expanded text shows the right values.
   c. With `plugins` on, a plugin skill (`tdd`) is listed and loads; a plugin saying "call the Skill tool with X" leads to a
      `read` of X's SKILL.md, not a failed tool call. If models ignore the paragraph here, decision 8 says to reopen
      the `Skill` tool question.
3. With the switch off, a Haiku run lists exactly the skills it listed before (no change).
4. Two sessions in a row, then `/reload` with no file change: the system prompt is identical (compare the recorded prompt).

## Docs (same PR, decision 13)

- `docs/skills.md`: new section "Skills from Claude Code": what it reads, how to switch on, the `synced/` rule, collisions
  and plugin renames, a **fields table** (honoured / warned / ignored, from the Frontmatter table), substitution table with
  escaping and what stays literal, the `` !`cmd` `` non-feature, `/reload`, and the suggestion to delete the four manual
  links in `~/.pi/agent/skills` once the switch is on (decision 12; `hc` is unaffected; real-path dedupe keeps them
  harmless meanwhile).
- `docs/settings.md`: `claudeSkills` row in the resources table (near `enableSkillCommands`, line 184), project
  tighten-only note.
- `docs/porting.md`: a menu entry "Claude skills" in the pick table and the diagram (units: `claude-skills.ts`, the
  `skills.ts` additions, `claude-tool-names.ts`; host must have: file system, the skills loader and system-prompt builder; turn off with `claudeSkills`),
  Linux reference platform (`~/.claude` read as plain files; macOS/Windows differ only by home dir).
- `README.md`: only if it lists skill sources (check at implementation time).
- `docs/security.md`: one line that Claude skill sources are user-level and need no trust, project ones are not read.

## Open points for review

Everything below is **Proposed, for review** (the decisions do not cover it):

1. Project `.pi/settings.json` can only tighten `claudeSkills` (not enable a source).
2. `--no-skills` also disables the Claude sources.
3. `CLAUDE_CONFIG_DIR` is honoured when locating `~/.claude`.
4. Only the user's `~/.claude/settings.json` is read for `enabledPlugins` (omp also reads project/local files).
5. Only `scope: user` plugin installs are loaded.
6. The plugin skill root is `<installPath>/skills`; `plugin.json` redirects are not read.
7. `exclude` matches the final name, the original name and `plugin:name`.
8. `user-invocable` is honoured for all skills, native included.
9. `when_to_use` is appended to the listing description with a 1,536-character cap.
10. `arguments` (named positionals) is not implemented; it is warned about and `$name` stays literal.
11. `$N` is zero-based; argument tokenizer rules (quotes, escapes); check against Claude's doc when implementing.
12. Substitution applies only to skills from the Claude sources, native skills' expansion stays byte-identical; arguments are appended as today when no placeholder used them.
13. The listing note covers only `${CLAUDE_SKILL_DIR}`, not other variables.
14. The exact system-prompt paragraph, the `CLAUDE_ONLY_TOOLS` list and the "Task and Agent mean the Agent tool when it is available" sentence; the paragraph sits inside the skills section, only when at least one Claude skill is listed.
15. Diagnostics wording, the one-line-per-skill unsupported-field warning, and the `` !`cmd` `` warning.
16. Claude skills are loaded after all other sources (so native always wins, including project `.pi/skills`, which differs from Claude Code's "personal over project" order; this is decision 3 read literally).
17. A symlink out of `~/.claude/skills` is followed without restriction.

Risks: the prompt grows by up to about 60 skills and 2 KB of paragraph and notes on first opt-in (one-time cache miss, then stable);
the model may still call a nonexistent `Skill` tool (acceptance 2c measures it); `$N` indexing mistakes would silently
mis-fill arguments (tests plus the Claude doc check).
