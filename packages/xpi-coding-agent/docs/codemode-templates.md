# Codemode templates

A template is a JavaScript function in a file that a [codemode](codemode.md) script calls by name. A strong model (or you) writes a good script once, saves it, and a later session, including a small model, calls it instead of writing the calls from scratch. The model can also read a template's source and adapt it in a script of its own.

```js
await templates.mcp__tickets.triage({ project: "ENG", limit: 3 })
```

A template runs inside the script that calls it, in the same sandbox with the same `tools`. It has no extra rights: every tool call it makes goes through the same hooks, argument validation, [protect](protect.md) and permissions as a call written in the script.

## File format

One template is one `.js` file: a JSDoc header, then exactly one `export default` function.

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

The header is the first `/** ... */` block of the file. Without a header, or with an empty description, the file is skipped and a diagnostic says why.

- **Description**: the text before the first `@` tag. Its first sentence (at most 100 characters) is the summary shown on one-line listings.
- **`@param {type} name - text`**: `name` is `params` or `params.<field>` (nested `params.a.b` is allowed). `[name]` or `[name=default]` marks a parameter optional. The type is free text between braces. With no `@param` in this form the signature shows `(params?)` and a warning is reported.
- **`@returns {type} text`** (or `@return`): free text. `Promise<` and `>` are removed from the type in the signature. Without it, the signature shows no return type.
- Other tags (`@example`, `@deprecated`, ...) are kept as written in the lookup text and otherwise ignored.

The model sees a signature built from the header: `triage({ project: string, limit?: number, since?: string }): string`.

The body has one `export default`, at the start of a statement, followed by an `async function` (named or not), an `async` arrow function or a plain function. It takes one argument, `params`. Other top-level helpers (`function`, `const`) are allowed and stay private to the template. `import`, any other `export` and top-level `await` are not. The syntax is checked when the file is loaded, without running it; a syntax error skips the file with a diagnostic. The body must be complete by itself: a stray closing bracket that would end the wrapper early (`}), (globalThis.x = 1), (() => {`) is a syntax error, so a body cannot run code outside its own function.

A template does not call other templates: a file whose body contains the word `templates` is skipped with a diagnostic. This is a convention checked by a word scan, not a boundary. A script can still `templateSource(...)` another template and paste what it needs, and a template can still reach any tool the script itself can.

## Names

The file name without `.js` is the template name. Characters that are not valid in an identifier become `_`: `triage-open.js` is `templates.triage_open`, and `templates["triage-open"]` works too.

A subdirectory is a namespace: `mcp__tickets/triage.js` is `templates.mcp__tickets.triage`. Directories nest one level only. A file directly in a template directory has no namespace and is called `templates.<name>(...)`. A top-level template with the same name as a namespace directory loses to the directory (a diagnostic says so).

## Where templates live

