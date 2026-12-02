# Research 04: Claude Code background-session hosting vs xpi-roost

Date: 2026-12-01. Read-only research; nothing was run that changes state, no model calls, no auth or key files read.
Not committed.

Source tags: [DOC] official docs (`av` = https://code.claude.com/docs/en/agent-view.md, `rc` = .../remote-control.md,
fetched raw 2026-12-01); [CHG] https://github.com/anthropics/claude-code CHANGELOG.md (raw, versions given);
[BIN] `strings` of the installed Claude Code 2.1.333 binary (no execution); [OBS] local read-only observation (file
names, key names, `ps`); [SRC] xpi-roost / pi-roost source and docs (`R` = `packages/xpi-roost`, `A` =
`packages/xpi-coding-agent`, `S` = `.scratch/xpi-roost`); [INF] my inference, not verified.

Not duplicated here: `.scratch/xpi-xsession/research/01-claude-code.md` (cross-session messaging, the wire protocol,
the `/tmp/cc-daemon-<uid>` layout) and `.scratch/xpi-xsession/decisions.md` (messaging, idle notices, mailboxes are
already planned in xpi-roost). Where this note touches them it says "xsession".

---

## 1. Claude Code's hosting model (2.1.333)

**One supervisor, one process per session.** `claude agents`, `claude --bg`, `/bg` (`/background`), `←` and `/fork`
all hand a conversation to a background supervisor ("daemon"). Each session is its own Claude process under it
[DOC av#the-supervisor-process]. State lives in `~/.claude/daemon.log`, `~/.claude/daemon/roster.json` (running
sessions, used to reconnect after a supervisor restart), `~/.claude/jobs/<id>/state.json` (not a stable interface)
and `~/.claude/jobs/<id>/tmp/` (scratch; writes there never prompt; removed when the session is deleted); each session
has `$CLAUDE_JOB_DIR` [DOC av#where-state-is-stored]. A different `CLAUDE_CONFIG_DIR` runs a separate supervisor
[DOC av#where-state-is-stored].

[OBS] on this machine (2.1.333): `/tmp/cc-daemon-501/b1d66855/` (mode 0700) holds `control.sock`, `pty/`, `rv/`,
`spare/`; `~/.claude/daemon/` holds `attach-journal/`, `auth/`, `dispatch/`, `roster.json` (key names only:
`proto, supervisorPid, updatedAt, workers`; a worker entry has `cwd, pid, procStart, ptySock, rendezvousSock,
replPid, sessionId, startedAt, cliVersion, attempt, dispatch, decModes, ...`); `~/.claude/jobs/` has 12 job dirs plus
`pins.json`. A `state.json` has keys including `state, detail, tempo, tokens, children, inFlight, fan, bgIsolation,
backend, cwd, name, nameSource, providerEnv, respawnFlags, resumeSessionId, sessionId, bridgeSessionId, bridge*,
interactiveLineage, template, createdAt, updatedAt`. `ps` shows `claude daemon run --json-path ...`, per session a
`bg-pty-host` plus the REPL process, and two `claude bg-spare` processes (RSS 118 MB when 1 minute old; the 772 MB one
is 1d17h old and is probably a claimed session [INF]). `daemon.log` (3.3 MB) logs `bg adopt: adopted=2 respawned=0
dead=0`, `bg orphan-spare reap: 1`, `bg spare spawned host pid=...`, `post-takeover prewarm burst`.

**Pre-warmed worker (`bg-spare`).** The supervisor keeps an idle, already-started worker; the next dispatched task
"claims" it over `spare/<id>.claim.sock` [OBS][BIN: `--bg-spare`, `[bg-spare] claim recv failed`, `claim miss`,
`not_claimed: ... discard the process and start the session cold`]. The spare is discarded and a cold start used when
defaults differ (`defaults_mismatch_reboot`, `extra_args_mismatch_reboot`, `low_mem`, `stale-argv`) [BIN]. It is
hidden from `ListAgents` until claimed [CHG 2.1.238]; discarded after an account change [CHG 2.1.327]. The docs do not
name it (`av` never mentions pre-warming) [DOC].

**The loop a user sees.**
- `claude agents`: rows grouped Ready for review / Needs input / Working / Completed (Completed holds finished,
  failed and stopped); state icons working / needs input / idle / completed / failed / stopped; shape `✻` process
  running, `∙` process exited (Enter restarts it from its saved conversation), `✢` a sleeping `/loop`
  [DOC av#read-session-state]. Group-by-directory (`Ctrl+S`), pin (`Ctrl+T`, also keeps the process alive), reorder,
  rename, filters `a: s: n: o:`, `#N`/URL jump to the session on a PR [DOC av#organize-the-list, #filter-sessions].
- Peek (`Space`): the exact question, result or status sentence, linked PRs, `waiting 3m`; reply in place; numbered
  choices; `/model /effort /rename /usage` run at once on a working session, other replies join the queue, `/stop`
  stops at once; a permission prompt cannot be answered from the peek, only by attaching [DOC av#peek-and-reply].
- Attach (`Enter`/`→`, `claude attach <id|name>`): full TUI (forced fullscreen), recap on attach, `←` / double Ctrl+C
  detach and never stop the session [DOC av#attach-to-a-session].
- Dispatch: input line, `@repo`, `@agent`, `! cmd` (PTY shell job, row gone ~5 min after exit, output in memory
  only), `claude --bg [--agent X] [--name N] [--resume ID] [--exec cmd] [--safe-mode]` [DOC av#dispatch-new-agents].
- Shell management: `claude agents [--cwd] [--json [--all]]`, `attach`, `logs`, `stop|kill`, `respawn [--all]`,
  `rm [--discard-unpushed ...] [--force-remove-worktree ...]`, `daemon status|logs|stop [--any] [--keep-workers]`
  [DOC av#manage-sessions-from-the-shell]. `claude agents --json` is the supported interface; `state` is one of
  `working | blocked | done | failed | stopped`, `status` `busy|waiting|idle`, `waitingFor` `permission prompt | input
  needed | sandbox request | worker request | dialog open` [DOC av#read-session-state-from-a-script].

**Restart and recovery.** Working / dialog-paused / attached sessions keep their process. Finished or waiting and
unattached for about an hour: the process is stopped, the conversation stays on disk, the next reply or attach
resumes it; pin to opt out [DOC av#the-supervisor-process]. A crashed process is restarted by the supervisor; a
process killed from outside is marked stopped. After an auto-update the supervisor restarts itself and moves idle
sessions over, never working, waiting or attached ones. If the supervisor dies, sessions stop in about a minute unless
`claude agents` is run [DOC av#keep-sessions-running-after-the-supervisor-stops; CHG 2.1.295]. Sleep is survived
(processes resume, no idle misdetection). A machine shutdown: within 48 h the row is `failed` and a reply restarts
from the saved conversation; after 48 h `stopped: ended while the background service was off` with an Enter-twice
confirm [DOC av#sessions-show-as-failed-or-stopped-after-shutdown; CHG 2.1.248]. A session whose process exits before
starting while the host is low on memory shows `possibly low memory`; under memory pressure the supervisor stops idle
(and, if needed, idle pinned) sessions [DOC av#a-session-fails-before-starting-with-a-possibly-low-memory-note; BIN:
`low_mem`, `idle_retired`, `CLAUDE_CODE_DISABLE_BG_SHELL_PRESSURE_REAP`]. Respawn after a crash retries a reply for up
to 12 s [CHG 2.1.290]; a `/loop` wakeup lost to a restart is now persisted [CHG 2.1.292, 2.1.295]. `claude respawn --all` moves every session onto a new binary.

**Notifications.** While agent view is open, Claude Code uses the configured terminal notification channel and fires
the `Notification` hook when a local background session starts needing input, finishes or fails; scheduled (`/loop`)
sessions notify only when they need input [DOC av#read-session-state]. With Remote Control on, mobile push when a
long task finishes or when a decision is needed (`/config`: "Push when Claude decides" / "Push when actions
required"); no per-event config; skipped while you type at the terminal or when `CLAUDE_CLIENT_PRESENCE_FILE` exists
[DOC rc#mobile-push-notifications]. False "needs input" notifications after replying were fixed [CHG 2.1.323].

**Worktree isolation.** Dispatched sessions start in the working dir and move into a worktree under
`.claude/worktrees/` before the first edit; skipped when the session was moved to the background from a live one,
already in a worktree, not a git repo (unless a `WorktreeCreate` hook exists) or the write is outside cwd.
`worktree.bgIsolation: "none"` turns it off. Claude is instructed to commit (and push if there is a remote) before
finishing and to open a draft PR when the task calls for it; never push to main, force-push or merge. Deleting in agent
view removes the worktree (including uncommitted changes); `claude rm` keeps a dirty one and refuses on unpushed
commits [DOC av#how-file-edits-are-isolated, #what-deleting-a-session-removes]. The worktree is locked while the
session runs [CHG 2.1.248]. PR status (`#N`, colored) on the row, and the Ready-for-review group
[DOC av#pull-request-status].

**Permission modes.** A session takes the mode of where it was dispatched (`/bg` keeps the current mode; `claude
--bg` and `claude agents` use what a new `claude` in that directory would; `claude agents --permission-mode / --model
/ --effort / --agent / --restricted` set dispatch defaults); `bypassPermissions` needs an accepted disclaimer on
record; a permission prompt makes the row "Needs input" and only attach answers it [DOC av#permission-mode,
#dispatch-defaults, #peek-and-reply]. Persisted across restarts [DOC av#what-persists-across-restarts].

**Limits and cost.** Background sessions use subscription quota like any session; ten at once burn it ten times
faster [DOC av#limitations]. No documented session cap for agent view; Remote Control servers cap at `--capacity`
(default 32) [DOC rc]. Row summaries and auto names are Haiku-class requests billed to the user: refreshed at most
every 15 s from output without a model call, a model summary at each turn end and every few minutes mid-turn
[DOC av#row-summaries]. `/usage` can be sent to a working session from the peek [DOC av#peek-and-reply]; `state.json`
carries a `tokens` key [OBS]; the row itself does not show cost [DOC].

**Cleanup.** Completed sessions fold into `… N more`; deleting a session removes `jobs/<id>/` and `tmp/`; the
transcript stays for `claude --resume` until `cleanupPeriodDays`; `/resume` in the dispatch input brings back a past
session as a row [DOC av#bring-back-a-past-session]. `.claude/worktrees/` can fill up if directories lose their `.git`
file [DOC av#claude-worktrees-is-filling-up].

**Remote Control / mobile.** A separate feature: `claude remote-control` (server mode, `--spawn same-dir|worktree`,
`--capacity`) or `/remote-control` in a session, viewed from claude.ai/code or the mobile app; needs a claude.ai
login, not API keys [DOC rc]. A background session's `state.json` has `bridgeSessionId` / `bridgeOwner*` keys, so a
background session can sit on that bridge [OBS: key names only; INF that this is Remote Control].

---

## 2. xpi-roost today

Package `R` (private, bundled into `xpi-coding-agent`): daemon (`R/src/daemon/main.ts`, 2011 lines), host (`R/src/host/
main.ts`, 507), CLI (`R/src/cli.ts`), library (`R/src/lib/*`), hub (`R/src/hub/agent-view.ts`, 3438 lines, plus
overlays). Session side `builtin:roost` in `A/src/extensions/roost/` (`background.ts` = `--bg`, `foreground.ts` = `/bg`,
`/bg-fork`, `worker.ts`, `restart.ts`, `stale.ts`, `detach-keys.ts`, `recap.ts`, `earlier-history.ts`). User docs
`A/docs/roost.md`; porting guide `R/docs/porting.md`; per-file ledger `R/docs/port-inventory.md`; decisions
`S/decisions.md`, specs `S/01-roost-core.md`, `02-schedules.md`, `03-restart.md`. Released through v1.22.0 [SRC git
log of `packages/xpi-roost`].

- **Model.** A session is a real `xpi` in a PTY held by a per-session host (`R/src/host/main.ts`, only module that
  loads node-pty); hosts are detached (own process group), so the daemon exiting or being restarted does not take
  sessions down [SRC R/docs/porting.md "Platform notes"]. One daemon per agent directory, started on demand
  (`DaemonClient.connectOrStart`), sockets under `$XDG_RUNTIME_DIR/xpi-roost-<key>` or `/tmp/xpi-roost-<uid>/<key>`
  [SRC R/README.md "Where a roost is"]. State in `<agent dir>/xpi-roost/` (`jobs/<id>/`, `roster.json`,
  `schedules.json`, `events.jsonl`, `daemon.log`) [SRC A/docs/roost.md "Where things are"]. Only xpi sessions and shell
  commands; macOS/Linux; npm install only (needs node-pty) [SRC S/decisions.md 7, 9, 10].
- **Job dir.** `ROOST_JOB_ID/TOKEN/DIR/SOCKET` env vars (`R/src/lib/identity.ts`); `jobDir/<id>/tmp` is created on job
  creation (`R/src/lib/store.ts:90`, `jobTmpDir` in `R/src/lib/paths.ts:95`) [SRC]. It is the analogue of
  `$CLAUDE_JOB_DIR/tmp`; xpi has no permission prompts to skip, so its value is only collision-free scratch.
- **Commands.** `xpi --bg`, `--bg-name`, `/agents`, `/bg`, `/bg-fork`, left arrow; `xpi roost hub|ls [--all --cwd
  --json]|logs|log [--follow]|reply|attach|stop|rm|respawn [--all]|restart [--if-stale]|daemon status|logs|stop
  [--keep-workers]|install|uninstall|schedule list|add|edit|run|pause|resume|rm` [SRC A/docs/roost.md; R/src/cli.ts].
- **State vocabulary** is already Claude's: `working|blocked|done|failed|stopped`, `●`/`∙` for process alive/exited,
  `waitingFor` (`dialog`, `question`, `first-prompt`, `wake`) [SRC R/src/lib/worker-state.ts:228-259,
  R/src/lib/list-format.ts:28-32].
- **Hub.** List with pin, reorder, group (state/dir), filter, peek with reply editor and choices, attach (replay,
  several windows), new session, resume, model choice, usage overlay, multi-select, log overlay, schedules overlay,
  earlier history on entering a session [SRC S/01-roost-core.md decision 4].
- **Recovery.** Crash of a working session: restarted after 1/5/15 s (three tries, `RESUME_DELAYS_MS`) using xpi's
  `/continue`; then a reply restarts it. A session whose host is gone ends (`finalize "host gone"`); a live worker
  lost to a machine restart ends with "the session ended while it was working (machine restart?); reply or press
  Enter twice to resume" [SRC R/src/daemon/main.ts:506-523, 762, 787; A/docs/roost.md "When a session ends"]. Reconcile
  at daemon start (adopt live hosts). No auto-resume after a machine restart (S/02-schedules.md Grill 4 item 1).
- **Waits and schedules (xpi extras).** `tools.wait` waiting rows (process released, woken by the daemon, kept across
  machine restarts), daemon schedules (`every|daily|weekdays|weekly|cron|manual`, catch-up within 7 days, overlap
  skip), opt-in login service (launchd/systemd user) [SRC A/docs/roost.md "A session that waits", "Schedules";
  S/02-schedules.md; R/src/lib/service.ts].
- **Restart onto a new build.** Build-id staleness notice, `xpi roost restart [--if-stale]`, `/restart` in a session,
  attached terminals follow [SRC S/03-restart.md; R/src/lib/restart.ts, version.ts].
- **Idle and cleanup.** `reapIdleMinutes` 60 (pin or pending replies prevent it, `daemon/main.ts:644`), `cleanupDays`
  30, a shell row removed 5 min after exit, `ls` hides rows ended over 48 h [SRC R/docs/porting.md "Constants"].
- **Notifications.** Only in the hub, only when it is open and not attached, via OSC 9 / OSC 777 / bell
  (`notify` setting, `R/src/hub/agent-view.ts:161,692`); schedule catch-ups and skips are not notified
  [SRC A/docs/roost.md lines 239, 366]. The daemon itself has no notification code (`grep -i notif` in
  `daemon/main.ts` is empty) [SRC].
- **Cost.** Peek shows cost; `/usage` overlay: today / total / by model / by session (`R/src/lib/usage.ts`, pi's own
  footer accounting, `sub` flag for subscription) [SRC A/docs/roost.md lines 289, 313].
- **Permission modes.** None: xpi has no approval modes by design (`A/docs/protect.md`: "Not part of it: ... prompts or
  approval modes"); `protect` blocks secrets/`.git`, "not a boundary". So a bg session writes to the real checkout,
  unattended, with full tools [SRC].
- **Worktrees.** Not in roost (decision 6: "worktree isolation for started sessions (M10, `--worktree`)": only if the
  owner asks). xpi *subagents* do have `isolation: "worktree"` with `.worktreeinclude`, keep-if-changed, and
  `/subagents worktrees` (`A/src/extensions/subagent/worktree.ts`, `A/docs/subagent.md#worktree-isolation`) [SRC].
- **Resource limits.** No cap on concurrent sessions and no memory-pressure handling (`grep freemem|loadavg|low.?mem`
  in `R/src` is empty) [SRC]. Idle reap only.
- **Remote.** Not in roost (pi-mobile cut, M11). Separate xpi packages exist (`xpi-web`, `xpi-relay`) that were not
  examined for this note [SRC `ls packages`].

### Rough edges and known limits found

1. "Waiting for an answer" is a heuristic for plain-text questions (`R/src/lib/heuristics.ts`: final-sentence regexes,
   English and Chinese); exact only for custom dialogs, a wait, or a first prompt (`worker-state.ts`; spec 02 Grill 5
   review said so [SRC S/decisions.md Grill 5]). Claude fixed false and repeated "needs input" notifications as late
   as 2.1.323 [CHG], so expect the same bug class.
2. Notifications only while the hub is open and unattached (above).
3. A machine restart ends sessions as "ended"; no 48 h `failed` vs `stopped` split, no "resume everything" action
   other than per-row Enter-twice or `respawn --all` [SRC A/docs/roost.md; R/docs/porting.md "Known limits"].
4. Crash restarts are capped at three in a row; then the row sits `failed` until someone replies [SRC porting.md].
5. Schedules and wakes only run while the daemon runs; the login service is opt-in and not nudged
   (S/decisions.md Grill 5 item 11).
6. Stale-build notice requires the human to run `xpi roost restart`; a foreground non-roost xpi gets no restart
   (S/decisions.md Grill 6 item 8).
7. `R/src/hub/agent-view.ts` is 3438 lines and `R/src/daemon/main.ts` 2011 lines in single files: maintenance
   risk, and it is where all new features below would land [SRC wc -l].
8. Internal names stay `ROOST_*`/`roost` while the user-facing name is `xpi roost` (S/01 decision 12): consistent but
   unusual; fine.
9. No TODO/FIXME markers in `R/src` or `A/src/extensions/roost` (grep returned none) [SRC]; follow-ups are tracked in
   `S/issues/*.md` ("Follow-ups (branch `roost-followups`)" in 01, all done). No open bug list was found in
   `S/issues/`. The 02 review notes (a schedules file that cannot be moved aside freezes saving until restart;
   a `cli.test.ts` list flake) were fixed in the same PRs [SRC S/issues/02-schedules.md].
10. `xpi roost ls --json` exists but there is no documented stable schema or `--all` parity statement like Claude's
    "supported way to read state" [SRC cli.ts:93-95; compare DOC av#read-session-state-from-a-script].

---

## 3. Gap table

Value = value for the owner as a solo daily user (1 = skip, 5 = high). Size S (days), M (about a week), L (more).

| Feature | Claude | xpi-roost | Value | Size | Notes |
|---|---|---|---|---|---|
| Session hosting (daemon, one process each) | supervisor + per-session process [DOC] | daemon + host + xpi per session; hosts survive daemon exit [SRC] | - | - | Parity; xpi is stronger on supervisor death (no 1-minute cliff). |
| agent view / hub | `claude agents` [DOC] | `xpi roost hub`, `/agents` [SRC] | - | - | Parity (list, peek, reply, attach, filters, pin, group). |
| `--bg`, `/bg`, `/fork` | yes [DOC] | `--bg`, `/bg`, `/bg-fork` [SRC] | - | - | Parity. Claude keeps edits in place when backgrounded from a live session; same as xpi. |
| `attach/logs/stop/rm/respawn` | yes, name prefix [DOC] | yes, id/prefix/name [SRC] | - | - | Parity. |
| `daemon status|logs|stop` | yes, version-skew warning [DOC] | yes, plus build id staleness [SRC] | - | - | xpi ahead (`restart --if-stale`). |
| Job dir / `$CLAUDE_JOB_DIR` | `jobs/<id>/tmp` [DOC] | `ROOST_JOB_DIR`, `tmp` made [SRC] | 1 | - | Parity. Not documented for the model; check `A/docs/roost.md` mentions it (it does not). |
| Roster / adopt on restart | `roster.json`, `bg adopt` [OBS] | `roster.json`, reconcile at start [SRC] | - | - | Parity. |
| Pre-warmed worker | `bg-spare` claim [OBS][BIN] | none | 2 | M | See rec 7. Saves process start only; cache cannot be prewarmed (cwd/model/AGENTS.md differ). |
| Idle process reaping | ~1 h; pin keeps [DOC] | `reapIdleMinutes` 60, pin [SRC] | - | - | Parity. |
| Memory-pressure handling | low_mem discard, pressure reap, "possibly low memory" note [BIN][DOC] | none | 3 | S/M | Rec 6. |
| Concurrency cap | none documented for bg [DOC] | none | 1 | S | A soft cap + warning is optional; not needed yet. |
| Crash recovery | supervisor restarts, reply retried 12 s [CHG] | 3 restarts with `/continue` [SRC] | 2 | S | Parity-ish. Consider counting resets and surfacing "why" in the row. |
| Machine-restart recovery | failed (<48 h) / stopped (>48 h), Enter to resume [DOC] | ended, reply or Enter twice resumes [SRC] | 3 | S | Add the two labels and a "resume all interrupted" hub action. Rec 5. |
| Sleep/wake handling | processes resume, no idle misdetect [DOC] | not examined | 2 | S | Verify that the daemon's 30 s reap check and the 1 s host check do not misfire after sleep (timers and `Date.now()` jump). Open question 3. |
| Notifications, hub open | terminal channel + `Notification` hook [DOC] | OSC9/777/bell [SRC] | - | - | Parity except the hook. |
| Notifications, hub closed | none from agent view; mobile push only via Remote Control [DOC] | none | 5 | S | Rec 1: ahead of Claude if done at the daemon. |
| Mobile push / Remote Control attach | `/remote-control`, `claude remote-control`, claude.ai/code, app [DOC] | none (pi-mobile cut, M11) | 3 | L | Not a roost job; push covered by rec 1. See section 5 and Q4. |
| Worktree isolation of bg sessions | automatic, `bgIsolation` [DOC] | none (decision 6) | 5 | M | Rec 2. Biggest safety gap because xpi has no approval prompts. |
| Commit/push/draft-PR instruction at the end | built into bg prompt [DOC] | none | 4 | S | Part of rec 2; text appended to the first prompt. |
| Safe delete of a worktree (unpushed refusal) | `rm` refuses, `--discard-unpushed` [DOC] | n/a | 4 | S | Part of rec 2. |
| PR status on rows, Ready-for-review | `#N` colors, group [DOC] | none (M16 cut) | 4 | M | Rec 4. |
| Permission modes for bg | inherited mode, `--permission-mode`, bypass disclaimer [DOC] | none by design [SRC protect.md] | 1 | - | Not applicable; see section 5. `blocked` for xpi means a dialog or a question. |
| Dispatch defaults | `claude agents --model --effort --agent ...` [DOC] | `dispatchModel`, `dispatchThinking`, presets [SRC] | - | - | xpi presets are richer (dir). |
| Session from an agent definition | `--agent`, `@agent`, first word [DOC] | none (M18 cut, decision 17) | 3 | M | Rec 8. |
| Row summaries / auto names (Haiku) | yes, billed [DOC] | deterministic last-line heuristics (M7 cut) [SRC] | 3 | M | Rec 3 (opt-in). |
| Peek immediate commands | `/model /effort /rename /usage`, `/stop` [DOC] | `/name /model /thinking /compact` + hub commands [SRC] | - | - | Parity. |
| Cost/usage display | `/usage` via peek; `tokens` in state [DOC][OBS] | cost in peek, `/usage` overlay by model/session/day [SRC] | - | - | xpi ahead. Add a per-row column? (low value). |
| `agents --json` stable contract | documented, `--all`, `waitingFor` enum [DOC] | `ls --json` undocumented schema [SRC] | 3 | S | Rec 3b; cheap and enables scripts, status bars, a supervising session. |
| Shell command as a job | `--exec`, `!` [DOC] | shell sessions, 5 min row [SRC] | - | - | Parity (xpi's output is kept in the host screen). |
| `/loop` sessions | `✢` row, countdown [DOC] | `tools.wait` rows + schedules [SRC] | - | - | xpi ahead for scheduling; the "timer inside a session" is a separate spec (S/decisions.md Grill 4 item 2). |
| Cross-session messaging, `ListAgents` | yes [DOC] | planned (xsession) | 4 | L | Out of scope here. Link: idle notice (`notify_when_idle`) is the same plumbing as rec 1. |
| Transcript cleanup / completed rows | `cleanupPeriodDays`, `… N more`, `/resume` brings back [DOC] | `cleanupDays` 30, `--all`, resume overlay [SRC] | - | - | Parity. |
| `--safe-mode` bg | yes [DOC] | none | 1 | S | `xpi --bg` with a flag set already passes through; skip. |
| Corporate launcher / process wrapper | `processWrapper` [DOC index] | none | 1 | - | Not relevant. |
| Disable switch | `disableAgentView`, `-builtin:roost` equivalent [DOC] | `-builtin:roost` [SRC] | - | - | Parity. |

---

## 4. Top 8 recommended improvements, ranked

The ranking is by value to the solo owner divided by effort, with safety first. Items 1 and 2 are the two that make
unattended sessions trustworthy; the rest polish.

### 1. Daemon-level notifications (works with the hub closed) [value 5, size S]

*Why.* The point of a background session is that you are not watching it. Today a notice is produced only by the hub
process while open and unattached [SRC agent-view.ts:692]; if the hub is closed, nothing tells you a session needs
you, finished or failed. Claude's own agent view has the same hole (it also notifies only while open) and covers it
with mobile push via Remote Control [DOC av, rc]. Doing it in the daemon gets ahead of Claude and covers the "away
from the terminal" case without Remote Control.

*Design.* The daemon already sees every state change (`events.jsonl`, `subscribe`; `needs_input` and `completed`
kinds exist in `notify?(row, kind)`). Add a `"roost.notify"` setting group: `command` (a shell command run with
`ROOST_NOTIFY_EVENT=needs_input|done|failed|ready`, `_ID`, `_NAME`, `_CWD`, `_TEXT` env, user-only key so a project
cannot run code), plus `on: [...]`, a `quietWhileAttached` rule (do not notify for a session someone is attached to),
and a debounce (fixes the Claude false-repeat bug class [CHG 2.1.323]). Ship two ready recipes in docs: macOS
`osascript`/`terminal-notifier`, and a push relay (ntfy, a Telegram bot) for the phone. Include `failed` (the hub does
not notify failures today) and the end of a `tools.wait` wake that needs input. Schedules: needs-input only, as
Claude does for `/loop` [DOC av].

*Risks.* None for the prompt cache: nothing is injected into any session. Security: the command string is user-only
config; pass data in env, never interpolated into the command; text of a session's last message is untrusted, so cap
and strip control characters (Claude escapes control characters in `daemon logs` output for the same reason [CHG, "terminal control characters ... \uXXXX"]).
Heuristic questions (rough edge 1) will cause false notifications: apply a short settle delay (about 10 s) before
firing a needs-input.

*xsession.* Same plumbing as `notify_when_idle` receipts (xsession decision 10). Build one "daemon event sink" and let
both use it.

### 2. Worktree isolation for background sessions, with a safe finish and delete [value 5, size M]

*Why.* xpi has no approval modes, so an unattended bg session writes straight into the user's checkout, beside any
foreground work and other bg sessions; Claude's isolation is the main reason its unattended sessions are tolerable
[DOC av#how-file-edits-are-isolated]. This is the one cut feature (M10, decision 6 "only if the owner asks") that I
recommend bringing back, because the safety argument is stronger for xpi than for Claude.

*Design.* Reuse xpi's own `A/src/extensions/subagent/worktree.ts` (path `<repo>/.pi/worktrees/<id>`, branch naming,
`info/exclude`, `.worktreeinclude`, keep-if-changed, unchanged-is-removed) rather than the older pi-roost M10 code. Rules
copied from Claude: start in a worktree only for sessions dispatched from the hub/`--bg` with an explicit
`--worktree` or the default setting `roost.worktreeIsolation: "off"|"all"` (suggest default `"all"` for git repos);
never move a session in mid-run (pi-roost's note: pi would ask about the changed directory; Claude moves before the
first edit but xpi cannot) so the worktree is created before the host spawns and is the session's cwd from the first
prompt. `/bg` of a live session keeps its checkout (Claude does the same). Add `.pi/worktrees/` lock-while-running,
and a delete path: `rm` refuses on unpushed commits or a dirty tree unless `--discard-unpushed` / `--force`, with the
reason named; hub Ctrl+X-twice follows the same rule but asks. Row shows branch (and later the PR, rec 4).
Instruction to the model, appended to the first user message only, never to the system prompt of a running session:
"You work in worktree X on branch Y; commit before you finish; do not push to main, force-push or merge", with the
exact same text for every session so it is byte-stable. Tell the model nothing else that varies (no timestamps).

*Risks.* Prompt cache: none if the text is in the first message and stable; a mid-session cwd change would change the
`Working directory:` line and break the cache, which is why mid-run moves are excluded. Tool list unchanged. Real
risks: disk use, node_modules not present in the worktree (the `.worktreeinclude` copy helps; installs are slow), repos
with submodules or LFS (the owner's vault uses LFS [INF from memory index, not verified here]), non-git dirs (fall back
to in place, say so in the row). A session started in a worktree that is deleted behind its back: respawn must detect it
and fail clearly (Claude's `Worktree not removed` family [DOC av]).

*Related cut features to bring back with it.* The `worktree` field of a launch preset (decision 6 removed it) and the
final report line `Worktree: <path> · branch <name> · N commits` (M10 [SRC pi-roost README "Worktrees"]).

### 3. A stable machine interface, and an exact "blocked" [value 3-4, size S] (a) and M (b)

(a) *`ls --json` contract.* Document the fields, give `--all` and `--cwd` parity, and map to Claude's names where it
costs nothing (`state`, `status`, `waitingFor`, `id`, `sessionId`, `cwd`, `startedAt`, `pid`) so a status bar, a cron
job or a supervising xpi session can poll it. Keep it separate from the daemon wire protocol (`docs/protocol.md`
already generated from schemas). Size S. Risk: none; the daemon protocol stays versioned.

(b) *Make "needs input" less heuristic.* Only dialogs, waits and first-prompts are exact today. Two cheap moves:
prefer the exact signal when xpi has an ask-style tool or dialog (verify; I did not find one by name in the docs list),
and add a per-row "heuristic" flag so the hub and notifications can treat a guessed question more gently (rec 1's
settle delay). Do not add a model call to classify. Size S/M.

(c, optional, M) *Summary model back, opt-in.* Claude gives each row a Haiku one-liner and the session an automatic
name [DOC av#row-summaries]; pi-roost M7 had it and it was cut [SRC porting.md "Left out"]. Bring it back only as an
opt-in setting `roost.summaryModel` (default off), as a separate request carrying only the last assistant message (so
no interaction with the session's prompt cache; the cost is the summary request itself), refreshed on turn end only.
Auto-names for `--bg` sessions started without `--bg-name` are the more valuable half.

*xsession.* The `ls --json` schema should be the one xsession's `ListAgents` reads for foreground peers; align names.

### 4. PR status on rows and a Ready-for-review group [value 4, size M]

*Why.* The owner's workflow ends in PRs with CI and an independent review before merge (global CLAUDE.md hard rule).
Claude's row shows `#N` colored by checks/review and sorts "Ready for review" above "Working" [DOC av#pull-request-status].
Depends on rec 2 (a branch per session makes detection reliable) but also works on its own from `gh pr` output.

*Design.* Daemon-side poller, not a model feature: find the PR by (a) the session's worktree branch, (b) `gh pr view`
after a push seen in tool output (pi-roost's approach: parse `gh pr ...` output, look the branch up after a push
[SRC pi-roost README "Pull requests"]), (c) the `#N`/URL filter. Poll `gh pr view --json statusCheckRollup,reviewDecision,
state,isDraft` at most every 60 s per open PR, only for sessions with a branch; token via the user's `gh` login (never
read). Add the state to the notification kinds (rec 1: "ready", "checks failed").

*Risks.* GitHub rate limits and `gh` not logged in (degrade silently). No prompt-cache effect. This was M16 and is
listed as "only if the owner asks" (decision 6): the owner's workflow is the ask, so I recommend asking.

### 5. Better interruption and restart classification [value 3, size S]

*Why.* Claude separates `failed` (interrupted, resumable, within 48 h) from `stopped: ended while the background
service was off` and offers one gesture to continue [DOC av#sessions-show-as-failed-or-stopped-after-shutdown]. xpi
shows "ended" with a hint, and does not auto-resume by decision (spec 02 Grill 4 item 1: unattended restart can repeat
half-done work). The decision stands; only the labelling and the batch gesture are missing.

*Design.* Record `endedReason` = `machine-restart | host-gone | crash-limit | stopped | exited` (most are already
strings in `finalize`), show it as a word in the row, and add a hub action "resume interrupted" (select all rows with
`machine-restart` within 48 h, send the same "Continue where you left off." that `/continue` replaces, one by one with
a delay to avoid a quota burst). After a crash-limit failure, say how many tries were made. Also verify sleep/wake
(Open question 3).

*Risks.* Resuming many sessions at once uses quota (Claude documents that ten at once burn it ten times faster
[DOC av#limitations]); keep the batch to a confirm with the count and a stagger. No cache effect: the continue text is
a normal appended user message.

### 6. Resource policy: memory pressure and a start-time diagnosis [value 3, size S/M]

*Why.* Claude discards idle sessions under memory pressure and labels a silent early exit `possibly low memory`
[DOC av; BIN `low_mem`, `idle_retired`]. xpi has only the 60-minute idle reap. A solo user running 5 to 10 sessions
(Claude's own idle REPL processes here are 300 to 770 MB RSS [OBS ps]; xpi's number was not measured) can hit memory
before the hour is up.

*Design.* In the daemon's 30 s reap check, read `os.freemem()` (and on macOS the memory-pressure level via
`sysctl vm.memory_pressure` if cheap); under pressure reap idle, unpinned, unattended rows early (the process only; the
row stays, as today). When a worker dies before its first report and memory was low at that moment, add `possibly low
memory` to the row. Optional soft `maxRunning` setting that warns (not blocks) when exceeded.

*Risks.* Reaping a session that is about to be used: only idle ones with no pending reply or wake, as the existing
rule (`daemon/main.ts:644`). No prompt-cache effect (the process restart already costs one cache write on the next turn;
that is the existing reap's cost too, so keep pressure reaps rare).

### 7. Measure, then maybe pre-warm [value 2, size M]

*Why.* Claude pre-warms a worker so a new bg task starts at once [OBS][BIN]. For xpi the saving is process startup
(Node, extension load, node-pty), not the model: the system prompt, cwd, AGENTS.md and model differ per session, so
the prompt cache cannot be prewarmed. Claude also discards the spare whenever defaults or extra args differ
(`defaults_mismatch_reboot`) [BIN], which shows how narrow the win is.

*Design.* First measure `xpi --bg "hi"` to the first report on the owner's machine (no model needed: time to the
`first-prompt` waiting state with an empty prompt). If under about 1.5 s, skip. If it matters, keep one idle host
with an xpi at its first prompt, claim it only when cwd, model, thinking and env match, else start cold; hidden from
the list until claimed (as Claude fixed [CHG 2.1.238]); reaped after N minutes; counted in orphan sweeps (M78).

*Risks.* An idle xpi process resident all day (about the RSS above [OBS]); one more thing that holds the session lock
and node-pty; and the orphan-process class that already cost the owner (M78). Hence "measure first".

### 8. Start a session as a named agent (`--agent`, `@agent`) [value 3, size M]

*Why.* Claude can dispatch `claude --agent code-reviewer --bg "..."` and `@name` in the dispatch input
[DOC av#dispatch-new-agents]. xpi already has agent files (Claude-compatible `.claude/agents` style [SRC
A/docs/subagent.md]); roost cut M18 only because `--agents` collides with xpi's own flag (spec 01 decision 6 "Never":
`--agents`, `--agents-cwd`; decision 17 deferred the rest). For a flow like "review PR 155 as the reviewer agent in the
background" this removes a hand-written prompt.

*Design.* `xpi --bg --agent <name>` and `@name <prompt>` in the hub; the agent's system prompt, tool restrictions and
model come from its file at session start and are persisted in the job record so a respawn restores the same ones
(Claude does this on resume [DOC av]). Re-resolve the agent definition from the session's cwd.

*Risks.* Prompt cache: the agent's system prompt is fixed at start, then stable; do not hot-swap on respawn if the
file changed (Claude re-reads it; for xpi, hash it and warn instead of silently changing the prefix). The tool list
must stay as the agent file defines it for the whole run. `--agent` name collision: xpi already used `--agent`? The
decision only excluded `--agents`; verify that `--agent` is free.

*Not ranked, because they belong to other work.* Cross-session messaging, idle notices and mailboxes (xsession,
already decided); the `/loop` equivalent (separate spec, Grill 4 item 2); mobile attach (section 5).

---

## 5. Things not worth copying

- **Permission modes for background sessions** (`--permission-mode`, bypass disclaimer, "Needs input: permission
  prompt", sandbox prompts). xpi has no approval layer on purpose [SRC protect.md]. The correct xpi answer is
  isolation (rec 2) plus the `protect` extension, not a prompt-and-wait mode.
- **Forced fullscreen on attach, `←` as universal detach.** xpi already has detach keys that follow user keybindings
  (decision 11) and the left arrow as an exemption; fine as is.
- **Remote Control / claude.ai/code / mobile app as a roost feature.** It needs Anthropic accounts and servers
  [DOC rc]. The cut pi-mobile (M11) was an xpi-side equivalent but bound to the pi-mobile project, a large separate
  surface (voice, UI). For a solo user, push notifications (rec 1) deliver most of the value; remote viewing can reuse
  `xpi-web` or the owner's existing tools (not examined). Do not rebuild it inside roost.
- **The `Notification` hook for agent view.** If xpi has a hook system, rec 1's command covers it; a second hook
  surface is not needed.
- **Task board, workspaces, review verb, concierge, standing orders, fan-out/`/compare`** (M26, M44-M47, M52, M54-M66):
  Claude has none of these in agent view, they were cut for scope, and xpi graph/workflow cover orchestration
  [SRC decisions.md item 5; the memory notes relay's purpose]. Keep cut.
- **Auto-resume after a machine restart (M38, `autoResume`).** Claude does not do it either; it labels and offers
  one gesture. Keep decision (Grill 4 item 1).
- **Shell-job output to disk or `--safe-mode`.** Low value; Claude keeps shell output in memory only [DOC].
- **Supervisor-death 1-minute cliff.** xpi's detached hosts are already better [SRC porting.md]. Do not copy the
  Claude behaviour.
- **Row summaries as a default-on model call** (see rec 3c: opt-in only); it spends tokens on every turn end.
- **Terminal agents other than xpi, protocol client class, Python SDK, telemetry** (M30, M31, M34): not wanted by the
  owner's goal (decision 10), no change.

---

## 6. Open questions

1. How long does a cold `xpi --bg` take to its first prompt on the owner's machine, and what is an idle xpi
   session's RSS? Both decide rec 6 and rec 7 and were not measured here (no model calls; a PTY run of an empty
   session would answer it).
2. Does xpi have an exact "ask the user" mechanism (a tool or dialog) that roost can treat as `blocked` precisely?
   Only the dialog/wait/first-prompt paths were found in `worker-state.ts`; plain-text questions are guessed.
3. Sleep/wake: do the daemon's timers (`REAP_CHECK_MS` 30 s, `checkHosts` 1 s, wake timers using absolute times) and
   the worker's idle detection misfire after a laptop sleep? Claude documents and tests this explicitly [DOC av]; xpi's
   tests were not checked for a sleep case.
4. Mobile: is a phone notification enough (rec 1), or does the owner still want to reply from the phone? If yes, the
   existing Herdr/pi-mobile paths in the owner's setup would need a look before any roost change [not examined].
5. Worktree default: `"all"` (Claude's behaviour) or opt-in? What about repos with LFS or heavy `node_modules`? Is
   `.pi/worktrees/` (xpi subagents) the right location, or `.claude/worktrees/` for interop with Claude Code? The
   subagent code already chose `.pi/worktrees/`; two systems writing there must not collide (ids differ: agent ids vs
   job ids).
6. Should the roost notification command be allowed per project (no: it runs code) but a project may *disable*
   categories (yes, tighten only), the same rule as xsession's `inbound`?
7. Does the owner want `failed`-state notifications for schedule runs? Today catch-ups and skips are logged only
   [SRC A/docs/roost.md:239]; a run that fails at 03:00 should probably notify.
8. Split `agent-view.ts` (3438 lines) and `daemon/main.ts` (2011 lines) before adding recs 2, 4, 5? Each adds a
   cross-cutting concern (git, polling, classification). A small refactor PR first would keep the review diffs readable.
9. `claude daemon status` etc. were not run; the layout above comes from file names and the previous research note.
   If exact behaviours of `claude rm` on worktrees matter for rec 2, test them in a throwaway repo first.
