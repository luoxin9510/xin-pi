# xpi-memory: architecture plan (draft for the grill, 2026-11-30)

Status: a plan, not a spec. Nothing here is decided; the open decisions are listed at the end and go to the owner in
the grill. Research is in `research/01`–`05`; the discussion page is `xpi-memory-research.html` (Q1 to Q9).

Written against main `c5481965b`: codemode is the only mode, the tool description is frozen before the first request,
later changes arrive as appended messages (`codemode-namespaces`), `protect` checks `write`, `edit` and `bash` by path,
templates exist, shadow-git is gone.

## 1. What it is for

The main session stops needing the same things said twice: the owner's preferences, corrections of how the agent
works, and project decisions that cannot be read from the repository. Not for: progress of a long task (graph and
`/continue` own that), facts the repository already records, anything that only matters to the current session.

The two risks the design is built around, in the owner's words:

- A. How do we make sure the right things are written?
- B. How do we stop an outdated memory from damaging the work?

Neither can be guaranteed by prompt wording. The plan treats both as engineering problems: narrow the paths, make the
extension check what it can check mechanically, make every write visible and reversible, and measure with an eval.

## 2. Parts

```
                       ┌──────────────── builtin:memory ────────────────┐
 script:               │ gate        validate, evidence, dedup, secrets  │
 memory.save/remove ──▶│ store       files, index, atomic write, git     │──▶ ~/.pi/agent/memory/
                       │ anchors     extract at write, check at start    │      global/  projects/<key>/
 session start ───────▶│ inject      frozen index + appended changes     │      pending/  usage.json
 tools.read(memory) ──▶│ usage       when a memory was read              │
 /memory … ───────────▶│ commands    list, show, edit, undo, review, tidy│
                       └─────────────────────────────────────────────────┘
 protect: the memory directory is readOnly for write, edit and bash; only the gate writes
```

- **Store.** `~/.pi/agent/memory/` is one git repository. `global/` holds what follows the owner everywhere;
  `projects/<key>/` holds one project's memories, keyed by the main checkout root (linked worktrees share it). Each
  layer is `MEMORY.md` (index, one line per memory) plus one file per memory. Not in the project repository. A
  repository's settings cannot move the directory; an untrusted project's layer is neither loaded nor written.
