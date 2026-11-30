# Spec 02: templates, scripts that are saved, shared and called

Status: approved by the owner on 2026-11-29 (decisions 1 to 28 in `decisions.md`). Built on `decisions.md` (decisions 8 to 13, 19, 21 to 25
and the template defaults). Depends on spec 01 (the frozen description, the announcement message, `listNamespaces`; the
line format has a slot for template counts) and on PR 0 (PR #174) with its baselines (`00-metrics.md`). Code read at
`origin/main` `b3ecb1b18a71c86817c275c30aba775603ac1df4` (version 1.20.1), re-checked at `97e806efc` for the files named
here. `CA` is `packages/xpi-coding-agent`.

## Problem

A strong model writes a good script once: the right calls, the right filtering, the right error handling. The next
session starts from nothing, and a small model, which would profit most, writes its own worse version. Skills carry
instructions as prose; a skill that needs a tool tells the model to use it, and the model has to find the tool and
write the call. Nothing carries a working script from the model or person that wrote it to the one that needs it.

## Goal

A template is a JavaScript function that a script calls directly (`await templates.mcp__tickets.triage({...})`) and
whose source the model can read and adapt. Templates are files in four kinds of places, one format. The user saves one
with a command from the last good script. A script function loads a skill with its templates and the tools it
declares. Templates are run by the same pipeline as any script, with no extra rights.

Not in this spec (decisions 11, 12, "left for the memory step"): MCP prompts offered by a server; the model creating
or editing templates; templates that `builtin:memory` ships; a registry or download of templates; versioning or
signing of templates; templates calling other languages. Also not in this spec (review 1, taken out to keep the first
version small): a `/codemode-template remove` subcommand (the user deletes the file), ranking of templates in
`searchTools` (they are found through the namespace lines and `describeNamespace`), and templates calling templates (a
template calls tools; it does not get the `templates` table).

## Design

### 1. File format (decision 9)

One template is one `.js` file:

```js
/**
 * Triage the open issues of a project: group them by label and list the oldest of each group.
 *
 * @param {string} params.project - Project key, for example "ENG".
 * @param {number} [params.limit=5] - Oldest issues to show per label.
 * @param {string} [params.since] - ISO date; only issues created after it.
 * @returns {Promise<string>} One block of text per label.
 */
export default async function triage(params) {
  const { project, limit = 5, since } = params;
  const issues = await tools.mcp__tickets__search({ project, status: "open", ...(since ? { since } : {}) });
  const byLabel = {};
  for (const issue of issues.items) (byLabel[issue.label ?? "none"] ??= []).push(issue);
  return Object.entries(byLabel)
    .map(([label, list]) => `${label}:\n` + list.slice(0, limit).map((i) => `  ${i.id} ${i.title}`).join("\n"))
    .join("\n");
}
```

#### 1.1 Parsing

- The header is the first `/** ... */` block of the file (leading whitespace and a `#!` line allowed). No header: the
  file is skipped with a diagnostic (`<path>: no JSDoc header`). The header is what the namespace line, the lookup and
  the search show, so it is required.
- Fields taken from the header:
  - **description**: the text before the first `@` tag, whitespace collapsed. Required (empty: skipped with a
    diagnostic). Its first sentence (up to the first `. `, at most 100 characters) is the **summary**.
  - **`@param {type} name - text`**: `name` is `params` or `params.<field>` (nested `params.a.b` allowed, shown as
    given); `[name]` or `[name=default]` marks optional. The type is free text between braces. A parameter outside
    this form (`@param {string} x`) is kept as written. No `@param` at all: allowed, the signature shows `(params?)`
    and the diagnostic is only a warning.
  - **`@returns {type} text`** (or `@return`): free text. Absent: the signature shows no return type.
  - Other tags (`@example`, `@deprecated`, ...) are kept verbatim in the lookup text and otherwise ignored.
- The body: exactly one `export default`, at the start of a statement, followed by an `async function` (named or not),
  an `async` arrow function, or a plain function. Other top-level helpers (`function`, `const`) are allowed. `import`,
  any other `export`, and top-level `await` are not (diagnostic `<path>: only one export default; no import`). The
  function takes one argument, `params`. The word `templates` in the body is refused too (3.2).
- The syntax is checked at load with the host's JavaScript parser, parse only (never run): the file text with the
  `export default` replaced as in section 3.2 is given to `new AsyncFunction(...)` and thrown away. A syntax error is
  a diagnostic and the template is skipped.

#### 1.2 Names

- File name without `.js` is the template name. Characters not valid in an identifier become `_`
  (`toCodemodeIdentifier`): `triage-open.js` is `triage_open`. The original spelling stays callable as
  `templates["triage-open"]`, as tools do.
- A subdirectory name is a namespace name: `mcp__tickets/triage.js` is `templates.mcp__tickets.triage`. One level only;
  a deeper directory is a diagnostic. Files directly in the templates directory have no namespace:
  `templates.triage`.
- A name that equals a namespace directory name (`templates.git` the template and `git/` the directory) is a
  diagnostic; the directory wins.
- The signature shown to models is built from the header: `triage({ project: string, limit?: number, since?: string }):
  string`, from `@param` types and the optional markers, with `Promise<` and `>` removed from the return text.

### 2. Sources (decisions 10, 11 and the same-name default)

| Source | Where | Loaded when |
|---|---|---|
| user | `~/.pi/agent/codemode-templates/` (`getAgentDir()`) | always |
| project | `.pi/codemode-templates/` of the working directory | only for a trusted project (`ctx.isProjectTrusted()`) |
| skill | `<skill directory>/codemode-templates/` (next to `SKILL.md`) | at the scan, for every skill the session has (any skill source), see below |
| extension | a directory an extension registers with `pi.registerCodemodeTemplates(dir)` (section 7) | when the extension is loaded |

All four have the same layout and the same file format. Details:

- **Trust.** The project directory is never read for an untrusted project. `codemode-templates` is added to
  `TRUST_REQUIRING_PROJECT_CONFIG_RESOURCES` in `core/trust-manager.ts`, so a project that has only that directory
  still triggers the trust question. A subagent child inherits the parent's decision (`--approve`/`--no-approve`).
- **When skill templates load.** The scan at `session_start` walks every skill the session has (`Skill[]` of the resource
  loader, without those with `disable-model-invocation`: `loadSkill` refuses them) and reads its `codemode-templates/`.
  `session_start` comes before the description is committed (spec 01, 2.3), so the counts in the lines include them. Project
  skills are trust-gated already (an untrusted project's skills are not in the list: `package-manager.ts` resolves project
  skill directories only when `isProjectTrusted()`), so no template of an untrusted project is ever read or run; review 1
  found no path where it is.
- **Namespace of a skill's own files.** Files directly in a skill's `codemode-templates/` belong to the namespace
  `skill__<identifier of the skill name>` (`skill__code_review` for `code-review`). A subdirectory of it attaches to
  the namespace of that name, as in the other sources, so a skill can ship `codemode-templates/mcp__tickets/triage.js`.
- **Attaching to an MCP server (decision 10).** A directory named `mcp__<server>` attaches to the namespace of that
  name (`isNamespaceName`: the name, an alias, or the same identifier; so `tickets/` attaches to `mcp__tickets`).
  Nothing is configured. If no registered tool belongs to a namespace named like a directory and the name starts with
  `mcp__` and the server is not pending either, the templates are hidden (a template for a tool that does not exist
  would only fail). Visibility is decided when the templates are used, not at the scan: the MCP extension loads after
  codemode, so at `session_start` no server has registered anything. A pending server counts its templates on its
  line, `(connecting, 3 templates)`. One warning names the templates of a server that is not configured at all, after
  the first request starts. Any other directory name is a template group
  of its own that gets a catalog line (`- git: ... (0 tools, 3 templates)`).
- **Templates in no group (decision 23).** Files directly in the user or the project template directory are called
  `templates.<name>(...)`. They are counted in one line of the frozen description, as the namespace `my_templates`:
  `- my_templates: Your own templates, not tied to a tool or skill (N templates)` (user and project together, after the
  shadowing rules). `my_templates` is a lookup name only, not a call path; a directory named `my_templates` is a diagnostic
  and is skipped. The line has a description, so it is in the first group of spec 01's order (4.3), by name with the others.
- **Same `(namespace, name)` in several sources (default):** project, then user, then skills and extensions (a skill
  before an extension in load order). The first wins; each loser produces one diagnostic at load (`mcp__tickets.triage
  from <path> is shadowed by <path>`), shown with `ctx.ui.notify` with a UI and on stderr without one, and listed by
  `/codemode-template list`.
- **When it is read.** Directories are scanned at `session_start` (every reason) and on `/reload`, and after
  `/codemode-template save`. Edits on disk during a session apply at the next `/reload` or session start. The result is a
  snapshot (path, mtime, parsed header, source text) shared by every script of the session.
- Limits: a template file larger than 64 KiB, or more than 500 templates in one session, is skipped with a diagnostic. A
  script gets at most 256 KiB of template source compiled (3.2).

### 3. Running a template (decision 8, the default that templates have no extra rights)

#### 3.1 Why not an add-on prelude

`codemodeAddons` can add a prelude, but it must be one line (`addons.ts` throws on `\n`; the prelude goes on the
script's first line to keep its line numbers), and a prelude holding every template's source would be re-parsed in every
script. Evaluating the source inside the VM at call time needs `Function` or `eval` there, which the lockdown in
`prelude-source.ts` freezes the built-ins around and which is a second way to run text in the sandbox. Instead the host
compiles the templates it needs, through the same call the host uses for the script itself.

#### 3.2 Mechanism

`xpi-codemode` gets a small feature: `CodemodeSandbox.execute(code, { store, templates })`, where

```ts
interface CodemodeTemplate {
  /** ["mcp__tickets", "triage"] or ["triage"]. Also callable by the raw names in `aliases`. */
  path: readonly [string, string] | readonly [string];
  /** The file with the `export default` already turned into an assignment (below). */
  source: string;
}
```

- **Transform** (in the host, `extensions/codemode/templates.ts`, not in `xpi-codemode`): the one `export default` at a
  statement start becomes `__template =`; the result is wrapped
  `((tools, console) => { let __template; <source>\n return __template; })`. `export default async function
  triage(params) {...}` becomes `__template = async function triage(params) {...}`; an arrow function the same. Helper
  functions and constants of the file live in that closure, private to the template. The wrapper does not take the
  `templates` table: the parse step (1.1) refuses a body that contains the word `templates` (diagnostic `<path>: templates
  cannot call templates`), so a template calls tools only.
- **VM side** (`prelude-source.ts`, the template table is passed in like `toolsJson`; review 1 checked that the same QuickJS
  instance, its memory limit and its interrupt budget cover template code, so the mechanism is feasible): the VM evaluates each wrapper once
  (`vm.evalCode`, as `vm.ts` does for the script) and builds a frozen `templates` global: a plain object for top-level
  templates and one frozen object per namespace, with the same guard as `tools` (an unknown member throws `templates.X
  does not exist. Did you mean ...` with the same near-match text as `tools`). Each member is
  `async (params) => template(params)` so a rejection surfaces as a normal script error, and `templates.<ns>` etc.
  are not enumerable by accident (`Object.keys` lists them: that is fine).
- **Which templates are compiled for a script.** The host does not inject every template into every script. It scans the
  script's words the way `getScriptReach` does (`code.match(/\w+/g)`). A script without the word `templates` gets no table
  and costs nothing. Otherwise a template is compiled when the script contains its name word (the identifier or the raw
  spelling) and, for a namespaced one, the namespace word too. A script that indexes `templates` dynamically
  (`templates[`) gets templates in the order of the namespace names until the byte cap is reached.
  - **Cap.** The source compiled for one script is at most 256 KiB in total (4 times the file limit). A template that does
    not fit is not compiled; calling it throws `templates.X is not loaded: this script's templates reach the 256 KiB limit;
    name the templates you use`. The prelude's table always has all template names, so the "does not exist ... Did you mean"
    hint (and the unknown-name message) uses every name, loaded or not.
  - **Reach (review 1).** The words of the selected templates' bodies are added to what `reachesTools` returns for the
    script (`getScriptReach` takes the template snapshot), so an MCP server that only a template calls is awaited before the
    script runs. `templateSource`, `loadSkill` and `listNamespaces` are added to `DISCOVERY_GLOBALS` (`tool.ts:462`): a
    script that uses only them waits for every server, because what they return may name any tool.
- **Backends.** The change is in the sandbox base and so reaches every backend: `inline`, `worker`, `remote` (a Durable
  Object over Workers RPC), `cloudflare` and `portable`. `VmStartData` in `runtime/protocol.ts` gains `templates` (path and
  source); `remote.ts` sends it in `request.data`, the one RPC per execution. The code has no payload limit of its own; the
  Workers RPC limit was not verified, and the 256 KiB cap keeps the message small. The deterministic mode
  (`CodemodeSandboxBase.start()`, `fingerprint`) includes the template sources in the fingerprint, since the same script
  with different templates is a different program, and a replay with another set must be refused.
- **The pipeline.** The wrapper receives the script's own `tools` proxy, so `tools.x(...)` inside a template is the
  same call as in the script: a nested call row, `tool_call`/`tool_result` hooks, validation, permissions, `protect`.
  Nothing in a template can reach more than a script can. `models`, `store`, `load`, `text` etc. are globals and are
  visible to a template as to any code in the script.
- **Output of the call row.** Template calls are not tool calls and do not get nested rows. `CodemodeToolDetails` gains
  `templates?: string[]`, the dotted names of the templates compiled for the run, so the TUI renderer can show them
  and the eval harness can count them (an approximation: "referenced", not "called").
- **Failure.** A template that throws rejects its call with the error; the stack's top frame is prefixed with the
  template's dotted name (the wrapper is evaluated with `codemode-template:<ns>.<name>` as its file name so QuickJS
  stack frames show it).
- `store()`/`load()`, the output limits, `timeout_ms` and `run_in_background` apply to the script as a whole, template
  calls included.

#### 3.3 The model's script

```js
// without a template: find the tool, read its schema, write the grouping, handle label-less issues
// with a template, after seeing it in the namespace lookup:
return await templates.mcp__tickets.triage({ project: "ENG", limit: 3 });
```

```js
// a skill's template, a top-level user template, and plain tools in one script
const [triage, files] = await Promise.all([
  templates.mcp__tickets.triage({ project: "ENG" }),
  templates.changed_files({ base: "origin/main" }),   // ~/.pi/agent/codemode-templates/changed_files.js
]);
text(triage);
text(files);
```

### 4. The three layers of visibility (decision 8: "whose source the model can read")

1. **One line.** The catalog line of a namespace (spec 01, section 4.2) ends `(14 tools, 2 templates)`; a template-only
   namespace prints `(0 tools, 2 templates)`; a namespace with no templates prints as before. Counts are computed at
   freeze time and not updated (spec 01); the announcement message says `+1 template` when a template appears
   later (text: `- mcp__tickets: 1 new template (triage_open)`).
2. **`describeNamespace`.** After the instructions and the tool declarations (spec 01, 5.1), a `Templates (call as
   templates.<namespace>.<name>(params)):` block, one entry each:

   ```
   Templates (call as templates.mcp__tickets.<name>(params)):
   - triage({ project: string, limit?: number, since?: string }): string
     Triage the open issues of a project: group them by label and list the oldest of each group.
     params.project: Project key, for example "ENG".   params.limit (default 5): Oldest issues to show per label.
     Source: await templateSource("mcp__tickets.triage")
   ```

   `{ json: true }` adds `templates: { name, summary, signature, params, source: "user" | "project" | "skill:<name>" |
   "extension:<name>", path }[]`. Templates in no group are listed by `listNamespaces()` and the frozen description as the line of `my_templates` (decision
   23, section 2) and by `describeNamespace("my_templates")`, whose block reads `Templates (call as templates.<name>(params)):`.
3. **Source.** `await templateSource("mcp__tickets.triage")` (a new host global, string; also `templateSource("triage")`
   for top-level ones) returns the file as written, header included, so the model can copy and adapt it in a script of
   its own (adapting means writing a new script, not editing the file). Unknown name: the near-match text of section 3.2.

### 5. Saving a template (decision 12)

#### 5.1 Command

`/codemode-template save [name] [--project] [--namespace <ns>]` and `/codemode-template list`. (Not `/template`: pi already
has prompt templates. Removing a template is not a command in this version: the user deletes the file, and `/reload`
rescans.) Only the user can run it; the model has no tool for it. `save` needs a UI (`ctx.hasUI`); without one it says
`codemode-template save needs the interactive UI`.

#### 5.2 Which script

The script is taken from the current branch: assistant `codemode` tool calls whose result succeeded (no `isError`), newest
first. With `name` given and no other choice the newest is used; otherwise `ctx.ui.select` (single choice) shows the last 10 as
`<description or first line> (<n> calls, <time>)`. A script that used `run_in_background` or was interrupted is shown but
marked. The `// @options:` line (`max_output_tokens`, `timeout_ms`) is dropped: a template runs inside the caller's limits.

#### 5.3 Making it a template

No model is involved. The command proposes, the user decides. Review 1: `ctx.ui.select` is single choice, so the draft 1 step
that offered leading constants as parameters (a multi-choice) is dropped; the user does that in the editor.

1. **The body is the script, unchanged.** Statements are not rewritten. The script becomes the body of
   `export default async function <name>(params) { ... }`; a `return` at the top level of the script is a `return` of the
   function (it already is one in an async function body); `text(...)` calls stay (they are globals, so a template can still
   print; the header says so in `@returns` when it finds none).
2. **A draft in the editor.** `ctx.ui.editor` opens the assembled file with the JSDoc skeleton filled as far as known and
   `TODO` where the user must write: description (one line asked first through `ctx.ui.input`, prefilled from the script's
   `description` input), one `@param {unknown} params.TODO - TODO` line, and `@returns {unknown} TODO`. The user turns
   constants into parameters by editing the body (`const { limit = 5 } = params;`). Saving an edited file that still contains
   the word `TODO` in the description is refused with the parse diagnostic; in other tags it is allowed.
3. **Where.** Default `~/.pi/agent/codemode-templates/[<namespace>/]<name>.js`; `--project` writes
   `.pi/codemode-templates/` (created, never overwriting without `ctx.ui.confirm`). The suggested namespace: the one
   namespace whose tools the script calls, if exactly one (words of the script match `reachesTools`); the user may change it
   or clear it. `name` defaults to `kebab-case(description)`, checked against `[A-Za-z0-9_-]+`.
4. The written file is parsed with section 1.1; a failure shows the diagnostic and keeps the editor text (a second edit
   round); a pass registers it at once (rescan) and sends the announcement of section 4.1 layer 1.

#### 5.4 The model cannot write templates (decision 19)

The template directories are in the default `protect` `readOnly` list: `SETTINGS_DEFAULTS.protect.readOnly` gains
`codemode-templates/`, so `write`, `edit` and (spec 03) bash cannot change a template, while `read` is allowed. The save
command writes with the file system directly, not through a tool call, so `protect` does not see it; the user editing a file
by hand is not affected either.

Checked in `extensions/protect/match.ts` (the question "does the matching reach `~/.pi/agent/codemode-templates/`, outside
the project"): `protectLevel` resolves `~` and relative paths (`resolveToCwd`), then `relativeForMatch` gives the path
relative to the project when it is inside and, when it is outside, the absolute path without its leading `/`
(`Users/x/.pi/agent/codemode-templates/triage.js`). The entry is a gitignore pattern with a trailing `/` and no other
slash, so it is unanchored and matches a directory of that name at any depth, including that absolute form. So one entry
covers the user directory, a project `.pi/codemode-templates/`, a skill's `codemode-templates/` and a different agent
directory (`XPI_CODING_AGENT_DIR`); the symlink-resolved path is tested as well. A pattern with an inner slash
(`.pi/agent/codemode-templates/`) would be anchored to the project and miss the absolute path, so it is not used. Side
effects: a project directory of the same name for another purpose is protected too, and a skill author editing their own
skill's `codemode-templates/` with xpi's tools must use `/protect off` or `!codemode-templates/` in the project list. A
test covers each path form.

### 6. Loading a skill from a script (decision 13)

#### 6.1 The function

`await loadSkill(name)` (host global, registered next to the discovery globals). Like the other lookups it returns text,
and `{ json: true }` returns an object.

```
Skill code-review (~/.pi/agent/skills/code-review)
Resolve relative paths against that directory.

<the body of SKILL.md, without its frontmatter>

Templates (call as templates.skill__code_review.<name>(params)):
- check_diff({ base: string }): string
  Run the project's checks on a diff and list the failing files.
  Source: await templateSource("skill__code_review.check_diff")

Tools this skill uses:
### `mcp__tickets__search` ...
<renderToolSample for each, as describeNamespace>
Not available in this session: mcp__metrics, Task (no equivalent).
```

`{ json: true }`: `{ name, baseDir, body, templates: [...], tools: [{ name, declaration }], missing: string[] }`. `missing` holds the entries of `allowed-tools` that map to nothing (6.2).

- `name` is the skill's name as in the skills prompt. Unknown: `No skill "x". Skills: a, b, c.` (names that the model may
  load). A skill with `disable-model-invocation: true` is not loadable from a script (it is not in the prompt; `/skill:name`
  remains the way), message `Skill "x" is for the user to invoke (/skill:x).`.
- The body is read from `Skill.filePath` at call time, so edits show without a reload; frontmatter stripped by the
  existing `parseFrontmatter`.
- **Templates**: the skill's own namespace (`skill__<name>`) and, for each tool entry that is a namespace, that namespace's
  templates (so a skill that declares `mcp__tickets` also lists the templates the user keeps for it).
- **Tools**: from the skill's `allowed-tools` field (6.2). `describeNamespace`-style declarations for each, capped at 20 tools per
  skill with `... and N more: await describeNamespace("<ns>")`.
- Reading `SKILL.md` directly with `read` is unchanged and returns the file only, without templates and tool signatures.

#### 6.2 Declaring tools: `allowed-tools` (decision 22)

The skill's tool list reuses the existing `allowed-tools` frontmatter field. It is already in `docs/skills.md` as "Experimental
pre-approved tool list" of the Agent Skills spec, and pi does not read it today (`SkillFrontmatter` has an index
signature only). Its spelling is Claude Code's:

