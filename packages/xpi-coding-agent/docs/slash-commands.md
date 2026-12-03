# Slash commands

Type `/` in Pi's terminal editor to search the commands available in the current session. This page lists the built-in commands in the current Pi release.

Extensions, prompt templates, and skills can add commands. The command menu in Pi is therefore the exact reference for the resources loaded in your session.

## Models and settings

| Command | Description |
|---|---|
| `/settings` | Open settings |
| `/model [provider/model]` | Select a model |
| `/thinking [level]` | Set the thinking level |
| `/scoped-models` | Configure the models used by interactive cycling |
| `/login [provider]` | Add provider authentication |
| `/logout` | Remove provider authentication |
| `/llama` | Manage models on the configured llama.cpp router |

## Sessions and context

| Command | Description |
|---|---|
| `/new` | Start a new session |
| `/resume` | Resume another session |
| `/name [name]` | Set the session display name, or show the current name when omitted |
| `/session` | Show current session information and statistics |
| `/tree` | Navigate the session tree |
| `/fork` | Create a new session from an earlier user message |
| `/clone` | Duplicate the current session at its current position |
| `/continue` | Go on after a run that stopped early (the process ended, or a provider error), without a new message |
| `/compact [instructions]` | Compact the current context, optionally with custom instructions |
| `/import <path>` | Import a JSONL session, preserving its ID and working directory |

## Export and share

| Command | Description |
|---|---|
| `/copy` | Copy the last assistant message |
| `/export [path]` | Export the session as HTML or JSONL |
| `/share` | Upload the session and return a viewer link |
| `/bug [description]` | Prepare a private bug report for the Pi developers |

Review a session before exporting or sharing it. Sessions can contain prompts, tool arguments, command output, file contents, and credentials exposed during the conversation.

## Runtime and project

