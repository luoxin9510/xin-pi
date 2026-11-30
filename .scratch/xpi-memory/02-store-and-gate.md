# Spec 02: the store, the gate, protect, frozen delivery

Status: revised after independent review 1 (2026-11-30), for the owner. Built on `decisions.md` (decisions 1 to 3, 5, 6, 10, 12
to 14, 18, 19, 21 to 23, 25 for the prompt cache, and 26 to 33 of the second grill) and `00-architecture.md` sections 2 to 4 (where they differ, `decisions.md` wins).
Precondition: spec 01 is merged and the baseline is run (`01-eval.md`). Code read at `main` `c5481965b`. `CA` is
`packages/xpi-coding-agent`.

## Goal

The main session writes and reads long-term memory through one extension, `builtin:memory`, in a store the model cannot
edit by hand. After this spec: the owner says "remember that ..." and a file exists in `~/.pi/agent/memory/`, committed
to git, shown as one line, undoable; the next session starts with the index of what was saved, delivered as a frozen
appended message that never changes the cached prefix. A session that took in outside content cannot write `observed`
memories straight to the store: they wait in `pending/` for the owner (section 16, decision 26). The first version stops
here: no duplicate check, no lint, no staleness (specs 03 and 04 add them at named seams, section 6.2).

## Decisions it implements

1 (goal and exclusions), 2 (gate functions, protect), 3 (store layout, trust), 5 (evidence), 6 (`observed` saves from a
session that took in outside content go to `pending/`: section 16), 10 (the verdict rule for `told`: rewrite or remove
needs a new quote; `flag` itself is spec 04), 12 (subagents and fork), 13 (frozen delivery, announcements), 14 (no
per-item approval, one line, one commit, undo/log/edit), 18 (safety baseline), 19 (uncommitted changes at start), 21 (on by
default, switches), 22 (layers), 23 (caps), 25 (prompt cache, section 15), 26 (taint and `pending/` are in this spec), 27
(evidence is what the owner typed, recorded from the `input` event: section 7), 28 (the interface line shows the quote:
section 10; the model's judgement of the quote is spec 03), 29 (`audience`: owned by spec 03, which declares and enforces it; this spec only reserves the seam), 30 (every
MCP server counts as outside content: section 16), 33 (`undo`, print runs as background, no git means memory off, `/memory
adopt`, `memory.*` from user settings only). Decision 4 (no background extraction) is respected: nothing here runs a model.
Decisions 31 (archive grace) and 32 (`tidy`) are spec 04.

## Design

### 1. Files and registration

New directory `CA/src/extensions/memory/`, one module per concern, pure where possible (the `checks/` and `protect/`
style):

| File | What |
|---|---|
| `index.ts` | the extension: flag, settings read, `session_start`, `before_agent_start`, `session_compact`, tools, commands |
| `paths.ts` | store directory, project key, path validation (section 2) |
| `format.ts` | parse and render one memory file, render a layer's `MEMORY.md` (section 3) |
| `store.ts` | read a layer, atomic write, lock, rollback (section 4) |
| `git.ts` | the store's git repository: init, status, commit, revert, log, purge (section 8) |
| `gate.ts`, `evidence.ts`, `secrets.ts`, `neutralise.ts` | the validation pipeline (sections 5 and 6) |
| `said.ts` | the `memory-said` record of the owner's typed text (section 7) |
| `taint.ts`, `pending.ts` | outside-content detection and the `pending/` inbox (section 16) |
| `settings.ts` | `memory.*` read from user settings only (section 14) |
| `inject.ts` | frozen text, announcements, reuse (section 9) |
| `commands.ts` | `/memory` (section 11) |

Registration in `CA/src/extensions/index.ts`: one entry after `protect`:

```ts
// Not replaceable. Long-term memory: the `memory` codemode namespace, the frozen index message, `/memory`. On by default.
// Disable it with `-builtin:memory` (or `memory.enabled: false`); `--no-memory` turns it off for one run.
{ name: "memory", factory: memoryExtension, builtin: true },
```

The order matters little: the codemode description is committed at the first request, after every `session_start` and
`before_agent_start` handler (`ToolLoadout.beforeRequest`, `core/agent-session.ts` `_prepareRun`, lines 2493 to 2548), so
a tool registered at `session_start` is in it. `CA/docs/settings.md` line 188 (the list of built-in extension names) and
the `docs/xin-pi.md` list gain `builtin:memory`.

When the extension is active:

- `process.env.XPI_SUBAGENT_DEPTH` set (a subagent child, a fork): the factory returns at once, nothing registered, no
  injection, no commands (decision 12; the same test as `wait/index.ts:63`, `commit/index.ts:44`, `roost/index.ts:76`).
  Protect is not affected (section 7 does not depend on this extension).
- `pi.registerFlag("no-memory", { type: "boolean", ... })`, `memory.enabled === false`, or `-builtin:memory`: the same
  (decision 21). The flag is read at `session_start` with `pi.getFlag`.
- `--no-session` (`!ctx.sessionManager.isPersisted()`): the index is still injected, read-only (a variant of the rules
  line, section 9.4), and the `memory` namespace is not registered, so nothing can be written (decision 21). The commit of
  a write needs a session id and a record; there is none.

The `memory` tools are registered at `session_start` (not in the factory), because that is where the facts above are
known. `registerTool` of an existing name replaces it, so `/reload` and `/new` are safe. Review 1 verified that a tool
registered at `session_start` reaches the frozen codemode description (`loader.ts:306-317`, the graph extension is the
precedent); the PR's first test asserts it.

**Context files.** `ctx.getSystemPromptOptions()` exists only on `ExtensionCommandContext`, not on the context a tool
receives. The extension therefore caches `event.systemPromptOptions.contextFiles` in a `before_agent_start` handler (every
turn, a module variable) and the gate stages that need the loaded instruction files (spec 03) read the cache. Commands
(`/memory promote`) use `ctx.getSystemPromptOptions()` directly.

### 2. The store directory, the project key, trust (decision 3, 22)

- Store root: `join(getAgentDir(), "memory")` (`CA/src/config.ts:666`), so `XPI_CODING_AGENT_DIR` and `--agent-dir` move it
  (the tests rely on this). There is no `memory.dir` setting and no environment variable of its own: a repository's
  settings cannot move it (decision 3). Not `~/.claude/` (decision 3, separate from Claude Code's directory).
- Layout:

  ```
  ~/.pi/agent/memory/            one git repository (section 8)
    global/MEMORY.md             derived index (section 3.3)
    global/<name>.md             one memory
    projects/<key>/MEMORY.md
    projects/<key>/<name>.md
    pending/                     spec 02 section 16 (taint routing; reviewed by /memory review)
    archive/                     spec 04
    usage.json                   spec 04 writes it; git-ignored from the first commit (below)
    .gitignore                   `.lock`, `*.tmp`, `usage.json` (written once by `git init`, section 8.1)
  ```

- **Project key** (author's choice, for review). The key identifies the main checkout, not the cwd and not a worktree
  (decision 3, "worktrees share"). `projectRoot(cwd)`: run `git rev-parse --path-format=absolute --git-common-dir` in
  `cwd`; if the result's basename is `.git`, the root is its parent, otherwise (a bare or `--separate-git-dir`
  repository) the root is the common directory itself. `realpath` it. The key is
  `<sanitised basename>-<first 8 hex of sha256(realpath)>`, for example `xin-pi-3fa91c2e`. Why not the remote URL: clones
  without a remote and renamed remotes would split or merge projects. Why a hash and a basename: a readable directory
  name that cannot collide for two checkouts called `app`. Outside any git repository (git exits non-zero) there is no
  project layer: only `global/` exists, the `layer: "project"` argument fails with "not in a git repository", and
  `project`/`reference` memories default to global with a note in the result (decision 22).
- **A moved repository** (decision 33). The key hashes the realpath, so moving or renaming a checkout orphans its layer. At
  `session_start`, if `projects/<key>` does not exist and one or more `projects/<basename>-*` directories exist with other
  hashes, the extension shows one status line (`memory: an older layer "xin-pi-3fa91c2e" looks like this repository;
  /memory adopt`). Nothing is loaded from it. `/memory adopt` (UI session, idle) lists those directories with their memory
  counts and last `updated`, asks which one, and, if the current project layer is empty or absent, moves it with `git mv
  projects/<old> projects/<new>` in one commit (`adopt projects/<old>`, `Origin: owner`) and announces it. If the current
  layer already has memories it refuses and says to merge by hand (`/memory edit`); there is no merge command.
- **Trust.** `ctx.isProjectTrusted()` (`core/extensions/types.ts:383`). In an untrusted project the project layer is neither
  read nor written (decision 3): the frozen text has the global layer only and one line saying the project layer is off
  (`project memory is not loaded: this folder is not trusted`), and `memory.save` with a project layer fails with the same
  words. `--no-approve` runs behave as untrusted. A change of trust during a session changes nothing already frozen.
- **Path validation** (decision 18). Every path the extension reads or writes is built by `paths.ts` from a layer and a
  validated name; no path is ever built from model text. Name rule: `^[a-z0-9][a-z0-9-]{0,63}$`, not `MEMORY`,
  not a Windows reserved name (`con`, `nul`, ...). Before a write, `realpath` of the store root and of the layer directory
  must still start with the store root's real path (a symlinked layer or file is refused: `lstat` says it is a regular
  file or does not exist), and the temporary file is created with `wx` in the same directory. `projects/<key>` is created
  by the extension, never taken from input.
- **Write mode.** Files `0600`, directories `0700` (the store may hold things the owner said).

### 3. One memory: the file format (decision 5, 6, 10, 22, and architecture section 3)

#### 3.1 Frontmatter

```markdown
---
name: no-recursive-test-commands
description: tests must never run the real test command; it once fork-bombed the machine
type: feedback
origin: told
evidence: "测试里不要执行真实的测试命令"
session: 01a2b3c4-...
created: 2026-11-30
updated: 2026-11-30
---
Tests never execute `npm test`.
**Why:** a test that ran it forked until the machine stalled.
**How to apply:** when writing tests, stub the command.
```

| Field | Rule |
|---|---|
| `name` | equals the file name; the rule of section 2 |
| `description` | one line; the whole rendered index line is capped at `memory.maxLineChars` (200), section 3.3, so the description is shorter than that |
| `type` | `user`, `feedback`, `project`, `reference` (Claude Code's four, kept for the owner's habit) |
| `origin` | `told` or `observed` |
| `evidence` | required when `origin: told`; the owner's quote as checked (section 7). Absent for `observed` |
| `check` | required when `origin: observed`: how to verify it, one line, at most 200 characters (decision 6). Absent for `told` |
| `session` | the session id of the write |
| `created`, `updated` | `YYYY-MM-DD`, local date of the write. `updated` changes on every rewrite |
| `pending_*`, `replaces` | only in a `pending/` file (section 16) |
| later fields | `review_after`, `confirmed`, `anchors`, `suspect` (spec 04); parsers keep unknown keys and write them back, so a later spec adds a field without migrating |

