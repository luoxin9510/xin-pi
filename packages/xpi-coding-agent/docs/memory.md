# Long-term memory

The built-in `memory` extension keeps what you would otherwise have to tell the agent again: how you want it to work,
corrections you made, and decisions about your projects that the repository does not record. It is on by default. You say
"remember that ...", a file appears in `~/.pi/agent/memory/`, committed to git, shown as one line in the interface, and
undoable. The next session starts with the index of what was saved.

Memory is not a progress log, not a place for facts the repository already records (the code, `git log`, `AGENTS.md`), and
not for anything only the current session needs. Saving nothing is the normal outcome of a session. There is no background
extraction: the session's model writes only when you say to remember, correct how it works, or confirm an approach.

Before anything is written the gate checks what the model saves against what is already known: the other memories
(a repeat or the opposite, and whether your quoted words support it), the instruction files the session loaded
(`AGENTS.md` and the like), and the memory's own shape. A save that fails says why and what to do. The interface line shows
the quote, so a paraphrase is visible at once. The staleness marks (anchors, review dates) are not in yet.

## Layers and files

```
~/.pi/agent/memory/          one git repository
  global/<name>.md           memories for every project
  global/MEMORY.md           derived index (nobody edits it)
  projects/<key>/<name>.md   memories of one repository (worktrees share the layer)
  projects/<key>/MEMORY.md
  pending/                   held for your review (see Outside content)
  archive/                   reserved
```

`user` and `feedback` memories default to the global layer, `project` and `reference` memories to the current project. Your
words ("in every project", "only in this repository") override that. Outside a git repository only the global layer exists.
In a project you have not trusted the project layer is neither read nor written. The directory cannot be moved by a
repository's settings; `--agent-dir` and `XPI_CODING_AGENT_DIR` move it with the agent directory.

The project key is `<repository name>-<8 hex>`, where the hash is of the real path of the main checkout (`git rev-parse
--git-common-dir`). A moved or renamed checkout therefore gets a new key; `/memory adopt` moves the older layer of the same
name over to it.

A memory file is a small frontmatter and a Markdown body (at most `memory.maxBodyBytes`, 4096):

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

`type` is `user`, `feedback`, `project` or `reference`. `origin: told` means you said it and carries `evidence`;
`origin: observed` means the model learned it by working and carries `check`, one line saying how to verify it. Unknown keys
are kept when a file is rewritten. A file that does not parse is listed by `/memory list` as unreadable and never loaded.

## The model's functions

