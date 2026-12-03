# Porting roost

> **In the component menu.** This guide covers five entries of
> [Porting xpi features](../../xpi-coding-agent/docs/porting.md): the
> [roost core](../../xpi-coding-agent/docs/porting.md#roost-core) (daemon, PTY host, command line), the
> [session side](../../xpi-coding-agent/docs/porting.md#roost-session-side), the
> [hub](../../xpi-coding-agent/docs/porting.md#roost-hub), [schedules](../../xpi-coding-agent/docs/porting.md#schedules)
> and the [login service](../../xpi-coding-agent/docs/porting.md#login-service). The core depends on no other component
> and nothing of the host agent; it needs node-pty, unix sockets and child processes. Linux is the reference platform:
> see [Platform notes](#platform-notes) (Linux first, then macOS).

How background sessions work in xin-pi, for an engineer who rebuilds them in another host agent. It replaces
pi-roost's `docs/porting.md` (written in Chinese against pi-roost v0.1.21, main `890cbe9`), cut to what xin-pi has:
phase 1's daemon, PTY host, `xpi roost`, hub and session side, and phase 2's schedules and login service
([Phase 2: schedules](#phase-2-schedules)), and phase 3's messages between sessions
([Phase 3: xsession](#phase-3-xsession), the daemon's part). Everything pi-roost had beyond that is listed in [Left out](#left-out)
with the decision that cut it; pi-roost's own document stays in its repository for those parts.

The code: `packages/xpi-roost` (the core, the command line and the hub) and `builtin:roost`
(`packages/xpi-coding-agent/src/extensions/roost/`, the adapter). The spec and its decisions are
`.scratch/xpi-roost/01-roost-core.md` and `.scratch/xpi-roost/decisions.md`; "decision N" below is the spec's numbering.
Phase 2's spec is `.scratch/xpi-roost/02-schedules.md`; "phase 2 decision N" is its numbering. `port-inventory.md` lists
every pi-roost file and where it went, `protocol.md` every op. The user guide is
`packages/xpi-coding-agent/docs/roost.md`.

## The architecture in one picture

```text
 xpi (/agents, xpi roost hub) ──┐                       ┌── host ── PTY ── xpi, worker role (session A)
 xpi (any foreground session) ──┼── unix socket ── daemon ── host ── PTY ── xpi, worker role (session B)
 xpi roost <command> ───────────┘   (JSON lines)        └── host ── PTY ── sh -lc "npm test"
                                                           ↑ host socket (binary frames)
```

| Part | Files | Processes | Knows the host agent? |
|---|---|---|---|
| daemon | `xpi-roost/src/daemon/main.ts` | one per user and agent directory, started on demand | no |
| host | `xpi-roost/src/host/main.ts` | one per session; holds the PTY and a headless mirror of the screen | no (node-pty, `@xterm/headless`, `@xterm/addon-serialize`) |
| command line | `xpi-roost/src/cli.ts` (`runRoostCli`), run by `xpi roost` | short-lived | no: the caller gives the agent directory, the entry files, the detach key and `scheduleLaunch` (a schedule's launch, phase 2) |
| library | `xpi-roost/src/lib/` | | no |
| hub | `xpi-roost/src/hub/` | inside xpi (`/agents`) or its own terminal (`xpi roost hub`) | draws with `xpi-tui` only; everything about xpi comes in `AgentViewOptions` (`scheduleLaunch` included) |
| login service | `xpi-roost/src/lib/service.ts`, run by `xpi roost daemon install` | none of its own: launchd or systemd starts the daemon at login | no: it runs what `connectOrStart` runs |
| adapter | `xpi-coding-agent/src/extensions/roost/` (`builtin:roost`) | loaded in every xpi process | yes: the only part that does |

A background session is an ordinary interactive xpi running in a pseudo-terminal that a host process holds. Attaching
passes a real terminal through to it, so the user sees xpi's own TUI; detaching leaves the process running. The
adapter inside that xpi reports its state and takes replies; it does not change how xpi works.

Decision 1 keeps the core free of the host agent: `xpi-roost` imports nothing of xpi except `xpi-tui`, and that only
under `src/hub/` (`test/protocol-doc.test.ts` checks the import graph; `scripts/check-entry-graphs.mjs` keeps each
entry from loading the others). To port roost, keep `xpi-roost` as it is, rewrite the adapter, and give the hub a TUI
library that offers what `xpi-tui` gives it (or rewrite the hub against `RoostPort`, `src/hub/roost-port.ts`, its only
seam to the daemon).

## What the host agent must have

Marked ★: without it the design does not work.

### Process and command line

| | What | In xpi | Used for |
|---|---|---|---|
| C1 ★ | The interactive TUI runs in a PTY | `xpi` | the worker is that process |
| C2 ★ | Continue a session from its file: `--session <file>` | `--session` | starting, restarting and respawning a worker |
| C3 ★ | A first prompt on the command line after `--` | positional message | a new session's task |
| C4 ★ | A session file path can be chosen before the first write | `SessionManager.create(cwd, dir).getSessionFile()`; xpi writes the file with its first reply | the daemon accepts a file that does not exist yet |
| C5 | Extensions loaded from the command line | `-e`, `--no-extensions` | a worker loads what its starter loaded (`passthroughArgs`, `lib/dispatch.ts`) |
| C6 | Flags of an extension | `pi.registerFlag` | `xpi --bg "<task>"`, `--bg-name` |
| C7 | No blocking question at start in an unattended terminal | `--approve` / `--no-approve` for project trust | a worker must never wait where nobody sees it (`sessionTrust`, `background.ts`) |

### Extension API used by the adapter

Events (`pi.on`): `session_start`, `session_shutdown` (the write lock, the worker's connection), `agent_start`,
`agent_settled` (a turn's end: done, waiting or failed), `message_end` (the last answer, errors),
`tool_execution_start` and `tool_execution_end` (the current tool; `/bg` waits for one to end), `ui_prompt_start` and
`ui_prompt_end` (a dialog is open), `session_info_changed` (a rename), `model_select` and `thinking_level_select`,
`session_tree`, `session_before_compact`, `session_compact` and `session_compact_failed`.

Calls:

| Call | For |
|---|---|
| `pi.sendUserMessage(text, { deliverAs })` | a reply: steer into the running turn, a follow-up after it, or a new turn when idle (M28) |
| `pi.registerCommand`, `pi.registerFlag`, `pi.getFlag` | `/agents`, `/bg`, `/background`, `/bg-fork`; `--bg`, `--bg-name` |
| `pi.getCommands`, `pi.events.emit` | the hub's command menu; `agents:job_needs_input` and `agents:job_completed` on the event bus (NT-2) |
| `pi.setSessionName`, `pi.setThinkingLevel`, the model registry, `pi.getThinkingLevel` | `/name`, `/model`, `/thinking` sent as replies; the model and level a hand-off keeps |
| `pi.appendEntry` | the recap line on attach (not in the model's context) |
| `ctx.sessionManager.getSessionFile()`, `getSessionName()`, `getBranch()`, `getEntries()` | where the session is, its name, its first message, its spend (M24) |
| `ctx.isIdle()`, `ctx.waitForIdle()`, `ctx.abort()`, `ctx.shutdown()`, `ctx.compact()` | delivery, the hand-off, `--bg`'s exit, `/compact` |
| `ctx.switchSession(file, { withSession })` | the hand-off: leave the file, then let the daemon start its one writer |
| `ctx.ui.custom()` with a TUI that can stop and start | the hub over the conversation, and giving the terminal away while attached |
| `ctx.ui.onTerminalInput(fn)` | the left arrow on an empty prompt; the detach keys of an attached session |
| `ctx.getContextUsage()`, `ctx.modelRegistry` | the context column (M8), the model list, subscription use |
| `ctx.isProjectTrusted()` | the trust a session started from here gets |

If the host agent has no `switchSession`, the hand-off can only happen after the foreground process exits (it holds the
write lock). If its TUI cannot be embedded, run the hub as its own program, as `xpi roost hub` does: the protocol is
the same.

## What to copy and what to rewrite

Copy `packages/xpi-roost` whole; it has no xpi in it. What carries the host agent's names or formats:

| Where | What |
|---|---|
| `lib/paths.ts` `roostHome()`, `runtimeDir()` | `<agent dir>/xpi-roost/`; `$XDG_RUNTIME_DIR/xpi-roost-<key>` (Linux) or `/tmp/xpi-roost-<uid>/<key>` (macOS, or no `XDG_RUNTIME_DIR`), `<key>` a hash of the agent directory. Keep socket paths short: `runtimeDir()` falls back to `/tmp` when a socket path would pass 100 bytes (the limit is 108 on Linux, 104 on macOS); see [Platform notes](#platform-notes) |
| `lib/paths.ts` `SESSION_AGENT_DIR_ENV` | the variable a worker reads its agent directory from (`XPI_CODING_AGENT_DIR`) |
| `lib/identity.ts` `JOB_ENV` | `ROOST_JOB_ID`, `ROOST_JOB_TOKEN`, `ROOST_SOCKET`, `ROOST_JOB_DIR`; `JOB_ENV_NAMES` (with `ROOST_RESTORE`) is never inherited by another job or by the daemon |
| `lib/dispatch.ts` `VALUE_FLAGS`, `BOOL_FLAGS`, `PATH_FLAGS` | the flags a worker repeats: `-e`, `--extension`, `--model`, `--provider`, `--thinking`, `--session-dir`, `-ne`, `--no-extensions`, `--offline`; relative paths made absolute |
| `lib/dispatch.ts` `buildLaunch()` | a worker's argv: `[execPath, cli, --session <file>, ...passthrough, --model, --thinking, --approve or --no-approve, --, task]` (a shell command runs as `$SHELL -lc <command>`) |
| `lib/store.ts` `taskArg()`, `respawnCommand()`, `SESSION_RESTORED_FLAGS` | a task starting with `@` gets a space (xpi reads `@x` as a file); a respawn drops the first prompt of a written session and `--model`, `--provider`, `--thinking`, then passes the worker's last reported model and level |
| `lib/heuristics.ts` `QUESTION_PHRASES` | the phrases that make a last answer a question |
| `lib/config.ts` | the `"roost"` settings keys, their defaults and the user-only keys |
| `lib/service.ts` `serviceName()` | the login service's names, `dev.xpi.roost.<key>` (launchd) and `xpi-roost-<key>.service` (systemd); rename them for the host agent, as the state and runtime directories |

Rewrite the adapter (`builtin:roost`) for the host agent. Give the hub what `AgentViewOptions` asks: `connect`,
`launch` and `launchShell`, `isDetachKey` and `detachKeyName`, models, presets, resume, `builtins` (the host agent's
slash commands, each with how a peek runs it: `hub`, `screen`, `picker`, `confirm`, `reply`), `selfId` in a session the
daemon runs, and `scheduleLaunch` (phase 2): a schedule's launch built as the host agent builds a new session's, with
`{{run}}` where each run's session file name goes. `runRoostCli` takes the same `scheduleLaunch` for
`xpi roost schedule add|edit`; without it, schedules cannot be made there. `runRoostCli` also takes `refuseText(text, env)`: a
hook that returns a refusal for text about to become a session's prompt (`reply`, the task of `schedule add|edit`); xpi
uses it to refuse a `/loop` start from inside a session. Without it nothing is refused.

## Building it, step by step

pi-roost was built in milestones; this is the order phase 1 keeps, with the milestone ids that the code's comments
use.

### 1. Daemon, host and command line (M1)

1. **Directories.** The runtime directory is `0700`; each level that exists (two under `/tmp`) must be a directory of
   this user's, not a link (`checkLevels`, `lib/paths.ts`). Sockets are `0600`. This is the security boundary: one
   user trusts their own processes.
2. **Atomic writes** (`lib/atomic.ts`): a temporary file, `fsync`, `rename`, `fsync` of the directory. All JSON state
   goes through it.
3. **Process identity** (`lib/proc.ts`): pids are reused, so a process is its pid and its start time (`ps -o lstart=`).
4. **Locks** (`lib/locks.ts`): created with `O_EXCL`, holding `{pid, token, at}`; stale only when the holder is gone,
   and a fresh empty file (two seconds) is not stale. `daemon.lock` (runtime directory) and `state.lock` (state
   directory) keep one daemon per agent directory; `<session file>.lock` is the session write lock (DM-8).
5. **Layout** (`lib/store.ts`, `lib/paths.ts`). One writer per file:

   ```text
   <agent dir>/xpi-roost/
     daemon.log         JSON lines
     service.log        the login service's stdout and stderr (phase 2)
     schedules.json     the schedules and their stored launches, 0600 (phase 2)
     roster.json        live hosts by job, {hostPid, hostToken}: a restarted daemon takes them over
     events.jsonl       the event feed (`events` op, the hub's /log, `xpi roost log`)
     scratch/           hand-off sessions of /bg, never written
     state.lock
     jobs/<id>/
       job.json         fixed at dispatch: id, name, cwd, sessionFile, command, env, model, thinking, origin, kind
       state.json       written by the daemon only
       worker.json      the host: its worker's pid
       exit.json        the host: {code, signal, at}
       attached.json    the host: who is attached
       screen.txt       the host: the screen as text
       commands.json    the worker: its slash commands, for the peek (M61)
       host.log
   <runtime dir>/daemon.sock  daemon.lock  host-<id>.sock
   ```

6. **The daemon protocol** (`lib/protocol.ts`, `lib/protocol-schema.ts`, `protocol.md`): JSON lines over a unix
   socket. A request is `{id, op, args}`, an answer `{id, ok, result}` or `{id, ok: false, error, code}`, and pushed
   events are `{event}`. Every op has a schema that the daemon checks at its entry; `lib/callers.ts` says who may call
   it (a Person, a Session, an unregistered agent). Limits: a request line of 4 MiB, 1024 connections, 256 requests in
   flight, 16 MiB of unread events.
7. **The host** (`host/main.ts`, argument: the job id). It starts `job.json`'s command with node-pty in the job's working
   directory (`cwd`), with the job's environment, `TERM=xterm-256color` and the job's identity (a shell job gets none). The
   output also feeds an `@xterm/headless` terminal (scrollback 1000) whose text goes to `screen.txt`. Its socket speaks
   binary frames (`lib/framing.ts`): `[type u8][length u32 BE][payload]`, at most 16 MiB, types `HELLO`, `DATA`,
   `RESIZE`, `DETACHED`, `CONTROL`, `REPLY`. The first frame is `HELLO {role: "attach" | "control", cols, rows}`. One
   attach at a time; a new one takes over (`DETACHED {reason: "takeover"}`). A host the daemon ends for a restart
   (`terminate` with `reason: "restart"`) tells its terminal `DETACHED {reason: "restart"}`, not `exit`. Control ops:
   `snapshot`, `status`, `detach`, `terminate` (SIGTERM, SIGKILL after 5 s), `terminate-idle`, `command`. On Linux node-pty is compiled at
   install and spawns directly; on macOS its prebuilt `spawn-helper` can lose its execute bit, and the host sets it
   again (`fixSpawnHelper`), node-pty's scripts do not.
8. **The daemon** (`daemon/main.ts`). It takes its locks, loads the jobs, takes over the hosts that `roster.json` names
   and that are still the same processes, ends the others, and listens. A client that finds no daemon starts one
   (`DaemonClient.connectOrStart`: `spawn(process.execPath, [daemonEntry], { detached: true })`, then pings for up to
   three seconds), without the job identity in its environment. Every second it checks the hosts. `shutdown` without
   `keepWorkers` (and `rm`) terminates hosts and waits six seconds; a host still there then is killed with SIGKILL, and
   its session with it, but only while the host's pid is still that host (its start token, or this daemon's child
   before the token was read) and the session's is that host's child; the daemon log says so. A session whose host
   is already gone (an orphan) is not killed by the daemon. `dispatch` refuses a
   relative or missing directory, an empty command, a relative session file, and a file that is locked or already run
   by a job (`locked`); a taken name gets ` (2)`. Each job gets a random token, given to its worker by the host.
9. **The command line** (`src/cli.ts`): `ls`/`list` (`--all`, `--cwd`, `--json`), `logs`, `log` (`-n`, `--follow`),
   `attach`, `reply`, `stop`, `rm`, `respawn` (`--all`), `restart` (`[<id|name>] [--if-stale]`, the steps in `lib/restart.ts`, which the hub's and the
   session's `/restart` call too), `daemon status|logs|stop` (`--keep-workers`), `hub`; phase 2 adds `schedule ...` and
   `daemon install|uninstall`. A daemon of another version, or one that runs an older build than the installed one,
   gets a warning with the way out: `xpi roost restart`.
10. **The attach loop** (`lib/attach.ts`): raw mode, bytes passed through; `attachFollowingRestart` attaches again to the
    new host when this one ended with the reason `restart` (or the row says `restarting`), for up to 30 s. The caller's matcher says which whole key
    detaches (decision 11: xpi passes its `app.suspend` binding); a key split over reads is held until whole; a
    bracketed paste is text. On the way out it resets the terminal (`TERMINAL_RESET`: keyboard protocols, bracketed
    paste, mouse, cursor).

Check: `xpi --bg "write hello world"` returns at once; `xpi roost ls` shows it after the terminal closed;
`xpi roost attach <id>` shows its TUI and the detach key leaves it running; after `kill` of the daemon, the next
command starts one that takes the hosts over.

### 2. The worker reports (M2)

A process is a worker when its environment has `ROOST_JOB_ID`, `ROOST_JOB_TOKEN` and `ROOST_SOCKET` (`jobIdentity`,
`lib/agent-client.ts`; `isRoostSession`, `xpi-roost/session`). The worker keeps the identity and takes the token out
of the environment (`worker.ts`), so the tools the session runs do not inherit it; a process started inside the session still has
`ROOST_JOB_ID` (the hub uses it as `selfId`).

1. **State** (`lib/worker-state.ts`, `WorkerTracker`, pure): a turn starts → working; a tool starts or ends (nested
   tools ignored); a turn ends → failed (an error, not aborted), waiting on a question (the last answer asks, with its
   numbered choices), or done; a dialog → waiting on a dialog (a custom one only after two seconds); five seconds
   after a start with no turn and no message → waiting for a first prompt. `ROOST_RESTORE=1` (a respawn) restores the
   state from the session's last answer.
2. **Reporter** (`lib/agent-client.ts`): a whole snapshot each time, one request in flight, a state change at once,
   row text at most every 15 seconds, reconnect with backoff (half a second, doubling to five), a last flush of half a
   second at shutdown.
3. **The daemon's `report`**: checks the token, binds the connection as the job's worker, clips every field.
4. **How a session ends** (`finalize`): a shell job ends done on exit status 0, else failed, and its row goes after
   five minutes. A reaped session keeps its state, marked reaped. A stop → stopped. A host found dead at the daemon's
   start: a working session is failed when it reported within 48 hours, else stopped; any other keeps its state (a
   blocked one not waiting on a question becomes done). A host that vanished → failed. A crashed worker
   that was working restarts with "Continue where you left off." after 1, 5 and 15 seconds, three times in a row at
   most; a worker that has run for over a minute and reports a state other than working resets the count (DM-5). Otherwise the worker's last word stands (failed, a
   question), else done.

### 3. Replies (M3, M28)

The daemon queues each reply in `state.json` (`pendingReplies`, numbered, at most 50) until the worker acks it, so a
restart loses nothing. A connected worker gets `deliver`; otherwise the reply is saved for the session's next start,
and an ended session is respawned for it. The worker's `ReplyQueue` (`worker.ts`) delivers in order: steer or follow-up
while a turn runs (M28), a new turn when idle; it waits while a dialog is open or compaction runs. `/name`, `/model`,
`/thinking` and `/compact` act at once. Request ids (M36, M51): `requestOnce` (`lib/client.ts`) resends a reply or a
dispatch with the same id after a lost answer, and the daemon takes it once; a caller that gets `lost` must not undo
what the request may have done (the hand-off checks the list before going back, see step 5).

### 4. Attach and detach (M4, M21, M22, AT-5)

- On attach the host replays its screen (M21, `serialize` without scrollback) instead of making the TUI redraw; several
  terminals can take turns (M22). `attached.json` records it, and when the worker reported `attachSignal: true` the
  host sends it SIGUSR2. The worker sends `attachSignal: true` only once its SIGUSR2 handler is installed (by the
  recap, `recap.ts`): without one, SIGUSR2 ends the process.
- The detach keys of an attached session (`detach-keys.ts`, decision 11): `app.suspend` once (also in a dialog),
  `app.clear` twice within a second, `app.exit` twice on an empty editor, the left arrow on an empty editor (a fixed key,
  AGENTS.md's exemption), a submitted `/quit` or `/exit`. Key releases are skipped. The worker asks its host to
  `detach`.
- `ensureLive` (`lib/resume.ts`): attaching to an ended session respawns it first (a failed one with "Continue where
  you left off.") and waits for its host socket (15 s).
- The recap: one dim line in the transcript, not in the model's context, about what happened while nobody watched.
- Earlier history (M53, `earlier-history.ts`): in fullscreen xpi, scrolling to the top loads the messages from before
  the latest compaction, a few at a time, drawn with xpi's own message components.

### 5. The hand-off (M5)

`foreground.ts`, with the client and the launch in `handoff.ts` (loaded when used):

1. `/bg`, `/background`, or the left arrow on an empty prompt editor (`leftArrowOpensAgents`).
2. While a tool runs, wait up to ten seconds for it (the left arrow again skips the wait), interrupt the turn, and make
   the first prompt "Continue where you left off." (plus the user's prompt).
3. `ctx.switchSession(scratch)`: the process leaves the file (its `session_shutdown` releases the write lock) for a
   session in `scratch/` that is never written. In `withSession`, dispatch the file (`origin: "adopt"`) with
   `requestOnce`; open the hub on the new row; then switch to a fresh session beside the moved one.
4. Back to the original only when nothing runs on it: a refusal, or a lost answer and a list without a running job on
   the file. With no answer and no list, stay out of the file and say so.
5. `/bg-fork`: copy the session file and dispatch the copy (`origin: "fork"`); this session carries on.
6. A hand-off passes the model and thinking level the session uses now, not the flags it was started with, and the
   trust decision by `xpi --bg`'s rule (`sessionTrust`).

The hub opened after the switch belongs to the new runtime: the old runtime's API is stale. `view-state.ts` keeps the
API of the runtime that loaded the extension last, and the hub reads it at each call.

### 6. The hub (M6, M8, M23 to M25, M27, M28, M48, M61, M79)

- Data, all in the library: `lib/view-model.ts` (groups: pinned, needs input, working, completed; or by directory;
  icons, ages, order), `lib/filter.ts` (`s:` `n:` `o:`), `lib/dispatch-input.ts` (`task`, `@dir task`, `! command`,
  `/model`, `/thinking`, `/resume`), `lib/usage.ts`, `lib/job-events.ts` (notifications: OSC 9, OSC 777, BEL, the
  terminal title).
- Drawing: `src/hub/agent-view.ts` with one view (the list or a row's peek) and one layer at a time (help, picker,
  rename, an overlay; M79), `overlay-host.ts` and `overlays/` (log, usage), `task-editor.ts` (xpi's editor for the
  task and the reply, M17). All daemon calls go through `RoostPort` (`roost-port.ts`).
- Until the daemon's first list arrives the hub says it is connecting and shows no counts or groups (which would read
  as "no sessions"); after a dropped connection it says it is reconnecting until the next list.
- Attaching from the hub: stop the TUI, run the attach loop, start the TUI and redraw.
- A model change in a peek counts when the worker reports it: the hub says "now uses …" or, after eight seconds,
  "model switch failed (credentials? envAllowList): still …".
- The peek's commands: the hub's own (`/stop`, `/respawn`, `/rm`, `/pin`, `/rename`, `/attach`, `/model`, `/thinking`,
  `/name`, `/compact`, `/continue`, `/log`, `/transcript`), the session's (`commands.json`), and the host agent's built
  ins as `builtins` classes them (`commands.ts` in the adapter).

### 7. Idle sessions and old records (M7, M15)

Every 30 seconds the daemon stops sessions that are idle, not pinned, not in a dialog, with no reply queued, not
attached and idle for `reapIdleMinutes` (default 60); they are marked reaped and start again on a reply or an attach.
It checks again after reading the host's state, and the host itself refuses to stop an attached session
(`terminate-idle`), since an attach may come in between. `cleanupDays` (default 30, `0` keeps them) removes the records
of sessions that ended that long ago, except pinned ones, ones still waiting and ones with replies queued.

### 8. The environment of a session (M20)

`lib/workspace-env.ts`, `lib/dispatch.ts`: a session starts with the starter's environment (`inheritEnv`), less
`envDenyList` (`"PREFIX*"` names a prefix), plus `envAllowList`; or with only the login basics, `LC_*` and
`envAllowList`. On top comes what the directory's shell hooks set (`workspaceEnv`: `"shell"`, `"direnv"` or `"off"`).
These four keys are the user's only. The roost's location variables (`ROOST_AGENT_DIR`, `ROOST_HOME`,
`ROOST_RUNTIME_DIR`, `ROOST_HOST_ENTRY`) and `XPI_CODING_AGENT_DIR` always reach the session, so roost inside it
reaches the same daemon (decision 7).

## Phase 2: schedules

Spec 02, from pi-roost's M39 and M40, measured against Claude Code's local scheduled tasks; the login service is new
(pi-roost had none). Built in three PRs: the daemon and the command line, the hub, the login service.

**What moved.** `lib/schedule.ts` (the rule parser and the slot arithmetic, DST included, a slot at least 1 s ahead),
`lib/schedules.ts` (the store, the tick and the ops, with narrow ports and an injected clock), `lib/clock.ts` and the
tests' `support/clock.ts`, `hub/overlays/schedules.ts`, and the parts phase 1 had cut from `store.ts` (`schedule`,
`scheduleId`), `events.ts` (kind `schedule`: a run started as due, catch-up or now, or a slot skipped with its reason),
`protocol-schema.ts`, `callers.ts` and `hub/roost-port.ts`. The ops are `schedules`, `schedule-add`, `schedule-edit`
(new), `schedule-rm`, `schedule-pause` and `schedule-run`, the person's only; the protocol version stays 1.

**How it differs from pi-roost.**

- Rules: pi-roost's `every`, `daily`, `weekdays` and `cron`, plus `weekly <day> HH:MM` and `manual`, in local time.
  The floor is 5 minutes, not 1, and does not depend on when it is checked: a cron rule is refused when two of its
  times of day are under 5 minutes apart (phase 2 decision 3). At most 50 schedules (pi-roost: 100); names as
  pi-roost's.
- Made on the command line too: `xpi roost schedule list|add|edit|run|pause|resume|rm`, and `/schedule` in the hub
  (pi-roost: the hub only). `schedule list` reads `schedules.json` without starting a daemon. `add`, `edit` and `run`
  refuse inside a background session (`ROOST_JOB_ID` set); that stops accidents, not a model that clears the
  variable.
- The launch is built when the schedule is made or edited, by the side that knows xpi (the extension's CLI wrapper or
  the hub's options): the executable, the environment filtered by the `roost` settings, the stored trust decision
  (none: `--no-approve`), the model and thinking, the session directory with `{{run}}` where each run's file name
  goes. It is stored with the schedule (the file is the user's only), and `edit` builds it again. A run never takes
  the daemon's environment, which under a login service is almost empty.
- Catch-up: only the latest missed slot, only within the last 7 days, once, logged and marked; no `catchUp` option
  (pi-roost ran a missed schedule once at start, however old).
- Skips: while the previous run works, starts or waits to restart after a crash; a run waiting for an answer does not
  hold the schedule back (the new one starts, the old one stays as Needs input). Also when the directory is gone or
  the stored executable has moved. A skip is logged, not notified.
- Runs: a new session named after the schedule (`name`, `name (2)`), marked `↻ <schedule>` in the hub. pi-roost closed
  a run through the subagent auto-close that phase 1 cut; here each schedule keeps its three newest ended runs that are
  not pinned and removes older records as `rm` does (the session files stay). A run that ended on a question counts as
  ended once its process is gone, unless it is the schedule's latest.
- The file: an unreadable `schedules.json` is moved aside (`.bad-<time>`) and the daemon starts with none; when moving
  it fails, the schedules are frozen (never written) rather than overwrite it. Entries it cannot run are kept as they
  are and counted.
- The login service: `xpi roost daemon install|uninstall` (`lib/service.ts`). On Linux a systemd user unit
  (`xpi-roost-<key>.service`: Type=simple, no `Restart=`, `KillMode=process`, `WantedBy=default.target`); on macOS a
  launchd agent (`dev.xpi.roost.<key>`: RunAtLoad, no KeepAlive, AbandonProcessGroup); `<key>` the agent directory's. It
  runs `daemonCommand` with `daemonLocation` (`lib/client.ts`), as `connectOrStart` does, once per login, so `daemon
  stop` is not undone. The files are made by pure functions; the launchctl and systemctl calls are injected. `launchctl
  bootout` stops the job's running daemon (SIGTERM, which keeps the sessions), so uninstall waits for it and starts it
  again outside the service, and a reinstall waits for it before `bootstrap`. `daemon status` says whether the service
  is installed and current, and when the daemon runs under another runtime directory (`other_runtime_dir`,
  `daemonElsewhere`).

**Resume after an interruption is not ported** (M38, `autoResume`; phase 2 decision 1). Phase 1 already does what
Claude Code does: a crashed worker is restarted while the daemon runs (DM-5); after a machine restart a session that
was working is failed, and the person resumes it (DM-7). Restarting sessions unattended after a machine restart can
repeat half-done work.

Constants: a tick every 15 s (`ROOST_SCHEDULE_TICK_MS` for tests), a 5-minute floor (`FLOOR_MS`), 50 schedules
(`SCHEDULES_MAX`), a task of 64 KiB at most (`TASK_MAX_BYTES`), three ended runs kept (`RUNS_KEPT`), catch-up within
7 days (`CATCH_UP_MS`), 15 s for a daemon stopped by `launchctl bootout` to let go of its lock (`lib/service.ts`).

## Phase 3: xsession

Messages between this user's xpi sessions and the daemon's own notifications. Spec `.scratch/xpi-xsession/01-xsession.md`
(its decisions in `.scratch/xpi-xsession/decisions.md`); built in two PRs after the spec: the daemon and protocol (this
part), then the session side (the two tools, the wrapper, the escaping, push delivery, `/inbox`, the hub's count). It
brings back what roost decision 6 left out "with agent teams, later": pi-roost's M9 and M43/M50 (`peer_register`, `send`,
`watch`), cut to what xsession decided, not copied. What stays out: `spawn`, `handback`, the task board, the `roost_*`
tool names and the `agentMax*` limits.

**The daemon owns every message.** It resolves names, enforces the limits, applies the inbound policy it knows, keeps
the queues and mailboxes and sends *structured* events; it never writes text a model reads (the session side's
`wrap.ts` is the one place that does). The engine is `lib/xsession.ts` (`createXsession`: no sockets and no processes, the
daemon hands it a `Wire` per connection and the facts about jobs, so tests drive it with a manual clock), the file is
`lib/xsession-store.ts`, idle notices `lib/xsession-watch.ts`, the event sink `lib/sink.ts`, the command notifier
`lib/notify.ts`, the clients `Reporter` and `XsessionClient` in `lib/agent-client.ts`, and the facts both sides share
(names, addresses, limits, `parseTo`) in `lib/protocol.ts`. The ops are `xs-register`, `xs-join`, `xs-update`, `xs-list`,
`xs-send`, `xs-ack`, `xs-inbox`, `xs-release`, `xs-delegate` and `xs-child`; the events `xs-deliver`, `xs-held` and
`xs-note` ([protocol.md](protocol.md), "Messages between sessions"). The protocol version stays 1: an older daemon answers
`unknown op`.

**What differs from pi-roost.**

- **Callers.** A fourth caller kind, `foreground`: a connection that `xs-register`ed, or a subagent child that presented a
  delegation (it only lists and sends). It is not called `peer` because the daemon's `Conn.peer` is the job a connection
  reports for. The `xs-*` ops are refused to the person (the hub, the CLI: a model that runs `xpi roost ...` in bash
  cannot message as anyone) and to an unregistered agent; a foreground connection is refused every old op but `ping`.
- **Identity.** A background session is verified by its job token (the `report` that bound its connection) and joins with
  `xs-join`, which carries no token. A foreground one is verified like pi-roost's `peer_register` (the session file's write
  lock names `pid`) *and* by the process start time recorded in that lock (the M78 check, so a reused pid or a stale lock
  fails); without a file the daemon only checks that `pid` lives (and `start`, when given) and the registration is
  unverified, so what it sends is held at the receiver. `from` and `name` always come from the daemon's table.
- **Address claims.** The first registration of an address returns a random secret (32 bytes); only its SHA-256 is kept
  (in `xsession.json`). A claim on an address with a live connection, or one waiting out the reconnect grace after a daemon
  restart, must present it (`unauthorized`, "address in use"). A claim on an address whose owner left is a fresh
  registration. The grace is 120 s counted from the new daemon being ready (`ROOST_XS_GRACE_MS` shortens it in tests).
  This holds for cooperative clients, not against a hand-written socket client of the same user (the spec's security model).
- **Delivery.** Push: `xs-deliver` in `seq` order (per receiver, kept across restarts); the message stays `queued` until
  the receiver's `xs-ack delivered`, and is sent again after every reconnect. The sender is told at once what happened
  (the result of `xs-send`) and later by a note (`delivered`, `held`, `released`, `denied`, `expired`, `failed`). Notes of a
  background session are kept until acked; a foreground session that is gone loses its own.
- **Limits** (the daemon's, per sender address): duplicate text to one session 60 s, 30 sends a minute (an idle
  subscription counts), 20 waiting, 20 held (the new one is refused), 20 in a mailbox, `hops` over 8 dropped. The hop count
  is set by the sending extension, so it holds for cooperative clients.
- **Held, mailbox, offline.** `inbound` is `accept`, `hold` or `refuse` (the session sends its effective value; the daemon
  keeps each background job's last one in `xsession.json` so a project's `refuse` still applies while the job is down, and
  falls back to the user's own `xsession.inbound`). An ended or reaped background session has a mailbox (7 days): a message
  never starts a session, it waits until the owner starts it and it joins. An exited foreground session is `offline`; its
  name and address are remembered for one hour (a tombstone).
- **Off.** A running background session is `off` (sends refused) only when it joined with `inbox: false` or said in its hello that it has no `xsession` capability; one that has not joined yet (just started, or the daemon just restarted) is queued for and gets it when it joins. A subagent child cannot ask for idle notices (a bare request is `unauthorized`; with a message, it is sent with `subscribed: false`, reason `unauthorized`); a message with `notify_when_idle` when 20 subscriptions are pending is still sent (`subscribed: false`, `watches_full`); `xs-release` keeps the rest held when 20 already wait (`remaining`); a bare subscription to an ended or reaped session is answered with `ended` at once.
- **Idle notices** (`xsession-watch.ts`): one notice at the next busy-to-idle change, or `ended`, or `idle-expired` after
  12 hours, armed by the message that came with the subscription so the stale idle report cannot fire it.
- **The sink and the notifier** (decision 22). `lib/sink.ts` carries what the daemon sees (`state` where `noteState` runs,
  `removed`, `held`, `gone`, and a foreground session's `status`); the idle notices and `lib/notify.ts` subscribe to it. The
  notifier runs the user's `roost.notifyCommand` (`/bin/sh -c`, detached, in the home directory, 15 s then SIGKILL, 4 at a
  time, the same `(id, event, text)` not twice in 60 s) with the event in `ROOST_NOTIFY_EVENT`, `_ID`, `_NAME`, `_CWD`,
  `_TEXT` and nothing of the session in the command text. A question waits `notifySettleSeconds` to still be true,
  finished and failed wait 2 s, and a failure is skipped while the daemon will restart the session. The three `notify*`
  keys are user only and are read again when the settings file changes.
- **Persistence.** `<state dir>/xsession.json` (0600, atomic; an unreadable file is moved aside as `.bad-<time>`): the
  messages (their text only while queued, held or in a mailbox), subscriptions, notes, tombstones, the secrets' hashes,
  each job's last `inbound`, the `seqs` and what a foreground session said about itself (so a restart still knows its
  name while it reconnects). Messages answered as queued, held or kept, notes and subscriptions are written durably before
  the daemon answers (M35).
- **What the host provides** (for the session side): a way to hold a connection to the daemon for a foreground
  session (`XsessionClient`), `Reporter`'s `xs` hooks for a worker, and the fields the tools need in the results
  (`SendResult`, `AgentRow`, `MsgRow`).
- **The session side exists** as `builtin:xsession` in xpi (`coding-agent/src/extensions/xsession/`; its porting entry
  is [xsession](../../xpi-coding-agent/docs/porting.md#xsession)). A port of it needs two host hooks beyond the
  events the roost adapter already uses: (1) an **owner-input signal**: the worker's reply queue tells the extension,
  just before it hands the owner's reply to the agent as a prompt, that the owner replied (the extension resets the hop
  chain, marks that one text as the owner's and counts the messages seen), and for a reply that only changes a setting
  (`/name`, `/compact`, `/thinking`, `/model`) that the owner saw them, without resetting the chain; and (2) a
  **request-time hook that sees every message of the conversation** (xpi's `context_with_system`, run before every
  request on a clone), so the extension can neutralise the tag-opening pattern in tool results, other extensions' custom
  messages, compaction and branch summaries and bash output however they were stored, plus a `tool_result` hook and an
  `input` hook for stored tool output and extension-sent user text. It must run before any hook that rewrites the
  message list (xpi's relay). The receiver must trust only the type and details of its own `xsession-message` entries,
  never text, and rebuild the hop chain from the session's entries at start.

Constants: 16,000 characters a message, 200 for a summary or a preview, 80 for a name, 60 s duplicate window, 30 a minute,
20 waiting / held / mailbox, 8 hops, 20 subscriptions of 12 h, queued 24 h, held 24 h (`xsession.holdHours`, 1 to 168),
mailbox 7 days (`xsession.mailboxDays`, 1 to 30), tombstone 1 h, ended sessions listed 48 h in pages of 50, `/inbox`
history 50 entries for 24 h, notes of 500 characters, 120 s reconnect grace (`XS_LIMITS` in `lib/protocol.ts`).

## Settings

The `"roost"` section of `settings.json` (decision 9), read by the adapter and the hub through xpi's settings and by
the daemon from `<agent dir>/settings.json` itself. A project's section is merged over the user's, except the
user-only keys. `roost.json` is not read.

| Key | Default | Who reads it |
|---|---|---|
| `leftArrowOpensAgents` | `true` | the foreground role |
| `reapIdleMinutes` | `60` | the daemon (user settings) |
| `cleanupDays` | `30` (0 to 3650; `0` keeps) | the daemon (user settings) |
| `dispatchModel`, `dispatchThinking` | the session default | `--bg`, the hub |
| `inheritEnv`, `envAllowList`, `envDenyList`, `workspaceEnv` | `true`, `[]`, `[]`, `"shell"` | `--bg`, the hand-off, the hub (user only) |
| `groupBy` | `"state"` | the hub (Ctrl+S writes it to the user's file) |
| `fullscreen`, `rowDetails` | `true`, `true` | the hub |
| `notify` | `"auto"` (`"osc9"`, `"osc777"`, `"bell"`, `"off"`) | the hub |
| `notifyCommand`, `notifyOn`, `notifySettleSeconds` | `""` (none), all of `needs_input`, `done`, `failed`, `held`, `10` (0 to 300) | the daemon's notifier (user only; read again when the file changes) |
| `presets` | none; `{name: {model, thinking, dir}}`, merged by name, a project's wins; `/preset save` writes the user's | the hub |

The `"xsession"` block, as the daemon reads it from the user's file: `inbound` (`accept`, `hold`, `refuse`; anything else is
`hold`; what an ended background session that never joined falls back to), `holdHours` and `mailboxDays`. The session
side reads the block too (`enabled`, `inbound`, `printInbox`; PR 3).

## Constants

| Constant | Value | Where |
|---|---|---|
| Frame size | 16 MiB | `lib/framing.ts` `MAX_FRAME` |
| Host scrollback | 1000 lines | `host/main.ts` |
| Terminate | SIGTERM, then SIGKILL after 5 s | `host/main.ts` |
| A stop waits for a host | 6 s; then `shutdown` and `rm` SIGKILL it (a restart answers busy) | `daemon/main.ts` `WAIT_MS` |
| Starting a daemon | 3 s of pings | `lib/client.ts` `connectOrStart` |
| Host check | every 1 s | `daemon/main.ts` `checkHosts` |
| Reaping check | every 30 s | `REAP_CHECK_MS` |
| Crash restarts | after 1, 5, 15 s; reset after 60 s up | `RESUME_DELAYS_MS`, `CRASH_RESET_MS` |
| Recent work at startup | 48 h | `RECENT_MS` |
| A shell job's row | 5 min after it ends | `SHELL_KEEP_MS` |
| Queued replies | 50 | `MAX_PENDING` |
| Ended rows in `xpi roost ls` | 48 h (`--all` for older) | `src/cli.ts` |
| First prompt wait | 5 s | `FIRST_PROMPT_MS` |
| A custom dialog counts | after 2 s | `CUSTOM_DIALOG_MS` |
| Report request timeout, last flush | 4 s, 0.5 s | `lib/agent-client.ts` |
| Respawn before attach | 15 s for the host socket | `lib/resume.ts` |
| `/bg` waits for a tool | 10 s | `foreground.ts` `TOOL_WAIT_MS` |
| Double press to detach | 1 s | `detach-keys.ts` `DOUBLE_PRESS_MS` |
| Messages (xsession) | 16,000 characters; 60 s duplicate; 30 a minute; 20 waiting, held, mailbox; 8 hops; 120 s grace | `lib/protocol.ts` `XS_LIMITS` |
| Idle notice | 12 h, 20 a session | `XS_LIMITS.watchMs`, `watchesMax` |
| Held, queued, mailbox lifetime | 24 h, 24 h, 7 days | `holdHours`, `XS_LIMITS.queuedMs`, `mailboxDays` |
| Tombstone, listed ended sessions | 1 h, 48 h | `XS_LIMITS.tombstoneMs`, `listedMs` |
| The xsession sweep | every 5 s | `lib/xsession.ts` (`ROOST_XS_TICK_MS`) |
| Notify command | 15 s, 4 at a time, 60 s repeat, 2 s for done and failed | `lib/notify.ts` |

The daemon also reads tuning variables, for tests: `ROOST_REAP_MINUTES`, `ROOST_REAP_CHECK_MS`, `ROOST_CLEANUP_DAYS`,
`ROOST_CLEANUP_CHECK_MS`, `ROOST_RESUME_DELAYS_MS`, `ROOST_SHELL_KEEP_MS`, `ROOST_STOP_WAIT_MS`, `ROOST_XS_GRACE_MS`, `ROOST_XS_TICK_MS`; and `ROOST_PARENT_PID` marks a test's
processes (M78).

## Build and packaging

`xpi-roost` builds with `tsc -p tsconfig.build.json` before the coding agent. The coding agent's bundle
(`scripts/build-coding-agent-bundle.mjs`) inlines it and writes two more entry files, `roost-daemon.js` and
`roost-host.js`, next to its chunks; `getRoostEntries()` (`src/config.ts`) finds them, or `xpi-roost/daemon` and
`xpi-roost/host` when unbundled. `@xterm/*` is inlined into the host; node-pty stays external, an `optionalDependencies`
entry of `xpi-coding-agent` (a regular dependency of `xpi-roost`) that only the host imports (the build fails
otherwise), allowed to run its install script (it compiles on Linux; decision 8). A standalone binary has no Node
runtime for the daemon and says roost needs the npm installation.

## Tests

`packages/xpi-roost/test` runs on vitest with real daemons, hosts and PTYs, shell commands and fake workers, no model
(`npm run test:roost`, CI's `test (roost)` job on Linux after `npm rebuild node-pty`). The adapter's tests are
`packages/xpi-coding-agent/test/roost-*.test.ts`, with a fake xpi and a fake daemon socket; `roost-session.test.ts`
starts a real daemon for `--bg`, and `roost-hub-pty.test.ts` drives the built `xpi roost hub` in a PTY with a fake
model. Test processes carry `ROOST_PARENT_PID` and a home under `<tmp>/xroost-*`; the suite's global setup sweeps what a
killed run left (M78), and no test starts another test runner. Before a merge that changes what a session does, a
real-model check (spec item 14): start a background session on a small model, reply, attach and detach, in a temporary
agent directory.

## Platform notes

Linux is the reference platform; macOS differences follow each point.

- **The runtime directory** (sockets, `daemon.lock`). Linux: `$XDG_RUNTIME_DIR/xpi-roost-<key>`, where systemd-logind
  sets `XDG_RUNTIME_DIR` to `/run/user/<uid>`; a shell without it (some `su` or `ssh` sessions, containers) falls back
  to `/tmp/xpi-roost-<uid>/<key>`, as does a path whose longest socket would pass 100 bytes (`runtimeDir()`; the kernel
  limit is 108). macOS: there is no `XDG_RUNTIME_DIR`, so it is always `/tmp/xpi-roost-<uid>/<key>` (not `$TMPDIR`,
  whose path is long; the limit is 104). Under `/tmp` both levels are checked to be this user's directories, not links
  (`checkLevels`). `ROOST_RUNTIME_DIR` overrides it on both, when it belongs to the agent directory asked for
  (`overridesApply()` in `lib/paths.ts`: `ROOST_AGENT_DIR` unset or naming the same directory).
- **node-pty.** Linux: no prebuild; it compiles at install (python3, make, a C++ compiler). An install that skips
  scripts (`npm ci --ignore-scripts`, as CI does) needs `npm rebuild node-pty`. It is an optional dependency of the
  published `xpi-coding-agent` only (`optionalDependencies`; its install lock marks it `optional`), which inlines
  `xpi-roost` (a `devDependency` there) into its bundle, so an `npm install` of xpi that cannot compile node-pty still
  succeeds and roost says how to get it. In `packages/xpi-roost/package.json` it is a regular dependency: a source
  checkout's `npm ci` with scripts needs the toolchain. macOS: a prebuild ships with a
  `spawn-helper` executable that can lose its execute bit; the host sets it again (`fixSpawnHelper`).
- **Process groups.** Hosts are started detached (their own process group and session) on both, so a daemon's exit or
  its service manager does not take the sessions with it.
- **The login service.** Linux: a systemd user unit in `~/.config/systemd/user`, `systemctl --user enable`, started now
  only when no daemon runs; `KillMode=process` so stopping the daemon leaves the sessions in its cgroup alone. A user
  unit runs from login until the last session of the user ends; then logind also removes `/run/user/<uid>`, the sockets
  with it. `loginctl enable-linger <user>` keeps both without a login. The unit keeps the `ROOST_RUNTIME_DIR` (else
  `XDG_RUNTIME_DIR`) and `ROOST_HOME` of the terminal that installed it; a terminal that resolves another runtime
  directory is told `other_runtime_dir`. macOS: a launchd agent in `~/Library/LaunchAgents`, `launchctl bootstrap
  gui/<uid>`; `launchctl bootout` SIGTERMs the daemon the agent started (it shuts down keeping its sessions), so
  uninstall and a reinstall wait for it and start it again.
- **Windows**: not supported (decision 10); the adapter says so.

## Known limits

- Linux and macOS only (decision 10): Unix PTYs and sockets.
- A session interrupted by a machine restart, or by its host's death, ends; it does not resume on its own (M38 is not
  ported, phase 2 decision 1). A reply or `respawn` starts it again.
- Schedules run only while the daemon runs: on demand, or from login with `xpi roost daemon install`. A slot missed
  while it was off runs once if it is the latest and within 7 days.
- After an upgrade or a rebuild the running daemon, hosts and sessions keep their old code until `xpi roost restart`
  (the daemon stopped with `shutdown {keepWorkers: true}`, started again, then one `respawn {ids, last}`). The new
  code is noticed by a build id (`lib/version.ts`); a session may restart itself, and goes last.
- A crashed session is restarted three times in a row at most; then a reply starts it.
- The hub's keys are fixed (AGENTS.md's exemption); only the detach key follows the user's keybindings.
- pi-roost's state in `~/.pi/agent/roost/` is never read (decision 9): its sessions do not appear.

## Left out

Not copied (rather than copied and switched off): the code is not in xin-pi (decision 6). "Item N" is the numbered
item of Grills 1 to 3 in `decisions.md`, phase 1's (Grills 4 and 5 are phase 2's and number their own items).
Schedules (M39, M40) were left out of phase 1 and came with phase 2 ([Phase 2: schedules](#phase-2-schedules)),
except what depends on parts phase 1 cut: profiles, `!` commands and agent definitions as a schedule's task, worktree
templates, subagent auto-close.

| What | pi-roost | Decision |
|---|---|---|
| Resume after an interruption (`autoResume`) | M38 | phase 2 decision 1: not ported, phase 1 already behaves as Claude Code does |
| Messages between sessions and peers, watches | M9, M43, M50 | came back as xsession (`.scratch/xpi-xsession/01-xsession.md`, [Phase 3: xsession](#phase-3-xsession)): `peer_register` is `xs-register`, `send` is `xs-send`, a watch is an idle subscription |
| `handback`, `spawn` | M9, M50 | decision 6 (with agent teams); xsession decision 12: not now |
| The `roost_*` agent tool names and the `agentMax*` limits | M9 | decision 6; xsession names its two tools `ListAgents` and `SendMessage` and takes pi-roost's numbers as `XS_LIMITS` |
| A foreground session in the hub (`peer_register`) | M9 | decision 5; item 15; a foreground session takes part in messaging (`xs-register`) but is still not a hub row |
| Subagents in the hub, the subagent panel and transcript view, `list --subagents` | M12, M13, M19 | decision 3; item 4 |
| The task board and workspaces (`/tasks`, `/workspaces`, `xpi roost review`, verify, merge, PRs from tasks) | M47, M52, M54 to M60, M64 to M66 | decision 6 (only if the owner asks); item 5 |
| The concierge and standing orders | M44 to M46 | decision 6 (only if the owner asks); item 5 |
| Worktree isolation (`--worktree`, `worktreeIsolation`) | M10 | decision 6 (only if the owner asks); items 5, 16 |
| Pull request status | M16 | decision 6 (only if the owner asks) |
| Fan-out and `/compare` | M26 | decision 6 (only if the owner asks); item 5 |
| Sessions from agent definitions (`--agent`, `dispatchAgent`, `<agent> <prompt>`, `a:`) | M18 | decision 6; item 17 |
| Terminal-agent profiles, the protocol client class, the Python SDK | M30, M31 | decision 6; item 10 |
| pi-mobile | M11 | decision 6; item 5 |
| Telemetry | M34 | decision 6; item 5 |
| The summary model (row summaries, automatic names, the recap's rewrite) | M7 | decision 6 |
| `defaultToAgentsView` | | decision 6 |
| `/bg`'s quit offer and the footer hint with its daemon poll | BG-9, BG-11 | left out with the foreground role (PR 4, T19 notes in `issues/01-roost-core.md`) |
| `--agents`, `--agents-cwd` (xpi's `--agents` defines subagents) | | decision 6 (never, as they are); item 16 |
| A preset's `worktree`, `agent`, `fanout` fields | M27 | decision 6 |
| `lib/pi-resolve.ts`, `lib/pi-commands.ts`, `extensions/index.ts`, `spikes/`, `evals/`, `stress/` | | decision 6 (not ported) |
| `roost.json` and the `PI_ROOST_*`, `PI_JOB_ID`, `PI_DAEMON_SOCK` names | | decision 9; item 8 |
| Roost in the standalone binaries, Windows | | decisions 8, 10; items 7, 9 |
