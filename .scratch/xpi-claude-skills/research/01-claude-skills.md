# Research 01: reading Claude Code's skills (`~/.claude/skills`, plugin skills) in xpi

Status: research note to prepare a design grill. Read-only research, written 2026-12-02. No model was called, nothing was
installed or changed. xpi main f5b722bba. Paths are relative to `/Users/nuckcole/Developer/xin-pi` unless absolute.

## 0. Tags

| Tag | Meaning |
|---|---|
| **[DOC]** | Claude Code docs `https://code.claude.com/docs/en/skills.md`, fetched 2026-12-02 (the page is 112,240 chars; I read the first 100,000, which covers locations, frontmatter, substitutions, injection, plugin naming, live reload). |
| **[SPEC]** | Agent Skills specification `https://agentskills.io/specification`, fetched 2026-12-02. |
| **[SRC]** | xpi (or oh-my-pi) source or docs, `path:line`; xpi core is `packages/xpi-coding-agent`. |
| **[OBS]** | Observed locally with read-only commands on this machine. |
| **[INF]** | My inference. |

## 1. What Claude Code does

### 1.1 Locations and precedence [DOC "Skill locations"]

| Location | Path | Notes |
|---|---|---|
| Enterprise | managed settings dir `.claude/skills/<name>/SKILL.md` | |
| Personal | `~/.claude/skills/<name>/SKILL.md` | all projects |
| Project | `.claude/skills/<name>/SKILL.md` | committed with the repo |
| Nested | `<subdir>/.claude/skills/...` | loaded "the first time Claude reads or edits a file in that subdirectory"; runs as `/apps/web:deploy` |
| `--add-dir` | `.claude/skills/...` of an added dir | runs under a prefixed name (`/cli:verify`), v2.1.309+ |
| Plugin | `<plugin>/skills/<name>/SKILL.md` | **namespaced** `/plugin-name:skill-name`; "Both load" next to a same-named non-plugin skill |
| claude.ai account | skills enabled for the account | Cowork, cloud, signed-in terminal |

Precedence on a name clash: "Enterprise over personal, and personal over project. With `deploy` in both ~/.claude/skills/ and
the project's .claude/skills/, /deploy runs the personal one." A skill also beats a `.claude/commands/` file of the same name.
Live reload: Claude Code watches the skill dirs; `/reload-skills` forces it [DOC "Live change detection"].

### 1.2 Frontmatter fields [DOC "Frontmatter reference"]

"All fields are optional. Only `description` is recommended." Fields: `name` (defaults to dir name), `description`, `when_to_use`
(description + when_to_use truncated at **1,536 chars** in the listing), `argument-hint`, `arguments` (named positionals),
`disable-model-invocation`, `user-invocable`, `allowed-tools` (pre-approval for the turn), `disallowed-tools`, `model`, `effort`,
`context: fork` + `agent` + `background`, `hooks`, `paths` (glob activation), `shell`, `metadata`, `license`, `compatibility`.
"Claude Code ignores a field it doesn't recognize without reporting an error." The frontmatter is read only if `---` is the first line.
Outside Claude Code (claude.ai upload, Skills API) only six fields are allowed: `name, description, license, compatibility,
metadata, allowed-tools` [DOC "Agent Skills open standard"]; Claude Code is a superset.

Spec core [SPEC]: `name` 1-64 chars, lowercase alnum and hyphens, not leading/trailing/consecutive hyphen, **must match the parent
directory name**; `description` 1-1024; `license`, `compatibility` (<=500), `metadata` (string map), `allowed-tools` (space-separated,
experimental). Keep `SKILL.md` < 500 lines; metadata ~100 tokens at startup, body loaded on activation.

### 1.3 Substitutions and injection [DOC "String substitutions", "Shell injection"]

- `$ARGUMENTS`, `$ARGUMENTS[N]`, `$N`, `$name` (from `arguments`), `${CLAUDE_SESSION_ID}`, `${CLAUDE_EFFORT}`,
  `${CLAUDE_SKILL_DIR}`, `${CLAUDE_PROJECT_DIR}`, and for plugin skills `${CLAUDE_PLUGIN_ROOT}`, `${CLAUDE_PLUGIN_DATA}`. If no
  placeholder receives the arguments, Claude Code appends `ARGUMENTS: <value>`. Escape `\$1.00`.