Codemode scripts call `tools.memory__save({...})`, `tools.memory__remove({ name, reason, evidence? })` and
`tools.memory__list({ layer? })`; `await describeNamespace("memory")` shows the guidance. `save` takes `name`, `description`,
`body`, `type`, `origin`, `evidence` (told), `check` (observed), `layer` (only when you said where it applies) and
`replaces` (the memory this one rewrites), `audience` (required for a project memory) and `distinct` (see
[Duplicates](#duplicates-and-the-quote)). Each call that fails throws an error whose text says what to change.

The gate checks, in order: the layer; the shape (name rule `[a-z0-9-]`, one-line description, body size, evidence or check
by origin); the index line (at most `memory.maxLineChars`, 200); characters (control, invisible and bidi characters, the
Unicode tag block and text that imitates the prompt's markup such as `</memory>` are refused); secrets (private keys, cloud and
API tokens, GitLab tokens, JWTs, bearer tokens, passwords in URLs, `password=` assignments, "the password is ..." in words, a 32 to 64 digit hex
string next to the word key, token or secret, and long random strings that mix digits and letters (an identifier of letters only is fine) are refused, and the
refusal never repeats the value; there is no switch to turn the scan off); the evidence; the replace rules (a name that exists
needs `replaces`; a held (pending) save never overwrites an item with the same name that waits for your review; a `told` memory can only be rewritten or removed with a new quote from you); [lint](#lint); [audience](#audience); the [instruction files](#instruction-files); the [duplicate check](#duplicates-and-the-quote); outside content (below); and the
cap on the frozen index (`memory.maxIndexTokens`, 4000 estimated tokens: over it the save fails and names the five least
recently updated memories, nothing is truncated).

### Lint

Rules that need no model, all reported at once. A `feedback` memory needs a `**Why:**` and a `**How to apply:**` line. A
`project` memory that says how things are now (a state word: now, currently, at the moment, 现在, 目前, 正在, 当前, ...) needs an
absolute date (`2026-11-30`, `2026年11月`, `2026/11/30`); a timeless fact needs none. `project` and `reference` memories may not
use relative time ("yesterday", "last week", 昨天, 最近): it will mean nothing later (compounds such as 最近邻 are fine). A
`project` memory may not look like a task progress log: at least two lines that start with a checkbox, `TODO`, `WIP`,
`Step 3`, `待办：` or `进度：`. Other types, a single such line and words like "in progress" pass. The word lists are in
`lint-words.ts`.

### Audience

A project memory carries `audience`: `owner` (your own preference or knowledge, true whoever else works on the repository) or
`everyone` (a rule any contributor should follow). `everyone` is refused: the model is told to propose the line for the
project's instruction file (the first of `AGENTS.override.md`, `AGENTS.md`, `CLAUDE.md` that the session loaded from the
project root, else `AGENTS.md`) and not to save it. A global memory is yours by definition and `audience` is ignored.

### Instruction files

A memory is refused when the instruction files the session loaded already say it: the text is cut into sentences (those with
fewer than 20 letters and digits are skipped, so short rules such as "Do not run the release." never count), and when at least
`memory.instructionOverlap` (85 percent) of a sentence's character 4-grams occur within three adjacent lines of a file, for at
least half of the counted sentences, the save fails and quotes the file's line. This
works for Chinese, English and mixed text without a tokeniser. With `--no-context-files` the check passes.

### Duplicates and the quote

A save is checked by **one side model call** (`memory.dedup.model`, default `haiku`; the cost is recorded as usage
`ext:memory`). It sees the new memory, your quoted words for a `told` memory, and the index lines (name, type, description,
never the bodies) of both layers, without the memory `replaces` names. Each field travels in a block tagged with a random id
that the memory text cannot know, and a memory whose name, description or body has a line that is one of those block tags (`<new_memory`, `<owner_words`, `<existing_memories`, open or close) is refused. The reason the judge gives is English, at most
120 characters, and is cleaned before it is shown. It answers two things. First, whether the quote
supports the memory: a quote that does not (the memory says more than you did) fails the save with the reason. Second, whether
the memory repeats or contradicts a saved one: the save then fails with the old text, and the model either passes `replaces`
(you changed your mind, or it is the same memory improved) or `distinct` with one sentence on why both should stay (recorded
in the commit as `Distinct-From`). A `told` save always makes the call, an `observed` save only when something is saved to
compare with.

The call is a side call with its own request, session id and no prompt cache (like compaction), so it does not touch the main
conversation's cache; only the tool result, a few lines, joins the conversation.

When the call cannot run (offline, no credentials, no matching model, a timeout of `memory.dedup.timeoutMs`, a bad answer) or
`memory.dedup.enabled` is `false`, **word overlap only warns and the save goes through**: a note tells the model which
existing memory looks similar, the quote is not compared with the memory, and the commit carries `Stages: no model check`.
`/memory` shows the count and `/memory review` lists those memories (edit, remove or skip) until they change; the list looks
at the whole history of the memory files. If the judge names a memory that does not exist but supports the quote, only the
duplicate part falls back and the quote is not marked unchecked.

**In a session that took in outside content** (see below) the quote judgement is the only check that the text did not
speak in your name, so a `told` save is **refused** when it did not run (any failure of the call, an abort, no `ctx.complete`,
`memory.dedup.enabled: false`): say it again in a session without outside content.

### Evidence

A `told` memory must quote your words. The extension records the text you typed from each `input` event (a `memory-said`
entry in the session file) and the quote must be found in **one** such input. Case, spacing, punctuation and full-width forms
do not matter. At least 6 characters when the quote has Chinese, Japanese or Korean characters and 12 otherwise, at most 500.
Not evidence: tool results, files and `@file` contents, skill and prompt-template expansions, messages an extension sent,
the compaction summary, and anything you pasted (every paste is tracked, long or short; evidence that overlaps a pasted
span does not count). Text piped on stdin or named with `@file` on the command line counts as pasted. Text you paste inside
`$EDITOR` is not recognised (see [Pasted text](extensions.md#input-events)). A session without that record (started before
the feature, or with memory off) cannot save `told` memories; the error says to save as `observed` or start a new session.

### Outside content

A session is marked (a `memory-taint` entry) from the first call of a web tool (`web_search`, `web_fetch`, `web_read`,
`web_check`), of **any** MCP tool (there is no `trusted` setting), or of a tool annotated `openWorldHint`. From then on an
`observed` save, and an `observed` rewrite, is written to `pending/` and not to the memory: `/memory review` lists the items
and you accept, edit, reject or skip each one. A tainted session may not remove an `observed` memory. A `told` memory is
unaffected: the quote is what you typed. A shell that fetches (`curl`, `gh`) is not detected. Protect hides `pending/` and
`archive/` from the model's file tools and `bash`.

## What the model sees: the frozen index

At the first request of a session the extension stores one message (`memory-index`) **before** your first message, so your request is the last input of the first turn: the
presentation rules and one line per memory of both layers (name, type, origin, date, age, description). It is **frozen**:
the text is stored in the session file and never rebuilt. Resume, fork, `/reload` and `-c` find it in the transcript and send
nothing; a compaction re-sends the recorded text (the same bytes) only when the latest copy fell out of the kept region, and the summary does
not hold a copy. Whenever the index is re-sent, the changes made since follow it as one consolidated `memory-changes` message (the
model's own writes and every earlier changes message, once each); when the index is kept, the consolidated message is sent only if a
record of a change fell out of the kept region. Ages are computed once, when the text is built. A change made during the session reaches the model as its
own tool result (a model write) or as an appended `memory-changes` message (`/memory edit`, `undo`, `review`), never as an
edit of the first message. Nothing about memory is in the system prompt. The codemode tool description gains one built-in line, `- memory: ...`, for the
namespace; it is part of the frozen description and the same on every request, so memory does not change the prompt cache prefix after the
first request. The one cost is that the first request is larger by the index.

The text from the store passes `neutralise`: invisible characters are deleted and prompt-markup tags have their `<` replaced.
A store that is over the cap because of a hand edit loads whole. In a `--no-session` run the index is read-only and there is no
`memory` namespace. A subagent child neither sees nor writes the main memory; a fork inherits the parent's index message and
cannot write.

## The store and git

Every write is one commit with the trailers `Xpi-Memory: 1`, `Session`, `Origin` and `Stages`, under a lock
(`<store>/.lock`, 3 s wait; stale after 30 s when its process is gone, and after 10 minutes whatever the pid), written atomically (temp file, `fsync`, rename) with modes `0600`/`0700`; a failed
step restores the earlier bytes. `git` must be installed, otherwise memory is off with a notice. The extension's git calls drop
the session's `GIT_DIR` and related variables and use a fixed identity, no signing and no hooks.

The extension keeps a record of the last `HEAD` it wrote in `~/.pi/agent/memory-state/head` (outside the store). **Before every
write**, under the lock, it requires `HEAD` to equal the record and the files it touches to have no uncommitted changes;
otherwise the write is refused and nothing is written. So a commit made behind the extension's back (a script, a `git` call
protect did not read, you) is never absorbed into the record by a later write. Another running session moves the record under
the same lock and does not trip it. A command in an interactive session does not just refuse: it shows the commits and files
and asks whether to accept them.

**At session start** (only when the session has no `memory-index` yet) the store is checked the same way. History that moved
or uncommitted changes are an edit of yours only when you confirm: an interactive session asks once (yes validates the files,
commits them as `Origin: owner` and loads them; no loads the recorded commit), a background, print or `--no-session` run does
not load them and leaves the question for the next interactive session. The frozen text is built from the accepted commit
(`git show`), never from the working tree. An invalid file (unparseable, over the caps, a secret, prompt markup) is never loaded.

## /memory

| Command | What it does |
|---|---|
| `/memory` | Header (store path, entries per layer, frozen and current size, pending, no model check, writes of this session; a line when the store changed outside the program) and the list. With `--no-memory` it only says memory is off |
| `/memory list [global\|project]` | One line per memory |
| `/memory show <name>` | The file and its last three commits (`name` or `layer/name`) |
| `/memory edit <name>` | Edit the file in the editor; the result must pass the shape, character, secret and size checks; one commit, `Origin: owner`; announced to the model |
| `/memory undo` | Undo this session's last write; with `<commit>` any commit that carries the trailer (asks first). Only the memory files that commit touched go back to their earlier state and the index is rebuilt from the files, so an older commit can be undone after later writes to other memories; it is refused when a later commit changed the same memory |
| `/memory log [n]` | `git log --oneline` of the store |
| `/memory purge <layer/name>` | Remove a memory from the store **and from its git history** (one `git filter-branch` index filter, reflog expiry, `gc`; the message reports the number of rewritten commits); needs a UI and a yes |
| `/memory review` | The pending items: accept (one commit, `Confirmed-By: owner`; the checks run again), edit, reject, skip; then the memories saved with no model check: edit, remove, skip (a skip writes nothing, so the memory is listed again next time) |
| `/memory promote <name>` | Turn a memory that proved itself into a rule: pick the instruction file (only `AGENTS.override.md`, `AGENTS.md` or `CLAUDE.md` in the project root (the git top directory of the working directory) for a project memory, or in the agent directory for a global one, default `AGENTS.md`; a symbolic link is refused), edit the drafted bullet (the description and its **How to apply:** line), and it is appended under `## Rules from memory`; only then the memory is removed (commit `promote ...` with `Promoted-To` and, for a told memory, your quote as `Evidence`). A project file is left uncommitted for you to review; it needs a trusted folder. If the file already says it, only removal is offered. The model cannot promote |
| `/memory adopt` | Move the older project layer of a moved repository to the current key |

Commands that change the store run only when the session is idle. `purge` cannot rewrite session files: the text of a purged
memory is also in every session file that saved or read it (the tool call and result, the `memory-write` entry, a `read`, the
`memory-said` entry, the `memory-index` message), and the provider received it in those sessions. After the git work the command
**lists** the session files under the sessions directory that still contain it; edit or delete them yourself. A store with a
git remote still has the old history there.

## Settings and switches

`memory.enabled` (default on), `memory.maxIndexTokens` (4000), `memory.maxLineChars` (200), `memory.maxBodyBytes` (4096),
`memory.dedup.enabled|model|timeoutMs|overlap` and `memory.instructionOverlap` (see [Settings](settings.md#memory))
are read from your **user** settings only; a `memory` block in project or command-line settings is ignored and `/memory` says so
once ([Settings](settings.md#memory)). `-builtin:memory` in your **user** `extensions` list, `memory.enabled: false` and `--no-memory` (one run) turn the
extension off: no tools and no index; `/memory` stays registered and says memory is off. `-builtin:memory` in a repository's
settings is ignored (the session says so), like the `memory` block. Subagent and fork children return at once. `--no-session` runs get the
read-only index. Print (`-p`) and background runs cannot answer the start-check question, so they do not load uncommitted
changes.

The store directories and the sessions directory are guarded by [protect](protect.md#registered-directories) whether or not the memory
extension is loaded. The model's saves and removals need protect to be loaded and on: with `-builtin:protect` or after `/protect off` the
memory is **read-only** to the model (the index says so, a save fails, and you get one line saying why); your `/memory` commands still
work. The sessions directory (also a custom one from the `sessionDir` setting or `--session-dir`, which protect registers itself) is read-only to the file tools because the transcript is the evidence of what you typed.
The frozen index's "read-only in this run" note reflects protect's state on the first turn and stays as recorded; a save or removal checks protect live on every call, so turning protect on or off later changes what works, not what the index says.

## Roost

A reply you send from the roost hub reaches the session as an `input` with `source: "extension"`. Memory does not count it as
something you typed (it is not evidence for a `told` memory): the hub does not track pastes, so it cannot tell your typing from a
paste. Reply in the session itself when you want the model to save what you say. This will change when the hub tracks pastes.

## Files

Source: `src/extensions/memory/` (`paths.ts`, `format.ts`, `neutralise.ts`, `secrets.ts`, `evidence.ts`, `said.ts`, `git.ts`,
`store.ts`, `gate.ts`, `lint.ts`, `lint-words.ts`, `audience.ts`, `instruction-files.ts`, `dedup.ts`, `overlap.ts`,
`nomodel.ts`, `promote.ts`, `errors.ts`, `startcheck.ts`, `taint.ts`, `pending.ts`, `inject.ts`, `commands.ts`, `settings.ts`,
`runtime.ts`, `index.ts`). Tests, run singly from `packages/xpi-coding-agent`: `test/memory-units.test.ts`,
`test/memory-store.test.ts`, `test/memory-checks.test.ts`, `test/suite/memory.test.ts`. The measuring tool is the [memory eval](subagent.md#measuring-memory-the-memory-eval).