```yaml
---
name: ticket-triage
description: Triage open tickets and report. Use when asked for a ticket summary.
allowed-tools: Read Bash(git:*) mcp__tickets__*
---
```

- **Parsing.** `SkillFrontmatter` gains `"allowed-tools"?: string | string[]`; `Skill` gains `allowedTools: string[]`. A string is
  split on whitespace and commas that are outside parentheses (`Bash(git commit:*)` stays one entry); a YAML list is taken as
  it is. Entries are trimmed and deduplicated; one that is not a string is skipped with a diagnostic. Skills without the field
  behave as today.
- **Mapping to xpi's tool names.** The subagent extension already maps Claude's names to pi's: `BUILTIN_TOOL_MAP` and
  `mapTool` in `extensions/subagent/resolve.ts` (`Read` to `read`, `Write`, `Edit`, `Bash` to `bash`, `Grep` to `grep`, `Glob` to
  `find`, `LS` to `ls`, `WebSearch` to `web_search`, `WebFetch` to `web_fetch`; a name starting `mcp__` and a name that is already a
  lower-case pi name pass through), merged with the user's `subagent.toolMap` setting. This PR moves them, unchanged, into a shared
  module (`core/claude-tool-names.ts`, `mapClaudeToolName(name, extraMap)`) and `resolve.ts` imports from it, so the two uses
  cannot drift. The skills code reads `subagent.toolMap` from the settings like the subagent extension.