- `` !`command` `` (or a ```` ```! ```` block) **runs a shell command before the skill is sent to the model** and substitutes its output;
  a failed command aborts the whole invocation; checked against permission rules; `disableSkillShellExecution: true` turns it off
  for user/project/plugin skills.
- Once invoked, skill content "stays in context across turns"; after compaction up to 5,000 tokens per skill, 25,000 combined, are re-attached.

### 1.4 Invocation control [DOC]

`disable-model-invocation: true`: only the user can invoke (the description is not in context). `user-invocable: false`: only the
model. Claude Code has a `Skill` tool the model calls with the skill name; plugin skills mention it ("call the Skill tool with
\"codebase-design\"", [OBS] in mattpocock-skills' SKILL.md files).

## 2. What xpi does today

### 2.1 Locations [SRC]

- User: `<agentDir>/skills` (`~/.pi/agent/skills`, actually `getAgentDir()`), project `.pi/skills` (`packages/xpi-coding-agent/src/core/skills.ts:571-572`).
- Agent Skills standard dirs: user `~/.agents/skills`, and project `.agents/skills` from cwd up to the git root
  (`src/core/package-manager.ts:538-557`, `:2704-2708`, user one at `:2795-2806`; `docs/skills.md` "Add it to Pi").
- Explicit: settings `skills: string[]` ("Skill files or directories", `docs/settings.md:181`), CLI `--skill`, `--no-skills|-ns`
  (`src/cli/args.ts:97-98, 262, 279`), extension-contributed paths via `resources_discover`/`extendResources`
  (`src/core/extensions/types.ts:827-832`, `src/core/resource-loader.ts:520-541`), and Pi packages (`docs/packages.md`).
- **Not read: `~/.claude/skills`, `.claude/skills`, plugin skills.** The roadmap page says it: "技能读 .pi 和 ~/.agents/skills、
  .agents/skills，仍不读 ~/.claude/skills" (`/Users/nuckcole/Developer/omp-study/09-对比-xpi/xpi-借鉴路线.html:264-266`, item `claudedirs`, status
  `maybe`, size M, value 3, risk "同名冲突；Claude 特有的 frontmatter"; it is third in the roadmap's order list, `:345`).
- **One exception inside xpi**: the subagent extension's *preload* search (a child's `skills:` list) already looks in `.claude/skills`
  at every project ancestor and in `~/.claude/skills`, after `.pi` and `.agents` (`src/extensions/subagent/skills.ts:17-24`). So a subagent
  can name a Claude skill that the main session does not list. Also workflows read `.claude/workflows` and agents `.claude/agents`
  (`docs/porting.md:317`, `src/extensions/subagent/discovery.ts`) [SRC], so Claude dirs are already read for agents and workflows.
- A **settings-only workaround exists today**: put `"skills": ["~/.claude/skills"]` in `~/.pi/agent/settings.json` (user setting; `~` is
  resolved by `resolvePath`, `skills.ts:548-551`) [INF, not run]. See 4.2 for what it would pick up.

### 2.2 Loading rules [SRC `src/core/skills.ts`]

- Directory scan: a `SKILL.md` makes the directory a skill; **dot-directories and `node_modules` are skipped** (`skills.ts:229-236`), symlinks to
  directories and files are followed (`:208-216, 238-246`), `.gitignore`/`.ignore`/`.fdignore` rules apply (`:49-62`).
  Duplicate real paths are skipped silently; **name collision keeps the first discovered and emits a `collision` diagnostic**
  (`:530-565`). Order in `loadSkills`: user, then project (`:571-572`), then explicit paths. In the resource loader, CLI skill paths are merged before
  configured ones (`resource-loader.ts:676-678`).
- Validation is **warnings, not errors**: name charset/length/hyphens (`:96-115`), description required and <= 1024 (`:117-130`). Name falls back
  to the directory name; "Pi neither requires nor warns when the declared name differs from the parent directory" (`docs/skills.md`).
  A skill with no/empty description is **not loaded** (`:402-405`).
- **Frontmatter fields read**: `name`, `description`, `disable-model-invocation`, `allowed-tools` (`skills.ts:75-82, 395-413`). Everything else
  is ignored silently: `argument-hint`, `user-invocable`, `model`, `effort`, `context`, `agent`, `hooks`, `paths`, `when_to_use`,
  `arguments`, `shell`, `disallowed-tools`. [INF from the Skill interface, no diagnostic exists for unknown keys.]
- `allowed-tools` is read in Claude spelling and mapped (`Read -> read`, `Bash -> bash`, `Glob -> find`, `WebFetch -> web_fetch`, `mcp__*` kept)
  via `src/core/claude-tool-names.ts:1-30`, but it **grants and restricts nothing**: it only picks the signatures `loadSkill` shows a codemode script
  (`docs/skills.md` "Declare the tools a skill uses"). Claude's pre-approval meaning is not honoured; `Task`, `TodoWrite` are "not available", no error.
- **Prompt**: `formatSkillsForPrompt` lists non-`disable-model-invocation` skills as `<available_skills>` name + description + location
  (`skills.ts:456-498`, per agentskills.io/integrate-skills); the model loads one with `read` on its `SKILL.md`.
  There is no `Skill` tool in the main session [INF: no registration found in grep for `skill:`; only the command registration at
  `src/core/agent-session.ts:4198`].
- **User invocation**: `/skill:name args`: `_expandSkillCommand` (`agent-session.ts:2846-2875`) wraps the body, with frontmatter stripped,
  as `<skill name=... location=...>References are relative to <baseDir>. <body></skill>` and **appends args as plain text after the block**.
  **No `$ARGUMENTS`/`$N`/`${CLAUDE_SKILL_DIR}`/`${CLAUDE_*}` substitution and no `` !`cmd` `` injection** for skills; `$ARGUMENTS`/`$1`/`${@:2}` exist only
  for prompt templates (`src/core/prompt-templates.ts:82-116`). The `<skill ...>` block tells the model the base dir, which replaces `${CLAUDE_SKILL_DIR}`
  in effect: the model can resolve relative paths, but a literal `${CLAUDE_SKILL_DIR}/scripts/x.sh` in a command would be run as written.
  `enableSkillCommands` (default true) controls the `/skill:` command listing (`docs/settings.md:184`).
- **Trust**: project `.pi/skills` and project `.agents/skills` (cwd and ancestors) require project trust; user `~/.agents/skills` does not
  (`src/core/trust-manager.ts:30-38, 194-216`; `docs/security.md:41-43`; `package-manager.ts:2706-2708` drops ancestors' `.agents/skills`
  when untrusted; `docs/skills.md`: "Skills of an untrusted project are not loaded, so neither are their templates"). A project `.claude/skills`
  is not in that list, so if it were read it would currently trigger **no trust prompt** (see grill 9).
- Reload: `/reload` (`docs/skills.md` "Validate and share a skill"); no file watcher mentioned.

### 2.3 What is on this machine [OBS]

| Place | Contents |
|---|---|
| `~/.claude/skills/` | symlinks `cs-101 -> ~/Developer/cs-101`, `ink-study`, `tau-study`, `ts-study`, `uvm-study`, `swiftui-study` (each a whole study repo whose root holds `SKILL.md`), `godot -> ~/Developer/godot-template/skills/godot`, `herdr -> ../../.agents/skills/herdr`; plus `.trash/` (dot dir) and **`synced/<uuid>/`** (not a dot dir) |
| `~/.claude/skills/synced/<uuid>/` | 15 claude.ai-account skills (built-in-browser, canvas-design, chrome-browser, computer-use, deep-research, docs, docx, import-memory, mcp-builder, morning, pdf, pptx, skill-creator, xlsx) and a `manifest.json`; frontmatter e.g. `compatibility: "Cowork in the Claude desktop app..."`, `license: Proprietary` |
| `~/.pi/agent/skills/` | `cs-101`, `ink-study`, `tau-study`, `ts-study` (symlinks to the same repos) and `hc/` (a real dir with `SKILL.md`). So **four of the eight Claude personal skills are already linked into pi by hand** (user memory said ts-study etc. are linked into both); `uvm-study`, `swiftui-study`, `godot`, `herdr` are Claude-only |
| `~/.agents/skills/herdr` | the real herdr skill (the Claude entry is a relative symlink into it); already read by xpi via `~/.agents/skills` |
| `~/.claude/plugins/cache/<marketplace>/<plugin>/<ver>/skills/` | 4 plugins, 44 SKILL.md files total: `foundry-dev@foundry-dev` 0.1.0 (1), `mattpocock-skills@mattpocock` 1.3.2 (nested groups `deprecated|engineering|in-progress|misc|productivity/<skill>/`), `mp-native@mp-native` 0.1.0, `swiftui-dev@swiftui-dev` 0.1.0 (1). `~/.claude/plugins/installed_plugins.json` (version 2) lists `installPath` per plugin and scope `user`; `~/.claude/settings.json:81` has `enabledPlugins` |
| Frontmatter keys across all 51 SKILL.md found in plugins + the user repos | `name` 51, `description` 51, `disable-model-invocation` 24, `argument-hint` 4, `allowed-tools` 2, `metadata` 1. **Nothing uses `context: fork`, `model`, `hooks`, `paths`, `$ARGUMENTS`, `${CLAUDE_SKILL_DIR}` or `` !`cmd` ``** (grep over those SKILL.md files) |
| Tool names in bodies | 23 plugin-skill lines say "call the Skill tool"; `AskUserQuestion`/`TaskCreate` were not found in the personal skills (the grep for them in the user repos' root SKILL.md matched none; plugin skills reference AskUserQuestion in 0 files in the `skills/` trees) |
| `~/.claude/commands/` | only `sync-env.md` (commands, not skills; out of scope) |

So for *this* user the compatibility problem is small: names and descriptions work as-is, `disable-model-invocation` is already honoured,
`argument-hint` is merely ignored. The real issues are discovery (what to scan), collisions, and one trap (`synced/`).

## 3. Differences to design around

| Aspect | Claude Code | xpi | Consequence |
|---|---|---|---|
| Root | `~/.claude/skills`, `.claude/skills` | `~/.pi/agent/skills`, `.pi/skills`, `.agents/skills` | not read; one setting entry would read the user dir |
| Plugins | `/plugin:skill` namespace, `installed_plugins.json`, `enabledPlugins` | none | need a plugin discovery rule and a name rule (xpi names are `^[a-z0-9-]+$`: a `:` is **invalid**, `skills.ts:99-101`) |
| Precedence | enterprise > personal > project; plugin both load | first discovered wins, collision warning; user before project (`skills.ts:571-572`) | inverted for project vs user; user-before-project in xpi matches Claude's personal-over-project |
| Name vs dir | defaults to dir; no match requirement | falls back to dir, no match requirement | same |
| Name charset | no stated restriction in the DOC page I read | lowercase `a-z0-9-` else a warning only | most names pass; warn-only keeps them loading |
| Description length | `description`+`when_to_use` cap 1,536 in listing | cap 1,024 (warning only) | long Claude descriptions load with a warning; **`when_to_use` ignored**, so its trigger text is lost |
| Invocation | `Skill` tool (model) + `/name` (user) | model reads `SKILL.md`; `/skill:name` | different slash name: `/cs-101` vs `/skill:cs-101`; only a convenience gap |
| `user-invocable: false` | hides from `/` menu | ignored | skill appears as a `/skill:` command |
| `paths`, `model`, `effort`, `context: fork`, `hooks`, `shell` | honoured | ignored | harmless for this user's skills; bad for foreign skills that rely on them (e.g. a fork skill would run inline) |
| `$ARGUMENTS` etc. | substituted | not substituted; args appended after the block | skills that rely on `$ARGUMENTS`/`${CLAUDE_SKILL_DIR}` degrade (model sees the literal placeholder) |
| `` !`cmd` `` injection | before send | not done | the model sees a literal `` !`git diff` `` line; a **security-positive** gap, a functionality gap |
| `allowed-tools` | pre-approval | signature hint only | no permission change either way; xpi never auto-approves |
| Tool names in prose | `AskUserQuestion`, `Agent`, `TaskCreate`, `Skill`... | xpi has `Agent` (subagent ext, Claude-compatible agent files, `docs/porting.md:203`), no `Skill`, no question tool by decision (roadmap: "todo 与提问工具改为「看需要」", `xpi-借鉴路线.html:358`), `TodoWrite` unavailable | model improvises; the prompt cannot fix foreign skills, but `claude-tool-names.ts` already is the mapping table |
| Live reload | file watcher + `/reload-skills` | `/reload` | fine |

## 4. Design observations

### 4.1 Precedents inside the project and in omp

- xpi already reads Claude dirs for agents, workflows and subagent-preload skills (2.1 above): reading `~/.claude/skills` for the main loader is
  the missing fourth.
- oh-my-pi: capability discovery covers "20 多种生态" (roadmap, `claudedirs` "omp: 能力发现"); `src/discovery/omp-extension-roots.ts:269-349`
  has a `claude-plugins` provider: "Marketplace installs load via the `claude-plugins` provider" and `listClaudePluginRoots` from `./helpers`
  (`/Users/nuckcole/Developer/oh-my-pi/packages/coding-agent/src/discovery/omp-extension-roots.ts:27, 273, 349`). I did not read the provider
  body; it is the place to copy the plugin-root resolution rules from.
- A cheap and non-invasive implementation path exists: an extension (or the loader) contributing `skillPaths` through `resources_discover`
  (`types.ts:827`), or a documented settings entry.

### 4.2 The `synced/` trap [OBS]

A naive "scan `~/.claude/skills` recursively" picks up `~/.claude/skills/synced/<uuid>/*`: 15 claude.ai-account skills (docx, pdf, pptx, xlsx,
skill-creator, `chrome-browser`, `computer-use`, `built-in-browser`...). Several are for Cowork/desktop tools that do not exist in xpi, and
`mcp-builder`/`skill-creator`/`docx` are large. They are not meant to be user-authored skills. `.trash` is skipped only because it is a dot dir.
Any scan has to skip `synced/` (or accept only direct children of `~/.claude/skills`, plus the symlinked repos).

### 4.3 Root-level SKILL.md repos [OBS]

`cs-101`, `ink-study` etc. are *whole* study repos linked as one skill: root `SKILL.md` plus hundreds of notes. Because a `SKILL.md` makes its
directory a skill and the walk stops there (`skills.ts` loads SKILL.md then continues scanning subdirs only for `includeRootFiles=false` cases;
subagent `skillFiles` explicitly stops at a SKILL.md, `subagent/skills.ts:~45-50`), this works today (the four pi links prove it, [OBS]).
But if the main loader recursed with `.md` standalone-skill discovery on, root `.md` files in a skill's own directory could be considered
skills. Not tested; worth a test fixture.

### 4.4 Security

- Claude project skills are **untrusted content from a repo** (a cloned repo's `.claude/skills/x/SKILL.md` is model-visible instructions, may
  have `allowed-tools`/hooks/`!cmd`). xpi gates `.pi/skills` and `.agents/skills` behind project trust (`trust-manager.ts:30-38, 194-216`).
  A `.claude/skills` rule must be added to `TRUST_REQUIRING_PROJECT_CONFIG_RESOURCES`/`hasTrustRequiringProjectResources`, or the project one must
  be off by default. xpi's trust prompt text says project `.pi` settings and resources are loaded (`project-trust.ts:formatProjectTrustPrompt`).
- User-level `~/.claude/skills` is the user's own content, comparable to `~/.agents/skills` (no trust gate today). But plugin cache dirs hold
  third-party content installed via Claude Code's marketplace; the user already accepted it there, once.
- Claude Code itself guards injection: `disableSkillShellExecution`, `PreSkillShellCommand`, and asks before running a skill declaring
  `allowed-tools`/hooks from a loop [CHG:1922 in note 01-loop]. xpi's non-execution of `!cmd` means a foreign skill cannot run code at load time.
- Name-spoofing: a project `.claude/skills/<name>` could shadow a user skill if project came first; xpi's order (user first) prevents it.

### 4.5 What users of xpi would see

`/skill:cs-101` already works for the four linked skills. After this feature `swiftui-study`, `uvm-study`, `godot` and the plugin skills would
show up. The model sees up to ~51+15 skills in `<available_skills>` (cost: ~name+description+location each, every turn, in the system prompt;
Claude-side the listing is capped, 1,536 chars each). More skills in the system prompt means a longer, possibly cache-changing prompt at session
start; no per-turn churn unless `/reload` changes the set.

## 5. Facts I could not verify

- Behaviour of xpi's walker on a root `SKILL.md` that has sibling `.md` files with descriptions (4.3).
- Whether `resolvePath` expands `~` in settings `skills` entries as I assumed (`skills.ts:548-551`): not run.
- Claude's description budget for the listing when many skills are present (only the 1,536 cap was read; the page's budget section was past the
  100,000 characters I read).
- What `$schema`/settings validation does with an unknown-field skill; `argument-hint` is silent by the code I read (no diagnostic path).
- omp's `claude-plugins` provider body.
- Whether Claude's plugin `skills/` directory can be redirected by `.claude-plugin/plugin.json` (not looked at); the 4 cached plugins all use `skills/`.

## Open questions for the grill

Numbered; prerequisites first. Each: options, then a recommended answer.

1. **Scope: what is "the skills the user has for Claude Code"?**
   Options: (a) user personal `~/.claude/skills` only; (b) plus plugin skills from `~/.claude/plugins`; (c) plus project `.claude/skills`;
   (d) plus claude.ai synced. Recommended: (a) + (b) in this feature, (c) as a separate opt-in step with trust (Q7), never (d).
   Reason: that is what the owner has; (c) is the security-sensitive one.

2. **Mechanism: explicit settings path, a new default scan, or an extension?**
   Options: (a) document `"skills": ["~/.claude/skills"]` and do nothing else (works today, untested); (b) a new core setting
   `claudeSkills: false|"user"|"all"` that adds discovery dirs; (c) a builtin extension contributing `skillPaths` via `resources_discover`;
   (d) read by default like `~/.agents/skills`. Recommended: (b), default **off** at first (opt-in), because default-on changes the system prompt
   and shadows rules for everyone; revisit default after use. (a) is the stop-gap and should be documented now.

3. **Opt-in granularity.** Options: one switch for all; per-skill allowlist/denylist (`claudeSkills.exclude: ["docx"]`); per-source switches
   (user, plugins, project). Recommended: per-source switch plus an `exclude` list by skill name; everything under `synced/` always excluded.

4. **Name collisions and precedence.** xpi: first wins + a warning. Options: (a) native xpi skills always win, Claude ones load after
   (the user's `~/.pi/agent/skills/cs-101` and `~/.claude/skills/cs-101` are the same real path today and are already de-duplicated by real path,
   `skills.ts:538-546`, so the common case is silent); (b) Claude ones win; (c) prefix Claude skills (`claude:cs-101`). Recommended: (a), and show the
   collision diagnostic once at startup; a prefix is only for plugin skills (Q5).

5. **Plugin skills and names.** Claude namespaces them `/plugin:skill`; xpi skill names reject `:` (`skills.ts:99-101`, warn-only) and the model
   reads files by location anyway. Options: (a) load with the plain skill name and rely on collision rules; (b) name `plugin-skill` (hyphen);
   (c) `plugin:skill` accepted as a documented exception. Recommended: (b) when it collides, else (a): plain name, and on collision fall back to
   `<plugin>-<name>`, with the original in the description prefix; avoids touching the name validator.

6. **Plugin discovery.** Options: read `~/.claude/plugins/installed_plugins.json` + `enabledPlugins` in `~/.claude/settings.json`; glob
   `~/.claude/plugins/cache/*/*/*/skills`; only a user-listed set. Recommended: read `installed_plugins.json` (`installPath` is authoritative,
   gives the version actually installed, no stale versions from cache) and honour `enabledPlugins` (disabled plugin = not loaded); copy the rule
   shape from omp's `claude-plugins` provider after reading it.

7. **Project `.claude/skills` and security.**
   Options: (a) never read; (b) read only after project trust (add `.claude/skills` to `TRUST_REQUIRING_PROJECT_CONFIG_RESOURCES`,
   `trust-manager.ts:30`) and only when the source switch is on; (c) read always. Recommended: (a) for v1; (b) later. Both xpi and Claude
   Code treat repo skills as the most dangerous source; xpi's trust gate exists for exactly that.

8. **Frontmatter fields to honour.** Today only `name`, `description`, `disable-model-invocation`, `allowed-tools`. Options per field:
   `user-invocable: false` (hide from `/skill:` listing; cheap), `when_to_use` (append to description, cap), `argument-hint` (show in command listing),
   `arguments`/`$ARGUMENTS`/`$N`/`${CLAUDE_SKILL_DIR}`/`${CLAUDE_SESSION_ID}`/`${CLAUDE_PROJECT_DIR}`/`${CLAUDE_PLUGIN_ROOT}` substitution in the
   `/skill:` expansion, `` !`cmd` `` injection, `model`/`effort`/`context: fork`/`hooks`/`paths`. Recommended order: honour `user-invocable`, `when_to_use`,
   `argument-hint` and the `${CLAUDE_*}` path variables + `$ARGUMENTS`/`$N` now (all pure text, zero new risk); **do not** implement `!cmd` injection;
   warn once, with the skill name, for `context: fork`, `hooks`, `model`, `paths`, `shell`, `disallowed-tools`, `effort` (silently ignoring them
   hides a behaviour difference). The 51 skills here use none of them, so even "do nothing" is safe for this user.

9. **Substitution when the model self-loads a skill.** When the model `read`s `SKILL.md` itself, no substitution happens at all (no `$ARGUMENTS` anyway;
   but `${CLAUDE_SKILL_DIR}` stays literal). Options: (a) leave it, since the model resolves it from the location; (b) add a `Skill`-style tool that
   returns the expanded body; (c) rewrite `${CLAUDE_SKILL_DIR}` into the listing's location note ("`${CLAUDE_SKILL_DIR}` means this directory"). Recommended: (c),
   one extra sentence per skill that uses the variable, no tool.

10. **A `Skill` tool?** Plugin skills say "call the Skill tool with X" (23 lines in this user's plugins). Options: (a) none, the model reads the file;
    (b) a tiny `Skill` tool alias that returns the expanded body (honours disable-model-invocation); (c) map the phrase in the system prompt.
    Recommended: (c) first (one line in the prompt when Claude skills are on: "to use a skill, read its `SKILL.md` or run `/skill:<name>`"); (b) only if
    models ignore (c) in a real Haiku check. The roadmap lists no `Skill` tool and the rule is "not a new execution point".

11. **Tool-name mismatches in skill bodies** (`AskUserQuestion`, `TaskCreate`, `TodoWrite`, `Agent`...): out of scope to rewrite; options: a one-paragraph
    "Claude Code tool names mean ..." note appended to the system prompt using `claude-tool-names.ts` (Read/Write/Edit/Bash/Grep/Glob/WebSearch/WebFetch +
    `Agent`), and say plainly that question and todo tools are not available. Recommended: yes, appended only when Claude skills are on, generated from
    the map (so it cannot drift).

12. **Command name.** Claude's `/cs-101` vs xpi's `/skill:cs-101`. Options: keep `/skill:`; register bare aliases for Claude skills; accept both.
    Recommended: keep `/skill:` (aliases risk shadowing built-in and extension commands; `_throwIfExtensionCommand` ordering).

13. **Name/description validation for foreign skills.** Names with uppercase or `_` and descriptions > 1024 only warn today and the skill still loads.
    Options: keep warn-only; quiet the warnings for the Claude sources; truncate. Recommended: keep loading, but one aggregated diagnostic line per
    source instead of one per skill, so 50 foreign skills do not flood startup.

14. **Live reload and ordering.** Claude reloads on change; xpi needs `/reload`. Recommended: no watcher; make `/reload` re-read Claude dirs; document it.

15. **Interplay with the existing manual links.** `~/.pi/agent/skills/{cs-101,ink-study,tau-study,ts-study}` are symlinks to the same repos as
    `~/.claude/skills/*`: real-path dedupe (`skills.ts:538-546`) makes them silent. Should docs recommend removing the manual links once the switch is on?
    Recommended: yes in the docs, keep them working, and mention `hc` (real dir under `~/.pi/agent/skills`, not in Claude) is unaffected.

16. **Docs and porting guide.** Per the repo rules (`feedback-docs-always-current`, porting-guide menu): same-PR updates to `docs/skills.md` (new
    "Skills from Claude Code" section), `docs/settings.md` (new setting), `docs/security.md` (trust rule if project dirs), `docs/porting.md` menu entry
    with Linux as reference platform. Recommended: yes, and list the fields table (honoured/warned/ignored) in `docs/skills.md`.

17. **Verification.** A real Haiku check that the model (a) sees a Claude-only skill in `<available_skills>`, (b) loads it by `read`, (c) a skill with
    `${CLAUDE_SKILL_DIR}` and `$ARGUMENTS` expands correctly via `/skill:`, (d) a project `.claude/skills` in an untrusted repo is not loaded. Plus unit
    tests with fixtures for `synced/`, a symlinked root-`SKILL.md` repo, plugin dirs from a fake `installed_plugins.json`, and collisions.
