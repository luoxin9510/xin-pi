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
the quote, so a paraphrase is visible at once. A memory that points at a file that is gone, is past its review date or is doubted says so in the index, and one nobody confirms leaves it ([Staleness](#staleness)).

## Layers and files

```
~/.pi/agent/memory/          one git repository
  global/<name>.md           memories for every project
  global/MEMORY.md           derived index (nobody edits it)
  projects/<key>/<name>.md   memories of one repository (worktrees share the layer)
  projects/<key>/MEMORY.md
  pending/                   held for your review (see Outside content)
  archive/                   unconfirmed observed memories (see Staleness)
  usage.json                 read counts (git-ignored)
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
review_after: 2026-12-30
confirmed: 2026-11-30
anchors: ["src/core/side-call.ts"]
suspect: "maybe moved"
---
Tests never execute `npm test`.
**Why:** a test that ran it forked until the machine stalled.
**How to apply:** when writing tests, stub the command.
```

`type` is `user`, `feedback`, `project` or `reference`. `origin: told` means you said it and carries `evidence`;
`origin: observed` means the model learned it by working and carries `check`, one line saying how to verify it. Unknown keys
are kept when a file is rewritten. `review_after`, `confirmed`, `anchors`, `suspect` and `suspect_from` are written by the staleness features (below); a told `user` or `feedback` memory has no `review_after`. A file that does not parse is listed by `/memory list` as unreadable and never loaded.

## The model's functions

Codemode scripts call `tools.memory__save({...})`, `tools.memory__remove({ name, reason, evidence? })`,
`tools.memory__flag({ name, reason })`, `tools.memory__confirm({ name, how })` (see [Staleness](#staleness)) and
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
used memories, fewest reads first (see usage below); nothing is truncated).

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

## Staleness

An outdated memory must not damage the work. Five things keep it in check: anchors, review dates, marks, three verdicts for the
model, and an archive for what nobody confirms. The model is told how to read marks (the rules are the first lines of the frozen
index): check a marked memory before using it, and say that something comes from memory, with its date, when it could not be checked.

**Anchors.** At save the gate looks in the description and body for paths (`src/core/side-call.ts`, a bare file name with a known
extension, an absolute or `~/` path; URLs and globs are skipped) and keeps the ones that exist right now and are a specific source
file, at most 8, as `anchors:` in
the file (relative to the project root for a project memory, absolute with `~` for a global one; a global memory drops relative
ones). A directory, `/tmp` and `/private/tmp` (and anything under them; only these two count as temp, not `os.tmpdir()` elsewhere), a dotfile in the home directory and a common file name (`package.json`,
`package-lock.json`, `README`, `LICENSE`, `COPYING`, `CHANGELOG` (with or without `.md`, `.txt`, `.rst`, `.adoc`; `LICENSE-MIT` style names too; a source file such as `src/README.ts` is a fine anchor), `.gitignore`, `tsconfig.json`, `Cargo.toml`, `go.mod`, `pyproject.toml`,
`Makefile`, `GNUmakefile`, `Dockerfile` in any case) are not anchors: they exist anyway and prove nothing. The save result says `anchors: N`. When a new session starts, each anchor is checked with `stat` (no file is read; at most 200
per start; a check that throws counts as not found). A path that is gone puts `(unverified: <path> not found)` on the memory's line.
An anchor proves only that the path exists, not that the memory about it is right. When you confirm a memory or edit it, the anchors are
taken again from its current words and only paths that exist now are kept, so an `(unverified)` mark does not outlive the verdict.
The model's `memory__confirm` also takes them again, but keeps a stored anchor that is gone: it cannot clear `(unverified)` without
verifying. A start check that runs out of its 200-`stat` budget leaves the rest "not checked" (the `/memory` header shows the
count). Each step has its own 200-`stat` budget: the staleness report, the archive pass and the re-check under the archive lock. An
archive candidate whose anchors were not checked (its step's budget ran out) is not archived; it waits for the next session.

**Review dates.** `review_after` is written at save, by `confirm` and by an edit:

| Memory | Period | Setting |
|---|---|---|
| `project`, `reference` | 6 months | `memory.review.project`, `memory.review.reference` |
| `project`, `reference` whose text has state words | 1 month | `memory.review.state` |
| `user`, `feedback` that you told | none | `memory.review.user`, `memory.review.feedback` (`"never"`) |
| every `observed` memory | 3 months (the shorter if the type has a shorter one) | `memory.review.observed` |

State words are the lint's (now, currently, 现在, 目前, ...) plus in progress, PR open, WIP, pending, blocked on, waiting for, until,
temporary, this sprint, ongoing, 进行中, 待定, 等待, 评审中, 未合并, 临时 (`state-words.ts`). Past `review_after` the line is marked
`(review due)`; a `told` memory stays in the index with the mark, whatever its age. What renews a date: only verification, never a read.

| Event | Effect |
|---|---|
| Every anchor passes at session start, and the text has no state words | the due date moves to the pass day plus the period (recorded in `usage.json`, not committed); applies to `project` and `reference` memories, `told` ones included, and to `observed` ones. **Never** for a memory with state words: a file that still exists says nothing about "PR open" |
| You confirm ("still true" in `/memory review`), edit (`/memory edit`) or restore a memory, or accept a pending item | `confirmed` and `review_after` renewed, `suspect` cleared; one commit |
| The model confirms after a check (`memory__confirm`) | the same, `Origin: model`, the check in the commit body; refused in a session that read outside content |
| `save({ replaces })` | a new `updated` and `review_after`; **unless the body is the same as the replaced memory's** (compared after `\r\n` to `\n` and without trailing whitespace, under whatever name the new memory has): then nothing is renewed (`updated`, `review_after`, `confirmed`, `suspect` and `anchors` stay), the save is not refused, and its note points to `memory__confirm`; a rewrite that changes nothing at all makes no commit |
| A read of the file, the memory being in the index | nothing (the read is counted in `usage.json`) |

**Marks.** A line carries up to three, in this order: `(unverified: <path> not found)` (`+N more` for several), `(review due)`,
`(suspect)`. A marked memory stays in the index; the model verifies it, you resolve it. The mark shows the reason, `(suspect: <reason>)`
(neutralised, one line, at most about 80 characters), when the flag came from you or from a session that had read no outside content;
a flag set in a session that read outside content stays a bare `(suspect)`, since such a reason would be a standing injection channel.
The file records the origin in `suspect_from: owner|session|tainted` (a held flag you accept is `tainted`; choose "edit reason" in `/memory review` to mark it with your own words, which makes it `owner`; a
file without the field shows the bare mark). `/memory review` and `/memory show` always show the reason to you. The age on each line (`today`, `N days ago` up to 13, `N weeks ago` up to 8 weeks, `N months ago` up to 23, then years) and
the marks are computed once when the session's index is built and stored with it: not per request, not on resume. So a long session
works from a text as old as its first request, and a resume shows the marks of its first request however old they are.

**Three verdicts, and a fourth.** When the model finds a memory wrong it saves again with `replaces` (the right value is known), calls
`memory__remove` (it is useless) or `tools.memory__flag({ name, reason })` (it is unsure): the memory gets `suspect: <reason>` (one
line, at most 120 characters, no evidence needed, allowed in a session that read outside content, where it replaces the removal
that session may not make). In such a session the flag of a memory **you told** is held in `pending/` (a held flag) and takes effect
only when you accept it in `/memory review`, since hostile content must not mark your own words as doubtful; flagging an `observed`
memory stays direct. A memory you told still needs your new quote to be rewritten or removed. If it checked and the memory
holds it calls `tools.memory__confirm({ name, how })` (`how`: what was checked, 10 to 200 characters). Each shows as one line to you.
A flag or confirm changes the next session's index, never the running one.

**Archive.** When a new session starts (a persisted one; not `--no-session`), under the lock and in one commit, an `observed` memory
whose last update, confirmation or anchor pass (without state words) is older than `memory.review.observed` plus 30 days moves to
`archive/<layer>/<name>.md` and leaves the index (`archive N memories: unconfirmed since <date>`, `Origin: system`). The 30 days are
the grace in which it shows `(review due)`. `told` memories are never archived. `archive/` is hidden from the model's tools.
A candidate that names paths is not archived on the strength of `usage.json` alone: its anchors are `stat`ed at that moment (inside the
same 200-`stat` budget) and when they all exist it counts as passed today, so a lost or unreadable `usage.json` archives nothing that
is still anchored.
`/memory list archive` shows what is there, `/memory restore <layer/name>` brings one back (confirmed today, one commit); the model
cannot restore. A running session that has the memory in its frozen text keeps it until it ends and cannot read the moved file.

**Usage.** `<store>/usage.json` (git-ignored, written atomically through a temp file of its own per write; two sessions can lose a
count) holds a session counter and per memory `reads`, `sessionsRead` (each session counted once, a `/reload` included), `lastRead`,
`lastReadSession`, `firstSession` and `anchorPassed`. A file that cannot be parsed is never written over: the counts pause, you get one
notice, and removing the file starts them again. The entry of a memory that is removed, replaced under another name, purged, archived or
tidied away is dropped, so a new memory of the same name starts from nothing. A `tool_call` observer counts a `read` of a memory file of a
loaded layer (also a nested call of a script, and a symlinked path); it never blocks or changes the call and appends nothing to the
session. `grep`, `ls` and `bash cat` are not counted. Usage is a signal, never a reason to change a memory by itself: it orders the
"least used" memories the cap error names, fills the "not read in the last N sessions" list (N is `memory.review.unusedSessions`,
counted from the session of the last read, or from the first session that listed a memory nobody has read), and is shown to
`tidy`'s model.

**`/memory review`** after the pending items and the no-model-check list: failed anchors (computed when you run it, so a fixed path
is gone from the list), suspect memories with the model's reason, review due (oldest first), never read in the last
`memory.review.unusedSessions` (20) sessions, recently archived (30 days). Each opens a picker: still true, edit, remove, skip
(restore, skip for an archived one). Without a UI the five lists are printed with counts. The status line at session start sums
`N to review, M unverified` (UI sessions only).

**`/memory tidy`** (you run it, in an interactive session; never by itself, never by the model). It sends every memory of both layers
(frontmatter, body, marks, reads, and a suspect reason) to `memory.tidy.model` (default `haiku`, up to 60 per call, cost recorded as
`ext:memory-tidy`, a side call that does not touch the conversation's cache) and asks for **merges and removals only**. A branch and a
worktree of the store (`<agent dir>/memory-tidy/<date-time>`, branch `tidy/<date-time>`) get one commit per valid op (`Origin: tidy`);
an op that fails the shape, character, secret or size checks, names an unknown memory, or is a rewrite is dropped and reported. A
`told` memory's body, and every memory's name, type, origin and evidence, never change; a merge removes the others (their text stays
in git history), and only an `observed` survivor may take a new description and body. You accept or drop each op (with a diff to
view; Esc ends the review and discards the proposal, and each op names whether its memories are `told` or `observed`), then choose
merge (a fast-forward, under the lock, only if the store did not move; then the model sees a `memory-changes` message), keep (the
worktree stays, its path is printed) or discard. The proposal is built on the commit the store was at when the memories were read
(they are read as committed there, the worktree is made from it, and the merge checks the store is still there), so a change made
meanwhile is never overwritten: run tidy again. The worktree and branch are removed on every way out except keep, an error included.
The store's working tree is untouched until the merge.
Text of your memories goes to the tidy model: that is the one place bodies are sent.

## A promise to remember with nothing saved

The model is told to call `memory__save` in the same turn in which it says it will remember something. When it does not, the
extension notices. After each prompt (including its automatic retries and stream recoveries; an end that will be retried is skipped) it looks at the assistant's visible
text for a claim to remember ("I'll remember", "I will remember", "I've noted", "noted for next time", "I'll keep that in
mind", "记住了", "我会记住", "记下了", "以后都按", "下次会先…", and a few more; the table is `CLAIM_PATTERNS` in `claim.ts`). Text
in quotation marks (double, single or typographic), backticks or a `>` block is skipped (your own words may contain the
phrase), and so is a clause with a negation ("I won't remember", "I can't promise I'll remember", "不会记住"); `but`, `但`,
`不过` and `;` start a new clause. Detection is by keyword, so it can also fire on a sentence like "I'll remember to run X
first", which is not a promise to remember across sessions; the reminder says to ignore it then. If no `memory__save` succeeded in the run
(saved or held for your review counts; refused does not; a save or a claim made before a retry still counts; a reply that ended in error, abort or truncation is not counted, and a truncated final reply is skipped because compaction may retry it), you get one interface line: `memory: the reply said it will remember
something, but nothing was saved`, and the next prompt carries one short appended `memory-reminder` message that asks the
model to save it now if it was such a promise, or to correct what it said. The reminder is appended after your next message like a `memory-changes`
message; the frozen index is never rebuilt, so the prompt cache prefix does not move. No model call. It fires at most once per
run, never in a subagent child or with `--no-memory`; when memory is read-only (protect off, or `--no-session`) the line says
so and no reminder is sent, since the model could not save anyway.

## What the model sees: the frozen index

At the first request of a session the extension stores one message (`memory-index`) **before** your first message, so your request is the last input of the first turn: the
presentation rules (how to treat told and observed memories, marks, and when to say a fact comes from memory; the text is `RULES` in `inject.ts`) and one line per memory of both layers (name, type, origin, date, age, description, marks). It is **frozen**:
the text is stored in the session file and never rebuilt. Resume, fork, `/reload` and `-c` find it in the transcript and send
nothing; a compaction re-sends the recorded text (the same bytes) only when the latest copy fell out of the kept region, and the summary does
not hold a copy. Whenever the index is re-sent, the changes made since follow it as one consolidated `memory-changes` message (the
model's own writes and every earlier changes message, once each); when the index is kept, the consolidated message is sent only if a
record of a change fell out of the kept region. Ages and marks are computed once, when the text is built, and stored in the message's `details.marks`. A change made during the session reaches the model as its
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
| `/memory` | Header (store path, entries per layer, frozen and current size, pending, failed and not-checked anchors, suspect, review due, reads, no model check, writes of this session; a line when the store changed outside the program) and the list. With `--no-memory` it only says memory is off |
| `/memory list [global\|project\|archive]` | One line per memory; `archive` lists the archived ones |
| `/memory show <name>` | The file, its last three commits (`name` or `layer/name`) and the suspect reason, if any |
| `/memory edit <name>` | Edit the file in the editor; the result must pass the shape, character, secret and size checks; one commit, `Origin: owner`; announced to the model |
| `/memory undo` | Undo this session's last write; with `<commit>` any commit that carries the trailer (asks first). Only the memory files that commit touched go back to their earlier state and the index is rebuilt from the files, so an older commit can be undone after later writes to other memories; it is refused when a later commit changed the same memory |
| `/memory log [n]` | `git log --oneline` of the store |
| `/memory purge <layer/name>` | Remove a memory from the store **and from its git history** (one `git filter-branch` index filter, reflog expiry, `gc`; the message reports the number of rewritten commits); needs a UI and a yes |
| `/memory review` | The pending items (a held flag shows the model's reason: accept marks the memory `suspect`, edit reason marks it with your own one-line reason, reject leaves it): accept (one commit, `Confirmed-By: owner`; the checks run again), edit, reject, skip; then the memories saved with no model check: edit, remove, skip (a skip writes nothing, so the memory is listed again next time); then the [staleness lists](#staleness) |
| `/memory restore <layer/name>` | Bring an archived memory back, confirmed today (one commit, `Origin: owner`) |
| `/memory tidy` | Propose merges and removals in a worktree of the store; you accept op by op, then merge, keep or discard ([Staleness](#staleness)); needs a UI |
| `/memory promote <name>` | Turn a memory that proved itself into a rule: pick the instruction file (only `AGENTS.override.md`, `AGENTS.md` or `CLAUDE.md` in the project root (the git top directory of the working directory) for a project memory, or in the agent directory for a global one, default `AGENTS.md`; a symbolic link is refused), edit the drafted bullet (the description and its **How to apply:** line), and it is appended under `## Rules from memory`; only then the memory is removed (commit `promote ...` with `Promoted-To` and, for a told memory, your quote as `Evidence`). A project file is left uncommitted for you to review; it needs a trusted folder. If the file already says it, only removal is offered. The model cannot promote |
| `/memory adopt` | Move the older project layer of a moved repository to the current key |

Commands that change the store run only when the session is idle. `purge` cannot rewrite session files: the text of a purged
memory is also in every session file that saved or read it (the tool call and result, the `memory-write` entry, a `read`, the
`memory-said` entry, the `memory-index` message), and the provider received it in those sessions. After the git work the command
**lists** the session files under the sessions directory that still contain it; edit or delete them yourself. A store with a
git remote still has the old history there.

## Settings and switches

`memory.enabled` (default on), `memory.maxIndexTokens` (4000), `memory.maxLineChars` (200), `memory.maxBodyBytes` (4096),
`memory.dedup.enabled|model|timeoutMs|overlap`, `memory.instructionOverlap`, `memory.review.project|reference|state|observed|user|feedback|unusedSessions` and `memory.tidy.model` (see [Settings](settings.md#memory))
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
`runtime.ts`, `index.ts`, and for staleness `anchors.ts`, `review.ts`, `state-words.ts`, `staleness.ts`, `archive.ts`, `verdicts.ts`,
`usage.ts`, `usage-hook.ts`, `live.ts`, `tidy.ts`). Tests, run singly from `packages/xpi-coding-agent`: `test/memory-units.test.ts`,
`test/memory-store.test.ts`, `test/memory-checks.test.ts`, `test/memory-staleness.test.ts`, `test/memory-tidy.test.ts`,
`test/suite/memory.test.ts`, `test/suite/memory-staleness.test.ts`. The measuring tool is the [memory eval](subagent.md#measuring-memory-the-memory-eval).