- **Qualifiers.** A trailing parenthesised part (`Bash(git:*)`, `Bash(git commit *)`) is removed, as `resolve.ts` does for
  `disallowedTools` (`replace(/\(.*\)$/, "")`): pi has no per-command rules, so the whole tool's signature is shown. The docs say
  that the qualifier is ignored.
- **Other entries.** After the mapping, an entry may also be a namespace name (all its listed tools: `mcp__tickets`), or contain
  `*` (`createToolNameMatcher`, as `--tools` does: `mcp__tickets__*`).
- **Names that map to nothing** (`Task`, `NotebookEdit`, `TodoWrite`, a pi tool that is not registered in this session, a server
  that is not connected) are listed in `missing` and in the text as `Not available in this session: ...`. They are not an error
  and are not dropped silently.
- **It is not a permission.** In xpi the field only decides which signatures `loadSkill` brings with the skill. It grants nothing,
  unlocks nothing and restricts nothing: the tools a script may call, `protect`, the permission hooks and `--tools` are the same
  with or without it, and `/skill:name` and reading `SKILL.md` are unaffected. `docs/skills.md` says so (it now says "pi does not
  apply it"), because Claude Code treats the field as a pre-approval.

#### 6.3 The skills prompt

`formatSkillsForPrompt` (`core/skills.ts`) gets a fourth hint, `"codemode"`: `Load a skill with \`await loadSkill(name)\` in a
codemode script: it returns the skill, its templates and the signatures of the tools it uses. Resolve relative paths
against the skill's directory.` `system-prompt.ts` picks it when `codemode` is among `selectedTools` and neither `read` nor
`bash` is declared (the case in `only`); spec 01 had changed the `indirect` text as an interim.

### 7. Extension API (decision 11, and "a directory an extension points to")

```ts
pi.registerCodemodeTemplates(dir: string): () => void
```

- Registers a directory (absolute, or relative to the extension's own directory) in the same layout; returns a disposer. Call
  it at load; calling it later rescans. The directories are kept by the runtime (like `registerMcpServer`) and read in the
  scan of section 2.
- `codemodeAddons` stays internal. Templates do not need a prelude; only the built-in extensions import it today, and
  exposing it to third parties would hand them a way to run text in every script. Nothing else is added to the public API:
  `templates` itself is a script global.
- Diagnostics from an extension's directory are attributed to the extension (`extension:<name>`).
- `docs/extensions.md` documents the call; the subagent child loads the same extension, so a registered directory is
  scanned in the child too.

### 8. Subagents (the default that subagents can use templates)

- A child is a codemode session (`only`): it loads the same built-in codemode extension, scans the same user directory, the
  project directory if the parent trusted the project (`--approve`), the skills it loads, and the directories that
  extensions loaded in the child register. Its own frozen description (spec 01) includes the counts.
- Template scanning happens in the child at its own `session_start` (before its description is committed); the parent's snapshot is not passed.
- `/codemode-template` exists only in the interactive session; a child (rpc mode, no UI) has no command.
- A worktree child's project directory is the worktree's `.pi/codemode-templates/`: committed templates are there, untracked
  ones are not. The docs say so.
- The `Agent` call itself is a tool; a template that starts agents goes through the same add-on helpers (`agent()`,
  `parallel()`) as any script, because those are globals/prelude of the script.

### 9. When a change takes effect (and the freeze)

- New or changed template files: at the next scan (`/reload`, `save`, session start). Lookups (`describeNamespace`,
  `templateSource`, `loadSkill`) and calls use the snapshot, so they see new files at once after the scan.
- The frozen description does not change (spec 01): counts in lines may be stale. A new template in an existing namespace
  or a new template-only namespace is announced by the message of spec 01, section 3, with `1 new template` lines. A
  changed template (same name, new content) is not announced; its signature in a lookup is live.
- `session_start` of a session that already has its description (spec 01, 2.4): the scan runs, the description is reused; a
  template removed since the freeze is announced as removed.

## Tests

Unit (vitest, singly; no test runs `npm test`, vitest or `node --test`):

- Parser: full header, no header (skipped), no description (skipped), optional and default markers, nested `params.a.b`,
  `@return` spelling, extra tags kept; names (`triage-open` → `triage_open`, both callable; deep directory refused; template
  and directory clash); one `export default` forms (named async function, anonymous, arrow, plain function), none or two
  (diagnostic), `import` and other `export` (diagnostic), syntax error (diagnostic, not executed).
- Sources: user, project (trusted only; untrusted never read; trust prompt triggers for a project with only the directory),
  skill (own namespace `skill__x`, a subdirectory attaching to an MCP namespace), extension (`registerCodemodeTemplates`, the
  disposer); `mcp__x/` for an unconfigured server hidden with one diagnostic; priority project > user > skill > extension and
  one diagnostic per loser; size and count limits; rescan on `/reload`.
- Running: a template calls `tools.*` and the call has a nested row, a `tool_call` hook sees it with the same
  `parentToolCallId` as a script's call, a blocking hook (protect) rejects it, validation errors carry the signature (spec 01);
  a template throwing shows its dotted name in the stack; a template naming `templates` is refused at parse; only referenced templates are
  compiled (count the compilations); a script without `templates` compiles none; `templates[x]` dynamic compiles up to the 256 KiB cap and a template past it throws `is not loaded` while the "does not exist" hint still lists every name; `reachesTools` includes the words of the selected templates' bodies (a server that only a template calls is awaited); a script that only calls `templateSource` or `loadSkill` waits for all servers; every backend (`inline`, `worker`, `remote`, `cloudflare`, `portable`) runs the same script with the same output, and the deterministic-mode fingerprint changes when a template's source does;
  unknown member message; `details.templates`; `store()` inside a template; output limits count template output; the guard
  on `templates` after `Object.freeze`.
- Lookups: `describeNamespace` shows the Templates block, `{ json: true }` fields, `templateSource` returns the file,
  `listNamespaces` line for template-only namespaces and for `my_templates` (a directory of that name is refused); counts on the catalog line (spec 01
  format); the announcement for a template that appears later.
- Save: the script becomes the function body unchanged; a script with `// @options` loses it; draft with TODO refused;
  refusing to overwrite without confirmation; user and `--project` destinations; no-UI refusal; namespace suggestion; the
  written file round-trips through the parser; no `remove` subcommand.
- Skills: `allowed-tools` parsing (space string, comma string, list, `Bash(git commit:*)` kept whole, bad entries); mapping
  (`Read`, `Glob`, `WebFetch`, `mcp__x__*`, a pi name, a namespace name, `subagent.toolMap` override, `Task` to `missing`); the subagent
  tests still pass on the moved map; `allowed-tools` grants and restricts nothing (a script still calls a tool the field does not
  list); skills in an untrusted project give no templates; `loadSkill` text and `{ json: true }`; missing tools; a
  disabled-invocation skill refused; unknown skill lists names; `formatSkillsForPrompt` hint `codemode`.
- Subagent: a child scans the same user directory, trusted vs untrusted project, an extension's directory.
- Protect: the default `readOnly` list has `codemode-templates/`; `write` and `edit` are blocked for `~/.pi/agent/codemode-templates/x.js`
  (an absolute path outside the project), `.pi/codemode-templates/x.js`, a skill's directory and a path through a symlink, `read`
  is allowed; the `/codemode-template save` path (direct file system) is not blocked; `/protect off` lifts it.

Real model (by hand, built bundle, isolated agent directory):

1. A strong model (Opus) solves a task with a stub MCP server by script; `/codemode-template save`; Haiku, in a new session,
   does the same task: it should see the template count on the line, call `describeNamespace`, and call
   `templates.<ns>.<name>(...)` once. Compare requests and tool errors with the same task without the template.
2. A skill with `allowed-tools` and a template: Haiku calls `loadSkill` and then the template.
3. A template whose tool call is refused by a permission/protect hook: the script's error reads as a normal blocked call.
4. A subagent run (`Agent`) with a template in the user directory.
5. The model asked to write a file into the template directory: blocked with the protect reason.

## Measurement

Precondition: PR #174 (PR 0) is merged, the baselines are run, and spec 01's numbers exist (`00-metrics.md`). From it:
`eval:delegation` (requests, lookupOnlyTurns, lookupMixedTurns, toolErrors, cacheHitRate), `--suite tools`, `--compare`. A new
case pair in the tools suite, added in this PR: the same task with and without a template present, for Haiku 5.5, Haiku 4.5
and one larger model (the first two for the cache questions, as in `00-metrics.md`). The lookup pattern in `metrics.ts` gains
`loadSkill`, `templateSource` and `listNamespaces`.

| Metric | Reads as |
|---|---|
| `requests` | the headline: with a template for the task, a small model should need fewer requests than without it |
| `toolErrors` | wrong arguments are now inside a template that already works; should fall |
| `lookupOnlyTurns` / `lookupMixedTurns` | a lookup plus a template call is two turns; the template must not cost more lookup turns than writing the script |
| `cacheHitRate` | must not fall: a template appearing mid-session is an appended message, never a description change |
| `details.templates` count | whether the model uses the templates that exist (referenced / tasks where one applies) |

It helps when `requests` and `toolErrors` fall on the template cases and nothing else regresses; it adds noise if templates
sit unused (low use with a non-zero token cost for the lines and lookups). The PR description carries the `--compare` table
against the spec 01 numbers.

## Docs

- `docs/codemode.md`: a "Templates" section (format, sources, naming, how scripts call them, `templateSource`, the lookup
  layers, no extra rights), `describeNamespace` text, `loadSkill`, `details.templates`.
- New `docs/codemode-templates.md`: the format with the example of section 1, sources and priority, the save command,
  trust, subagents, what is not supported. Added to `docs/docs.json`.
- `docs/skills.md`: `allowed-tools` (now read by pi, only for `loadSkill`; grants and restricts nothing; the Claude spelling and
  how names map), `codemode-templates/` next to `SKILL.md`, `loadSkill`. `docs/subagent.md` and `docs/subagent-porting.md`: the
  tool-name map moved to a shared module.
- `docs/extensions.md`: `pi.registerCodemodeTemplates`. `docs/slash-commands.md`: `/codemode-template`.
- `docs/settings.md` and `docs/configuration.md`: the two directories and the trust rule (`codemode-templates` in the
  project config list); `docs/protect.md`: the new default `readOnly` entry and why it is unanchored.
- `docs/subagent.md`: templates in children (what a worktree child sees). `docs/session-format.md`: the announcement
  message with templates.
- `docs/porting.md`: the codemode entry (new files: `extensions/codemode/templates.ts`, the `templates` option of the
  `xpi-codemode` sandbox and prelude, `core/skills.ts` change, `core/claude-tool-names.ts`, `registerCodemodeTemplates`, trust-manager change, the `protect` default; the
  Pick table's "Host must have"; a templates option in the dependency graph).
- `docs/xin-pi.md`, root `README.md`, `packages/xpi-coding-agent/README.md` feature lists,
  `schemas/settings.schema.json` if any setting is added. No changelog: xin-pi keeps none (`AGENTS.md`).

## Open points

1. **`details.templates` is "referenced", not "called".** An exact count needs a bridge call from the wrapper; cheap to add
   if the metrics want it.
2. **The 256 KiB per-script cap and the 64 KiB file cap are guesses**, as is the Workers RPC payload limit, which was not
   verified (the code has none). Measure with the largest real template set before the PR.
3. **`subagent.toolMap` is read for skills too** (6.2) so that one map serves both. If the owner wants skills to use only the
   built-in map, drop the extra map argument.

## Changes since draft 1

Review 1 and the owner's answers (Grill 2) applied in full.

- Status, precondition (PR #174), two Haiku models in the measurement.
- Sources: when skill templates load (scan at `session_start`, before the description is committed); trust checked: project
  skills are not loaded for an untrusted project, so no template of one is read; ungrouped templates get the `my_templates` line
  (decision 23).
- 3.2: `reachesTools` includes the words of the selected templates' bodies; a total cap of 256 KiB per script with an
  "is not loaded" error and all names in the hint; `DISCOVERY_GLOBALS` gets `templateSource` and `loadSkill`; all five backends,
  `protocol.ts` and the deterministic fingerprint are named; templates calling templates removed (refused at parse).
  The feasibility of the VM mechanism is taken from the review (same QuickJS instance, limits and interrupts apply); the draft's
  spike (open point 1) and ticket T0 are gone.
- 4: `searchTools` ranking removed. 5: save command has the editor only (no constants step), no `remove`; 5.4 is new: the
  default `readOnly` entry and the matcher check.
- 6.2: `allowed-tools` instead of `uses-tools`, with parsing, the mapping through a shared module moved out of the subagent
  extension, qualifiers dropped, unmapped names in `missing`, and the statement that it grants and restricts nothing.
- Tests, docs, tickets updated; no changelog. Open points: kept three; the old ones (VM spike, protect default, field name,
  string default, counts as of the freeze, top-level line) are decided.

Check the review listed as not done, answered from the code: whether `protect` matching reaches an absolute path outside the
project: yes (5.4); trust gating of project skills: yes (Sources); message size of remote backends: no limit in the code
(3.2, Open point 2).

## Changes since the approval (reconciled with main on 2026-11-30)

Facts only; no decision of `decisions.md` changes. The spec was written before PR #174 to #183 were implemented. Read at
`origin/main` `10f26dfd6`.

- **`on` mode gone (decision 30, #182).** `codemode.mode` and `autoEnableCodemode` do not exist. Every "`on`/`only`"
  branch is the one case "codemode is on"; a session without codemode has direct tools and no `templates` global.
  Section 6.3's choice of the `codemode` skills hint is by `codemode` among the selected tools with neither `read` nor `bash`
  declared (the old `only` rule), as `system-prompt.ts` now does.
- **Frozen description lines.** A namespace line is `- <name>: <sentence> (<N> tools[, <M> templates])`; a template-only
  namespace prints `(0 tools, M templates)`; `my_templates` prints `(M templates)` only (no tools count: it is not a tool
  namespace). Built in `buildIndexEntries` (`tool.ts`), which takes the templates and gives every `CodemodeIndexEntry` a
  `templates` count. A directory named after an alias of a namespace (`tickets/` for `mcp__tickets`) is counted under that
  namespace (spec 2, "Attaching"); the call path stays the directory name (`templates.tickets.x`).
- **`describeNamespace` is text.** (`{ json: true }` still returns objects.) Over `codemode.describeBudget` the tools part
  is the `- name(a, b?): sentence` list with the `describeTool([...])` hint. The Templates block follows it and is
  never cut or judged by the budget. For a template-only namespace the head reads `Namespace x (0 tools, M templates)`.
  `listNamespaces({ json: true })` already had a `templates: 0` placeholder; it carries the real count now.
- **Announcement.** The message type is `codemode-namespaces` (`announce.ts`), `deliverAs: "steer"`. Templates use a new
  optional `details.templates = { added: string[], removed: string[] }` (dotted names) with their own lines
  (`- mcp__tickets: 1 new template (triage_open)`), not `details.added`, so a template never marks a namespace as known.
  A template whose whole namespace line is announced in the same pass is not announced twice. Spec 9's "removed" is
  `Templates no longer available: ...`. After a compaction the repeat message includes announced templates. Detection runs in
  `prepareLoadout` with the namespace detection, so a rescan (the save command, `/reload`, a registered directory) is announced
  at the next request, not at once.
- **Resumed sessions.** The recorded text is reused (decision 27); which templates it counted is read back from the
  `(N templates)` of its lines (the first N by name per namespace), plus what the branch says was announced.
- **Discovery globals.** `DISCOVERY_GLOBALS` (now exported from `tool.ts`) and the pattern in `test/delegation/metrics.ts`
  gain `templateSource` and `loadSkill` (the `--selftest` equality check passes). `getScriptReach` adds the body words of the
  templates the script names.
- **Sandbox.** `xpi-codemode` has `CodemodeTemplate { path, rawName?, source?, reason? }` and the `templates` option on
  `execute()` and `start()`, passed as `VmStartData.templates`. The VM evaluates each `source` (a function expression
  `(tools, console) => template`) with `vm.evalCode` under the file name `codemode-template:<ns>.<name>`, after the prelude
  and before the script, and the prelude's frozen, guarded `templates` global runs it lazily with the script's own `tools`
  proxy. `templates` is a reserved global name. No `templates` global exists when the option is absent. The deterministic
  fingerprint appends `templates <hash>` only when templates are passed, so the existing format is unchanged. A listed
  template that is not compiled for this script throws a message that says why (not named, or over the 256 KiB cap).
  The T0 spike was verified instead by tests (see the PR): same VM, memory limit, deadline and abort cover template code.
- **Not-named templates.** A script that spells `templates.ns.name` compiles exactly that template; `templates[...]` with
  anything but a string literal compiles every template up to the cap, in the registry's order.
- **Sources.** `scanTemplateSources` (`template-registry.ts`) walks the directories; `template-session.ts` supplies them:
  the user directory, the project directory only when `ctx.isProjectTrusted()`, every skill of `pi.getCommands()` (skill
  commands) without `disable-model-invocation`, and `pi.getCodemodeTemplateDirs()`. `registerCodemodeTemplates` also has two
  internal companions on `ExtensionAPI`, `getCodemodeTemplateDirs()` and `onCodemodeTemplateDirsChanged()`, for the built-in
  codemode extension.
- **`loadSkill`** reads the skill list through the skill commands (the extension API has no other view of skills) and reads
  `SKILL.md` and its `allowed-tools` at call time; `allowed-tools` is parsed in `core/skills.ts` (`resolveSkillTools`) and
  with `subagent.toolMap`.
- **Roost.** `/codemode-template` has a row in `EXTENSION_COMMANDS` (the generated check requires one); it is a `screen`
  command (the save flow asks in the session).
- **Evaluation.** Instead of the two eval cases of T11, the tools suite gets a `--templates` switch
  (`test/delegation/tool-templates.ts`): three templates for the fake server are written to the run's agent directory.
  Off by default. Real-model runs and the `--compare` table are for the lead (T13, T14).

## Open points added by the implementation

4. **Alias attachment counts, calls do not.** `tickets/` counts under `mcp__tickets` on the line and in `describeNamespace`,
   but the call path is the directory's name. The registry's `mcp__` hiding rule uses the directory name as written, so a
   `tickets/` directory is never hidden. Conservative; one rule would need the alias list in the scan.
5. **Announcement at the next request, not at once** (see above). An immediate send from the save command would need the
   announcer in the command; the next request is early enough for the cache, which only sees the appended message.
6. **`details.templates` and the lookup patterns** are not read by the eval harness yet (T11).
7. **A subagent child has no dedicated test.** It loads the same built-in extension and so runs the same scan; trust is the
   parent's (`--approve`). T10 is left open for a test with a child spawn helper.
8. **The skills hint** with `codemode` selected and neither `read` nor `bash` declared now lists skills (before, nothing was
   listed); read from spec 6.3.