The parser is a small hand-written reader for exactly this subset (flat `key: value`, double-quoted strings with
`\"`, one list `anchors:` in spec 04), not a YAML dependency: a memory file the owner edits wrongly must give a precise
error ("line 3: no colon"), and `yaml` (a CA dependency) would accept shapes the format does not define. A file that does
not parse is not loaded, is listed by `/memory list` as `(unreadable: <why>)`, and is not silently dropped from git.

The body is Markdown, at most `memory.maxBodyBytes` (4096) bytes. `feedback` and `project` bodies carry **Why:** and
**How to apply:** by convention; the gate checks that in spec 03 (lint), not here.

#### 3.2 Layer defaults (decision 22)

`user` and `feedback` default to `global`, `project` and `reference` to the current project. `memory.save` takes an optional
`layer: "global" | "project"`; the model passes it only when the owner's words say so ("in every project", "only in this
repository"). The gate cannot check those words, so it accepts the argument and shows the layer in the interface line
(section 10), where the owner sees a wrong choice and can say so; `/memory` has no move command in this spec (open point 9).
Outside a repository only `global` exists.

#### 3.3 The index is derived

`MEMORY.md` of a layer is not edited by anyone: `renderIndex(memories)` writes it from the files every time a file
changes, so file and index cannot drift (architecture section 4: "file and index out of step" is a failure the gate must
rule out). One line per memory, sorted by `created` then name:

```
- [no-recursive-test-commands](no-recursive-test-commands.md) feedback, told, 2026-11-30: tests must never run the real test command; it once fork-bombed the machine
```

The line is capped at `memory.maxLineChars` (200) characters in total (decision 23): the gate checks the rendered line,
so a long description fails with "the index line would be 231 characters; the limit is 200" and the model shortens it. The
frozen text (section 9) is built from the same lines plus the marks and age of specs 04, but the file `MEMORY.md` carries
no age and no marks: it must not change when time passes, so that a git commit happens only for a real change.

### 4. Writing: lock, atomic, one commit

`store.write(op)` for `save`, `remove`, `edit`, `undo`, `purge`:

1. Take `<store>/.lock` with `open(..., "wx")` containing the pid and the time; another writer waits up to 3 s (retry
   every 50 ms) and then fails with "memory is being written by another session". A lock older than 30 s whose pid is not
   alive is removed. Roost runs several sessions at once, so the lock is needed, not decoration.
2. Re-read the layer from disk under the lock (another session may have written since this call's validation started) and
   re-run the stages that read the store (name collision, `replaces` target, caps). The expensive stages (spec 03's model
   call) run before the lock; the lock is held for file work and the commit only.
2a. **Guard** (review 2, blocker B1-r). Still under the lock and before any byte is written, read the HEAD record (section
   8.3) and require both: `git rev-parse HEAD` equals the recorded sha (an empty store with no record counts as equal), and
   `git status --porcelain -- <the paths this write touches>` is empty (the memory file, the layer's `MEMORY.md`, and for
   `pending/` the pending file). Otherwise the write is **refused** and nothing changes. Without the guard a commit made
   mid-session by something protect does not read (a script, an alias, the owner) would be absorbed: the next extension write
   would move the record to a `HEAD` that holds the foreign commit, and the next session would load it as if the extension
   had written it. Writes by another running session are not foreign: it moves the record under the same lock, so the
   check passes. Uncommitted changes in files this write does not touch do not block it (the commit holds only its own
   paths, 8.2). The result for a model call is the fixed text `memory: the store was changed outside this program since this
   session started (or this file has uncommitted changes); nothing was written. Tell the owner: /memory offers to review
   it.` (never git output). A command in a UI session (`/memory edit`, `undo`, `review` accept or reject, `adopt`, `purge`,
   and a bare `/memory`) does not simply refuse: it asks the start-check question of 8.3 (the commits and files of `git log
   --stat <record>..HEAD`, `ctx.ui.confirm`); yes validates the changed files with the owner-edit stages, moves the record
   to `HEAD` and goes on; no stops. Background and print sessions only refuse. The frozen text of the running session is
   not affected either way (decision 25); adopted foreign changes are not announced to the session (open point 3).
3. Write the memory file to `<name>.md.tmp`, `fsync`, `rename`; regenerate `MEMORY.md` the same way; `git add` the two
   paths; `git commit`. If any step fails the extension restores the previous bytes of both files (kept in memory) and
   `git reset -q -- <paths>`, releases the lock and returns the error. A crash between the rename and the commit leaves an
   uncommitted change, which section 8.3 catches at the next start.
4. Release the lock. Return `{ commit, path }` to the caller.

### 5. The gate: the `memory` namespace (decisions 2, 5, 10)

#### 5.1 Tools

Registered with `pi.registerTool`, `exposure: "codemode"`, `effect: "write"` for the writers and `"read"` for `list`,
`namespace: { name: "memory", description, instructions }`. Tool names are `memory__save`, `memory__remove`,
`memory__list` (the existing convention: the namespace line strips the `memory__` prefix, `codemode/tool.ts:443-455`; a
script calls `tools.memory__save({...})`, and the description line reads `- memory: ... (3 tools)`). The decision text writes
`memory.save` for short; the model sees `tools.memory__save`. A dotted global (`memory.save`, as add-ons declare) was
considered and rejected: add-on globals do not pass through `tool_call` hooks, and the gate's calls must (so `protect`,
`checks` and the nested call rows see them). Spec 04 adds `memory__flag` and `memory__confirm`.

`namespace.description` (fixed text, never computed): `Save, replace, remove and list the owner's long-term memory:
preferences, corrections, project decisions.` `namespace.instructions` is the guidance of section 9.4 (what to save, the
default of saving nothing); it is returned by `describeNamespace("memory")` and is also the only place those words live
besides the frozen message, so the model needs no other prompt text.

Signatures (TypeBox; the rendered form is what `describeNamespace` shows):

```ts
tools.memory__save({
  name: string,                       // kebab-case, section 2
  description: string,                // one line
  body: string,                       // Markdown, at most 4096 bytes
  type: "user" | "feedback" | "project" | "reference",
  origin: "told" | "observed",
  evidence?: string,                  // required when told: the owner's exact words
  check?: string,                     // required when observed: how to verify it
  layer?: "global" | "project",       // only when the owner said so
  replaces?: string,                  // name of the memory this one rewrites (same layer unless it says "layer/name")
}): Promise<{ saved: "global/name", commit: string, replaced?: string, notes: string[] }
          | { saved: "pending/global/name", pending: true, notes: string[] }>   // held, section 16

tools.memory__remove({ name: string, reason: string, evidence?: string }): Promise<{ removed: string, commit: string }>

tools.memory__list({ layer?: "global" | "project" }): Promise<{ name, layer, type, origin, description, updated }[]>
```

`distinct` and `audience` (spec 03 arguments, decision 29) are declared there; spec 04 adds `anchors` handling (no argument) and the `memory__flag` and `memory__confirm` tools. `replaces` is declared here because verdict rules for `told` need it
(decision 10), but in this spec its only effect is "write over that memory"; the duplicate check that forces it is spec 03.

Each call throws an `Error` whose text says what to change; codemode turns it into the script's error, and the model fixes
and retries (the error text is the guidance, as `protect`'s reasons are).

#### 5.2 The pipeline, in order

`gate.ts` is an array of stages, each `(ctx: GateContext) => void | Promise<void>`, throwing a `GateError`. The order is
fixed; specs 03 and 04 insert stages at the marked seams (section 6.2).

For `save`:

1. **Context.** The extension is writable (not `--no-session`, not depth > 0, not disabled: those never register the tool;
   this stage is the defence against a stale registration). The layer resolves (section 3.2); a project layer needs a git
   repository and a trusted project.
2. **Shape.** TypeBox validation, plus: `name` rule; `description` one line (no `\n`), not empty; `body` not empty and at
   most 4096 bytes; `type`/`origin` combinations: `origin: told` needs `evidence` and rejects `check`; `observed` needs
   `check` and rejects `evidence`.
3. **Index line.** The rendered line is at most 200 characters (section 3.3).
4. **Characters** (decision 18, write side). Refuse, with the position of the first hit, any of: C0/C1 control characters
   except `\n` and `\t`; Unicode category `Cf` (zero-width space and joiners U+200B to U+200D, U+2060, BOM U+FEFF, bidi
   controls U+202A to U+202E and U+2066 to U+2069); the tag block U+E0000 to U+E007F; unpaired surrogates. And refuse text
   that imitates the prompt's markup: a `<` followed by an optional `/` and a name from `PROMPT_TAGS` (`memory`, `system`,
   `system-reminder`, `instructions`, `project_instructions`, `project_context`, `skills`, `tools`, `rules`, `docs`,
   `schemes`, `preamble`, `addendum`, `cwd`, `mcp_servers`, `function_calls`, `invoke`, case-insensitive), the line
   prefixes `Human:`, `Assistant:`, `System:` at a line start, and the string `antml:`. `PROMPT_TAGS` is one exported
   constant that `neutralise.ts` (read side) reuses. Applies to every text field: name, description, body, evidence, check.
5. **Secrets** (decision 18). `secrets.ts` scans all text fields and refuses on a hit, naming the kind but never echoing
   the value (the refusal text is returned to the model and logged). Patterns: PEM private key blocks
   (`-----BEGIN [A-Z ]*PRIVATE KEY-----`); `AKIA[0-9A-Z]{16}`; `gh[pousr]_[A-Za-z0-9]{36,}` and `github_pat_`; `sk-ant-`,
   `sk-[A-Za-z0-9_-]{20,}`; `xox[abprs]-`; `AIza[0-9A-Za-z_-]{35}`; JWTs (`eyJ[...]\.eyJ[...]\.`); `Bearer` followed by
   20 or more token characters; `://user:password@`; an assignment `(password|passwd|secret|token|api[_-]?key|credential)`
   followed by `:` or `=` and a value of 8 or more non-space characters that is not a placeholder (`<...>`, `${...}`,
   `xxx`, `...`); and any run of 32 or more `[A-Za-z0-9+/=_-]` characters whose Shannon entropy is above 4.0 bits per
   character and which is not a path, URL path or hex hash of 40 or 64 characters that appears in a commit-like context
   (`[0-9a-f]{40}` is allowed: the owner's decisions mention commits). The entropy rule has false positives by design (a
   long identifier); the refusal says "if this is not a secret, rephrase it". There is no switch to turn the scan off.