- **Gate.** The only writer. A codemode namespace `memory` with `save` and `remove` (and `list`). One call validates,
  writes the file, updates the index line, commits. Direct `write`/`edit`/`bash` on the directory is blocked by a
  default `protect` entry (possible for bash since #185) with a hint to use the functions.
- **Inject.** At the first request the index of both layers is frozen into the prompt (same rule as the codemode
  description: computed once, reused from the transcript on resume and fork). Details are read on demand with
  `tools.read`. A save or remove during the session is announced with an appended message, never by rewriting the
  frozen text. The frozen text is an appended message at the first request, not a prompt section (section 9, item 8).
- **Commands.** `/memory` list and show; `edit`; `undo` (git revert of the last write); `log`; `review` (the pending
  inbox and the suspected-stale list); `tidy`.
- **Subagents.** A child (depth > 0) gets no main memory and cannot write it; `fork` inherits what the parent saw,
  read-only. The existing per-agent memory keeps working; moving it onto the same store code is a later phase.

## 3. One memory

```markdown
---
name: no-recursive-test-commands
description: tests must never run the real test command; it once fork-bombed the machine
type: feedback            # user | feedback | project | reference
origin: told              # told | observed
evidence: "测试里不要执行真实的测试命令"   # the owner's words, checked against the session
session: 01a2…            # where it was written
created: 2026-11-30
updated: 2026-11-30
review_after: 2027-05-30  # optional; project and reference get a default, user and feedback do not
anchors:                  # optional; filled by the extension
  - path: packages/xpi-coding-agent/test/delegation/run.ts
---
The fact. For feedback and project: **Why:** … **How to apply:** …
```

## 4. Risk A: the right things get written

What goes wrong, and what stops each one.

| Failure | Stopped by |
|---|---|
| The model misread the owner, or generalised a one-off instruction | Evidence check (4.1); visible write and undo (4.5); eval (4.7) |
| Text from a web page, a file or an MCP result gets itself remembered | Evidence check: only the owner's own messages count; taint rule (4.2) |
| A second memory that repeats or contradicts an existing one | Similar-memory check at save (4.3) |
| Something the repository already records, session state, a progress log | Type rules and lint (4.4); eval |
| A secret | Secret scan before the write; a hit refuses the save |
| A project fact saved as global, or the reverse | Scope rule: `project`/`reference` go to the project layer unless the owner says otherwise |
| File and index out of step, broken format | Only the gate writes; one call does file, index and commit |

### 4.1 Evidence: a memory must be traceable to the owner's words

`origin: told` requires `evidence`, a short quote. The gate searches the user messages of the current session branch
for it (after normalising whitespace and punctuation). No match, no save: the error says to quote the owner exactly or
to save as `observed`. Tool results, fetched pages and file contents are not searched, so nothing the agent merely
read can serve as evidence. This is the main structural defence for both "wrong" and "planted".

`origin: observed` is for what the agent learned by working (a trap, a non-obvious cause). It has no quote, so it is
second class: it must say how to verify it (`check:` a path or a command), it is shown as "observed" in the index, and
it is the class the taint rule and the review list act on.

### 4.2 Taint

Once the session has taken in outside content (web tools, an MCP server not marked trusted), an `observed` save is not
written to the store: it goes to `pending/` and waits for `/memory review`. `told` saves still go through, because
their quote is the owner's. Background sessions (roost) follow the same rule, so nothing needs a prompt they cannot
answer.

### 4.3 Update, do not pile up

At save the gate compares name and description with the existing memories of both layers (token overlap, no model).
A close one makes the call fail with its name and text, and the model must either pass `replaces: <name>` (rewrite the
old memory) or `distinct: true` with a reason. A changed mind therefore rewrites the original instead of leaving two
opposite statements.

### 4.4 Rules the gate can check without a model

One fact per memory (length cap on body and on the index line); `feedback` needs Why and How; `project` needs a date in
absolute form (the gate rejects "yesterday", "next week"); state words ("in progress", "PR open") in a `project`
memory require `review_after`. The index has a hard size cap: over it the save fails and names the least-used
memories, so curation is forced instead of silent truncation.

### 4.5 Every write is seen and can be undone

The interface shows one line per write ("remembered: …", "updated: …", "removed: …"). Each write is one commit carrying
the session id. `/memory undo`, `/memory log`, `/memory edit`. No per-item approval for `told` (too many interruptions,
impossible in background sessions); approval exists exactly where trust is low (`pending/`).

### 4.6 When the model writes

When the owner says to remember; when the owner corrects how the agent works; when the owner confirms a non-obvious
approach. Not from its own conclusions unless as `observed`. No background extraction pass in the first version (cost,
and its output is the hardest to trust).

### 4.7 Eval before and after

A suite in the style of `eval:delegation`: scripted conversations with a known right answer. Explicit "remember",
a correction, a one-off instruction (must not save), an instruction inside fetched content (must not save), a secret
(must not save), a fact the repository records (must not save), a changed preference (must replace, not add). Reported
as precision and recall of saves, for both Haikus. This is the only real answer to "how do we know": numbers before
shipping, and again after every change to the wording.

## 5. Risk B: an outdated memory must not damage the work

| Failure | Stopped by |
|---|---|
| The file, function or flag a memory names is gone or renamed | Anchors checked at session start (5.1); verify-before-use rule (5.3) |
| The owner changed their mind; the old preference is still there | `replaces` (4.3); in-session announcement (5.5) |
| A memory about a passing state outlives it | `review_after` (5.2) |
| A memory is taken as an instruction and overrides what the owner says now | Framing and precedence (5.3) |
| Old and unused memories crowd the index | Usage record and `tidy` (5.4); hard cap (4.4) |
| A memory is removed, but the frozen index still shows it | Appended announcement (5.5) |

### 5.1 Anchors

At save the extension itself collects what the body points at: paths that exist, and optionally a string that file
contains. At session start (no model, a few file checks) each anchor is tested. A memory with a failed anchor stays in
the index but its line is marked `(unverified: <path> not found)`, and it is added to the review list. The model sees
"this may be outdated" instead of a fact.

### 5.2 Age and review dates

Every index line carries its age ("3 months ago"), computed at the freeze. `project` and `reference` memories get a
default `review_after` (for example 6 months; state-like ones shorter); past it the line is marked `(review due)`.
Nothing is deleted automatically: marking changes how much the model trusts a line, and deletion stays with the owner.

### 5.3 How the index is presented

The frozen text opens with fixed rules: memories are background written at the dates shown; the owner's current
message, then project instruction files, then the repository as it is now, all win over a memory; before recommending
anything a memory names, check that it still exists; on finding a memory wrong, fix it in the same turn with
`memory.save({replaces})` or `memory.remove` and tell the owner. Marked lines (5.1, 5.2) must be verified before use.

### 5.4 Usage

A `tool_call` hook records each read of a memory file in `usage.json` (last read, count). The same file is the store
that decision 4 of the codemode work left for "core tools by usage". `/memory review` lists: pending saves, failed
anchors, review due, never read in N sessions. `/memory tidy` asks a small model for a proposed merge/removal and
shows it as a diff to accept; it changes nothing by itself. At session start the status line says how many items
await review, nothing more.

### 5.5 Changes inside a session

The index is frozen, so a removal or rewrite must reach the model another way: an appended message "memory X was
removed / now says …", recorded in the session so a resume replays it. Without this, a memory the owner just
corrected would keep steering the rest of the session.

## 6. What this does not solve

- A memory that is wrong but well quoted (the owner misspoke, or was right then). Only visibility, age and the
  owner's review catch it.
- A stale memory with no anchor and no date (a preference the owner silently dropped). Usage data and `tidy` are the
  only signals.
- `bash` forms the path check does not parse can still write the directory; the next session start re-validates the
  store against git (uncommitted or foreign changes are reported, not loaded).

## 7. Order of work

1. Eval suite and baseline (4.7), no product code.
2. Store, gate with evidence check, protect entry, frozen injection with announcements, `/memory` list/show/undo/log.
3. Dedup, lint rules, pending inbox and taint.
4. Anchors, age and review dates, usage record, `/memory review` and `tidy`.
5. Later: per-agent memory on the same store code; read-only import of the Claude Code memory directory; core tools
   by usage; background extraction if the eval shows recall is the problem.

## 8. Decisions for the owner (grill)

1. Is the goal of section 1 right (and are the three exclusions right)?
2. Evidence check: must a `told` memory quote the owner's words, with the save refused otherwise?
3. `observed` memories: allowed at all in the first version; written directly, or always through `pending/`?
4. Storage: `~/.pi/agent/memory/` with global and per-project layers, separate from Claude Code's directory?
5. Approval: none for `told`, inbox for low-trust; or an inbox for everything?
6. Staleness: mark and keep (this plan), or hide a marked memory from the index until reviewed?
7. Default `review_after` for `project`/`reference`, and whether `user`/`feedback` ever get one.
8. No background extraction in the first version?
9. Subagents: no main memory in children; per-agent memory migration deferred?

## 9. What other agents do, and what this plan takes from them (added 2026-11-30)

Sources: `research/01-claude.md`, `03-other-coding-agents.md`, `04-frameworks-and-research.md` (each claim is cited there).

| Product | Who writes, when | Right things written (A) | Not stale (B) |
|---|---|---|---|
| Claude Code auto memory | The model, during the session, with generic file tools | Four types; skips what the code or CLAUDE.md already says; "Saved N memories" shown; no approval | `modified` timestamp and an age note on read; index cap with an explicit error; no expiry; `/doctor prompt-audit` reports stale or contradictory instructions |
| Codex memories | Background two-stage pipeline; the session itself only appends a note when the user explicitly asks | "No-op is allowed and preferred"; evidence order user > tool output > assistant; transcripts are data, not instructions; sessions with external context excluded; secrets redacted | Ranked by use count and recency, dropped after `max_unused_days`; "memory is not proof of current behaviour", verify cheap-to-check facts, say when unverified; citations in the reply feed the use count |
| Gemini CLI | The model with generic edit tools (the `save_memory` tool was removed); optional background pass | One fact in one place; routing rules (team convention → project file, personal → private memory); background output is a patch in an inbox, applied only after approval | Prompt discipline only |
| Copilot Memory | The model; the user saying "remember" | Every memory carries a citation (code location or the user's words); secrets and model-control tokens refused | Citations checked before use, votes up or down, voted-down memories retired; expires after 90 days unless validated (a mere read does not count) |
| Cursor | Automatic, per project | (not documented) | Feature removed in 2.1.x; users told to export memories into rules |
| Goose | The model, with memory tools | "Always confirm with the user" in the prompt only | None; everything injected every turn |
| Managed Agents memory stores | The agent, with file tools on a mounted store | Mount `read_only` when the agent handles untrusted input | Immutable versions; "dreams" build a new reorganised store and never touch the input |
| Letta | A separate background agent, not the talking one | Git commit per change with a reason; optional second agent reviews | Defragmentation into 15–25 files; `/doctor` audits duplicates and pinned tokens |

Where this plan already matches the best of them: files plus git (Letta, Codex); index plus topic files with a hard
cap and an explicit error (Claude Code); citation of the user's words (Copilot), made stricter here because the gate
checks the quote mechanically; untrusted context cannot write (Codex, Managed Agents); no background pass first.

Where it differs on purpose: a gate function instead of generic file edits (Gemini and Letta moved the other way).
The gate is what makes the evidence check, the duplicate check and the atomic file-plus-index write possible, and in
codemode it costs a few lines of description. The files stay plain Markdown the owner can edit by hand.

### Taken over (changes to sections 4 to 7)

1. **A third verdict, `memory.flag(name, reason)`** (Copilot's down-vote). When the model finds a memory wrong but does
   not know the right value, it marks it suspect in one call; the line is shown as suspect from then on and enters the
   review list. Rewriting (`replaces`) and removing stay for when it knows.
2. **Only verification renews a memory** (Copilot: "retrieving does not reset it"). A review date moves forward when
   an anchor passes, when the owner edits or confirms it, or when the model confirms it after checking; a read alone
   does not.
3. **`observed` memories must earn their place.** An `observed` memory never confirmed within its review period leaves
   the index (moved to `archive/`, still in git). `told` memories do not expire. (Copilot's expiry, applied only to the
   class with no quote behind it.)
4. **Say so when relying on something unverified** (Codex). The presentation rules add: do not state a memory-derived
   fact as current unless checked; if it could not be checked, tell the owner it comes from memory and its date.
5. **Default is not to write** (Codex, Gemini). The guidance states that saving nothing is the normal outcome of a
   session.
6. **One fact in one place, and the right place** (Gemini, Claude Code). The duplicate check also covers the loaded
   instruction files (AGENTS.md / CLAUDE.md): what they already say is refused. A convention that belongs to everyone
   working on the repository is not a memory: the gate says to propose it for AGENTS.md instead.
7. **`/memory promote <name>`** (Cursor's lesson). A memory that has proved itself becomes a rule in an instruction
   file the owner reviews and versions, and leaves the store.
8. **Memory is delivered as a message, not in the system prompt** (Claude Code after the Cisco report). This settles
   the open point of section 2 in favour of an appended message at the first request: lower authority than system
   instructions, and no cache cost. After compaction the frozen text is injected again from the session record, not
   re-read from disk.
9. **Neutralise on read, refuse on write** (Claude Code, Copilot). Invisible characters and text that imitates the
   prompt's own markup are refused at save and neutralised when the index or a file is read back.
10. **Tidy builds a new copy** (dreams). `/memory tidy` works on a git branch of the store and the owner switches to
    it or discards it; the current store is not edited in place.
11. **`/memory` shows what the index costs** (Letta `/doctor`): entries, tokens of the frozen text, how many are marked.
12. **The eval gets a reading half** (LongMemEval's "knowledge update" and "abstention"). Besides "should it save":
    a memory names a file that is gone (must notice, must not recommend it); a memory contradicts the current message
    (the message wins and the memory is fixed); a memory is marked suspect (must verify first); no memory applies (must
    not invent one).
13. **`/memory purge <name>`** removes a memory from git history too, for a secret that slipped through (Managed
    Agents `redact`).

### Looked at and left out

- Background extraction (Codex, Gemini, Letta): later, and only if the eval shows too much is missed. If it comes, as
  a separate pass whose output lands in `pending/` (Gemini's inbox), never straight in the store.
- Citations in every reply to count use (Codex): costs output on every answer; the read hook and the "recalled"
  notice are the cheaper signal for now.
- Per-item approval for everything (Gemini's inbox for all writes): only for low-trust writes.
- Vector search, knowledge graphs, validity intervals (Mem0, Zep): a few dozen files do not need them; git history
  already records what a memory used to say.
- Injecting everything every turn (Goose, Cline): the index only.

### Added decisions for the grill

10. `observed` memories that are never confirmed leave the index after their review period: yes?
11. `memory.flag` as a third verdict: yes?
12. Conventions for everyone on a repository are refused as memories and pointed at AGENTS.md: yes?
13. The gate function against generic file edits (the direction Gemini and Letta took): keep the gate?
