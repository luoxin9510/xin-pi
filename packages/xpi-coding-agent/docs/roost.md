# Background Sessions

A background session is an ordinary xpi session that runs without a terminal. A daemon keeps it running in a
pseudo-terminal of its own, so it goes on after the terminal that started it closes. You list your sessions, read
their screens, reply to them, and attach to one to use its whole TUI, then detach and leave it running.

```bash
xpi --bg "run the tests and fix what fails"
xpi roost hub
xpi roost ls
xpi roost reply <id> "use pnpm, not npm"
xpi roost attach <id>
```

In a session, `/agents` (or the left arrow on an empty prompt) opens [the hub](#the-hub), where you start sessions,
peek at them, reply and attach; `/bg` [hands the conversation you are in](#hand-a-conversation-over) to the daemon.

The built-in `roost` extension provides `--bg`, `/agents`, `/bg`, `/bg-fork` and the session side; `xpi roost` is the
command line. They need macOS or Linux and the npm installation of xpi (see [Requirements](#requirements)).
`-builtin:roost` in `extensions` turns the extension off: then there is no `--bg`, no `/agents` or `/bg`, and a
session the daemon runs neither reports nor takes replies.

## Start a session

```bash
xpi --bg "<task>"
xpi --bg "<task>" --bg-name "nightly tests"
```

`--bg` hands the task to the daemon as a new session in the current directory and exits. It prints the session's id
and how to reach it:

```
backgrounded · 3f9c2a1e · run the tests and fix what fails
  xpi roost attach 3f9c2a1e   open it (ctrl+z detaches)
  xpi roost logs 3f9c2a1e     its screen
  xpi roost stop 3f9c2a1e     stop it
  xpi roost ls --json         list all
```

The detach key shown is the one bound to `app.suspend` in your keybindings (`ctrl+z` by default; the action is named
when nothing is bound). The name defaults to the first six words of the task; `--bg-name` sets it. The session runs the same xpi with the
flags that choose its extensions and model (`-e`, `--no-extensions`, `--model`, `--provider`, `--thinking`,
`--session-dir`, `--offline`). `xpi --session <file> --bg "<task>"` continues that session in the background.

The session also gets this xpi's answer about the project folder's trust, as `--approve` or `--no-approve`, so it never
waits at the trust question where nobody sees it: answer the question (or pass `--approve`) when you run `xpi --bg`.
The answer is part of the session's command: every later start of that session (`respawn`, a reply to a finished
session, a restart after a crash) uses it without asking again, also an answer given for one run only. In a folder that
has nothing to trust yet, the session gets `--no-approve` unless you passed `--approve` or a decision is stored, so
project extensions that appear later do not load in it unasked.

Every session the hub starts, resumes or is handed (`/bg`, `/bg-fork`) gets a decision by the same rule. In the folder
of the xpi the hub runs in, that is this xpi's answer and command line, as for `--bg`. In any other folder (a session
started with `@dir`, a preset's directory, a resumed session from elsewhere) and in `xpi roost hub`, which has no
session of its own, only a stored decision counts: without one the session gets `--no-approve`, and its project
extensions, skills and context files do not load. To run sessions in a folder with its project resources, store a
decision there first: run xpi in it once and answer the question, or use `/trust`.

The `roost` settings choose a new session's model, thinking level and environment; see [Settings](#settings).

The whole task is the value of `--bg`: quote it as one argument. For a task that starts with `-` or `@`, write
`--bg="<task>"`. Nothing else may be sent with it, because this xpi
would send it to the model itself before exiting, so `--bg` refuses other messages, `@file` arguments, `-p`, `--mode`
and redirected input or output (it needs a terminal). It also refuses `--no-session`: a background session needs a
session file. It does not start the daemon's session when roost cannot run here; it says why instead (see
[Requirements](#requirements)). Each of these stops xpi before anything starts.

## Work with sessions

| Command | What it does |
|---|---|
| `xpi roost ls [--all] [--cwd <dir>] [--json]` | List sessions: pinned first, then waiting, working and ended ones (`--all` includes those ended over 48 hours ago; `--cwd` one directory's; `--json` for programs) |
| `xpi roost logs <id\|name>` | Print the session's screen |
| `xpi roost log [-n <count>] [--follow] [<id\|name>]` | What happened lately: started, finished, waiting, replied, stopped |
| `xpi roost reply <id\|name> <text>` | Send a reply. A working session gets it as a follow-up once its turn ends; an idle one starts a turn |
| `xpi roost attach <id\|name>` | Open the session's TUI in this terminal |
| `xpi roost stop <id\|name>` / `rm <id\|name>` | Stop it; `rm` also deletes its record |
| `xpi roost respawn <id\|name>` | Start an ended session again, or restart a running xpi session (a running shell session is left alone); `--all` restarts every running xpi session, and reaped ones load the new code when they start again |
| `xpi roost restart [<id\|name>] [--if-stale]` | Move the daemon and every running xpi session onto the installed xpi (after an upgrade or a rebuild), or one session only; see [After xpi is rebuilt or upgraded](#after-xpi-is-rebuilt-or-upgraded) |

A session is named by its id, a unique prefix of it, or its name. The full list, with the daemon's own commands, is in
[CLI](cli.md#background-session-commands).

A reply that is one of `/name <name>`, `/model <provider/id>`, `/thinking <level>` or `/compact` changes the session
at once instead of becoming a prompt. A reply to an ended session starts it again first.

## Attach and detach

`xpi roost attach` shows the session's own TUI, as it is now: its transcript, editor, dialogs and subagent panel. You
type into it as into any xpi session. Several terminals can attach to one session; the latest takes over.

While attached, the keys that would end or freeze the session detach instead, and the session keeps running:

| Key (default) | Keybinding | Detaches |
|---|---|---|
| `ctrl+z` | `app.suspend` | at once, also while a dialog is open |
| `ctrl+c` twice | `app.clear` | on the second press within a second; the first still clears the editor |
| `ctrl+d` twice | `app.exit` | on an empty editor; the first press says to press again |
| `left` | (fixed) | on an empty editor |
| `/quit` or `/exit`, submitted | | the editor is cleared |

They follow your [keybindings](keybindings.md): a rebound `app.suspend`, `app.clear` or `app.exit` detaches with the
new key. While a dialog is open only `app.suspend` detaches; the dialog keeps its other keys. xpi's own pickers
(`/tree`, `/resume`, the settings list) are not dialogs in this sense: while one is open, the left arrow (with the
editor empty) and a double `app.clear` detach too. To end a session, use `xpi roost stop`.

Attaching to an ended session starts it again first; one that failed is told to continue where it left off. When
something happened while nobody watched, a dim line in the transcript says what: turns finished, tools used, the last
question asked. It is not part of the model's context.

In fullscreen xpi, scrolling a session's transcript to its top loads the conversation from before its latest
compaction, a few messages at a time.

## When a session ends

A session ends when its xpi exits or is stopped; its row stays, as done, failed or stopped, until you delete it (or
`cleanupDays` after it ended). A session whose xpi crashes while it works is restarted on its own, with xpi's `/continue`
(it repairs the cut-off run, see [Sessions](sessions.md#after-the-process-ends-mid-run), and goes on without a message
from you; after a provider error it asks the model again), up to three times in a row. Attaching to a failed session
starts it the same way. A session written by an xpi from before `/continue` (it has no run markers) is restarted with
"Continue where you left off." instead. When `/continue` finds nothing to continue (the run had finished), the row is done at once and shows why. A shell command's row goes away five minutes after the command ends. When
the machine restarts, or a session's host process dies, the session ends and does not resume on its own: reply to it,
attach, or `xpi roost respawn` it to start it again from its session file.

## `/loop` and `/schedule`

`/loop` ([Loops](loop.md)) runs a prompt again and again **in** a session: the same conversation, every run knowing the last. A
schedule starts a **new** background session per run. The hub's `/schedule` is unchanged and still not registered in an
ordinary session. `xpi roost reply`, `xpi --bg` and a schedule's task refuse a `/loop` start from inside an xpi session
(`XPI_SESSION_ID`, `ROOST_JOB_ID` or `ROOST_INSIDE` set): loops are started by a person ([Security](security.md#loops)).
A loop in a background session is a **waiting row** like a wait (below): its worker is let go between runs and the daemon
starts it again when the next run is due. See [Loops](loop.md#roost-sessions).

## A session that waits

A session whose run ended with a wait (`tools.wait`, see [Waits](wait.md)) is a **waiting row**: it stays "working",
its row says `waits until 14:20: wait for CI` (or `checks every 2m, until 15:00: ...`), and `xpi roost ls` shows it
waiting for a wake. Nothing runs and nothing is spent meanwhile.

- **Its process goes.** The daemon ends the worker while it waits, unless a terminal is attached or the wait's check runs
  more often than every 2 minutes (then the session's own timer does it). The row stays.
- **It is woken on time.** The daemon starts the session again when the wait is due, or at its next check, with no
  message; the session finds its wait and does what it says: the note and a run, or the check (a check that does not
  pass yet lets the process go again until the next one). The daemon keeps these times across its own restarts and a
  machine restart; one found overdue wakes at once.
- **A reply** ends the wait (the model reads why, then your message). **`/wait cancel`** in the session ends it with
  no run.
- **`stop`** ends the daemon's part of it: the row is stopped and nothing wakes it. The wait stays in the session file
  and is found again when the session is started.
- **Restarts** (`xpi roost restart`, `respawn --all`) and a crash leave it waiting: no "Continue where you left off."
  and no `/continue` (and no automatic crash restart); the wake comes at its time. A waiting session whose process
  has already gone is not restarted: it runs the installed code when it is woken.
- A session started for its wait that ends before it starts working (a broken install, say) is tried again with the
  automatic restarts' delays, three times, then shown as failed. A start that fails for another reason than the
  session being open elsewhere fails the row at once.
- A waiting row is not removed by `cleanupDays`, and a schedule's run that waits still counts as running.
- If someone has the session open elsewhere when its time comes, that process wakes it; the daemon tries again every
  minute.

A session with a `/loop` waiting for its next run is shown the same way, with `loop L1 · run 8 of 100` as the reason
(`checks every 4m45s, until 2026-12-04 14:02: loop L1 · run 8 of 100`); the rules for a waiting session above apply to it, with
the loop's period (a self-paced loop's last delay) as the interval. While a wait is pending only the wait is shown. See
[Loops](loop.md#roost-sessions).

## Schedules

A schedule starts a new background session on a time rule: "every weekday at 9, review yesterday's commits", "every 2
hours, check the deploy". Each run is a session of its own in the list, like one started with `xpi --bg`.

```bash
xpi roost schedule add standup weekdays 09:00 "summarise yesterday's commits"
xpi roost schedule add deploy every 2h "check the deploy" --cwd ~/work/site --thinking low
xpi roost schedule list
```

In the hub, `/schedule <name> <when> <task>` adds one and `/schedule` alone lists them; see [The hub](#the-hub).

| Command | What it does |
|---|---|
| `xpi roost schedule add <name> <when> <task> [--cwd <dir>] [--model <m>] [--thinking <t>]` | Add a schedule for the current directory (or `--cwd`) and print its next run |
| `xpi roost schedule list [--json]` | Every schedule: its rule, next run, last run (or why it was skipped), directory and task |
| `xpi roost schedule run <name>` | Run it now, also when it is paused or `manual`; its next run does not move |
| `xpi roost schedule pause <name>` / `resume <name>` | Stop and start its slots; a resumed `every` counts from now |
| `xpi roost schedule edit <name> [--when <when>] [--task <task>] [--model <m>] [--thinking <t>]` | Change it; what you leave out keeps its value, and `--model default` or `--thinking default` goes back to the settings' |
| `xpi roost schedule rm <name>` | Remove it; its runs stay in the list until you remove them |

Rules are in local time:

| Rule | Runs |
|---|---|
| `every <n>m`, `every <n>h`, `every <n>d` | every n minutes, hours or days, counted from when it was added, resumed or its rule edited |
| `daily HH:MM` | every day at that time |
| `weekdays HH:MM` | Monday to Friday |
| `weekly <mon..sun> HH:MM` | one day a week |
| `cron "<minute hour day month weekday>"` | a cron rule: lists, ranges and steps; Sunday is 0 or 7; when both day fields are given, either matches |
| `manual` | only when you run it |

Two runs are never less than five minutes apart: `every` under `5m` is refused, and so is a cron rule with two times
of day under five minutes apart (`*/2 * * * *`, or `1,58 0,23 * * *`, whose 23:58 and 00:01 are three minutes apart). Names are a letter or
digit, then up to 39 of letters, digits, `_`, `.` and `-`. A task is at most 64 KiB, and there are at most 50
schedules. A cron rule that never matches a date (`0 9 31 2 *`) is refused.

Clock changes follow local time: on the day clocks go back, a rule for a time in the repeated hour (`daily 01:30`)
may run twice; on the day they go forward, one for a time in the skipped hour (`daily 02:30`) does not run that day.
`every 1d` is 24 hours, so it moves by an hour against the clock across a change; `daily HH:MM` keeps the time.

**What a run is.** A new session named after the schedule (`standup`, `standup (2)`), with a new session file in the
session directory xpi would use for that folder; `xpi roost ls` shows it as `standup (2) ← standup`. It starts with
what the schedule was made with: the directory, the model and thinking level (the flags, else the `roost` settings'
`dispatchModel` and `dispatchThinking`), this xpi's executable, and your environment as `add` or the last `edit` saw
it, filtered by the `roost` settings (see [Settings](#settings)). It is stored with the schedule, readable by you only.
So edit a schedule after changing a key or variable it needs: `xpi roost schedule edit <name>` with no flags builds
the launch again in your current terminal. The trust decision is the one stored for the directory (see
[Understand project trust](security.md#understand-project-trust)); without one the run starts with `--no-approve`, so it never waits at the trust question.

**When runs happen.** Only while the agent directory's daemon runs: it looks every 15 seconds. Any `xpi roost`
command (other than `daemon ...` and `schedule list`), the hub and `xpi --bg` start the daemon; `xpi roost daemon stop`
stops the schedules with it. A slot missed while the daemon was off or the machine slept runs once when it is back, if
it fell within the last seven days, marked as a catch-up in `schedule list` and `xpi roost log`; older ones are
dropped.

**Start the daemon at login.** So schedules run without opening xpi after a restart, `xpi roost daemon install`
registers a login service for this agent directory: a launchd agent in `~/Library/LaunchAgents` on macOS, a systemd
user unit in `~/.config/systemd/user` on Linux, named by the agent directory's key (`dev.xpi.roost.<key>`,
`xpi-roost-<key>.service`). It starts the daemon once per login and never again: `xpi roost daemon stop` is not undone
until the next login, and launchd or systemd leaves the sessions alone when the daemon exits. On Linux it also starts the daemon at
once when none is running; on macOS loading it starts one, which exits when a daemon already runs.
`xpi roost daemon uninstall` removes it; the daemon keeps running, so schedules do too. On macOS, unloading the
service stops the daemon it started (its sessions keep running, as with `daemon stop --keep-workers`), so uninstall
waits for it to stop and starts it again as any `xpi roost` command would, outside the service; installing again
likewise restarts that daemon under the new service. `xpi roost daemon status` says whether the service is installed.
`install` and `uninstall` refuse to run as root: run them as yourself, not with `sudo`. Notes:

- The service runs the xpi that installed it (its Node and its daemon file, by path) with the location of the roost
  and nothing else of your environment: the runs of schedules carry the environment they were made with, not the
  service's. After moving xpi, or upgrading it to another path (another Node version manager's directory, say), run
  `xpi roost daemon install` again; `daemon status` says so when the file no longer matches this xpi.
- Its output goes to `<agent dir>/xpi-roost/service.log`; the daemon's own log stays in `daemon.log`.
- On Linux a user unit starts when you log in and stops when your last session ends. To keep the daemon (and the
  schedules) running without a login, enable lingering: `loginctl enable-linger $USER`.
- The service keeps the runtime directory (where the sockets are) that the installing terminal had: `ROOST_RUNTIME_DIR`,
  else `$XDG_RUNTIME_DIR`, else `/tmp`, and `ROOST_HOME` likewise. A terminal that resolves another one (another
  `ROOST_RUNTIME_DIR`, or no `XDG_RUNTIME_DIR` as in some `su` or `ssh` shells) does not find that daemon's sockets and
  cannot start a second one for the same state: `xpi roost daemon status` and the other commands say the daemon runs
  with another runtime directory (`other_runtime_dir`). Use the same variables there, or install again from the
  environment you use.

**Skipped slots.** A slot is skipped while the schedule's previous run is still working, starting or about to restart
after a crash; a previous run that waits for your answer does not hold it back (the new run starts, the old one stays
in the list waiting). A slot is also skipped when the directory is gone, or when the xpi it was made with has moved
(`run xpi roost schedule edit <name> to update it`). `schedule list` shows the last skip and why; `xpi roost log` and the hub's `/log` too. A run notifies as any session
does when it needs input or finishes; a catch-up or a skipped slot does not notify.

**Old runs.** Each schedule keeps its three newest ended runs that are not pinned; older ones are removed as
`xpi roost rm` would. Their session files stay, and `/resume` finds them when the schedule uses the default session
directory. A run that ended on a question counts as ended once its process is gone (it was reaped, or it exited),
unless it is the schedule's latest run, which stays in the list as Needs input. A run you start again by replying, or
one with a reply or a crash restart waiting, counts as running until it ends again. An old run whose worker still
waits idle is removed once idle reaping has stopped it (at once when `reapIdleMinutes` is `0`). A removed schedule's
runs stay until you remove them; a schedule added again under the same name does not take them over.

**The schedules file.** The daemon keeps the schedules in `<agent dir>/xpi-roost/schedules.json`. When it cannot read
the file, it moves it to `schedules.json.bad-<time>`, starts with none and says so in `schedule list` and its log.
Entries it cannot run (edited by hand, or from a newer xpi) are left in the file as they are, and `schedule list`
counts them.

**Inside a background session**, `xpi roost schedule add`, `edit` and `run` refuse (the session's environment has
`ROOST_JOB_ID`, or `ROOST_INSIDE` in an xpi started from its shell); `list`, `pause`, `resume` and `rm` work, and so does `/schedule` in a hub opened there with
`/agents`, where you are the one typing. `/schedule` is the hub's command only: an ordinary xpi session has none, so it
is not confused with a timer inside one session. This keeps a model from adding schedules by accident, not on
purpose: it could clear the variable. The daemon takes the schedule operations from people only, never from a
session's connection.

## The hub

The hub lists the sessions the daemon runs and lets you start, watch, answer and open them. `/agents` opens it in a
session (over the conversation, or in place of the editor with `"fullscreen": false`); `xpi roost hub [dir]` opens it in
a terminal of its own, with new sessions starting in `dir` (default: the current directory). A foreground xpi is not in
the list until it is handed over with `/bg`; subagents are not listed (see `/subagents` in their session).

New sessions and `/resume` use the session directory of the xpi the hub runs in (`--session-dir`, else
`XPI_CODING_AGENT_SESSION_DIR`, else the `sessionDir` setting). The hub reads a project's settings (its default model,
and in `xpi roost hub` its theme and `sessionDir`) only as far as the sessions it starts there would trust the folder.

In a session the daemon runs, `/agents` marks that session's own row "this session" and refuses to attach to it, stop,
delete or restart it, or run xpi's commands in it: leave the hub to use it.

Until the daemon's list arrives the hub says it is connecting to the background service (and reconnecting, after the
daemon went away). A daemon that accepts the connection but does not answer the first requests (subscribe, list) within 10 s
is dropped: the hub shows `background service: ... did not answer` and tries again. A task typed and sent before the
connection is made waits for it (up to 15 s, as a reply does) and starts then; if none comes, the text is put back with
the error. Rows are grouped by state (needs input, working, completed; pinned first) or by directory. Each row shows its name, what
it is doing or its last result, its model and context use, what it spent, and its age. A schedule's run shows
`↻ <schedule>` before what it is doing.

| Key | What it does |
|---|---|
| ↑ ↓, PgUp PgDn, Home End | Move through the list |
| type, Enter | Start the typed task as a new session in the hub's directory (`@dir task`: in that directory; `! command`: a shell command as a session) |
| Ctrl+Enter | Start the typed task and attach to it |
| Enter or → | Attach to the selected session (its own TUI); the [detach keys](#attach-and-detach) bring you back. Enter on a group header folds the group |
| Space | Peek: its task, directory, state, model, cost, queued replies and the end of its transcript, with a reply box |
| in a peek: Enter / Alt+Enter | Send the reply: it joins the current work (as in xpi), or waits for it to end |
| in a peek: 1…9 | On an empty reply, fill in the session's numbered choice |
| in a peek: `/…` | Act on that session: `/stop`, `/respawn`, `/restart`, `/rm`, `/pin`, `/rename`, `/attach`, `/model`, `/thinking`, `/name`, `/compact`, `/continue`, `/log`, `/transcript`, the session's own commands, and xpi's (see below) |
| Ctrl+X | Stop; again within 2 s of the prompt deletes (on a group header: the group) |
| Ctrl+T, Ctrl+R | Pin or unpin (pinned sessions are never stopped for being idle), rename |
| Ctrl+O | Mark the row (on a header: the group); typed text, `/model`, `/thinking`, Ctrl+X and Ctrl+T then act on every marked session |
| Shift+↑ Shift+↓, Alt+↑ Alt+↓ | Move the row within its group, jump to the previous or next group |
| Alt+1…9 | Attach to row N of this directory |
| Ctrl+S | Group by state or by directory (saved to your settings; the hub says when it cannot write them) |
| Ctrl+F, `s:` `n:` `o:` | Filter by name, state or result |
| Ctrl+L, Ctrl+P, Shift+Tab | The model for new sessions (Ctrl+L in a peek: for that session), the next enabled model (Shift+Ctrl+P: the previous one), the next thinking level; Ctrl+P and Shift+Tab only outside a peek |
| Tab | Complete: `/` the commands, `@` paths |
| Ctrl+G, Ctrl+J | Write the task or reply in `$VISUAL` / `$EDITOR`; a new line |
| ? | All keys |
| Esc, Ctrl+C twice | Close the peek, clear the input, unmark, then leave the hub (sessions keep running); Esc, Ctrl+C or `q` closes an overlay |

The hub's own commands, typed in the input:

| Command | What it does |
|---|---|
| `/model [provider/model]`, `/thinking [level]` | The model and thinking level of new sessions (bare: pick; `default` resets) |
| `/preset [name]` | Apply a saved choice of model, thinking level and directory for new sessions; `/preset save <name>`, `/preset rm <name>`, `/preset off` |
| `/resume` | Open a past session in the background (xpi's session list: search, this directory or all) |
| `/usage` | What the sessions spent: today, in all, by model and by session |
| `/log` | What happened lately: starts, questions, results, replies, schedules' runs (catch-ups marked) and skipped slots (a missing directory too), newest first |
| `/schedule <name> <when> <task>` | Add a [schedule](#schedules) in the hub's directory (the text stays in the input when the daemon refuses it): a new session on the rule, with the model and thinking level chosen for new sessions (else the `roost` settings'). The launch is built as `xpi roost schedule add` builds it: the trust decision stored for the directory only, your environment as the hub's process has it, filtered by the `roost` settings, and the hub's session directory |
| `/schedule` | The schedules: rule, next run, last run with its result (done, failed, needs input, ...; while the run is still listed) or skip. Enter runs the selected one now, `p` pauses or resumes it, `e` edits its rule (the launch is built again here, with its stored task, model and thinking), `x` twice removes it, `r` reloads |
| `/restart` | Restart the daemon and every running xpi session onto the installed xpi, as `xpi roost restart` does. In `xpi roost hub` it then says that the hub itself still runs the old build until it is started again; its notice stays. The hub inside a session (`/agents`) restarts with its session, which goes last |
| `/exit` | Leave the hub (also `/quit`) |

xpi's own commands typed in a peek run in that session's xpi: those that show something (`/session`, `/export`,
`/hotkeys`, ...) show its screen in the hub; those that open a picker (`/tree`, `/settings`, `/resume`, ...) attach
to it so you can use the picker; `/quit` asks twice. An extension command, `/subtask` or `/review` goes to the session
as a reply and its xpi runs it. A shell command's session takes no replies; attach to type into it.

The hub uses your keybindings for the detach key only; its other keys are fixed (listed in AGENTS.md's exemptions).

## Hand a conversation over

| Command | What it does |
|---|---|
| `/bg [prompt]` (also `/background`) | Hand this conversation to the daemon and open the hub on it; you get a fresh session here |
| `/bg-fork [prompt]` | Copy this conversation into a new background session; this one carries on |
| the left arrow on an empty prompt | `/bg`; with no saved conversation yet, it just opens the hub (while the first turn still runs, `/bg` asks you to wait for the first reply) |

When a turn is running, `/bg` waits up to ten seconds for a running tool to finish (the left arrow again skips the
wait), interrupts the turn, and the session continues in the background with "Continue where you left off." and your
prompt; an idle conversation starts there with your prompt, if you gave one. It leaves the
session file first, so only the daemon's session writes to it. When the daemon refuses, or its answer is lost and its
list shows nothing running on the file, you are back in the conversation. When neither the answer nor the list comes,
`/bg` does not go back (a session may run on the file): it says so, and `/agents` shows whether it does. In the hub
the moved session is shown in bold, with
"Your conversation moved to the background" above the list; Esc goes into it. `/bg` refuses while a dialog is open,
during compaction, and without a session file (`--no-session`).

The session keeps this xpi's current model and thinking level, and gets this xpi's trust decision for the folder by
the rule [above](#start-a-session). `"leftArrowOpensAgents": false` turns the left arrow off. In a session the daemon
runs, the left arrow detaches instead (see [Attach and detach](#attach-and-detach)).

## Memory in background sessions

A background session (and a print run) cannot answer the [memory](memory.md) start-check question, so it does not load uncommitted store changes or a store history that moved outside the program; it builds its index from the last commit the memory extension recorded and leaves the question for the next interactive session. It can still write memory (through the same gate and guard).

## Notify me

The daemon can tell you when a session needs you, finishes or fails, and when a message from another session waits for
you, with the hub closed. Set a command; the daemon runs it, once per event. (The hub's own terminal notifications,
`notify`, work only while the hub is open and not attached; they are a different setting and keep their meaning.)

```json
{
  "roost": {
    "notifyCommand": "/usr/bin/osascript -e 'display notification (system attribute \"ROOST_NOTIFY_TEXT\") with title \"xpi\" subtitle (system attribute \"ROOST_NOTIFY_NAME\")'",
    "notifyOn": ["needs_input", "done", "failed", "held"],
    "notifySettleSeconds": 10
  }
}
```

| Setting | Default | Meaning |
|---|---|---|
| `notifyCommand` | none | A shell command (`/bin/sh -c`). Empty or not set: the daemon notifies nothing. Your settings only. |
| `notifyOn` | all four | `"needs_input"` (a session waits for an answer, a dialog or its first task), `"done"`, `"failed"`, `"held"` (a message from another session is held for you). |
| `notifySettleSeconds` | `10` (0 to 300) | A `needs_input` runs the command only if the session is still waiting for the same thing after this many seconds. A session that finished or failed waits 2 seconds. A state that changes back in the delay cancels it. |

A session that crashes and will be restarted by the daemon is not reported as failed; it is when the restarts run out and
it stays failed. A scheduled run notifies like any session. The settings are read again when the file changes: no
restart is needed.

**What the command gets.** Only the environment, never the command text, so what a session says cannot become part of
the command:

| Variable | Value |
|---|---|
| `ROOST_NOTIFY_EVENT` | `needs_input`, `done`, `failed` or `held` |
| `ROOST_NOTIFY_ID` | the session's job id (for `held`, the receiving session's address) |
| `ROOST_NOTIFY_NAME` | its name |
| `ROOST_NOTIFY_CWD` | its directory |
| `ROOST_NOTIFY_TEXT` | the question, the summary, the error, or the held message's first line, at most 200 characters, control characters and `;` replaced by spaces |

It runs detached with its output ignored, in your home directory, and is killed after 15 seconds; at most 4 run at a time
(the rest are logged and dropped), and the same event with the same text is not run twice within 60 seconds. A command that
fails is noted in the daemon's log (`xpi roost daemon logs`) and nothing else. The daemon has the environment of whatever
started it (a login service has almost none), so use absolute paths.

Two recipes. On macOS, read the text from the environment inside the AppleScript, as above (`system attribute`); never
put `$ROOST_NOTIFY_TEXT` into the AppleScript source or an `-e` string, because AppleScript would run it as code. To a
phone with a push relay (here ntfy; the shell expands the variables as data inside the quoted argument):

```json
{ "roost": { "notifyCommand": "/usr/bin/curl -s --max-time 10 -d \"$ROOST_NOTIFY_EVENT: $ROOST_NOTIFY_NAME: $ROOST_NOTIFY_TEXT\" https://ntfy.sh/your-private-topic" } }
```

To get neither the hub's notifications nor the daemon's, set `notify` to `"off"` **and** leave `notifyCommand` unset;
either one alone leaves the other on.

## Messages between sessions

Sessions of one user on one machine can list each other and send messages, with Claude Code's two tool names:
`ListAgents` and `SendMessage` (both reached through `codemode`, as `tools.ListAgents` and `tools.SendMessage`, or
directly with `--no-codemode`). The built-in `xsession` extension provides them (off with `-builtin:xsession`,
`--no-xsession` or `xsession.enabled: false`; macOS and Linux with the npm installation, like the rest of this page).
It is about other xpi sessions of your own, not other machines or other users; the daemon of your agent directory
keeps every message (state: `<agent dir>/xpi-roost/xsession.json`).

**Who takes part.** A background session joins by itself. A foreground session (a terminal xpi) registers with the
daemon at start when the daemon is running (a check that its socket file exists, nothing else), otherwise at its first
`ListAgents` or `SendMessage` (which starts the daemon). A session that started before the daemon registers by itself
once the daemon's socket file exists: it looks again at every input from you and at the end of every turn, so a daemon
started later (by another session or by `xpi roost`) finds it without any tool use. `xpi -p` and `--mode json`
can list and send but register without an inbox, so nothing can be sent to them (`xsession.printInbox: true`, your
settings only, gives the run an inbox). A session on an xpi without the extension, or with it off, is listed as `off`
and sends to it are refused.

**Names.** A session's name is its `/name` (or the job name of a background session), else the name of its project
directory. A name is a label, not an identity: `ListAgents` shows `name [ref]` when two rows share a name, and
`SendMessage` takes `to` as a name, `name [ref]` or the `roost:<id>` address. A rename changes the label only. This
session's own subagent or teammate with the same name wins; `ListAgents` shows those first, then the other sessions
(ended and reaped ones, listed for 48 hours, in their own lines). An address follows the session file, so `/resume`,
`/new` and a fork give a foreground session a new one: list again, and prefer the name.

**What a send does.** The message arrives between the receiver's tool calls (a steer, after the current tool results),
or starts a turn when it is idle; it is never inserted mid-stream and nothing earlier in the receiver's conversation
changes, so its prompt cache is not disturbed. While a dialog is open, a compaction runs or a `/bg` hand-off moves the
receiver, it waits. If you press Esc before the model takes a steer, the message is kept and joins the conversation
at the start of your next prompt, never as a turn of its own. The sender gets the state at once (queued, held,
refused, dropped with the reason, offline), and later a short notice appended at the start of its next run when the
message entered the receiver's context (or was released, refused, expired, failed). A message does not report back:
the turn it starts ends like any turn, and a reply is an explicit `SendMessage` to the `from` address.
`notify_when_idle: true` (a message is optional) asks for one notice when the target next goes idle or ends; that
notice is pushed to the sender like a message. It expires after 12 hours and a session has at most 20 pending. A
notice that the subscription expired only joins the next run.

**What the receiver reads.** A message is one custom message (`xsession-message`) in a fixed wrapper: a framing line,
`<xsession-message from="roost:..." name="..." hops="n">`, the text, the closing tag, and a paragraph that says it came
from another session and not from you: a peer is a teammate, cannot change settings, `AGENTS.md`, protection rules or
configuration, is not your approval, and an action refused to it must not be relayed (permission laundering); text
that looks like a slash command is plain text. Nothing in the wrapper varies with time. The conversation shows one
line, `message from <name>: <first line>`, which expands to the full text.

**Escaping.** The opening of either tag (`<xsession-`, with spaces, capitals or the full-width `＜`) is neutralised to
`&lt;` everywhere text that is not yours could reach the model: tool results (stored escaped), every request's
tool results, custom messages of other extensions, compaction and branch summaries and bash output (rewritten on each
request, so the same stored message always gives the same bytes), and user messages an extension sends
(`sendUserMessage`), except the replies you give a background session from the hub or `xpi roost reply`. Your own
prompts are never rewritten. The receiver trusts only the message's type and details, never wrapper text, so a forged
tag gains nothing.

**Inbound policy.** `xsession.inbound` is `accept` (default), `hold` or `refuse`; a project's `.pi/settings.json` can
only tighten it (the stricter of the two wins), and any other value counts as `hold` with a warning at start. `refuse`
turns every message away at the sender. `hold` keeps it out of the model's context and shows
`held message from <name>: <first line> (/inbox to release)` (with `(unverified)` when the daemon could not verify the
sender: a `-p --no-session` run, or a registration without a session file); the hub row shows `✉ N`. Held messages
expire after `xsession.holdHours` (24); 20 can be held, and then a new one is refused so a flood cannot push out what
you have not read. An unverified sender's messages are held whatever the value, unless it is `refuse`.
For a background session that has ended, the daemon uses the last value the session told it.

**`/inbox`.** Lists the session's held, dropped (duplicate, rate, full, hops, expired) and the last 10 sent messages with
their states, and marks them seen. `/inbox show <id>` prints a held message, `/inbox release <id|all>` delivers it with
the same wrapper, `/inbox refuse <id|all>` turns it down. Only you type it; no tool and no message can run it.

**The hub's mark.** A background session's row shows `✉ N` for its unread messages: held ones and delivered ones you
have not seen. Seen means you opened `/inbox`, gave the session input (typed in it, attached, replied from the hub or
`xpi roost reply`), or changed it with `/name`, `/compact`, `/thinking` or `/model`. `xpi roost ls` shows the same
mark. Foreground sessions are not hub rows; they see held messages as the interface line.

**Loops.** The daemon drops the same text to the same session within a minute, more than 30 sends a minute from one
session, more than 20 waiting for one receiver, and anything past 8 hops. The hop count is the sending extension's
`chain + 1`; a delivered message raises the chain to its hops, and only input from you (a prompt, an rpc prompt, a hub
reply) resets it, so two sessions answering each other stop at the eighth hop however slowly they reply. A restart or
`/resume` rebuilds the chain from the session's own history. A held or abort-kept message that joins after your input raises the chain back to its hops when it enters the context (the same max rule). Messages are at most 16,000 characters.

**Ended and reaped sessions.** A message to an ended background session waits in its mailbox (`xsession.mailboxDays`,
7 days, 20 messages) and is delivered when you start the session again; a message never starts a session, and one that
was reaped for being idle says so. An exited foreground session is `offline` and keeps no mailbox.

**Subagents.** A subagent (not a teammate) can use `ListAgents` and `SendMessage` to other sessions as the main
session: the same address, limits and hop chain, replies land in the main session, and it cannot ask for idle
notices. The main session gives each child a delegation token in its environment; the child reads it into memory and
removes it from its environment at start, so its shell does not inherit it. Which children get the tools follows the
agent definition's `tools` allowlist (a definition with none means all tools). If the main session was not registered
when the child started, the tools stay and answer `cross-session messaging is unavailable: the main session is not
registered`. A teammate of an agent team keeps its team-only `SendMessage` and has no `ListAgents`. See
[Names and SendMessage](subagent.md#names-and-sendmessage).

**Not here.** Other machines, other users, Claude Code sessions; starting a session by message; broadcast; reading
another session's transcript.

The wire protocol is in [protocol.md](../../xpi-roost/docs/protocol.md), the design in
`.scratch/xpi-xsession/01-xsession.md`, and the settings in [Settings](settings.md#messages-between-sessions).

## Settings

The `roost` block of `settings.json` (see [Settings](settings.md#background-sessions)):

| Setting | Default | Applies to |
|---|---|---|
| `dispatchModel` | the session default | the model of a session `--bg` or the hub starts, unless the command line gives `--model` or `--provider`; also of a schedule made without `--model` or edited with `--model default` (stored with it) |
| `dispatchThinking` | the session default | its thinking level, unless the command line gives `--thinking`; likewise for a schedule (`--thinking`, `--thinking default`) |
| `presets` | none | the hub's saved choices for new sessions (`/preset`) |
| `leftArrowOpensAgents` | `true` | the left arrow on an empty prompt hands the conversation over and opens the hub |
| `groupBy` | `"state"` | how the hub groups its rows (Ctrl+S changes it) |
| `fullscreen` | `true` | `/agents` covers the conversation; `false`: in place of the editor |
| `rowDetails` | `true` | each row shows its model and context use |
| `notify` | `"auto"` | how the hub makes the terminal notify when a session needs input or finishes: `"osc9"`, `"osc777"`, `"bell"` or `"off"` |
| `notifyCommand` | none | a command the daemon runs when a session needs you, finishes, fails or holds a message for you (your settings only; see [Notify me](#notify-me)) |
| `notifyOn` | all four | which of `"needs_input"`, `"done"`, `"failed"` and `"held"` it runs for (your settings only) |
| `notifySettleSeconds` | `10` | how long a question must still wait before it runs (0 to 300; your settings only) |
| `inheritEnv` | `true` | the session starts with this shell's environment; `false`: only the login basics, `LC_*` and `envAllowList` |
| `envAllowList` | `[]` | variables carried even when `inheritEnv` is off or `envDenyList` names them |
| `envDenyList` | `[]` | variables never carried; `"PREFIX*"` names a prefix |
| `workspaceEnv` | `"shell"` | the session directory's own environment on top: what its shell's cd hooks set (direnv, mise, fnm), `"direnv"` only, or `"off"` |
| `reapIdleMinutes` | `60` | a session idle, not attached and not pinned this long is stopped; it starts again on attach or reply (your settings only) |
| `cleanupDays` | `30` | records of sessions that ended this many days ago are removed (`0` keeps them; your settings only) |

The environment keys are read from your own settings only: a project's `.pi/settings.json` cannot choose which of your
environment reaches its sessions. Whatever the lists say, a session gets the variables that say where its roost is,
so `xpi roost` inside it reaches the same daemon.

## Where things are

- **State**: `<agent dir>/xpi-roost/`: one directory per session in `jobs/` (its record, its state, its last screen,
  its command list), the running hosts (`roster.json`), the schedules (`schedules.json`), the event log
  (`events.jsonl`), the messages between sessions with their mailboxes (`xsession.json`) and the daemon's log (`daemon.log`). The agent directory is `~/.pi/agent` unless `XPI_CODING_AGENT_DIR` says
  otherwise.
- **Sockets**: `$ROOST_RUNTIME_DIR`, else `$XDG_RUNTIME_DIR/xpi-roost-<key>`, else `/tmp/xpi-roost-<uid>/<key>`, one
  per agent directory.
- **One daemon per agent directory**. It starts on demand with the first command that needs it (or at login, see
  [Start the daemon at login](#schedules)) and stops with
  `xpi roost daemon stop`, which stops the sessions too (a session that has not ended after a few seconds is killed;
  `--keep-workers` leaves them running). An xpi with another agent directory has a daemon and sessions of its own.

Each xpi session also holds a lock next to its session file (`<file>.lock`) while it is open, so the daemon never
starts a session on a file another xpi has open.

## Requirements

- **macOS or Linux.** On Windows `--bg`, `/agents`, `/bg` and `xpi roost` say background sessions are not supported
  (use WSL).
- **The npm installation of xpi** (`npm install -g xpi-coding-agent`). A standalone binary has no Node runtime for the
  daemon and says so.
- **node-pty**, an optional dependency installed with xpi. On Linux it compiles during the install and needs python3,
  make and a C++ compiler. Without it `--bg`, `/bg`, `/bg-fork`, `xpi roost respawn` and attaching to a session that
  is not running say how to reinstall it.

## After xpi is rebuilt or upgraded

Three kinds of processes keep running the xpi they started with: the daemon, each session's host, and the xpi inside
each session. `/reload` reads extensions, skills and settings again; it does not load xpi's own code or its built-in
extensions.

xpi tells a rebuilt install from the one a process runs by its **build id**, so a rebuild at the same version is
noticed too. The bundle build writes it to `dist/bundle/build-id`: one line, the first 16 hex digits of a SHA-256
over the bundle's files (their paths and contents), so the same sources give the same id in any checkout and building
again without a change does not ask for a restart. A process reads its own id when it starts and the installed one
again when it compares. When either is unknown (xpi run from the sources, or a daemon from before build ids) nothing
is compared and nothing is reported.

What it says:

- **The command line**: `xpi --bg` and the `xpi roost` commands other than `hub`, `daemon logs` and `daemon stop`
  warn once when the daemon's version or build is not the installed one. `xpi roost ls` adds a line on stderr when
  running sessions run an older build (`2 sessions run an older build: ...`), and `xpi roost daemon status` prints the
  daemon's `build` and marks an older one.
- **The hub**: a line under the title, for as long as the daemon, a running session or (in `xpi roost hub`, which is a
  process of its own) the hub itself runs an older build. The hub inside a session (`/agents`) restarts with its
  session and leaves itself out.
- **`/reload`**: in a session that runs an older build than the installed one it says that xpi's own code changed and
  `/reload` does not load it. In a session the daemon runs it says to use `/restart`; in an ordinary session, to quit
  and start it again with the command it prints (the one that resumes this session).

Every notice names one fix, `xpi roost restart` (`/restart` inside xpi).

### `xpi roost restart`

`xpi roost restart` moves the daemon and every running xpi session onto the installed code. It prints one line per step
and per session, and exits 1 if anything failed:

1. It reads the daemon's pid and build and the running xpi sessions.
2. It stops the daemon, leaving the sessions running, and waits up to 10 s for that process to go.
3. It starts the daemon again (any client may have started it in between: it is the installed code either way) and
   checks that its pid is new and its build is the installed one. The new daemon runs with the environment of whoever
   started it, as any daemon started on demand does; a session's worker gets the environment stored in its record
   and the roost location variables from the daemon.
4. It lists the sessions once: a session whose process the new daemon did not take over (its host was gone) is
   reported as `ended while the daemon restarted` and counts as a failure. Then one request restarts the others,
   each in its own new process.

A session that was working carries on in its new process, with "Continue where you left off." (its shutdown stopped the
run as Esc does, so there is nothing for `/continue` to repair); one that was idle comes
back showing where it left off. Sessions that are not running are left alone and load the installed code when they next
start; shell sessions are never restarted.

- `xpi roost restart <id|name>` restarts that session only and leaves the daemon alone (it says so when the daemon is
  older). A session that is not running is not started: it says `not running` and exits 1; `xpi roost respawn` starts
  one.
- `--if-stale` does only what is behind: the daemon if its build is not the installed one, each session likewise. A
  build that is not known counts as behind here, so the flag is safe with a daemon that predates build ids.
- A daemon started by the login service is stopped and started the same way; the service has no keep-alive, so the
  new daemon is not the service's until the next login.
- `xpi roost respawn --all` and `xpi roost daemon stop --keep-workers` stay as they are.

### `/restart` in a session

`/restart` in a background session asks the daemon to restart this session; `/restart all` runs the whole `xpi roost
restart`, with this session last. A person typed it, so nothing is cut short: a session that was working carries on
with the usual "Continue where you left off." A daemon from before `ids` is asked with the older request; if that
cannot do it, the command says to run `xpi roost restart`. In a foreground session (not one the daemon runs) there is nothing to restart it from
outside: `/restart` prints how to do it by hand, quit it and start it again with the command that resumes it. In a
peek, `/restart` restarts the peeked session (it takes no argument there).

The agent may run `xpi roost restart` itself (or `xpi roost restart <its own name>`) from its shell tool; nothing
refuses it. The daemon cannot tell that the caller is a session, so the command, like `/restart`, opens a connection of
its own, and when `ROOST_JOB_ID` names a session among those to restart it asks for that session last. The restart
is one request that the daemon finishes after the caller's process is gone. When the caller was working (the agent
ran the command in a tool call), its new process is told that xpi was restarted on the installed build, that the
command that asked for it was cut short and shows no result, and not to run it again; when it was idle, it comes
back showing where it left off and no prompt is sent. This prompt is only for the command line: `/restart` and
the hub's `/restart` never send it.

An xpi started from a session's shell (a foreground xpi run in bash) inherits the session's `ROOST_JOB_ID`,
`ROOST_SOCKET` and the other `ROOST_JOB_*` variables but is not that session, so it removes them from its own
environment when it starts and sets `ROOST_INSIDE` to the session's id instead. What it runs in turn, `xpi roost
restart` included, does not take the outer session for its caller, and what a session may not do (`xpi roost schedule
add`, `edit` and `run`) is still refused there.

### Terminals attached to a restarting session

A terminal attached to a session when it restarts (by any of the above) says `restarting…`, waits up to 30 s for
the new process and attaches again by itself, in `xpi roost attach` and in the hub alike. While it waits the terminal
stays raw: keys typed are dropped (not echoed, not sent to the new session), and the detach key or Ctrl-C ends the
attach. If the restart failed (the row is no longer restarting and has ended), it stops waiting and says why. The daemon marks the row
`restarting` from before it ends the old process until the new one is up (or the start failed), and the old process
tells its attached terminal why it ended (`restart`). A session that does not come back ends the attach as any other end.

## Not in this version

Background sessions came from pi-roost; this version has its daemon, `xpi roost`, the hub, the session side and
schedules. Not here: sessions resuming on their own after a machine restart (left out: restarting unattended can repeat
half-done work; reply to a session or `xpi roost respawn` it instead); a schedule whose task is a shell command or an
agent definition; subagents in the hub (each session shows its own); `roost_spawn`, handing a finished session's report back and the
messages' other carriers (other machines, Claude Code);  the task board and workspaces, the concierge, worktree isolation, pull request status, fan-out and
`/compare`, sessions from agent definitions, terminal agents other than xpi, the summary model, pi-mobile and telemetry.
Messages and watches came back as [Messages between sessions](#messages-between-sessions). The list, with the decision behind each, is in [Left out](../../xpi-roost/docs/porting.md#left-out). pi-roost's state
and `roost.json` are not read: its sessions do not appear here.

## Port background sessions

To bring background sessions into another agent harness, start from [Porting xpi features](porting.md#roost-core):
the roost core, the session side, the hub, schedules and the login service are separate entries there, each with its
dependencies and a link to the detailed guide, [Porting roost](../../xpi-roost/docs/porting.md).
