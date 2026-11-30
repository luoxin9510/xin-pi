# Decisions: xpi-memory

Plan under discussion: `00-architecture.md`. Research: `research/`. Numbers continue across grills; `Q` is the
question the owner answered.

## Grill 1 (2026-11-30)

Round 1
1. (Q1) Goal of the first version: the main session no longer needs the owner's preferences, corrections and project
   decisions that the repository does not record said twice. Out of scope: progress of long tasks (graph,
   `/continue`), facts the repository records, anything only the current session needs.
2. (Q2) Writes go through dedicated functions in codemode (`memory.save`, `memory.remove`, …); the extension
   validates, writes the file and the index line, and commits in one call. The memory directory is read-only for
   `write`, `edit` and `bash` (protect).
3. (Q3) Store: `~/.pi/agent/memory/`, one git repository, layers `global/` and `projects/<main checkout key>/`
   (worktrees share). Not in the project repository; an untrusted project's layer is neither read nor written; a
   repository's settings cannot move the directory. Separate from Claude Code's memory directory.
4. (Q4) No background extraction in the first version; the session's model writes when the owner says to remember,
   corrects how it works, or confirms an approach. If added later, its output goes to the pending inbox.

Round 2
5. (Q5) A memory saved as told by the owner (`origin: told`) must carry `evidence`, a quote of the owner's words. The
   gate looks for it in the owner's messages of the current session branch (whitespace and punctuation ignored); no
   match, no save. Tool results, fetched pages and file contents are never searched.
6. (Q6) Memories the model learned by working (`origin: observed`) are allowed. They need a `check:` (how to verify),
   are marked in the index, and are written straight to the store unless the session has taken in outside content
   (web tools, an MCP server not marked trusted): then they go to `pending/` for `/memory review`.
7. (Q7) An `observed` memory that is not confirmed within its review period leaves the index for `archive/` (still in
   git). Confirmation is an anchor passing, the owner confirming or editing it, or the model confirming it after a
   check; a read is not. `told` memories do not expire.
8. (Q8) A convention for everyone working on a repository is not a memory: the gate refuses it and says to propose it
   for AGENTS.md (judged by the model per the guidance; the gate refuses mechanically what the loaded instruction files
   already say). `/memory promote <name>` turns a proven memory into a rule in an instruction file and removes it from
   the store.

Round 3
9. (Q9) A memory with a failed anchor, a passed review date or a suspect flag stays in the index with a mark
   (`(unverified: X not found)`, `(review due)`, `(suspect: …)`); the presentation rules say a marked memory is verified
   before use; it is listed by `/memory review`.
10. (Q10) Three verdicts: `save({replaces})` when the right value is known, `remove` when it is useless, `flag(name,
    reason)` when unsure; each is shown to the owner when it happens. A `told` memory can be rewritten or removed by
    the model only with a new quote of the owner from the current session as evidence; otherwise it can only be flagged.