| Command | Description |
|---|---|
| `/trust` | Save a project trust decision for future Pi processes |
| `/mcp` | Manage MCP servers: sign in, reconnect, enable or disable, and change exposure |
| `/codemode-template save [name] [--project] [--namespace <ns>]` | Save a successful codemode script of this session as a [template](codemode-templates.md#save-a-script-as-a-template); needs the interactive UI. Added by the built-in `codemode` extension |
| `/codemode-template list` | List the templates by source, with their paths and the diagnostics of the last scan |
| `/reload` | Reload keybindings, extensions, skills, templates, themes, and context files |
| `/hotkeys` | Show active keyboard shortcuts |
| `/changelog` | Show changelog entries |
| `/quit` | Quit Pi |

## Subagents and workflows

Added by the built-in `subagent` extension (see [Subagents](subagent.md)); absent with `-builtin:subagent`.

| Command | Description |
|---------|-------------|
| `/subagents` | Pick one of the session's subagents and open its screen |
| `/subagents stop` | Stop every running subagent and script of the session |
| `/subagents worktrees` | List the kept subagent worktrees of the checkout and remove the ones you pick |
| `/subtask <task>` | Start a fork: a copy of this conversation that does a side task in the background and reports back |
| `/tasks` | Open the agent team's task list (id, status, owner, subject, blockers), which refreshes as the files change; needs [agent teams](subagent.md#agent-teams) on |
| `/workflows` | List saved workflows and this session's workflow runs; Enter runs a workflow, acts on a run that is going (its agents, pause or resume, stop), or relaunches one that stopped or failed |
| `/<workflow name> [args]` | Run a saved workflow with no model turn; `args` is JSON or text |
| `/review [target]` | Built-in workflow: review the uncommitted changes (no target), a branch (changes since it diverged), a commit, or `#N` (a GitHub PR) with parallel read-only `reviewer` agents and a verifier; returns ranked findings and edits nothing. A `review.js` of your own hides it. See [Built-in workflows](subagent.md#built-in-workflows) |

## Background sessions

Added by the built-in `roost` extension (see [Background Sessions](roost.md)); absent with `-builtin:roost`. macOS and
Linux with the npm installation of xpi.

| Command | Description |
|---------|-------------|
| `/agents` | Open the hub: the sessions the daemon runs; start, peek, reply, attach, stop. Also in a session the daemon runs |
| `/bg [prompt]` | Hand this conversation to the daemon and open the hub on it; a running turn is interrupted and continues there. Also `/background`; the left arrow on an empty prompt does it too (`roost.leftArrowOpensAgents`) |
| `/bg-fork [prompt]` | Copy this conversation into a new background session; this one carries on |
| `/restart [all]` | Restart this session onto the installed build of xpi; `all` also restarts the daemon and every other running session (`xpi roost restart`). In a foreground session it prints how to do it by hand. Registered in every session |

| `/inbox [show <id> \| release <id\|all> \| refuse <id\|all>]` | Messages from other sessions: the held, dropped and last sent ones with their states; show a held message, release it into the conversation or refuse it. From the built-in `xsession` extension (see [Messages between sessions](roost.md#messages-between-sessions)); absent with `-builtin:xsession` |

`/bg`, `/background` and `/bg-fork` are not there in a session the daemon runs (it is in the background already).

## Upstream

| Command | Description |
|---------|-------------|
| `/upstream` | Report what upstream pi has that xin-pi does not (built-in `upstream` extension) |
| `/handover [instructions]` | [Relay](relay.md): give the work to the worker model now, without a plan from the lead |
| `/handback` | [Relay](relay.md): wake the lead now; the worker reports where things stand |
| `/relay` | [Relay](relay.md): show who has the work, the round and the two models |
| `/graph` | [Graph](graph.md): the report of the session's last run (time, cost and cache per visit, approvals, blocks, the graph as Mermaid), or the graph files found |
| `/graph --json` | [Graph](graph.md): the same report as JSON |
| `/graph start <name>` | [Graph](graph.md): check a graph and enter its first node |
| `/graph goto <node>` | [Graph](graph.md): your own jump to any node of the running graph; a command node runs its command |
| `/graph stop` | [Graph](graph.md): end the running graph and give back the selected model |
| `/wait` | [Waits](wait.md): show the pending wait (until when, the check, its last output) |
| `/wait cancel` | [Waits](wait.md): end the pending wait without starting a run |
| `/loop <interval> <prompt>` | [Loops](loop.md): run a prompt again every interval in this session (`/loop 5m check the deploy`; `--max N`, `--for <duration>`) |
| `/loop [<interval>] --until '<cmd>' <prompt>` | [Loops](loop.md): run again after each run until the shell command exits 0 (`--while`: until it exits 1) |
| `/loop <prompt>` | [Loops](loop.md): no interval: the model picks the delay after each run with `loop_next` (Esc on an empty prompt stops it) |
| `/loop list` | [Loops](loop.md): the loops of this session with run count, next time and cost |
| `/loop stop [<id>\|all]` | [Loops](loop.md): end a loop; a run that is going finishes |

## Commit

| Command | Description |
|---------|-------------|
| `/protect [off\|on]` | Show the protected paths and whether protection is on; `off` and `on` switch it for this session only, bash check included (built-in `protect` extension, [Protected paths](protect.md)) |
| `/memory [list [global\|project\|archive]\|show <name>\|edit <name>\|undo [<commit>]\|log [n]\|purge <layer/name>\|review\|restore <layer/name>\|tidy\|promote <name>\|adopt]` | Long-term memory: list (or the archive), show, edit in the editor, revert the session's last write or a commit, git log, purge from the store and its history, review the items held for you (held saves and held flags of your own memories), the memories saved with no model check and the stale ones (failed anchors, suspect, review due, never read, recently archived), restore an archived memory, propose a cleanup of merges and removals in a worktree you accept or discard (`tidy`), promote a memory into an instruction file of the project root (the git top directory) or the agent directory (default target: the first that exists of `AGENTS.override.md`, `AGENTS.md`, `CLAUDE.md`, else `AGENTS.md`), adopt the older layer of a moved repository (built-in `memory` extension, [Long-term memory](memory.md)) |
| `/commit [hint] [--yes]` | Draft a commit message for the staged changes with a small model, edit it, and commit (built-in `commit` extension) |

`/commit` reads `git diff --cached`. With nothing staged it offers to stage tracked changes (`git add -u`); untracked
files are never added. Lockfiles appear only in the `--stat` summary and the diff text is capped at about 60k
characters; files beyond the cap are named. The model also gets the last 20 commit subjects, your `hint` (for example
`fixes #12`) and the commit rules of the repo: the sections of `AGENTS.md` (else `CLAUDE.md`) at the repo root whose
heading mentions "commit", or, when no heading does, the paragraphs that mention it. The message opens in an editor;
an empty message or cancel commits nothing. Without a UI (print mode) it prints the message and commits only with
`--yes`. The commit runs your hooks and is never `--no-verify`, `--amend` or pushed; when a hook fails its output is
shown and nothing is retried. The model is the `commit.model` [setting](settings.md#commit) (default `haiku`); a
failed model call shows its error kind and commits nothing.

## Commands added by resources

- Extensions can register commands with their own arguments and completion behavior.
- Each prompt template is available under its template name.
- Skills are available as `/skill:name` when skill commands are enabled.

Use `/reload` after adding or changing a discovered command resource. See [Extensions](extensions.md), [Prompt Templates](prompt-templates.md), and [Skills](skills.md) for their loading and naming rules.