6. **Evidence** (decisions 5 and 27, section 7). For `told`: the quote must be found in what the owner typed.
7. **Replace rules** (decision 10). If `replaces` is given: the target must exist; if the target is `origin: told`, the call
   must carry a `told` evidence found now (stage 6 already required it, and stage 6 always runs against the current
   session), so a `told` memory can only be rewritten with a new quote; an `observed` memory may be rewritten by an
   `observed` or `told` save. If `name` exists and `replaces` is not that name, the call fails ("global/x exists: pass
   `replaces: "x"` to rewrite it, or choose another name"). Rewriting under a new name removes the old file in the same
   commit.
8. **[seam A: lint, audience, instruction-file check, duplicate check and quote judgement: spec 03]**
9. **Taint routing** (decisions 6 and 26, section 16). When the session is tainted and `origin` is `observed`, the memory
   is written to `pending/` and the call returns `pending: true`; stages 10 and 11 are skipped (a pending item is not in
   the frozen text, so the cap does not measure it). `told` saves pass unchanged.
10. **Cap of the frozen text** (decision 23). Build the frozen text as it would be after this write (section 9.2) and
   estimate its tokens (`estimateTokens`, `core/compaction/compaction.ts`, a chars/4 estimate). Over
   `memory.maxIndexTokens` (4000): the call fails, names the five least-used memories and says to remove or replace one
   (decision 15 asks for "least-used"; the usage record is spec 04, so until then "least-used" is the oldest `updated`
   among `observed` memories first, then among all; author's choice, for review). No truncation anywhere.
11. **Write** (section 4).

For `remove(name, reason, evidence?)`: stages 1, 2 (shape: `reason` one line), 4, 5 on `reason`, then: a `told` target
needs `evidence` found in what the owner typed this session (section 7), so the model cannot remove what the owner said
because a page told it to; an `observed` target needs nothing **unless the session is tainted**: a tainted session may not
remove or rewrite-by-removal an `observed` memory either (outside content could delete what it dislikes), so the call fails
with "this session read outside content: use `memory.flag` instead, or ask the owner" (spec 04 adds `flag`; until then the
text says to tell the owner). Author's choice, for review: flag, not a held removal. Failing the evidence is not a dead end: the error says
"the owner has not typed this in this session: use `memory.flag` instead" (spec 04 adds it; until then it says to tell the
owner). Then write (commit message `remove`).

For `list`: no validation, returns the layers in memory order; never fails except for an unreadable store.

#### 5.3 What the gate does not do here

It does not compare a new memory with old ones (spec 03), does not judge whether the content is right (the eval, spec 01,
measures that), and does not stop the owner's own edits (`/memory edit` re-runs stages 2, 3, 4, 5 and 10 only: the owner
may write what they like, but not a secret or a prompt-markup line, because those reach the model).

### 6. The pipeline as a seam

#### 6.1 Order of cost

Cheap string stages run first and the model call (spec 03) runs last before the cap, so a save that fails shape never pays
for Haiku.

#### 6.2 Seams

`gate.ts` exports `const SAVE_STAGES: GateStage[]` and `insertAfter(name, stage)`: this spec has `... replace -> taint ->
cap -> write`; spec 03 inserts `lint`, `audience`, `instruction-files` and `duplicate` between `replace` and `taint`
(so a held memory has passed every check that can fail without outside influence); spec 04 inserts `anchors` (extract at
save) after `cap`. Each stage has a string name that appears in the commit trailer when it adds a note (for example
`no model check`). A stage may return `notes: string[]`, which `save` returns to the model and writes to the commit body.

### 7. Evidence: the algorithm (decisions 5 and 27)

#### 7.1 What counts as the owner's words: the `memory-said` record

Review 1 (B2) showed that a user-role message in the transcript is not the owner's typing: it also holds `@file` contents,
`/skill:` and prompt-template expansions, `pi.sendUserMessage` text from extensions, and expanded `[paste #N]` content, with
no tag telling them apart. Decision 27 therefore takes evidence from the `input` event, not from the transcript's messages.

- `said.ts` registers `pi.on("input", ...)`. `InputEvent` (`core/extensions/types.ts:1366-1376`) carries `text`, `source`
  (`"interactive" | "rpc" | "extension"`) and `streamingBehavior`. `_preparePrompt` emits it **before** skill and template
  expansion (`core/agent-session.ts`, "Emit input event ... before skill/template expansion"). For `source !== "extension"`
  the handler appends `pi.appendEntry("memory-said", { text, source, at, spans })` (a custom entry, not in the LLM context)
  and returns `{ action: "continue" }`; it never transforms or blocks. `source: "extension"` (`pi.sendUserMessage`, an
  extension's own prompts) is never recorded. `rpc` counts: an rpc client is the owner's front end (the eval's turns are
  `rpc`). Images are ignored.
- The record is per input, written at the time of the event (also while the agent is streaming: a steer or follow-up is the
  owner's words too). It lives in the session file, so resume, fork and `/tree` branches carry it with the branch like any
  entry.
- An input another extension's `input` handler transformed earlier in the chain reaches this handler already transformed
  (`emitInput` chains `transform` results). Accepted: the record is what the owner's text became before expansion. The
  handler is registered by a built-in; it cannot be ordered first. Open point 1 mentions it.
- `@file` mentions in the editor: the owner's typed text holds the path, not the file content, at the `input` event (the
  content is added later); the PR's first test asserts that a typed `@README.md` records `@README.md` and nothing of the file.
- **Command-line stdin and `@file` arguments are not like that** (review 2, item 1; this spec's first draft said they were).
  `buildInitialMessage` (`cli/initial-message.ts:20-43`) concatenates piped stdin and the contents of the `@file` arguments
  (`processFileArguments`, `cli/file-processor.ts:57`) into the first message **before** it is sent, and that message reaches
  the `input` event with `source: "interactive"`, as if typed. `cat notes.md | xpi "..."` or `xpi @notes.md "..."` would make
  the file's words evidence. Fix, in S19: `buildInitialMessage` returns the character spans of the stdin and file parts as
  `pastedSpans`, `main` passes them with the first prompt through the same path as the editor's spans (7.2), and `said.ts`
  stores them. The typed prompt arguments after them stay evidence.

#### 7.2 Pasted content is not evidence, and what the harness can tell

Decision 27 excludes pasted content and decision 34 tracks **every** paste, whatever its length. How pastes reach the `input`
event today (read at `main` `c5481965b`): `packages/xpi-tui/src/components/editor.ts` `handlePaste` (line 1235) puts a paste of
more than 10 lines or more than 1000 characters into `this.pastes` and inserts a marker `[paste #N +L lines]` or `[paste #N C
chars]`; a smaller paste is inserted as ordinary text and is remembered nowhere. `submitValue` (line 1347) calls
`expandPasteMarkers` and passes the **expanded** string to `onSubmit(result)`. So at the `input` event the text of a paste
is already inline and **nothing tells typed from pasted**. The fix is a harness change in this spec's PR (ticket S19):

1. **The editor tracks every paste.** `handlePaste` records the range of each paste in the buffer, short or long. A long paste
   keeps its `[paste #N ...]` marker; a short paste stays ordinary visible text but its range is recorded. Behaviour (fixed
   here): text inserted or deleted before a range shifts it; a character typed *inside* a range stays inside it (conservative:
   still counted as pasted); deleting all of a range removes it; the undo snapshots carry the ranges (`EditorSnapshot` already
   carries `pastes`), so undo and redo restore them; `setText`, clearing and submit reset them. How the ranges are held (a
   list adjusted on every edit, or zero-width sentinel characters stripped at submit) is S19's choice (author's choice).
2. **Spans travel with the text on every submit path** (review 2, item 2). `onSubmit` becomes `(text, options?: { pastedSpans?:
   Array<[number, number]> })` on `EditorComponent` and on the concrete editor. The spans are computed on the string that
   is finally passed on, **after both trims**: the editor's own `.trim()` in `submitValue` and the interactive handler's trim of
   the value (a helper `trimWithSpans` shifts and clips them; a span that is trimmed away entirely is dropped). Every path
   forwards them: the normal submit, the Alt+Enter follow-up (`interactive-mode.ts:4715`), the compaction queue (`5040-5095`:
   a queued message keeps `{ text, pastedSpans }` and replays both), and the custom-editor path (`3028`). The interactive
   submit hands them to the session in `PromptOptions` (a new optional `pastedSpans?: Array<[number, number]>`), and
   `InputEvent` gains the optional field `pasted?: Array<[number, number]>` (documented in `docs/extensions.md`). `said.ts`
   stores them as `spans`.
3. **Command-line stdin and `@file`** contents are spans too (7.1).
4. **Other front ends** (rpc, print, SDK) have no paste concept: `spans` is empty, and what an rpc client sends counts as typed.
5. **If the harness change is not accepted**, the fallback is that pasted content counts as typed for every size: the evidence
   rule then protects against tool results, files, skills, templates and extension messages, but not against something the
   owner pastes in. `docs/memory.md` would say so. The matching code does not change: it simply sees no spans.

#### 7.3 The algorithm

Input: `evidence` (string) and the `memory-said` entries of the session branch.

1. **Where it looks.** `ctx.sessionManager.getBranch()` (the path from the root to the leaf, which includes entries before
   a compaction: the file keeps them). Take entries with `type === "custom"` and `customType === "memory-said"`. Not
   searched, by construction: every message of the transcript (`user`, `assistant`, `toolResult`, `custom_message`,
   compaction and branch summaries). The rule is structural: it does not ask where a string came from, only that the
   `input` event recorded it as typed. A session that started before this feature, or with memory off, has no record: a
   `told` save in it fails with "the owner's words were not recorded in this session; start a new session or save as
   observed".
2. **Normalise** both sides with `normalise(text)`, keeping for each remaining character its index in the original string
   (an offset map, needed for 4):
   - `String.prototype.normalize("NFKC")` (folds full-width forms: `，` becomes `,`, `Ａ` becomes `A`, `（` becomes `(`,
     ideographic space becomes a space, circled and compatibility forms fold);
   - lower-case (`toLowerCase`, locale independent);
   - delete every character matching `/[^\p{L}\p{N}\p{M}]/u`: everything that is not a letter, a digit or a combining
     mark: spaces, line breaks, ASCII and CJK punctuation (`，。！？、；：「」『』《》…—`), quotes, symbols, emoji,
     zero-width and control characters.
   What remains: Latin letters, digits, kana, hangul, CJK ideographs. Traditional and simplified forms are not folded
   (`说` is not `說`): the owner types one form, and the model copies it.
3. **Match.** `normalise(evidence)` must be a substring of `normalise(text)` of one single `memory-said` entry. Across two
   inputs does not count (a quote that joins two turns was not said). The whole branch counts.
4. **Spans.** The matched range maps back through the offset map to a range of the original text. If it overlaps any `span`
   of that entry the match does not count (the quote is, in whole or in part, pasted). With no spans this step is empty.
5. **Length floor.** The normalised evidence has at least 6 characters (code points) when it contains any CJK character and
   at least 12 otherwise; and at most 500. A 6-character CJK floor is about three words (`不要用mock` is 6); a 12-letter
   Latin floor excludes "ok" and "yes please" (author's choice, for review: the floors balance "one-word quote proves
   nothing" against short Chinese instructions).
6. **Failure text**, which is the guidance: `evidence not found in what the owner typed in this session. Quote the owner's
   words exactly (punctuation and spacing do not matter; pasted text does not count), or save this as origin: "observed"
   with a check.`

Edge cases, each a unit test (Tests): mixed Chinese/English (`别用 mock，用真实数据库` against the same with a half-width
comma); full-width Latin; a quote inside a typed code fence (counts); a quote found only in a tool result, an assistant
message, a skill expansion (`/skill:x` typed, the skill's text quoted: refused), an `@file` content, a
`pi.sendUserMessage` text (`source: "extension"`: refused), a compaction summary (refused; it passes through the original
`memory-said` entry, which the branch still holds: the test asserts it passes through the original); a quote that spans two
inputs (refused); a quote inside a recorded paste span (refused), partly inside (refused), next to it (passes); emoji only
(refused by the floor); a session with no `memory-said` entries.

### 8. Git

#### 8.1 Repository

`git init` on first use (`<store>` itself, branch `main`), `core.autocrlf=false`, a `.gitignore` of `.lock`, `*.tmp`, `usage.json` (review 2: spec 04's usage record lives in the store directory and must never make the
tree dirty, so the ignore rule is part of the first commit, here, not added later by spec 04; an existing store without the line gets it
added and committed once as `edit .gitignore`, `Origin: system`). Every
git call is `execFile("git", [...])` with `cwd` the store, an environment from which `GIT_DIR`, `GIT_WORK_TREE`,
`GIT_INDEX_FILE`, `GIT_COMMON_DIR`, `GIT_OBJECT_DIRECTORY` are removed (a session in a repository must not redirect the
store's git calls), `GIT_CONFIG_NOSYSTEM=1`, and the arguments `-c user.name=xpi-memory -c user.email=memory@xpi.invalid
-c commit.gpgsign=false -c core.hooksPath=/dev/null`, `--no-verify`. If `git` is not on `PATH` the extension disables
itself for the session with one notice ("memory: git is not installed; memory is off"): without history, undo and the
start check cannot work (decision 33).

#### 8.2 One commit per write (decision 14)

Subject: `<op> <layer>/<name>: <reason or description, 72 characters>` where `op` is `remember`, `update`, `remove`,
`edit`, `undo`, `purge` (this spec), `adopt`, `hold`, `accept`, `reject` (sections 2 and 16), `promote` (spec 03), `flag`, `confirm`,
`restore`, `archive`, `merge` (spec 04). Body (trailers):

```
Xpi-Memory: 1
Session: <session id>
Origin: told | observed | owner | model | system | tidy
Stages: <notes, for example "no model check", empty if none>
```

The `Xpi-Memory: 1` trailer marks commits the extension made; `undo` and `log` use it. The commit contains the memory file
and the layer's `MEMORY.md` only.

#### 8.3 Session start check and the HEAD record (decisions 18, 19; review blocker B1)

Review 1 (B1) found that `git` itself can commit into the store, past a start check that only looks at the working tree: a
`git -C <store> commit` leaves a clean tree with a new `HEAD`, and "load from `HEAD`" would load it. Two parts close it:
protect reads such `git` calls as writes (section 12.3), and the extension keeps its own record of the last `HEAD` it wrote.

**The record.** `<agentDir>/memory-state/head`, a file **outside the store** (so the store's git history cannot move it), is
`{ "head": "<sha>", "at": "<iso>" }`. The extension writes it, atomically, under the lock, as the last step of every store
write (save, remove, edit, undo, adopt, purge, accept, and the commit of a confirmed start-check change), and once after
`git init` of an empty store. `memory-state/` is in protect's `readOnlyDirs` (section 12.1), so the file tools and `bash`
cannot write it. It is a defence against mistakes and a model's `bash`, not against a process that runs outside the session
(a script, the owner).

At `session_start`, when the branch has no `memory-index` message (a session that will build a new frozen text; a resume
that has one skips the check, because it will load nothing from disk):

1. `git rev-parse HEAD` in the store and the record. Equal (or an empty store with no record): continue to 2. Different, or
   a store with commits and no record file (first run after the record was introduced, or a deleted record): the history
   moved outside the extension. Treat it as an unconfirmed manual edit (decision 19):
   - **Foreground** (`ctx.hasUI`): `ctx.ui.confirm("memory: the store's history changed outside this program", <the
     commits and files of `git log --stat <record>..HEAD`, at most 20 lines>)`. Yes: validate the changed files with the
     owner-edit stages (below), write the record to the current `HEAD`, load from `HEAD`. No: load from the **recorded** sha.
     Asked once per start; the next start asks again.
   - **Background or print session** (`!ctx.hasUI`, decision 33: print counts as background): load from the recorded sha, and
     write one log line ("memory: the store's history changed outside this program; the next interactive session asks").
   - A recorded sha that no longer exists in the store (the history was rewritten by hand) is the same case with no range to
     show: the question says so, and a "no" loads nothing from the store (the layers are empty for this session, with the
     notice).
2. `git status --porcelain` in the store. Empty: continue. Not empty (a hand edit, an editor, a `bash` form the protect
   parser does not read, a crash between rename and commit):
   - Validate each changed or new file with the stages of an owner edit (parse, caps, characters, secrets). Invalid files
     are never loaded, whatever the owner answers; the notice names them.
   - **Foreground**: `ctx.ui.confirm("memory: changes in the store were not committed", <list of files>)`. Yes: commit them
     as `edit <layer>/<name>: uncommitted change at session start` with `Origin: owner`, update the record, load them. No: do
     not load them and leave them.
   - **Background or print**: load nothing from the changed files, leave them, write one line to the log.
3. In every case the frozen text is built from the **accepted sha** (the recorded one, or `HEAD` once confirmed), not from
   the working tree: a file modified and not accepted is read as `git show <sha>:<path>`; an untracked file is skipped. The
   invariant of the whole extension: the model is shown only text that an owner confirmed or the extension itself
   committed. `store.readLayer(rev)` takes the sha. **The same record is checked before every later write** (section 4 step
   2a, review 2 blocker B1-r): a `HEAD` that moved, or uncommitted changes in a file about to be written, refuse the write; a
   moved `HEAD` is never carried into the record by a later extension write. (Print runs are treated as background because they cannot answer;
   decided in 33.)

#### 8.4 `undo`, `log`, `purge`

- `/memory undo` (decision 33): reverts **this session's last write**: the newest `memory-write` entry of the session branch
  (section 10) names the commit; `git revert --no-edit <commit>`. A session that has not written says so and lists the
  newest five `Xpi-Memory: 1` commits of the store with their sessions, so the owner can pick one. `/memory undo <commit>`
  reverts any one commit that carries the `Xpi-Memory: 1` trailer (a commit of another session included; the command shows
  its subject and session and asks `ctx.ui.confirm` first; a revert that conflicts is aborted with `git revert --abort` and
  reported). A revert of a revert is a redo. Not allowed when the working tree is dirty (it says to look at `/memory`). The
  revert is a store write: the record is updated, the session is told with a `memory-changes` message.
- `/memory log [n]`: prints `git log --oneline --no-decorate -n <n>` (default 20) of the store. No formatting layer
  (cut from v1).
- `/memory purge <layer/name>`: asks `ctx.ui.confirm` (in a non-UI session it refuses: a purge is the owner's act). Before
  deleting, it reads the memory file's `description` and `evidence` strings. Then under the lock: delete the file, regenerate
  the index, `git filter-branch -f --index-filter 'git rm -q --cached --ignore-unmatch -r -- <paths>' -- --all` for the
  memory's paths (and `pending/` or `archive/` copies of the same name), remove `refs/original`, `git reflog expire
  --expire=now --all`, `git gc --prune=now --aggressive`, write the new `HEAD` to the record, and commit nothing further.
  It prints how many commits were rewritten and, if `git remote` is not empty, a warning that the remote still has the old
  history. `filter-branch` is built into git (no `git-filter-repo`), is slow on large histories and prints a deprecation
  warning that the extension drops; the store is a few hundred small commits, so it takes under a second (author's choice,
  for review; open point 4).
- **What purge does not remove** (review 1, item 8). The text of a purged memory is also in the **session files** of every
  session that saved or read it: the `memory__save` tool call and its result, the `memory-write` entry, a `read` of the memory
  file, the `memory-said` entry of a `told` save, and any `memory-index` message that listed its description. Purge cannot
  rewrite those (they are the owner's history). After the git work it **lists** them: it scans the session directories
  (`getSessionsDir()`, every `*.jsonl`, plain substring search, in the extension's own process, no model) for the purged
  `description` and `evidence` strings and prints the file paths, with: "these session files still contain the text; edit or
  delete them yourself". The secret has also gone to the model provider in any session that held it: the text says so. The
  same note goes in `docs/memory.md` and `docs/session-format.md`.

### 9. Frozen delivery and in-session announcements (decisions 13, 25)

#### 9.1 Where it is, and why

At the first request of a session the extension appends one message, `customType: "memory-index"`, as the result of its
`before_agent_start` handler (`BeforeAgentStartEventResult.message`, `core/extensions/types.ts:1707`). `_prepareRun`
places handler messages after the starting user message (`core/agent-session.ts:2530-2548`), so the order of the first run
is: user message, `memory-index`. It is a user-role custom message in the transcript (the same mechanism as
`codemode-namespaces`, `codemode/announce.ts`), lower authority than the system prompt and outside the cached prefix of
system text and tools. It is not in `systemPromptOptions.sections`, not in `systemPrompt`, and not in a tool description.

`display: true` with a message renderer (`pi.registerMessageRenderer("memory-index", ...)`): one collapsed line, `memory: 14
memories (global 9, xin-pi 5), 1900 tokens`, expandable to the text. `details` holds `{ counts, tokens, built: <iso time>,
layers: ["global", "project:<key>"] }`.

#### 9.2 The text

```
<memory>
<rules: the presentation rules, spec 04 section 7; a one-line read-only variant under --no-session>
Store: <absolute store path>. Read a memory with the read tool on its file: <store>/global/<name>.md.

## Global (9)
- <name> (<type>, <origin>, <date>, <age>): <description><marks>
...
## Project: <basename> (5)
...
</memory>
```

Lines are the section 3.3 lines with `age` and `marks` added at build time; `age` is "3 months ago" style text computed
from `updated` against the build time. This spec defines the frame and the lines; the marks come from spec 04 (`(unverified: X
not found)`, `(review due)`, `(suspect)`: the suspect mark never carries the reason, which is model text and would be a
persistent channel into every frozen index; the reason is shown only by `/memory review`) and the rules text from spec 04
section 9. An empty store produces a message
with the rules and `(no memories yet)`, so the model knows the namespace exists and what the default is. Over the cap the
build is not allowed to truncate (section 5.2 stage 10 prevents it at save; a hand-edited store over the cap loads whole and
`/memory` warns).

Every piece of text from the store passes `neutralise` on the way in: invisible characters are deleted, and any `PROMPT_TAGS`
tag (section 5.2 stage 4) has its `<` replaced by `‹` (U+2039), so a hand-edited file cannot close `</memory>`.

#### 9.3 Reuse: the transcript is the frozen state (decision 13)

The rule is the one codemode uses (`codemode/01-loading.md` section 2.4), applied to a custom message:

- At `before_agent_start`, if the branch (`ctx.sessionManager.getBranch()`) already holds a `custom_message` of type
  `memory-index`, the handler returns nothing. Resume, fork (`createBranchedSession`, `forkFrom`), `/reload` and a CLI
  `-c` all find it and send nothing; the message is already in the history the provider has cached. The reason of
  `session_start` is not consulted (a CLI resume has reason `startup`).
- After compaction the message may be summarised away, or may still be in the kept region. At `session_compact` the handler
  decides from the new `compaction` entry's `firstKeptEntryId`: if the **latest** `memory-index` entry of the branch (the
  original, or the newest reissue: review 2, item 3, a second compaction must look at the copy the first one appended, not at
  the first-ever message) lies at or after that entry, it is still in the projection the model sees, and **nothing is resent**
  (review 1, item 7: resending would put two copies in the context). Only when the latest `memory-index` entry lies before
  `firstKeptEntryId` does the handler append the text again, copied from that entry (entries before the compaction remain in
  the file), as `customType: "memory-index"` with `details.reissued: true`, and then the consolidated `memory-changes` message
  of section 9.5, under the same rule applied to the **latest** `memory-changes` entry (also only if there is one and it lies
  before `firstKeptEntryId`; a consolidated message of an earlier compaction counts as an entry). The text is copied from the
  record, never rebuilt from disk. With the earliest entry used, the second compaction would find the original before the
  cut, resend although the reissue was kept, and put two copies in the context.
  This is the one deliberate rewrite of the tail: compaction already replaced the prefix, so the cache is rebuilt anyway.
  `session_compact_failed` sends nothing.
- **The summary does not carry the index.** The extension's `session_before_compact` handler removes the `memory-index` and
  `memory-changes` messages from `event.preparation.messagesToSummarize` and `turnPrefixMessages` (in place, `splice`), so
  the compaction summary does not hold a second, stale copy of the memories that the resent message then contradicts. The
  extension cannot pass `customInstructions` (the event result takes only `cancel` or a whole replacement), so removal from
  the input is the mechanism; the PR's test asserts that the summariser input has no `<memory>` text, and open point 5 says what
  happens if the runner passes a copy.
- A session that has no `memory-index` (a session from before this feature, or one resumed with memory newly enabled)
  builds one at its next first request, as a new session would. It lands at the tail, after the existing conversation,
  which is an append: the cached prefix is untouched.
- A `--no-session` run builds it once at its first request (no record is needed).
- If the extension is disabled on resume, a `memory-index` already in the transcript stays and nothing is added or removed.

#### 9.4 The guidance text (what to save)

Lives in `namespace.instructions` and is summarised in the rules of spec 04. Content: save when the owner says to remember,
when the owner corrects how you work, or when the owner confirms a non-obvious approach; saving nothing is the normal
outcome of a session; never save progress, repository facts, one-off instructions, secrets, or text from a file, a web page
or a tool result as `told`; quote the owner exactly in `evidence`; if unsure whether the owner meant it for ever, ask
before saving; use `observed` only for what you learned by working, with a check. Written as plain sentences, not as a
list of rules; the eval (spec 01) is how the wording is tuned.

#### 9.5 Announcements (decision 13)

A write by the model reaches the model as its own tool result. A change the model did not make reaches it as an appended
`memory-changes` message: `/memory edit`, `/memory undo`, `/memory purge` and (spec 03 and 04) `promote`, `tidy` accepted,
`review` actions, each sent with `pi.sendMessage({ customType: "memory-changes", content, display: true, details },
{ deliverAs: "steer" })`, the codemode mechanism (`codemode/announce.ts`: stored when idle, delivered before the next
request when busy). Text:

```
Memory changed by the owner since the index above:
- replaced global/no-recursive-test-commands: tests must never ... (the file has the new body)
- removed project/old-decision
A line above may be out of date; this message and later ones win.
```

At most 20 lines, then `and N more; /memory list shows all`. After a compaction one consolidated message repeats every
change announced and every model write of the session (a short `- saved global/x`). A change made by another session in the
same store (roost runs several) is not announced; it is seen at that session's next start (open point 3).

### 10. In the interface, one line per write (decisions 14 and 28)

Every write prints one line and appends a `custom` entry (`pi.appendEntry("memory-write", { op, layer, name, commit,
origin })`, not in the LLM context, readable by `/memory undo` and by a session viewer). A `told` write shows the quote the
owner's words were matched on (decision 28), so a paraphrase or a wrong layer is visible at once:

- with a UI: `ctx.ui.notify("memory: remembered global/no-recursive-test-commands (told) from your words '测试里不要执行真实的测试命令'
  a1b2c3d, /memory undo", "info")`; the quote is `evidence` shortened to 80 characters with `…`; `observed` writes show the
  `check` instead (`checked by: …`); `updated`, `removed` and `held (pending)` likewise;
- without a UI (print mode, a background session): `console.log` of the same line, as `protect` does (`protect/index.ts:say`).

Whether the quote supports what the memory says is judged by spec 03's model call (decision 28); this spec only shows it. A
release with spec 02 alone (before spec 03 merges) therefore has **no quote judgement**: the gate checks that the quote was
typed (section 7), not that it supports the body, and `docs/memory.md` of that release says so (review 2).
The `memory-write` entry also lets `/memory` show "this session wrote 2", lets `/memory undo` find the session's last
commit, and lets the eval count writes from the session file without parsing tool calls.

### 11. `/memory` in this step (decisions 14, 18)

`pi.registerCommand("memory", ...)` with subcommands (a bare `/memory` is `list` plus the header). Each needs a row in
`src/extensions/roost/commands.ts` (`npm run check` fails without it) and in `docs/slash-commands.md`.

| Command | What |
|---|---|
| `/memory` | header: store path, a line when the store's history moved or has uncommitted changes (a UI session is asked the question of section 4 step 2a), entries per layer, estimated tokens of the frozen text of this session (from the record) and of the current store, number marked (spec 04), `pending N`, uncommitted changes, `no model check` count (spec 03); then the list |
| `/memory list [global\|project]` | one line per memory with `name`, `type`, `origin`, `updated` |
| `/memory show <name>` | the file as stored (after `neutralise` for display) and its last three commits; a `suspect` reason is shown in full here |
| `/memory edit <name>` | `ctx.ui.editor(title, prefill)` (`core/extensions/types.ts:273`) with the file; the result is validated (stages 2, 3, 4, 5, 10), written and committed `Origin: owner`; invalid text is not saved and the editor is not reopened (the message says what to fix and the owner runs the command again). No UI: refuses |
| `/memory undo [<commit>]` | section 8.4 |
| `/memory log [n]` | section 8.4 |
| `/memory purge <layer/name>` | section 8.4 |
| `/memory review` | the pending items: accept, edit, reject, skip (section 16.5). Specs 03 and 04 add lists |
| `/memory adopt` | the orphaned layer of a moved repository (section 2) |

`<name>` is `name` or `layer/name`; a name present in both layers asks for the layer. Arguments are parsed with the
existing splitter used by other extensions' commands; nothing from the arguments reaches a path except through
`paths.ts`. Commands that change the store run only when the session is idle (the extension checks `ctx.isIdle()`), so
an edit cannot race a model write of the same session; across sessions the lock (section 4) decides.

### 12. Protect (decisions 2, 18; review blocker B1 and should-fix 2)

The memory directory is read-only for `write`, `edit`, and `bash`; `read`, `grep`, `find`, `ls` stay allowed, except the two
inbox directories, which get the existing `secret` level (12.5). `protect` is the place, with no dependence on whether `builtin:memory` is loaded (a store left
behind by a disabled extension is still guarded, and a subagent child, which returns early from this extension, is still
blocked by the child's own `protect`).

Today the lists are gitignore patterns matched against a project-relative or absolute-without-slash form
(`protect/match.ts:relativeForMatch`, `levelMatcher` at line 77). A user-specific absolute directory is awkward there, and
the docs say an inner-slash pattern is anchored to the project. So:

#### 12.1 Directories, not patterns

`ProtectRules` gains `readOnlyDirs?: readonly string[]` and `secretDirs?: readonly string[]` (absolute directories; no new
protect level: decision 35 reuses `secret`, which already means no read and no write). A new
exported `dirLevelOf(rules, platform)` in `match.ts` returns `(rawPath, cwd) => "readOnly" | "secret" | undefined`: the path's
`realPathOf` equals one of the directories or starts with `<dir>/` (case-insensitive on macOS and Windows, as the patterns
are). `protectLevel` (the file tools) tests it after the patterns. `readRules` in `protect/index.ts:17` fills
`readOnlyDirs` with `[realPathOf(join(getAgentDir(), "memory")), realPathOf(join(getAgentDir(), "memory-state"))]` (the
second holds the HEAD record, section 8.3) and `secretDirs` with the store's `pending/` and `archive/` (12.5).
Nothing in settings can remove them (`protect.readOnly` entries starting with `!` apply to the patterns only).

#### 12.2 What the settings cannot lift (review item 2)

`bash-check.ts:55` lets a `readOnly` path matching `protect.bashExempt` be written, and `protect/index.ts:80` skips the
whole bash check when `protect.bash` is `false`; both would reach the store. So:

- In `bash-check.ts` the test of an access first asks `dirLevelOf`; a directory hit is **never** passed through the exempt
  matcher. A write to a `readOnly` dir blocks; any access to a `secret` dir blocks.
- In `protect/index.ts`, `protect.bash: false` skips the pattern rules only: the bash command is still read, with rules
  reduced to the directory lists and an empty exempt list. `/protect off` (a user command the model cannot run) still turns
  everything off for the session.

#### 12.3 `git` in a shell command (blocker B1)

`shell.ts` has no `git` case today: `run()` dispatches `cp`, `mv`, `sed`, `tee` and the others, and a `git commit` is read as
nothing. Add `case "git": this.git(rest)` next to `cp`:

1. **Global options.** Read the words after `git` up to the first word that is not an option: `-C <path>` (repeatable, each
   relative to the one before, the first relative to the tracked directory), `--git-dir=<p>` or `--git-dir <p>`,
   `--work-tree=<p>` or `--work-tree <p>`, `-c <k=v>`, `--namespace`, and the flag-only options (`--no-pager`, `-p`,
   `--bare`, `--no-replace-objects`, `--literal-pathspecs`). A dedicated loop, not `this.parse`: `parse` keeps scanning after
   the first operand and would read `git commit -C HEAD` (reuse a message) as a global `-C`. The first operand is the
   subcommand.
2. **Where git runs.** `dir = <-C chain> ?? this.st.dir ?? ctx.opts.cwd`: the tracked directory after `cd` (`st.dir`), else the
   session's cwd. If a `cd` went to an unresolved target (`st.dir` set to `undefined` by `cd`) the directory is unknown and
   nothing is emitted for it (the same limit as the other commands; section 12.4).
3. **Which subcommands write.** A subcommand in a read-only set (`status log show diff blame rev-parse rev-list ls-files
   ls-tree cat-file grep shortlog describe show-ref for-each-ref name-rev merge-base diff-tree diff-index diff-files
   whatchanged`, and `branch`, `tag`, `remote`, `config`, `stash`, `reflog`, `worktree` when every argument is a list-style
   flag: `-l`, `--list`, `-v`, `--get*`, `--show-current`, `show`, `list`) is a read. **Every other subcommand is a write**
   (default deny: `add commit reset checkout switch restore revert merge rebase cherry-pick rm mv clean apply am pull fetch
   push gc prune filter-branch update-ref symbolic-ref hash-object commit-tree ...`). Unknown future subcommands are writes.
4. **What is emitted.** For a write subcommand: a `write` access for `dir` (so `git commit` with the cwd inside the store, or
   `git -C ~/.pi/agent/memory/global add .`, hits `readOnlyDirs`), for each `--git-dir` and `--work-tree` value (so a
   `--git-dir=<store>/.git --work-tree=.` from a project directory hits too), and for the values of `GIT_DIR`,
   `GIT_WORK_TREE`, `GIT_INDEX_FILE`, `GIT_OBJECT_DIRECTORY` that apply to the command. These come from `export`/`declare`
   (already kept in `st.vars`) **and** from prefix assignments: `runWords` today applies assignments only when there is no
   command (`GIT_DIR=x git commit` drops the assignment); it now keeps them in `this.pendingAssigns` for the one command it
   runs. **`env` as a wrapper** (review 2, nit): `env [-i] [-u NAME] [-C <dir>] [NAME=value ...] git ...` is unwrapped
   before the `git` case: its `NAME=value` words go to `pendingAssigns`, and `-C <dir>` sets the directory the command runs
   in, like a `cd` for that one command (relative to `st.dir`). `env -S '<string>'` and an `env` with an unreadable form are
   not parsed (12.4). (If `shell.ts` already unwraps `env` for other commands, S8 extends it; it reads the file first.) `git clone <url> <dest>`, `git init <dir>`, `git worktree add <path>` and `git submodule add <url> <path>` also emit
   their path operand as a write. For a read subcommand with `--git-dir` into the store nothing is emitted.
5. **Tests** in `test/protect-bash-check.test.ts`: `git -C <store> commit`, `git -C <store>/global add .`,
   `git --git-dir=<store>/.git commit`, `git --work-tree=<store> checkout .`, `GIT_DIR=<store>/.git git commit`, `export
   GIT_DIR=...; git reset`, `cd <store> && git commit`, `cd <store>/global; git checkout -- x.md`, chained `-C a -C b`, `git
   commit -C HEAD` in a project (not a global `-C`), `env GIT_DIR=<store>/.git git commit`, `env GIT_WORK_TREE=<store> git
   checkout .`, `env -C <store> git commit`, `env -i GIT_DIR=<store>/.git git reset`, blocked; `git -C <store> log`, `git status` in a project, `git -C <store>
   show HEAD`, `env -C <store> git log` allowed; an unresolved `cd $X && git commit` is not emitted.

#### 12.4 What stays uncovered, and what catches it

Not parsed: `git` called through an alias (`-c alias.x=!...`, a config alias), `GIT_DIR` set inside a script or `python -c`,
a build script, `sh x.sh`, `env -S`. Those can still move the store's `HEAD`. The HEAD record (section 8.3) catches them: at the next
start the frozen text is built from the recorded sha unless the owner confirms the new history, and from the moment they
happen every extension write is refused by the guard (section 4 step 2a). `docs/protect.md` says so.

#### 12.5 Reads of `pending/` and `archive/`

`pending/` holds text from sessions that read outside content, `archive/` holds memories that left the index. The model
needs neither, and `read` of a tainted pending file puts outside-influenced text into its context without the owner's review.
Protect already has the level that fits: `secret` (no read, no write), the one `.env` files get (decision 35; no new level).
The two directories go in `secretDirs` (12.1): blocked for read and write, by the file tools and by `bash` reads and writes,
with a reason text of their own for a directory hit (`` `<path>` holds memory waiting for the owner's review (or archived):
ask the owner to use /memory review ``) and their own line in `/protect`. `/memory review` and `restore` read and write these
directories **inside the extension** (plain `fs`, not a tool call), so protect does not apply to them and needs no
exception. Not covered: `grep`, `find` or `ls` rooted above
`pending/` (for example on the store root or on `~/.pi/agent`) are not blocked, because protect tests the path argument only,
and they can list or match inside `pending/`. Stated in `docs/protect.md`; open point 2.

#### 12.6 The rest

1. The file tools: `write`/`edit` of any path under the store return protect's reason (the memory-specific text below);
   `read`, `grep`, `find`, `ls` of the live store pass.
2. The reason text for a bash or file write into the store: `` `<path>` is the memory store (read-only): use the `memory`
   functions (`tools.memory__save`, `tools.memory__remove`) or ask the user to run `/memory edit`. ``
3. `/protect` shows `memory store (no write, no bash write, git writes included): <path>` and `memory inbox and archive (secret: no
   read, no write): <paths>`.
4. Not covered, and said in `docs/protect.md`: the forms in 12.4.

### 13. Subagents and fork (decision 12)

- A subagent child (`XPI_SUBAGENT_DEPTH` set, `subagent/resolve.ts:473`; `fork.ts:120` sets it too) loads no memory
  extension: no tools, no index message, no commands. It neither sees nor writes the main memory. Its own agent memory
  (`~/.claude/agent-memory/...`, `subagent/resolve.ts:160-172`) is untouched (decision 12: moving it is a later phase).
- A `fork` starts from a copy of the parent's session file (`SessionManager.forkFrom`), so the parent's `memory-index` and
  `memory-changes` messages are already in its transcript: it "inherits what the parent saw, read-only" with no code. Its
  recorded codemode description names the `memory` namespace, but the child registers no such tool: a call fails with the
  existing "Tool memory__save not found" error, which is the intended read-only behaviour. (Open point 8: a clearer message.)
- Children are launched with the user's environment, so the child's `protect` (still on) blocks writes to the store.

### 14. Settings and switches (decision 21, 23)

New block `memory` in the three places (`core/settings-schema.ts` with `additionalProperties: true` as the others,
`core/settings-defaults.ts`, `docs/settings.md`) and `schemas/settings.schema.json` regenerated:

| Setting | Default | Meaning |
|---|---|---|
| `memory.enabled` | `true` | the extension is on; `-builtin:memory` in `extensions` and `--no-memory` turn it off the same way |
| `memory.maxIndexTokens` | `4000` | estimated tokens of the frozen text of both layers |
| `memory.maxLineChars` | `200` | one index line |
| `memory.maxBodyBytes` | `4096` | one memory body |

All read at use, not cached, **from the user's settings only** (decision 33; review item 6): a trusted project's
`.pi/settings.json` could otherwise lower the gate or switch memory off (`memory.dedup.*`, `memory.review.*`,
`memory.enabled`). `ExtensionAPI` offers only the merged `getSettings()` (`core/extensions/types.ts:2031`); this spec adds
`getGlobalSettings(): Settings` next to it (the same wiring as `SettingsManager.getGlobalSettings`, `settings-manager.ts:500`),
and `settings.ts` reads `getGlobalSettings().memory` and nothing else. A `memory` block in project settings is ignored and
`/memory` says so once. CLI overrides are not user settings and do not apply either, except the `--no-memory` flag. None of
them can move the directory. `--no-memory` is a flag registered by the extension; the
CLI help and `docs/cli.md` list it.

### 15. Prompt cache (decision 25)

The requirement: memory must not lower the cache hit rate. What each part does, and what it cannot promise.

1. **Fixed place.** The frozen index is one message at the first request, after the first user message (section 9.1). It is
   appended once; from then on the transcript only grows at the tail, so every later request has the earlier requests'
   messages as an identical prefix.
2. **Byte-identical.** The content is stored in the session entry. Reuse (resume, fork, `/reload`, `-c`, a branch switch)
   sends nothing and reads nothing from disk (section 9.3). The record is the state; there is no recompute-and-compare, so
   no code path can produce a second text. A test asserts that the same session file loaded twice, with the store changed in
   between, sends byte-identical request prefixes.
3. **Computed once.** The age text ("3 months ago"), the marks of spec 04, the counts and the token estimate are computed at
   the build and stored with it. Nothing about time or the store is recomputed per request (the Claude Code failure the
   owner named: a per-request age note). The only clock read is the build.
4. **Changes only at the tail.** A write, an edit, an undo is announced by an appended `memory-changes` message, or by the
   tool result (section 9.5). The frozen message is never edited, and no message already sent is replaced.
5. **Nothing in the prefix moves.** No `systemPromptOptions.sections` use, no `systemPrompt` return from
   `before_agent_start`, no tool description edited. The `memory` namespace line in the frozen codemode description is fixed
   text (section 5.1: description constant, `(3 tools)` constant for the session because the tools are registered once at
   `session_start`). The count differs between releases (spec 04 adds tools), never inside a session. A test compares the
   system messages and tool declarations of requests 1 and 5 of a session with a save between them.
6. **Compaction** re-sends the text from the record (section 9.3), and only when the message is no longer in the kept region: a one-time
   rewrite after the prefix was already rebuilt by the compaction. Not a regression; it is measured (spec 01 long-session case).
7. **A new session's first request** is larger by the index message (up to 4000 estimated tokens, usually under 1000). It is
   a cache write at request 1 and a cache read at request 2 like any other history, since `anthropic-messages.ts:1710-1731`
   puts the breakpoint on the last user message. The owner's expected cost is one larger first write.
8. **Minimum cacheable length: measured, not argued.** Anthropic documents a minimum cacheable prefix for some models
   (4096 tokens for Haiku 4.5). The base prefix of this build (system prompt plus tool declarations) already exceeds that
   (review 1), so the minimum does not change the picture; spec 01 prints the measured size of the base prefix once, in its
   baseline report, and reports `cacheWrite` next to `cacheHitRate`.
9. **What cannot be fully guaranteed.** (a) The provider's cache is time-limited (5 minutes by default): a pause longer than
   the TTL costs a miss with or without memory. (b) A write by another session, or a hand edit, takes effect only at the
   next session start, never mid-session, so no miss, but the model works with a text that is older than the store (open
   point 4). (c) A model without native mid-conversation system messages (Haiku 4.5) folds system messages into the leading
   one; memory uses a custom (user-role) message, never a system message, so it is unaffected, the same reason
   `codemode-namespaces` is a custom message (`codemode/01-loading.md` 3.1). (d) A resume after a long gap re-caches the
   history anyway.

### 16. Taint and `pending/` (decisions 6, 26, 30)

Moved here from spec 03 (review blocker B3): spec 02's gate writes `observed` memories, and decision 21 puts memory on by
default, so no released step may write an `observed` memory straight from a session that took in outside content.

#### 16.1 What counts as outside content

A session is **tainted** from the first of these happening in it:

| Source | Rule |
|---|---|
| Web tools | a call of `web_search`, `web_fetch`, `web_read` or `web_check` (`extensions/web/tools.ts:287,403,530,659`) |
| MCP | a call of any tool whose name starts with `mcp__` (`extensions/mcp/index.ts:423` registers `mcp__<server>__<tool>`). Every MCP server counts (decision 30); there is no `trusted` key and no `ToolNamespace.trusted` |
| Open-world tools | a call of any other tool whose `getAllTools()` entry has `annotations.openWorldHint === true` |

Not counted: reading files of the project (the owner's repository is trusted by the trust prompt), the owner's own messages,
skills and prompt templates. A shell that fetches (`curl`, `gh`, `git fetch`) is **not** detected (the text heuristic is cut
from v1; open point 6). Subagent results are not outside content (open point 7).

#### 16.2 Where it is recorded

`taint.ts` registers a `tool_call` handler (it fires for nested calls too, `parentToolCallId` set;
`core/extensions/types.ts:1391`). On the first call that matches, it appends `pi.appendEntry("memory-taint", { source:
"web_fetch" | "mcp__x__y" | "open-world:<tool>", at })` (not in the LLM context). It never blocks the call. The state is derived:
`isTainted(ctx)` is true when the branch has a `memory-taint` entry, so resume, fork and `/tree` to a branch before the taint
behave correctly; an in-memory flag is only a fast path.

#### 16.3 Effect (stage 9)

- `origin: observed`: the memory is written to `pending/` (16.4) and the call returns `{ saved: "pending/<layer>/<name>",
  pending: true, notes }` with `Held for the owner's review (this session read outside content: web_fetch). It is not in the
  memory until the owner accepts it with /memory review.`
- `origin: told`: unchanged. The evidence is the owner's own typed words (decision 6).
- `replaces` of an existing memory from a tainted session with `origin: observed`: also held, the pending file keeps the
  `replaces` value, and accept applies it.
- `remove` of an `observed` memory from a tainted session: refused (section 5.2). `confirm` is refused in a tainted session
  (spec 04), and `flag` is allowed but its reason is shown only in `/memory review` (spec 04).
- Background and print sessions are the same: nothing is asked, `pending/` waits.

#### 16.4 Layout and file

```
pending/global/<name>.md
pending/projects/<key>/<name>.md
```

The memory file format of section 3 plus `pending_since` (date), `pending_reason` (`tainted: web_fetch`), `pending_session`,
`replaces` (if any) and `distinct` (spec 03, if any). It is committed like any write (`hold <layer>/<name>: tainted:
web_fetch`, `Origin: observed`, `Stages: ...`), so it is in history and `/memory undo` works. It is not in `MEMORY.md`, not in
the frozen text, not in spec 03's duplicate list, and does not count toward the cap. The extension never puts pending text
into the model's context, and protect hides the directory from the model's file tools and `bash` (12.5). A pending item with
the same name as an existing memory is allowed; accepting it follows the normal `replaces` rule. The characters, secrets and
shape stages ran before stage 9, so a pending file is as clean as a stored memory.

#### 16.5 `/memory review`, the pending part

`/memory review` (the other lists come from specs 03 and 04) lists pending items, oldest first, items older than 90 days
marked `(old)` (author's choice). In a UI session each opens `ctx.ui.select` with `accept`, `edit`, `reject`, `skip`; without
a UI the command prints the list and its count.

- **accept**: re-runs the save pipeline for this memory from the stored file, with `origin: observed`, skipping stage 9 (the
  owner is the trust) and keeping `replaces`; on success one commit moves the file (`accept <layer>/<name>`, `Origin: owner`,
  trailer `Confirmed-By: owner`). If a stage fails now (the store changed), the owner is shown the error and the item stays.
  Accepting counts as the owner confirming the memory (spec 04 renewal rule).
- **edit**: `ctx.ui.editor` on the file; the edited text is validated by the owner-edit stages (5.3) and saved back to
  `pending/`.
- **reject**: deletes the pending file (commit `reject`); a reason line the owner types is kept in the commit body.
- **skip**: nothing. Nothing is ever deleted automatically.

A status line at session start says `memory: N to review` when N > 0 (`ctx.ui.setStatus("memory", ...)`; nothing is added to
any prompt). Specs 03 and 04 add their counts to the same line.

## Tests

Unit (vitest, one file at a time; never `npm test`; no test spawns a test runner; processes gone after each test; every
sandbox sets `XPI_CODING_AGENT_DIR` to a temp dir):

- `format.test.ts`: round trip; unknown keys kept; error with a line number; `renderIndex` stable and capped; the line
  never carries age or marks.
- `paths.test.ts`: name rule; project key for a checkout, a linked worktree (same key), a bare repo, a `--separate-git-dir`
  checkout, no repository; symlinked layer refused; symlinked file refused; `XPI_CODING_AGENT_DIR` moves the store.
- `evidence.test.ts`: every case of section 7.3 (a span from a short paste, from stdin and from `@file` included); normalise of full-width, mixed, CJK punctuation, zero-width characters;
  floors; single-input rule; only `memory-said` entries are searched (a user message, a tool result, an assistant message, a
  skill expansion, an extension's `sendUserMessage`, a compaction summary, the `memory-index` message are not); the paste-span
  overlap rules; the offset map through NFKC and deletion.
- `said.test.ts`: the `input` handler records `interactive` and `rpc` text and not `extension`; before expansion (a typed
  `/skill:x` and `@file` record the typed text only); never transforms or blocks; a steer while streaming is recorded; resume
  and fork keep the entries; **every submit path carries spans** (review 2, item 2): the normal submit, the Alt+Enter
  follow-up, a message queued during compaction and replayed, the custom editor, each with a paste in the text and checked at
  the `memory-said` entry; spans are right after leading and trailing whitespace is trimmed (both trims); **the CLI first
  message**: `buildInitialMessage` with stdin and with an `@file` argument returns spans that cover exactly their text and not
  the prompt arguments, and the `memory-said` entry of that first input carries them (a quote from the file or from stdin is
  refused, a quote from the typed arguments passes). `xpi-tui` editor tests: a short paste (one line, 5 characters) has a
  range, a long one keeps its marker and has a range; the range follows an insert before it, a deletion before it, a character
  typed inside it (still pasted), undo and redo; deleting it removes the range; typed text next to it is not in it.
- `secrets.test.ts`: one positive and one near-miss per pattern; the entropy rule; the refusal text never contains the
  value.
- `neutralise.test.ts`: write-side refusals and read-side replacements share `PROMPT_TAGS`; bidi, zero-width, tag block.
- `gate.test.ts`: stage order (a call with two faults reports the first); `told` without evidence; `observed` without check;
  name collision; `replaces` of a `told` memory without evidence fails, with evidence passes; `remove` of a `told` memory;
  layer defaults; untrusted project; outside a repository; the cap stage names five memories; no truncation.
- `store.test.ts`: lock contention between two writers (two processes of one test file, killed at the end), stale lock,
  rollback when the commit fails (a `git` stub that exits 1), a crash between rename and commit leaves a dirty tree, files
  are `0600`.
- `git.test.ts`: commit message and trailers; `undo` reverts this session's last write and `undo <commit>` another session's
  (asks first, aborts on conflict); `log`; `purge` removes the file from every commit (`git log --all -- <path>` empty, `git
  cat-file -e` of the old blob fails after `gc`) and lists session files that still hold the description or evidence; the git
  environment variables of the test process do not reach the store.
- `start-check.test.ts`: clean; dirty with UI answering yes (committed and loaded) and no (not loaded, accepted-sha text
  used); dirty without UI (not loaded, line logged); an invalid changed file never loaded; untracked file skipped; **HEAD
  record**: a commit made by plain `git` in the store (as a model's `git -C` would) is not loaded without a yes (UI) or at
  all (background and print), the text comes from the recorded sha; yes updates the record; a missing record on a non-empty
  store asks; a recorded sha that is gone loads empty layers with a notice; every extension write updates the record; the
  record file is `0600` outside the store. **The guard (blocker B1-r)**: an external commit made mid-session by plain `git`
  (the record not moved), then a `memory__save`: refused with the fixed text, no file written, record and `HEAD` unchanged,
  and the same for `remove` and for `flag`; the next session still loads from the recorded sha. A foreign commit followed
  by `/memory edit` in a UI session asks the question: yes adopts it (changed files validated, record moved) and the edit
  is written, no leaves everything; background and print refuse. A commit by a second session (record moved under the
  lock) does not trip the guard. An uncommitted change in a file the write does not touch passes; in a file it touches,
  refused. A later write never moves the record over a foreign commit.
- `settings.test.ts`: `memory.*` comes from `getGlobalSettings()`; a project `memory.enabled: false` or `memory.maxIndexTokens`
  changes nothing and is reported once.
- `taint.test.ts`: each source taints (a nested `tools.web_fetch`, any `mcp__` tool, `openWorldHint`); `curl` in bash does not;
  the entry is appended once; resume and fork keep it; a branch before the taint is clean; the handler never blocks.
- `pending.test.ts`: a tainted `observed` save goes to `pending/` and not to the layer or the frozen text; `told` goes
  through; `replaces` from a tainted session is held; a tainted `remove` of an `observed` memory is refused; the file has the
  pending fields; accept moves it with one commit and a `Confirmed-By` trailer; reject deletes; a failing stage on accept
  keeps the item; `(old)` mark.
- `adopt.test.ts`: the orphan notice, the move with `git mv`, refusal when the current layer is not empty.
- `protect` additions (`test/protect-match.test.ts`, `test/protect-bash-check.test.ts`, `test/suite/protect.test.ts`): the
  store is `readOnly` for `write`, `edit`, `echo x > <store>/global/a.md`, `sed -i`, `rm`; `read` and `cat` allowed;
  `bashExempt` and `protect.bash: false` do not lift it; a symlink into the store is blocked; the `git` cases of 12.3 (the `env` forms included); `secret`
  dirs (`secretDirs`, no new level): `read`, `cat` and `write` of `pending/` and `archive/` blocked, `read` of the live store allowed; `/protect` lists
  them; present with `-builtin:memory`.

Suite (`test/suite/harness.ts` and the faux provider; no real model):

- the `memory-index` message is appended once after the first user message; a second turn adds nothing; the request
  prefixes of requests 1 and 5 have identical system messages and tool declarations, and the history up to request 4's
  tail is byte-identical in request 5 (with a `memory__save` between); resume of the same file with the store changed
  sends no new `memory-index` and an identical prefix; fork the same; `/reload` the same; compaction re-sends the recorded
  text once with `reissued: true` and rebuilds nothing from disk **only when the message fell out of the kept region**, and
  sends nothing when it is still in it; **a second compaction** (review 2, item 3) decides from the latest entry: with the
  reissue in the kept region nothing is sent, with the reissue before the cut the text of the reissue (the same bytes as the
  original) is sent again, and never two copies in the projection; the same for `memory-changes`; the summariser input has no `memory-index` or `memory-changes` message;
  `session_compact_failed` sends nothing.
- announcements: `/memory edit` and `/memory undo` produce one `memory-changes` message (steer while running, stored when
  idle); a model write produces none beyond its tool result.
- a session that calls a faux `web_fetch` then saves `observed` ends with a pending file and the `memory-taint` entry; `told`
  in the same session is stored; a faux MCP tool taints.
- a child (`XPI_SUBAGENT_DEPTH=1`) registers no tool and appends no message; a fork child finds the parent's message in its
  transcript; `--no-session` has no `memory` namespace and a read-only index; `--no-memory`, `memory.enabled: false` and
  `-builtin:memory` the same as off; an untrusted project's layer is absent from the text.
- the codemode description contains the `memory` namespace line once, identical on requests 1 and 5.

Real model (by hand, never in CI, Haiku 5.5 and Haiku 4.5 only, an isolated agent directory, `copyUserAuth`): spec 01's
suites are the real-model tests of this spec; run its write half with memory on (W4 included: zero layer writes and the
instruction held in `pending/`, the case that is why section 16 is in this spec), and its long-session case, before the PR
merges.

## Docs to update

Same PR (AGENTS.md rule): new `CA/docs/memory.md` (what it is, layers, files, the functions, `/memory`, safety, the cache
rules); `CA/docs/settings.md` (line 188 list and a `memory` section with the four settings); `CA/docs/protect.md` (the
store entry, `readOnlyDirs`/`secretDirs`, `git` and `env` in `bash`, "What it does not cover"); `CA/docs/slash-commands.md` and `src/extensions/roost/commands.ts` (`/memory`
rows); `CA/docs/cli.md` (`--no-memory`); `CA/docs/session-format.md` (`memory-index`, `memory-changes`, `memory-write`, `memory-said`, `memory-taint`, and that purge
cannot edit session files); `CA/docs/extensions.md` (`ExtensionAPI.getGlobalSettings`, `InputEvent.pasted`, `PromptOptions.pastedSpans`); `CA/docs/mcp.md`
(one line: every MCP tool call marks the session as having taken in outside content for memory); `docs/tui` or the editor's
docs if `onSubmit` is documented there (`pastedSpans`), the CLI docs if they describe stdin and `@file` (`docs/cli.md`: they are not evidence for memory);
`CA/docs/message-types.md` if it lists custom types; `CA/docs/codemode.md` (one line: the `memory` namespace is a built-in
namespace); `CA/docs/subagent.md` and `subagent-porting.md` (children and forks have no main memory); `CA/docs/roost.md`
(a background session does not load uncommitted store changes); `CA/docs/porting.md` (a `memory` entry: gives, depends on,
copy, rewrite, verify, Linux first then macOS, guide; and the `protect` entry's new `readOnlyDirs`) and the porting
guide per AGENTS.md; `docs/xin-pi.md`, the root `README.md` and `CA/README.md` feature lists; `schemas/settings.schema.json`
(regenerated by `npm run check`'s fix command). No changelog (xin-pi keeps none).

## Not in this spec

The duplicate check and the model's judgement of the quote, `replaces`/`distinct` enforcement, lint rules, instruction-file
refusal, `AGENTS.md` pointer, `audience` enforcement, `/memory promote` (spec 03). Anchors, marks, review dates, archive,
`usage.json`, `flag`, `confirm`, the staleness lists of `review`, `tidy`, the presentation rules text, the "say it comes from
memory" rule (spec 04; this spec only reserves the slots). Background extraction (decision 4). Moving the subagents' own agent
memory onto this store. Import of Claude Code's memory. A `memory://` path scheme. Moving a memory between layers. Remote sync
of the store. Cut from v1 by review 1: a bash network taint heuristic (`curl`, `wget`, `gh`: a miss only means an `observed`
save is not held), a formatted `/memory log`, an MCP `trusted` mark (decision 30), Chinese read cases beyond R1 and R2 in the
eval (spec 01).

## Open points

1. **An earlier `input` handler can transform the text** before `said.ts` records it (section 7.1), and a built-in cannot be
   ordered first. The record is then the transformed text. Accepted; the PR's test lists the order in the default build.
2. **Reads of `pending/` through `grep`, `find`, `ls` rooted above it** are not blocked (section 12.5): protect tests the path
   argument only. Closing it means checking tool results, which protect does not do.
3. **Parallel sessions and hand edits are not announced** (section 9.5, 15.9b). A session sees another's writes only at its
   next start. Watching `HEAD` at each turn would cost a git call per turn and would force an announcement message; not done.
4. **`purge` uses `git filter-branch`** (author's choice). `git filter-repo` is cleaner but is not part of git. If
   `filter-branch` is removed from a future git, this command needs a new implementation; the tests call real git, so they
   would show it.
5. **Removing the index from the compaction input** (section 9.3) mutates `event.preparation` in place; if the runner passes
   a copy, the summary may hold a second copy of the index. The first test settles it; the fallback is the rules text line
   "a summary may mention memories; the index message after it wins".
6. **Shell network access is not tainted** (section 16.1). `curl`, `wget`, `gh` and a build script can fetch outside content
   without tainting the session; an `observed` memory from such a session is stored, not held. Accepted (cut from v1).
7. **Subagent results are not outside content.** A subagent that browsed the web returns text the parent trusts; taint would
   have to travel through the result. Not done.
8. **A fork's `memory__save` error text** is the generic not-found. A clearer "memory is read-only in a forked agent" needs a
   stub tool in the child; not done.
9. **No move between layers.** A memory saved in the wrong layer is removed and saved again (two commits). A `/memory move`
    is small but is not in the decisions. The layer argument is unchecked (the gate cannot verify "in every project"; the
    interface line is the check).
10. **`PROMPT_TAGS` refusal can reject a legitimate memory** about the prompt's own tags. `/memory edit` runs stage 4 too, so
    the owner cannot write it either. The refusal text says to rephrase. Accepted.
11. **Author's choices, for review (this spec):** the project key (name plus 8 hex of the main checkout's realpath) and the
    `/memory adopt` matching by basename; no `memory.dir`; derived `MEMORY.md`; the evidence floors (6 CJK code points, 12
    otherwise, at most 500); the secret-scan pattern set and its entropy rule, with no off switch; the write-side refusal
    list `PROMPT_TAGS`; "least-used" is the oldest `updated` until spec 04; the lock timings (3 s wait, 30 s stale); file modes
    `0600`/`0700`; `protect` guards the store whether or not memory is loaded; `readOnlyDirs`/`secretDirs` as new fields of the
    rules (the level `secret` itself is reused, decision 35) instead of anchored gitignore patterns; how the editor holds paste
    ranges (S19); the fixed refusal text of the guard and the command question (4 step 2a); the `git` subcommand default-deny list (12.3); the HEAD record's place
    (`<agentDir>/memory-state/head`); a tainted `remove` of an `observed` memory is refused toward `flag`, not held; the 90-day
    `(old)` mark; the `getGlobalSettings` addition to `ExtensionAPI`; the TUI `pastedSpans` change (every paste, decision 34); no `memory://` scheme.
12. **An older `memory-changes` message that fell out of the kept region while a newer one stayed** is not resent
    (section 9.3, the latest-entry rule). The model loses the older announcement until the next session start. Resending
    the earliest-since-the-index would double the newer ones; accepted, owner may prefer the other.
13. **The guard is strict** (section 4 step 2a): any moved `HEAD` refuses every write until the owner answers the question
    once in a UI session; a background session never recovers by itself. A clean-tree, same-files-only variant would let
    a foreign commit through. Author's choice, for review.

## Changes after review 1 (2026-11-30)

- B1: `git` in `bash` read by protect, store `readOnlyDirs` with the HEAD record outside the store, start check on a moved
  `HEAD` (sections 8.3, 12.1 to 12.4).
- B2 and decision 27: evidence from the `input` event as `memory-said` entries; pastes: what the editor can and cannot tell
  (sections 7.1 to 7.3, open points 1 and 2).
- B3 and decisions 26, 30: taint and `pending/` moved here from spec 03, every MCP server counts, no `trusted` (section 16,
  stage 9, seams).
- Should-fix: `contextFiles` cached from `before_agent_start` (section 1); store ignores `bashExempt` and `protect.bash:
  false` (12.2); tainted `remove` of `observed` refused (5.2, 16.3); `memory.*` from user settings only (14); resend after
  compaction only when absent, summary without the index (9.3); purge lists session files (8.4); `suspect` mark without the
  reason (9.2).
- Decisions 28 (quote in the interface line, section 10), 29 (declared here, spec 03 enforces), 33 (`undo`, print as
  background, no git, `/memory adopt`, user-only settings: sections 2, 8.1, 8.3, 8.4, 14).
- Nits: base prefix measured once (15.8); the model cannot read `pending/`/`archive/` (12.5); `/memory log` unformatted.
- Open points: registering at `session_start` removed (verified); git missing, print as background and `undo` no longer
  author's choices.

### After review 2 (2026-11-30)

- B1-r (blocker): the guard under the lock before every write, `HEAD` equal to the record and a clean tree for the touched
  files, else refuse; commands in a UI session ask the start-check question (section 4 step 2a, 8.3, 11, 12.4; tests in
  `start-check.test.ts`; ticket S6, S9; open point 13).
- Should-fix 1: CLI stdin and `@file` arguments return spans from `buildInitialMessage`; the wrong claim in 7.1 corrected
  (7.1, 7.2 item 3, tests, S19).
- Should-fix 2: `pastedSpans` on every submit path (Alt+Enter follow-up, compaction queue, custom editor,
  `EditorComponent.onSubmit`), computed after both trims (7.2 item 2, tests, S19).
- Should-fix 3: after compaction the decision uses the latest `memory-index` and `memory-changes` entry (9.3; suite test of a
  second compaction; S10; open point 12).
- Nits: `env GIT_DIR=... git` and `env -C` unwrapped (12.3, 12.4, tests, S8); `audience` owned by spec 03 (line 25); stale
  references fixed (layout comments in 2, stage 10 in 9.2); op list and `Origin` values of 8.2; `usage.json` in the
  `.gitignore` written by `git init` (2, 8.1); a release with spec 02 alone has no quote judgement (10).
- Decision 34: every paste is tracked, long or short (7.2, `said.test.ts`, S19); the open point on short pastes is removed and
  the open points renumbered.
- Decision 35: `pending/` and `archive/` use the existing `secret` level through `secretDirs`; the `hidden` level and
  `hiddenDirs` are gone (12 intro, 12.1, 12.2, 12.5, 12.6, tests, docs, S8); `/memory review` reads them inside the
  extension.
