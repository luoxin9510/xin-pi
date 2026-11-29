# Decisions: codemode loading, templates, bash paths

Background for the reader: `research/` notes that led here are in `.scratch/xpi-memory/research/` (`05-claude-loading.md`
for how Claude loads tools, skills and memory on demand; `02-pi-family.md` for the state of xin-pi). The discussion
page is `.scratch/xpi-codemode/codemode-loading.html`.

Order of work decided before the grill (owner, 2026-11-29): remove shadow-git (done, #173), then improve codemode,
then build memory (`builtin:memory`). The owner's aim for codemode: every model, small ones included, writes scripts
efficiently; good scripts from a strong model are kept as templates that smaller models reuse; templates travel with
the skill, extension or MCP server they belong to.

## Grill 1 (2026-11-29). Accepted by the owner on 2026-11-29 (Q17: "是，按这个来")

Loading

1. (Q3) The codemode tool description holds full declarations for a short list of core tools and one line for every
   other namespace: its name, one sentence on what it is for, how many tools and templates it has.
2. (Q5) The core list is `read`, `edit`, `write`, `bash`. A setting changes it.
3. (Q4) The description is computed once at session start and frozen for the session. A namespace that appears later
   (an MCP server that connects late, a tool an extension registers later) is announced with an appended message, never
   by rewriting the description.
4. When the one-line entries do not fit the budget, they are left out in a fixed order and the description says how
   many more namespaces can be looked up. No usage statistics in this step (Q14: that waits for the memory step, which
   will share its storage).
5. Looking up a namespace returns everything needed in one result: every signature, the return shapes, the template
   list, the namespace's instructions.
6. An error for a wrong tool name or wrong arguments carries the correct signature.
7. (Q9) The main session's default becomes `codemode.mode: "only"`. `on` and "codemode off" stay as settings. Whether
   `on` is deleted is decided after the baseline numbers.

Templates

8. (Q1) A template is a JavaScript function a script can call directly, and whose source the model can read and adapt.
9. (Q6) One template is one `.js` file: a JSDoc header (what it does, `@param`, `@returns`) and a default-exported async
   function.
10. (Q13) Sources, all in the same format: the user's directory `~/.pi/agent/codemode-templates/`, a project directory
    `.pi/codemode-templates/` (loaded only for a trusted project), a skill's directory, a directory an extension points
    to (Q11). A subdirectory name is a namespace name, so `codemode-templates/mcp__tickets/triage.js` attaches a
    template to the MCP server `tickets` without any configuration.
11. (Q2, Q15) For MCP only templates the user configured locally exist. What a server itself offers (MCP prompts) is
    not connected in the first version.
12. (Q7) The user saves a template with a command; the model does not create templates.
13. (Q10) A script function loads a skill and returns its body, its template list and the signatures of the tools it
    declares, in one result. Reading `SKILL.md` directly still works, without the extras.

Bash

14. (Q12) Before `bash` runs, the command is parsed for the common ways to write a file (redirection, `tee`, `cp`,
    `mv`, `rm`, `sed -i` and the like); a target on a protected path blocks the call. The docs say this prevents
    mistakes and is not a security boundary.

Process

15. (Q8) Measure first. PR 0 adds the measurements (requests, lookup turns, tool errors, cache hit rate, a "find the
    tool" suite with a fake MCP server of about 40 tools) and the baseline is run for `on`, `only` and no codemode
    with Haiku. Every later PR is measured again and compared.
16. (Q16) Three PRs after that: loading (1 to 7), templates (8 to 13), bash paths (14).

Taken as defaults, told to the owner in the summary and accepted with Q17:

- A template's tool calls go through the same pipeline as any script's calls (`tool_call`, validation, permissions);
  a template has no extra rights.
- Subagents can use templates too.
- Same template name in several sources: project directory, then user directory, then skills and extensions.
- The loading PR also fixes two gaps the review of #173 found on main: `porting.md` has a `waits` section whose `wait`
  unit is missing from the unit list and the dependency graph; `settings.md` does not list `builtin:wait`.

Left for the memory step: core tools chosen by usage (4), templates that `builtin:memory` ships for itself.

## Grill 2 (2026-11-29). The owner's answers to the open points of drafts 1 (Q18 to Q25)

Decision numbers continue from Grill 1; `Q` is the question the owner answered. The area (spec) is in brackets.

17. (Q18, spec 03) The bash check has an exemption list, default `["node_modules/"]`, changed in settings. It lifts only
    the `readOnly` level for bash: a target of `rm`, `mv` and the like under an exempt pattern is allowed; a `secret`
    match is never exempt. `write` and `edit` are not affected: they still cannot change `node_modules`.
18. (Q19, spec 03) The bash check also covers reading secret-level paths: `cat`, `head`, `tail`, `less`, `grep`,
    `source`/`.` and the like, and input redirection. Only the `secret` level blocks a read; a `readOnly` path may be read.
19. (Q20, spec 02) The template directories (user and project, so every directory named `codemode-templates`) are
    read-only for the model by default: a `readOnly` entry in the default `protect` list. The save command and the user
    editing files by hand are not affected. The pattern is unanchored, which the matcher also applies to absolute paths
    outside the project (checked in `protect/match.ts`).
20. (Q21, spec 01) The line of an MCP server that is still connecting at freeze says `(connecting)`; once it is
    connected, an appended message gives the tool count (decision 3's mechanism). The first prompt does not wait for it.
21. (Q22, spec 01) `describeNamespace` returns text by default, with signatures, return shapes, the template list and the
    namespace's instructions in one result; `{ json: true }` returns the object.
22. (Q23, spec 02) A skill declares the tools it uses in the existing `allowed-tools` frontmatter field, not a new
    `uses-tools`. The field keeps Claude's tool-name spelling (`Read`, `Bash(git:*)`); names map to xpi's with the map the
    subagent extension already has, a parenthesised qualifier is dropped, a name with no equivalent is reported as
    missing. Here it only decides which signatures `loadSkill` returns; it grants and restricts nothing, and the docs
    say so.
23. (Q24, spec 02) A template at the top of the template directory, in no group, gets one line in the frozen description,
    as the namespace `my_templates` (`- my_templates: ... (N templates)`).
24. (Q25, specs 01 and 03) The bash check has its own switch, `protect.bash`, default on. The signature is added to an
    argument error only for a nested call, in `execute.ts` of the codemode extension; nothing is added to
    `xpi-agent-core` (no `describeArgumentError`), and a direct call of a hidden tool keeps today's text.

After review 1, as the owner asked

25. Spec 03: the `protectSources` registry and its ticket are dropped (no caller until the memory step, which adds it).
    Spec 02: the save command has no "promote constants to parameters" step, only the editor; `remove`, template ranking
    in `searchTools` and templates calling templates are "Not in this spec" (a template may still call tools). Settled as
    the drafts had it: the bash check handles bash only, not powershell, and the parser is hand-written with no new
    dependency.

Taken as defaults after review 1 (told to the owner in the summary)

26. The description is committed once, right before the first request of the session (after `session_start` and every
    `before_agent_start` handler), not at the first `prepareLoadout`. Until then the text is provisional.
27. A session that already has a codemode declaration on its branch (any resume, `--session`, a fork, `/reload`) reuses
    it whatever `session_start.reason` says. The frozen text is read from the transcript, where the declaration is
    already stored: no `codemode-frozen` entry, no key hash, no settings-changed check. Spec 01 gives the details and
    what this costs.
28. Measurement uses two Haiku models: 5.5 (native mid-conversation changes) and 4.5 (folds system messages). PR 0 is
    PR #174, and its baselines are a precondition (`00-metrics.md`).

## Grill 3 (2026-11-29). The owner's answer after the independent review and the first real-model run (Q27)

29. (Q27, spec 01) `describeNamespace`'s "everything in one result" has a ceiling. The setting `codemode.describeBudget`
    (default 4000 estimated tokens, characters / 4, next to `indexBudget`) is how much of the signatures of one namespace
    a result may carry. Within it, all signatures come at once (decision 5). Over it, the result has each tool's name, parameter names and
    one sentence (`name(a, b?): sentence`), and says to get the signatures it needs with `describeTool([...])`, which now takes several names.
    The namespace's instructions (and, from spec 02, its template list) are always given. A call with several
    namespaces judges each one by itself. `{ json: true }` is not limited.

Taken as defaults while fixing the review findings and the run's observations (told to the owner in the PR comment)

- A namespace with neither a `description` nor `instructions` shows its first three tool names in its line (`a, b, c, …
  (41 tools)`), not the description of one tool. A single tool with no namespace keeps its own sentence.
- A tool name with a typo finds candidates within two edits (after the substring match), in the sandbox guard and in
  `describeNamespace`'s unknown-name text; spec 5.3's example is therefore right as written.
- A namespace is announced with its final tool count: a line that has not gone out yet takes the later counts, and the
  message goes out 250 ms after the last change (at most 2 s after the first).
- A server that was `(connecting)` in the text and ends without tools is announced as not available.
- On `on` mode only the declared tools that a script can call keep a frozen note.

## Grill 4 (2026-11-30). The owner's decision after the baselines

30. (decision 7, baseline `baseline/README.md`) The `on` mode is removed. The baselines show no advantage for it: with both
    ways of calling a tool given, the model wrote no script in the file tasks and spent more requests and tokens than
    with `only`. Codemode is on (the former `only`) or off (tools declared directly, no `codemode` tool). The setting
    `codemode.mode` and the MCP setting `autoEnableCodemode` are removed; spec `04-remove-on.md` has the details the
    author chose, flagged there for review.
