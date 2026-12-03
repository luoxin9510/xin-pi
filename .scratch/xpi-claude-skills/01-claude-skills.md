# 01: read Claude Code skills

Status: draft v2, written 2026-12-03 from the 15 decisions of `decisions.md` (Grill 1). Not built. Where a decision leaves a
detail open the spec proposed one; the re-review accepted them all, see
[Open points for review](#open-points-for-review). "Decision N" is the numbering of `decisions.md`.

Research this rests on: `research/01-claude-skills.md` (what Claude Code does, what xpi does, what is on the owner's
machine). Paths below are relative to `packages/xpi-coding-agent` (so `src/core/skills.ts`, `test/...`) unless they start with `docs/` (that is `packages/xpi-coding-agent/docs/`, the product docs) or `.scratch/` (repo root). Revised 2026-12-03 after an independent review (blocker B1, should-fix S1-S8).

## Problem

The owner has eight personal Claude Code skills in `~/.claude/skills` and four Claude Code plugins with 41 `SKILL.md` files in their cache, of which Claude Code itself loads 29 (it scans only the listed ones, see Plugins). xpi lists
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

**Merge rule** (settled, was open point 1 plus review S6): follow `readXsSettings` (`src/extensions/xsession/settings.ts:28`): a new `readClaudeSkillsSettings(user, merged)` (in `src/core/claude-skills.ts`) takes the user block and the merged block; `user` and `plugins` are `userValue && mergedValue` (a project can switch a source off, never on); `exclude` is the union of both lists. An untrusted project's settings are `{}` (`settings-manager.ts:521-525`), so they cannot affect it at all. Reason: a cloned repo must not put the owner's `~/.claude` content into the prompt, and the setting reads files outside the project.

`--no-skills` / `-ns` (`src/cli/args.ts`) also turns Claude skills off for that run, including with `--skill X` (mechanism in Sources and discovery order; settled).

### Sources and discovery order

`loadSkills` (`src/core/skills.ts:527`) gets a new option `claudeSkills?: ClaudeSkillsOptions` (resolved setting, home/config dir). It is called from `ResourceLoader.updateSkillsFromPaths` (`src/core/resource-loader.ts:928`) with `includeDefaults: false` (`:937`): the native user and project directories, `~/.agents/skills` and packages all arrive as `skillPaths`, which the `for (const rawPath of skillPaths)` loop in `loadSkills` adds in order. **The Claude sources are added after that loop** (not inside the `includeDefaults` branch), so first-wins (`addSkills`, `skills.ts:530`) makes every native skill win (decision 3). `updateSkillsFromPaths` passes `claudeSkills` only when `!this.noSkills`: `--no-skills` with `--skill X` still calls `loadSkills` (`resource-loader.ts:930`), so the gate is on the option, not on the call (settled; a test covers it).

Order of the Claude sources:

1. User: `claudeSkills.user`.
2. Plugins: `claudeSkills.plugins`. One order rule: plugins sorted by registry key (`name@marketplace`); within a plugin, roots in the order `skills/` first, then the `plugin.json` entries in manifest order; within a root, skills by name.

Both are sorted explicitly: the user children by name (byte order of the name), the skills of one plugin directory by name, plugins by registry key. The existing walk does not sort (`readdir` order, `skills.ts:190`), so relying on it would make the prompt depend on the file system. Sorting is the cache-stability rule of this feature (see Cache safety).

The config directory is `CLAUDE_CONFIG_DIR` when set, else `~/.claude` (omp's `resolveClaudePaths`); the docs say so (settled, was open point 3 of v1 and accepted).

#### User source

Direct children of `<claudeDir>/skills`, symlinks followed, `<name>/SKILL.md` only. **Not** `loadSkillsFromDirInternal` (`skills.ts:179`): that function also loads loose root `.md` files and recurses, which would turn a root-`SKILL.md` repo's notes or `synced/<uuid>/*` into skills. A new `scanClaudeSkillChildren(dir)` in `src/core/claude-skills.ts`:

- `readdirSync`, sorted by name; a child is considered when it is a directory or a symlink resolving to one (`statSync`);
- the child is a skill iff `<child>/SKILL.md` exists; the file is loaded with the existing `loadSkillFromFile` (`skills.ts:382`);
- no recursion: a child without `SKILL.md` (`synced/`, `.trash/`, a group directory) is ignored, and a skill directory's subdirectories are never scanned. So `synced/` needs no special case; a test still pins that `synced/<uuid>/x/SKILL.md` is not read and that a symlinked root-`SKILL.md` repository with sibling `.md` files is exactly one skill.
- dot directories are skipped (as the main walk does).

Loop safety: no recursion here; each child's `SKILL.md` is read once; a realpath seen-set (`getResourcePathKey`) drops two children that resolve to the same file.

#### Plugin source

Rule shape from omp, whose files are the reference: `packages/coding-agent/src/discovery/claude-plugins.ts` (`resolvePluginDir` `:154`, `loadSkills` `:215`, `isWithinPluginRoot`) and `packages/coding-agent/src/discovery/helpers.ts` (`scanSkillsFromDir` with `includeSelf`, `:425-445`; registry reading `loadClaudePluginRoots`, `:1317` and below). Claude Code's plugins-reference (`https://code.claude.com/docs/en/plugins-reference`) is the authority for the manifest.

1. Registry: read `<claudeDir>/plugins/installed_plugins.json` (`{ version, plugins: { "<name>@<marketplace>": [ { scope, installPath, version, ... } ] } }`). Unreadable or unparsable: one warning, no plugin skills.
2. Id `name@marketplace` split at the last `@`; no `@`: skipped with a warning.
3. `installPath` (a string) is authoritative, the cache is never globbed; missing or non-existent directory: skip with a warning. `enabled === false` in the entry: skip.
4. `enabledPlugins` in `<claudeDir>/settings.json` (`{ "<id>": boolean }`): `false` skips; missing or `true` loads. Only the user's file is read (settled; project/local files are project sources, decision 1).
5. Only entries of scope `user` (settled with open point 5).
6. **Skill roots of one plugin** (blocker B1). Claude scans `<installPath>/skills` one level deep (`<name>/SKILL.md`) and, when `<installPath>/.claude-plugin/plugin.json` has a `skills` entry, each listed path. Manifest value: a string or an array of strings; each entry is a directory that holds `<name>/SKILL.md` children, or a directory that itself holds `SKILL.md` (a single skill; `"./"` style). Implementation mirrors omp: `resolvePluginRoots` collects `[<installPath>/skills, ...manifest entries resolved against <installPath>]`, deduped by resolved path, and each is scanned like omp's `scanSkillsFromDir({ includeSelf: true })`: a `SKILL.md` directly in the directory is one skill (name from frontmatter, directory basename as fallback), plus every `<dir>/<name>/SKILL.md`. **One level only, no recursion.** v1 reads `plugin.json` only, not `marketplace.json`: omp (`claude-plugins.ts:104-133`, `:174-176`) also reads a marketplace entry with `source: "./"` and its listed skills, and then drops the default `skills/`; that is a follow-up (below). If `plugin.json` is unreadable or unparsable, or `skills` is not a string or array of strings, give one warning (`Claude plugin <id>: plugin.json skills ignored: <reason>`) and scan `skills/` only, like the registry rule.
7. **Path containment.** A manifest path that resolves (after `path.resolve`, and after `realpath` when it exists) outside `<installPath>` is ignored with the warning `Claude plugin <id>: skills path outside the plugin root ignored: <entry>` (omp `isWithinPluginRoot`). Absolute manifest paths are resolved the same way and so rejected unless inside the root.
8. **Why this matters here** (research was wrong to say `skills/` scanning with recursion): the mattpocock plugin's tree has `skills/engineering/<skill>/`, `skills/in-progress/...`, `skills/misc/...`. Its `plugin.json` lists the skills Claude actually loads (29 of the 41 `SKILL.md` files across the four cached plugins); the unlisted nested ones are not loaded by Claude and must not be by xpi. A fixture test pins this: a plugin whose manifest lists `./skills/engineering/tdd` loads `tdd`; `skills/in-progress/x/SKILL.md` and `skills/misc/y/SKILL.md` (nested, unlisted) do not load; and with no manifest `skills` entry only `skills/<name>/SKILL.md` loads.
9. **`defaultEnabled: false`** (plugin manifest or marketplace entry): Ignored in v1 and stated in the docs. Claude Code applies it to plugins not yet decided by the user; once a plugin is installed and listed in `installed_plugins.json` the user's `enabledPlugins` is the authority, which this feature honours. (If the implementer finds the registry lacks the decision, treat as enabled.)
10. The plugin name for naming (below) is the part of the id before `@`. Not the manifest `name`; the two normally agree, and the id is what the user's settings use, so it is stable for `exclude` matching.

A plugin with several user-scope entries loads each entry's roots (entries in registry order); real-path dedupe removes repeats. Loop safety for plugins: the one-level scan bounds depth; a realpath seen-set drops repeats and a symlink back to an ancestor is never followed (nothing recurses).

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
`claudeSkills.exclude` matches the **final** name, the unrenamed name and the `plugin:name` form (settled), so `"exclude": ["docx", "mp:tdd"]` both work. A skill excluded this way is dropped before the
collision check, so an excluded plugin skill does not rename a later one.

### Frontmatter handling

`parseFrontmatter` and `SkillFrontmatter` (`skills.ts:69`) already return every key. `Skill` (`skills.ts:78`) gains:

| Field of `Skill` | Meaning |
|---|---|
| `userInvocable: boolean` | `false` when `user-invocable: false` |
| `argumentHint?: string` | from `argument-hint` |
| `claude?: { origin: "user" \| "plugin"; plugin?: string; pluginRoot?: string; originalName?: string; usesSkillDir: boolean }` | set only for Claude-sourced skills; `usesSkillDir` is true when the body contains `${CLAUDE_SKILL_DIR}`; `pluginRoot` is the `installPath` |
| `sourceInfo.source` | `claude-user` or `claude-plugin` (a source label, via `createSkillSourceInfo`, `skills.ts:142`), so listings (`/skills`, autocomplete prefix, `prefixAutocompleteDescription`) show where a skill came from; the plugin name goes in the label's detail |

| Frontmatter key | Status | Behaviour |
|---|---|---|
| `name`, `description` | honoured (as today) | description still required; missing/empty: not loaded |
| `disable-model-invocation` | honoured (as today) | hidden from the listing, `/skill:` still works |
| `allowed-tools` | honoured as a hint (as today) | signatures for codemode `loadSkill`; no pre-approval |
| `user-invocable` | honoured (new) | `false`: the skill is not offered to the user as a command and `/skill:<name>` is refused (see Command). It stays in the model's listing and in codemode `loadSkill`. Applies to all sources, native included (settled) |
| `when_to_use` | honoured (new) | appended to the description as `<description> <when_to_use>` for the listing, capped at 1,536 chars total with `…` (Claude's cap, research 1.2). Replaces the 1,024 description warning for this combined text on Claude sources |
| `argument-hint` | honoured (new) | shown in the `/skill:` command description in the autocomplete list (`SlashCommandInfo.description`, `agent-session.ts:4197`) as `<hint> - <description>` |
| `metadata`, `license`, `compatibility` | ignored, silent | Agent Skills spec fields, no behaviour |
| `agent`, `background` | ignored, silent | only meaningful with `context: fork`, which already warns |
| `arguments` | warned | not implemented; `$name` placeholders stay literal and one warning is given |
| `context` (`fork`), `hooks`, `model`, `paths`, `shell`, `disallowed-tools`, `effort` | warned (once per skill) | skill loads, field has no effect; see Diagnostics |
| any other key | ignored, silent | Claude Code does the same |

`user-invocable: false` plus `disable-model-invocation: true` leaves a skill nobody can use; it is loaded and left alone.

### Substitution in `/skill:` expansion (decision 6)

`_expandSkillCommand` (`src/core/agent-session.ts:2850`) keeps its structure: read the file, strip frontmatter, wrap in
`<skill name location>`. New step between strip and wrap, **only for skills with `skill.claude` set** (native skills'
bodies are unchanged: no new behaviour for them): `substituteClaudeSkillBody(body, ctx)` in a new
`src/core/claude-skills.ts`.

`ctx`: `args` (the text after the skill name, already trimmed as today), `skillDir` (`skill.baseDir`), `sessionId`
(`this.sessionId`, `agent-session.ts:2010`), `projectDir` (the git root: `findGitPaths(this._cwd)?.repoDir`, the value `agent-session.ts:2079` already passes as `projectRoot`, falling back to `cwd` outside a repository; settled, with a test in a subdirectory of a repo), `pluginRoot` (`<installPath>` of the plugin; set for plugin skills).

| Token | Replaced by |
|---|---|
| `$ARGUMENTS` | the full argument text |
| `$ARGUMENTS[N]`, `$N` | the Nth argument, zero-based: `$0` is the first argument; empty when absent (settled, from Claude Code's skills doc, `https://code.claude.com/docs/en/skills.md`). `/my-skill "hello world" second` gives `$0` = `hello world`, `$1` = `second` |
| `${CLAUDE_SKILL_DIR}` | `skill.baseDir`, absolute |
| `${CLAUDE_SESSION_ID}` | the xpi session id |
| `${CLAUDE_PROJECT_DIR}` | the project root |
| `${CLAUDE_PLUGIN_ROOT}` | the plugin's `installPath` (plugin skills; left literal for user skills) |

Rules:

- **Argument splitting** for `$N` and `$ARGUMENTS[N]`: shell-style quoting (settled): double and single quotes group words, the quotes are removed, unquoted text splits on whitespace; `$ARGUMENTS` is the full string exactly as typed (quotes kept). backslash escapes inside double quotes, and an unterminated quote takes the rest of the text.
- **Single pass, no rescan.** Substituted text is never scanned again, so an argument containing `$ARGUMENTS` or
  `${CLAUDE_SKILL_DIR}` stays as typed.
- **Escaping.** `\$` produces a literal `$` (Claude: `\$1.00`); `\\` stays two characters. Only the tokens above are
  matched: `$` followed by anything else is left as is. `$1.00` is read as the
  token `$1` followed by `.00`; the escape is how to avoid it, as in Claude Code.
- **Left literal:** `${CLAUDE_EFFORT}`, `${CLAUDE_PLUGIN_DATA}`, `${user_config.KEY}` (plugin user config), `$name`, `` !`cmd` `` and ```` ```! ```` blocks, `${CLAUDE_PLUGIN_ROOT}` in a user skill, any `${...}` not listed. Nothing is executed and no environment variable is read.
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
(a skill read by the model that says `$ARGUMENTS` is rare and ambiguous).

### System prompt additions (decision 8)

`buildSystemPrompt` in `src/core/system-prompt.ts` needs no new option: it derives the condition from `skills`: **at least one model-visible Claude skill** (`skill.claude` set and not `disableModelInvocation`) is in the list (settled, S8). A user with the switch on and no such skill, or only hidden ones, sees no change. When true, one more block is appended **inside the `skills` section string**, right
after `</available_skills>` (the `formatSkillsForPrompt` result, `system-prompt.ts:248`), so the head/tail ordering logic
for `tail` is untouched and it moves with the list. The first sentence follows `skillFileReadTool` (`system-prompt.ts:238-248`) exactly like `formatSkillsForPrompt` does (`skills.ts:466`): the `read` variant below; `bash`: "read its SKILL.md with bash"; `codemode`: "load it with `await loadSkill(name)` in a codemode script"; `indirect`: "load its SKILL.md" with no tool named. The mapping and the tool lines are static. Text (`read` variant):

```
Some of these skills were written for Claude Code. To use one, read its SKILL.md with the read tool; a user can also run /skill:<name>. Where a skill says to call the Skill tool, load that skill the same way instead. Claude Code tool names in skills mean: Read = read, Write = write, Edit = edit, Bash = bash, Grep = grep, Glob = find, LS = ls, WebSearch = web_search, WebFetch = web_fetch. These Claude Code tools do not exist here: AskUserQuestion, TaskCreate, TaskUpdate, TaskList, TaskOutput, TaskStop, TodoWrite, BashOutput, KillShell, Skill, NotebookEdit, ExitPlanMode; do the step another way or ask the user in plain text. Task and Agent mean the Agent tool, and SendMessage the SendMessage tool, when they are available; WebSearch and WebFetch only when the web tools are on.
```

Generation, in `src/core/claude-tool-names.ts`: a new `claudeToolNamesParagraph(): string` builds the mapping part from
`BUILTIN_TOOL_MAP` (iteration order of the object, so adding a tool to the map changes the text and a unit test pins the
exact output). A second exported constant `CLAUDE_ONLY_TOOLS = ["AskUserQuestion", "TaskCreate", "TaskUpdate",
"TaskList", "TaskOutput", "TaskStop", "TodoWrite", "BashOutput", "KillShell", "Skill", "NotebookEdit", "ExitPlanMode"]` lists names with no xpi equivalent; a test asserts none of them is a key of
`BUILTIN_TOOL_MAP`, so the two cannot drift. The exact wording and list of "no equivalent" names. xpi has `Agent` (`docs/porting.md:203`) and `SendMessage` (xsession), but the subagent and xsession extensions can be off and the web tools exist only with `builtin:web`; whether they are on is a runtime fact and the text must stay static, so the wording says "when they are available" and the model checks its own tool list.

The paragraph contains no date, no path, no session value, so it is byte-identical for every session with the switch on.

### Cache safety

The skill list is built in `ResourceLoader.reload()` (`resource-loader.ts:568`) and `getSkills()` returns that snapshot. No code path re-scans the Claude sources outside `reload()` and `extendResources`. The main walk does not sort (`readdir` order, `skills.ts:190`), so the Claude sources sort explicitly (children by name, plugins by registry key, roots of a plugin as above, skills of a root by name; see Sources and discovery order) and a test asserts the order with a mocked, shuffled `readdir`. `installed_plugins.json` and `settings.json` are read once per reload; collision renames depend only on the discovered set. The prompt therefore changes only on `/reload` or a new session. The listing note and the paragraph are pure functions of load-time data.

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
  which skill behaves differently (decision 6 says "per skill"). Text for `` !`cmd` `` found in a body: `Claude skill "<name>": !`cmd` injection is never run; the line is shown to the model as written.` (decision 6 says never implement it).
- **Setting problems.** `claudeSkills.user is on but ~/.claude/skills does not exist` is silent (a fresh machine);
  plugin registry unreadable or an entry without `installPath`: `warning` with the path.

Foreign-skill loading failures never abort startup.

### Command (decision 9)

`/skill:<name>` only. Three places treat skills as commands, and `user-invocable: false` is filtered in the two user-facing ones only (review S2):

- `src/modes/interactive/interactive-mode.ts:933` (autocomplete list) and `src/modes/rpc/rpc-mode.ts:735` (`get_commands`): skip skills with `userInvocable === false`; show `argument-hint` as `<hint> - <description>`; `enableSkillCommands: false` hides them as today.
- `src/core/agent-session.ts:4197` (extension `getCommands`) is **not** filtered: codemode's `loadSkill` builds its skill list from `pi.getCommands()` (`src/extensions/codemode/template-session.ts:81-87`), so filtering there would make a `user-invocable: false` skill vanish from `loadSkill`. A test asserts such a skill still loads through `loadSkill`.
- `_expandSkillCommand` (`agent-session.ts:2850`) today expands any known name and passes unknown names through as plain text. New explicit gate (S3): a known skill with `userInvocable === false` is **not expanded and not passed through as text**: the input is rejected with the message `Skill "<name>" cannot be run as a command (user-invocable: false). The model loads it itself.` (an error notice to the user, nothing sent to the model). Unknown names keep today's pass-through. the exact message; a test covers both outcomes.

A skill renamed `<plugin>-<name>` is invoked by the new name.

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
| `src/core/skills.ts` | `Skill` fields; `loadSkills` option `claudeSkills`, Claude sources appended after the `skillPaths` loop; plugin renaming in `addSkills`; `usesSkillDir`; listing `<note>`; `when_to_use`, `user-invocable`, `argument-hint` parsing; source labels; unsupported-field and aggregate diagnostics |
| `src/core/claude-skills.ts` (new) | `scanClaudeSkillChildren`, plugin registry + manifest reading (`resolvePluginRoots`, containment check), `readClaudeSkillsSettings` (merge), `substituteClaudeSkillBody`, argument splitter, unsupported-field list, diagnostics aggregation |
| `src/core/claude-tool-names.ts` | `claudeToolNamesParagraph()`, `CLAUDE_ONLY_TOOLS` |
| `src/core/system-prompt.ts` | paragraph appended to the skills section when a model-visible Claude skill exists; first sentence follows `skillFileReadTool` |
| `src/core/resource-loader.ts` | pass `claudeSkills` only when `!noSkills` in `updateSkillsFromPaths` (`:928`) |
| `src/core/agent-session.ts` | `_expandSkillCommand` (`:2850`): `user-invocable: false` gate and the substitution for Claude skills; `projectDir` from `findGitPaths` |
| `src/modes/interactive/interactive-mode.ts` (`:933`), `src/modes/rpc/rpc-mode.ts` (`:735`) | skip `user-invocable: false`, show `argument-hint` |
| `src/extensions/subagent/skills.ts` | nothing in this PR (see Follow-ups) |
| `src/core/settings-schema.ts`, `settings-defaults.ts`, `settings-manager.ts` | the `claudeSkills` setting, accessor, merge via `readClaudeSkillsSettings` (user AND project, `exclude` union) |
| `docs/skills.md`, `docs/settings.md`, `docs/porting.md`, `README.md` if it lists skill sources | see Docs |
| `test/claude-skills.test.ts` (new), `test/skills.test.ts`, `test/system-prompt*.test.ts` | see Tests |

## Tests

Unit tests with fixtures in a temp directory (a fake home; `CLAUDE_CONFIG_DIR` or an injected `homeDir` option on the
new code, so no real `~/.claude` is touched). No test executes a test command or a skill command.

1. User source: only `<name>/SKILL.md` direct children are read, in name order; `synced/<uuid>/x/SKILL.md` and `.trash/` are not; a loose `.md` in the root and in a skill directory is not a skill; a symlinked repo whose root has `SKILL.md` and sibling `.md` files with descriptions is exactly one skill; two symlinks to the same repo load once.
2. Plugin roots from a fake `installed_plugins.json`: `installPath` used (a stale version directory in the cache is not read); `skills/<name>/SKILL.md` one level; manifest `skills` string and array entries (a dir of skills, a dir that is itself a skill); **the mattpocock case**: manifest lists `./skills/engineering/tdd`, then `tdd` loads and unlisted `skills/in-progress/x`, `skills/misc/y` do not; a manifest path outside the plugin root (`../x`, absolute, a symlink out) is ignored with the warning; `enabledPlugins: {"x@y": false}` and `enabled === false` remove the plugin; missing `installPath` and an id without `@` give warnings; project/local scope entries are skipped; unparsable registry gives one warning; `defaultEnabled: false` in a manifest does not unload an enabled plugin.
3. Collisions: native beats Claude user; Claude user beats plugin; plugin vs plugin renames the second to `<plugin>-<name>` with the description prefix; a rename that also collides is reported; real-path dedupe (the `cs-101` pair) is silent; `exclude` by final name, plain name and `plugin:name`; an excluded plugin skill does not trigger a rename.
4. Setting and merge: default off loads nothing and changes nothing (existing tests stay green); per-source switches; `readClaudeSkillsSettings`: user on + project off = off, user off + project on = off, `exclude` is the union, an untrusted project (`{}`) changes nothing; `--no-skills` alone and `--no-skills --skill X` load no Claude skill.
5. Frontmatter: `user-invocable: false` leaves the autocomplete and `get_commands` lists, still appears in `pi.getCommands()` and still loads through codemode `loadSkill`, and `/skill:<name>` for it returns the defined refusal while an unknown name still passes through; `when_to_use` appended and capped at 1,536; `argument-hint` in the command description; each unsupported key yields one warning per skill, `metadata`/`license` none; the source label is `claude-user` / `claude-plugin`.
6. Substitution: every token in the table; `$0` first argument, `$ARGUMENTS[1]`, `/my-skill "hello world" second` gives `hello world` and `second`, `$ARGUMENTS` is the raw string; unterminated quote; `\$` escape; single pass (an argument holding `${CLAUDE_SKILL_DIR}` stays); `${CLAUDE_PROJECT_DIR}` is the git root when the session cwd is a subdirectory of a repository, and the cwd outside one; `${CLAUDE_PLUGIN_ROOT}` left literal for a user skill; `${CLAUDE_EFFORT}`, `${CLAUDE_PLUGIN_DATA}`, `${user_config.KEY}`, `$name`, `` !`cmd` `` untouched; arguments appended only when no placeholder used them; native skills' expansion byte-identical to today.
7. Prompt: `claudeToolNamesParagraph()` exact string snapshot; no `CLAUDE_ONLY_TOOLS` key in `BUILTIN_TOOL_MAP`; the first sentence follows `skillFileReadTool` (read, bash, codemode, indirect); the paragraph is absent with no model-visible Claude skill (none, or all `disable-model-invocation`) and equals the switch-off prompt; the paragraph and listing are byte-identical across two builds of the same session and with shuffled `readdir` results (sorted-order test); they change after a changed fixture and `reload()`; the `<note>` appears only for skills using `${CLAUDE_SKILL_DIR}`.
8. Loops: a symlink from a skill directory back to `~/.claude/skills` and a plugin `skills/` symlink to its own parent terminate and load each skill once.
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
  merge note (a project can only switch a source off and add to `exclude`).
- `docs/porting.md`: a menu entry "Claude skills" in the pick table and the diagram (units: `claude-skills.ts`, the
  `skills.ts` additions, `claude-tool-names.ts`; host must have: file system, the skills loader and system-prompt builder; turn off with `claudeSkills`),
  Linux reference platform (`~/.claude` read as plain files; macOS/Windows differ only by home dir).
- `README.md`: only if it lists skill sources (check at implementation time).
- `docs/security.md`: one line that Claude skill sources are user-level and need no trust, project ones are not read.

## Open points for review

Settled by the review of 2026-12-03 and now part of the design (no longer proposed): project settings tighten only, merged as in `readXsSettings` (v1 point 1); `--no-skills` mechanism (2); `CLAUDE_CONFIG_DIR` (3); only the user's `settings.json` for `enabledPlugins` (4); only `scope: user` installs (5); `exclude` matching forms (7); `user-invocable` for all skills (8); `when_to_use` cap (9); `arguments` not implemented (10); `$N` zero-based and shell-style quoting, from the skills doc (11); native skills' expansion unchanged (12); listing note limited to `${CLAUDE_SKILL_DIR}` (13); diagnostics wording as a proposal that stays reviewable (15); load order, with the difference from Claude documented (16): xpi puts every native source, project `.pi/skills` included, before Claude's user skills, whereas Claude Code's order is personal over project; this is decision 3 read literally and the docs state it.

All remaining proposals were accepted by the re-review of 3ac9b06a7 and are settled in the design: `defaultEnabled: false` ignored (Plugin source 9); plugin name from the id before `@` (10); argument tokenizer details (Substitution); the `/skill:` refusal message (Command); the paragraph wording, `CLAUDE_ONLY_TOOLS` and the static "when available" phrasing (System prompt additions); diagnostics wording (Diagnostics); source labels `claude-user` / `claude-plugin` (Frontmatter handling). Nothing is open.

Implementation note: check that `prefixAutocompleteDescription` (`interactive-mode.ts`) shows the custom source labels; if it only knows the existing source kinds, extend it in the same PR.

### Follow-ups, not in this PR

- The subagent extension's preload search (`src/extensions/subagent/skills.ts:20-27`) already reads `~/.claude/skills` and every ancestor's `.claude/skills`: ungated by project trust and by `claudeSkills`, recursive, so it also finds `~/.claude/skills/synced/`. A child session can thus preload a claude.ai-account skill or an untrusted repo's skill. Proposed fix (small, separate PR, or in the implementation PR if the reviewer prefers): drop project `.claude/skills` unless the project is trusted, and skip `synced/` under the user directory. Not done here because it changes subagent behaviour independently of this switch.
- Project `.claude/skills` behind project trust (decision 1).
- Reading `marketplace.json` skill entries for plugins (see Plugin source 6).

Risks: the prompt grows by up to about 60 skills and 2 KB of paragraph and notes on first opt-in (one-time cache miss, then stable);
the model may still call a nonexistent `Skill` tool (acceptance 2c measures it); `$N` indexing mistakes would silently
mis-fill arguments (tests plus the Claude doc check).