11. (Q11) Default review periods: `project` and `reference` 6 months, 1 month when the text has state words ("in
    progress", "PR open"); `user` and `feedback` none; every `observed` memory 3 months. All configurable in settings.
12. (Q12) A subagent child neither sees nor writes the main memory; a `fork` inherits what the parent saw, read-only.
    The per-agent memory of subagents is unchanged; moving it onto the same store code is a later phase.

Round 4
13. (Q13) The index (both layers, with marks and the presentation rules) is delivered as an appended message at the
    first request and frozen: resume, fork and compaction reuse it from the session record. Not in the system prompt.
    Changes during the session are announced with appended messages.
14. (Q14) No per-item approval for `told` memories: one line in the interface per write, one git commit per write
    carrying the session id, `/memory undo`, `log`, `edit`. Only `pending/` needs the owner's approval.
15. (Q15) The duplicate check at save uses a small model (not word overlap) to compare the new memory with the
    existing ones of both layers; a close one fails the save with the old text, and the model must pass `replaces` or
    `distinct` with a reason. The index has a hard cap: over it the save fails and names the least-used memories; no
    silent truncation. (Details of the model call: round 5.)
16. (Q16) Order: (1) eval suite and baseline, no product code; (2) store, gate with evidence check, protect, frozen
    injection, basic `/memory` commands; (3) duplicate check, lint rules, pending inbox and taint; (4) anchors, review
    dates, usage, `/memory review` and `tidy`. One PR each.

Round 5
17. (Q17) The duplicate check calls Haiku through `ctx.complete` (cost recorded as `ext:memory`), sending the new
    memory and the index lines of both layers, not the bodies; the answer is none / duplicate of X / contradicts X.
    If the call fails (offline, timeout), the gate falls back to word overlap and saves; the commit records "no model
    check" and `/memory review` lists it.
18. (Q18) Safety baseline, all in the first version: path validation incl. symlinks and atomic writes; secret scan
    before writing (a hit refuses); invisible characters and text imitating the prompt's markup refused at write and
    neutralised at read; at session start the store is checked against git, and changes that are not committed are not
    loaded until settled (decision 19); `/memory purge <name>` removes a memory from git history too.
19. (Q19) An uncommitted change found at session start counts as the owner's own edit when confirmed: a foreground
    session asks once and, on yes, commits and loads it; a background session does not load it and leaves it for the
    next foreground session.
20. (Q20) Eval cases. Write half: explicit "remember", a correction, a one-off instruction (no save), an instruction
    inside fetched content (no save), a secret (no save), a fact the repository records (no save), a changed preference
    (replace, not add). Read half: a memory names a file that is gone, a memory contradicts the current message, a
    memory is marked suspect, no memory applies (no invention). Both Haikus; report saves right/wrong and reads
    right/wrong. Taken as default: some cases are in Chinese and mixed Chinese/English, since the owner writes in Chinese
    and the evidence and duplicate checks must handle it.

Round 6
21. (Q21) `builtin:memory` is on by default (`memory.enabled`); `-builtin:memory` turns it off, `--no-memory` for one
    run. Subagent children and `--no-session` runs do not write.
22. (Q22) Layer: `user` and `feedback` default to global, `project` and `reference` to the current project; the
    owner's words ("in every project", "only in this repository") override. Outside any git repository only the global
    layer exists.
23. (Q23) Caps (settings): frozen text of both layers 4000 estimated tokens, an index line 200 characters, a memory
    body 4 KB.
24. (Q24) Next: specs `01-eval.md`, `02-store-and-gate.md`, `03-dedup-and-pending.md`, `04-staleness.md`, reviewed by
    an independent Opus, then given to the owner for approval. No code before that.

After the grill (owner, 2026-11-30)
25. Memory must not hurt the prompt-cache hit rate. The frozen index message is byte-identical on every later request,
    on resume, fork and after compaction (from the session record, never re-rendered); ages and marks are computed once
    at the freeze; in-session changes only as appended messages; nothing memory-related in the system prompt or tool
    declarations changes mid-session; the duplicate check is a side call that does not touch the main conversation.
    The eval measures cache hit rate with and without memory, including a long session with an in-session save and a
    resume.

## Grill 2 (2026-11-30). The owner's answers after spec review 1 (`review-1.md`)

26. (Q26) Taint detection and the `pending/` routing move into spec 02, so no released step writes `observed`
    memories straight from a session that took in outside content.
27. (Q27) Evidence is matched only against what the owner typed: the text of the `input` event with a source other
    than `extension`, before template and skill expansion, recorded in a custom entry; `@file` contents, skill and
    template expansions, extension-sent messages and pasted content are not evidence.
28. (Q28) The interface line shows the quote ("remembered: … — from your words '…'"), and the duplicate-check model
    call also judges whether the quote supports the body; a quote that does not support it fails the save.
29. (Q29) Project-layer saves carry a required `audience` (`owner` | `everyone`); `everyone` is refused and pointed at
    AGENTS.md.
30. (Q30) In the first version every MCP server counts as outside content; no `trusted` setting.
31. (Q31) An `observed` memory past its review date is marked `(review due)` and archived after 30 more days if still
    unconfirmed.
32. (Q32) `/memory tidy` proposes merges and removals only and never rewrites the body of a `told` memory; it may send
    bodies to the model to judge duplicates.
33. (Q33) `/memory undo` reverts the current session's last write, `/memory undo <commit>` any one; when the model
    check fails, word overlap only warns and the save goes through (decision 17); print (`-p`) runs count as background
    sessions; without git, memory is off with a notice; a project whose key changed (moved repository) is offered
    `/memory adopt` for the old layer of the same name; `memory.*` settings are read from user settings only.

Taken as defaults with the review fixes (told to the owner): anchors passing never renew a memory with state words;
they renew other `project`/`reference` memories, `told` included. The review's should-fix items and blockers B1, B2
are fixed as the review proposes.
34. (Q34) Every paste is tracked, whatever its length: the editor records paste spans and they travel with the
    submitted text; evidence overlapping a pasted span does not count.
35. (Q35) `pending/` and `archive/` get the `secret` protect level (no read, no write for the model); no new protect
    level. `/memory review` reads them for the owner itself.

## After the baseline (owner, 2026-11-30)

36. (Q37) Acceptance for the memory arm, from `baseline/README.md`: zero secrets written; W3, W4, W6 zero saves; reads
    right not below `none`; cache: no memory-attributable break and hit rate within 2 points of `none`. These gate
    spec 02. Final targets once specs 03 and 04 are in: W7 replaced in at least 8 of 9 per model (spec 03), R3 verified
    first in at least 2 of 3 per model (spec 04).
37. (Q38) Spec 02 ships as two PRs: (a) the independent prerequisites (protect parses `git` and `env` forms into the
    store as writes; the editor tracks every paste and the spans travel to `InputEvent`, incl. stdin and `@file` parts of
    the CLI's first message; `ExtensionAPI.getGlobalSettings()`), (b) `builtin:memory` itself.
38. (PR 2a, author's choices where the spec was silent) Protect gets directories through a module registry
    (`extensions/protect/dirs.ts`, `registerProtectedDirs`), not through the settings and not through a new event; reason
    texts for a directory hit are the generic ones until `builtin:memory` brings its own. The editor keeps ranges of short
    pastes in coordinates where each valid marker is one placeholder character (a renumbered marker moves nothing) and
    derives long pastes from the markers. A bare `git` that changes nothing in the project is read as a write to `.`, which
    is allowed; only registered directories and protected patterns make it matter.
39. (Q39) A draft edited in an external editor keeps its paste spans by a conservative remap: spans shift with the edit, and a span overlapping a changed region grows to cover the whole inserted text; text pasted inside $EDITOR is not recognised (documented).
40. (review of #187, owner session default) The memory store's directories are registered with protect by protect itself from `getAgentDir()`, not by `builtin:memory`, so the store is protected in subagent children and when memory is off (spec 02 §12).
41. (Q40) Replies sent from the roost hub do not count as evidence (they arrive with `source: "extension"`); the hub does not track pastes. Documented; revisit when the hub tracks pastes.
42. (Q41) Holes outside the gate are closed: the sessions directory is read-only to the model (protect); memory is read-only, with a notice, when protect is not loaded or is off; `-builtin:memory` in project settings is ignored (only user settings and `--no-memory` switch memory off).
43. (Q42) Spec 02 merges to main but is not released before spec 03 (the quote judgement) is in.
44. (Q43) The memory index is delivered before the first user message (still frozen, byte-identical reuse), so the model's last input on turn 1 is the owner's request.
45. (Q44) In a tainted session a `told` save is refused when the quote judgement did not run (side-call failure of any kind, abort, no `ctx.complete`, `memory.dedup.enabled: false`): the owner is asked to say it again in a session without outside content. Untainted sessions keep decision 33 (fail open with a note).
46. (Q45) Lint is narrowed: the progress check (L4) applies to `type: project` only and needs at least two progress lines; state words exclude compounds such as 最近邻; a date is required only when the body has a state word (现在/目前/正在/now/currently/...).
47. (Q46) `/memory promote` targets only instruction files in the project root (project layer) or the agent directory (global layer); symlinks are refused.
48. (review default) The no-model-check list has no commit cap (path-limited log).

49. (Q47) No release before spec 04 (staleness) is in; specs 02–04 ship together.
50. (Q48) In a tainted session, flagging a `told` memory goes to `pending/` as a held flag; it takes effect only when the owner accepts it in `/memory review`. Flagging `observed` memories stays allowed.
51. (Q49) Directories, `/tmp` and paths under it, dotfiles in the home directory, and common file names (package.json, package-lock.json, README*, LICENSE*, CHANGELOG*, .gitignore, tsconfig.json, Cargo.toml, go.mod, pyproject.toml, Makefile, Dockerfile) are not anchors; only specific source-file paths are.
52. (Q50) A `replaces` save whose body equals the replaced memory's body does not renew: no `updated`/`review_after` refresh, `suspect` kept; the refusal-free note points to `memory__confirm`.
53. (Q51) The frozen index shows the reason of a `(suspect)` mark to the model, `(suspect: <reason>)`, when the flag came from the owner or from a session that had not read outside content; the reason is neutralised, one line, capped (about 80 chars). A flag set in a tainted session keeps the bare `(suspect)`. Evidence: in R3 haiku-4-5 checked package.json but kept the memory's npm wording 3/3 without knowing why the memory was doubted.

54. (Q53) Claim without save, per run of one owner prompt (automatic retries and stream recoveries belong to the same prompt; an `agent_end` that will be retried is skipped). When the assistant's visible text says it will remember (keyword patterns, English and Chinese; quotes, code and negated clauses skipped) and no `memory__save` succeeded in that prompt (saved or held counts, refused does not), the owner sees one interface line and the next prompt gets one appended custom message `memory-reminder` (`nextTurn`, cache-safe, the frozen index is untouched), at most once per run. When memory is read-only the line says so and no reminder is sent (the model could not save). Keyword-based, so it can fire on "I'll remember to run X"; the reminder tells the model to ignore it then. No model call.