| Source | Directory | Namespace of its top-level files |
|---|---|---|
| User | `~/.pi/agent/codemode-templates/` (in the [agent directory](configuration.md#agent-directory)) | none |
| Project | `.pi/codemode-templates/`, only in a [trusted project](security.md#understand-project-trust) | none |
| Skill | `codemode-templates/` next to the skill's `SKILL.md` ([Skills](skills.md#ship-codemode-templates)) | `skill__<skill name as identifier>`, for example `skill__code_review` |
| Extension | a directory the extension registers with [`pi.registerCodemodeTemplates(dir)`](extensions.md#codemode-templates) | none |

All four use the same layout and file format. A subdirectory of any of them attaches to the namespace of that name.

**Attaching to an MCP server.** A directory named `mcp__<server>` attaches to that server's tools with no configuration: its templates are listed on the server's line and in `describeNamespace("mcp__<server>")`. The directory name may be the server's name, an alias, or the same identifier. Whether the directory shows is decided when templates are used, not when the directories are read: the MCP extension loads after codemode, so at session start no server has registered anything. While a server is still connecting, its line counts the templates, `- mcp__tickets: (connecting, 3 templates)`, and they run once its tools exist. When it connects, its announced line carries the count too, `(14 tools, 3 templates)`. A directory whose server has no tools and is not connecting (not configured, or its connection ended without tools) is hidden: a template for a tool that does not exist would only fail. A server that is not configured at all gets one warning naming its hidden templates, after the first request starts (never at session start, and never for a server that was pending, connected or had tools at any time); `/codemode-template list` shows every hidden directory.

**Templates in no group.** Top-level templates of the user and project directories are counted on one line of the codemode description, `- my_templates: Your own templates, not tied to a tool or skill (N templates)`. `my_templates` is a lookup name for `describeNamespace` and `listNamespaces`, not a call path (call them as `templates.<name>`); a directory with that name is skipped.

**Same name in several sources.** When two sources define the same `(namespace, name)`, the first of these wins: project, user, skills, extensions. Each loser produces a diagnostic (`mcp__tickets.triage from <path> is shadowed by <path>`), which is shown when the templates are scanned and listed by `/codemode-template list`.

## When templates are read

Directories are scanned when a session starts, on `/reload`, and after `/codemode-template save`. A directory an extension registers later triggers a scan too. A change on disk during a session applies at the next of these. Scripts, lookups and `templateSource` all use the result of the last scan. Diagnostics (skipped files, shadowed names) are shown with a notification in the TUI and on stderr without one.

The `codemode` tool description does not change after it is first sent, so its template counts can go stale. A template that appears later (or one that is removed) is announced by a `codemode-namespaces` message at the end of the conversation, for example `- mcp__tickets: 1 new template (triage_open)`. A template whose content changed is not announced; its signature in a lookup is current. The same holds after a resume: a template deleted while the session was closed is announced as removed. See [The description is frozen](codemode.md#the-description-is-frozen).

## Trust

The project directory is never read for an untrusted project. `.pi/codemode-templates` is one of the project resources that trigger the trust question, so a project that has only that directory still asks. Project skills are loaded only for a trusted project, so their templates follow the same rule.

## The model cannot change templates

`codemode-templates/` is in the default `protect.readOnly` list: `write`, `edit` and a `bash` command that writes there (`echo x > codemode-templates/a.js`, `sed -i`, `rm`) cannot change a template (or create one), and `read` still works. See [Protect](protect.md). `/codemode-template save` writes with the file system directly and is not affected. To let the agent edit a template directory, use `/protect off` or add `!codemode-templates/` to the project's `protect.readOnly`.

## Save a script as a template

`/codemode-template save [name] [--project] [--namespace <ns>]` turns a script of this session into a template. `/codemode-template list` shows the templates by source with their paths and the diagnostics of the last scan. Only you can run them; the model has no tool for it. `save` needs the interactive UI.

1. Pick the script. The candidates are the successful `codemode` calls of the current branch, newest first (the last 10 are offered; a background or interrupted one is marked). The `// @options:` line is dropped, since a template runs inside the caller's limits.
2. Give a one-line description. Without `name`, the name is taken from it (kebab-case).
3. Edit the draft. The script is the body of `export default async function <name>(params) { ... }`, unchanged. The header has `TODO` placeholders for the parameters and the return text; turn constants into parameters by editing the body (`const { limit = 5 } = params;`). A description that still says `TODO` is refused.
4. The file is written to `~/.pi/agent/codemode-templates/[<namespace>/]<name>.js`, or to `.pi/codemode-templates/` with `--project` (trusted projects only). The suggested namespace is the one whose tools the script calls, if exactly one; `--namespace` sets it. An existing file is overwritten only after you confirm. A file that fails to parse shows the problem and lets you edit again.

Removing a template is deleting the file, then `/reload`.

## Subagents

A subagent child is a codemode session of its own. It scans the same user directory, the project directory when the parent trusted the project, the skills it loads and the directories its extensions register. It does not receive the parent's snapshot, and it has no `/codemode-template` command. A child in a git worktree sees the worktree's `.pi/codemode-templates/`, so only committed project templates are there.

## Limits

- A template file larger than 64 KiB is skipped. A session keeps at most 500 templates; the rest are skipped with a diagnostic.
- A script gets at most 256 KiB (counted in UTF-8 bytes) of template source compiled. A template that does not fit throws `templates.X is not loaded: ...` when called. Name the templates the script uses.

Only the templates a script spells out are compiled (see [Templates](codemode.md#templates)), so the limit matters for scripts that index `templates` dynamically.

## Not supported

- Templates calling templates. A template calls tools only; a file whose body contains the word `templates` is refused.
- The model creating or editing templates.
- A `remove` subcommand, template registries or downloads, versioning or signing.
- MCP prompts as templates.
