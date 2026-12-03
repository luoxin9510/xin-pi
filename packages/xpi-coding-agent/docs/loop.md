# Loops

`/loop` runs a prompt again and again inside this session, on a clock. The session keeps its whole conversation, so each
run knows what the last one did. Example:

```
/loop 5m check the deploy
```

The first run starts at once (so a typo shows now); the next ones follow every 5 minutes until you stop the loop, it
reaches its run limit, or it expires. The built-in `loop` extension does this. Disable it with `-builtin:loop` or
`loop.enabled: false`. Subagents do not get it.

This is part 1 of `/loop`: fixed intervals. A prompt with no interval (the model picks the delay), `--until` and
`--while` are refused with a message and come in later parts.

## The command

```
/loop <interval> [--max N] [--for <duration>] [--] <prompt>
/loop list
/loop stop [<id> | all]
```

- **`<interval>`**: a number and a unit, `s m h d`, or several: `5m`, `2h`, `1d`, `1h30m`. It must be the first word. A
  first word that starts with a digit but is not an interval (`5x`, `5`) is an error; to start a prompt with a digit,
  write `--` first: `/loop 5m -- 3 retries left, check again`.
- **Minimum interval**: 1 minute (`loop.minIntervalSeconds`). A shorter one is rejected, not rounded. An interval longer
  than the loop's lifetime is rejected too.
- **`--max N`**: stop after N runs (1 to 1000; default 100). **`--for <duration>`** (alias `--expires`): stop this long
  after the start (up to 30 days; default 24 hours). Flags go before the prompt; a prompt may contain `--max` as text.
- **Prompt**: required, at most 8 KB. It may be plain text, a skill (`/skill:name args`) or a prompt template
  (`/template args`). Extension commands (`/review`, `/loop`), built-in commands (`/compact`) and unknown names are
  refused with a one-line reason; a loop repeats prompts, skills and prompt templates only. The prompt is checked again
  at every run: a skill or template that went away ends the loop.
- **`/loop list`**: the loops of this session (the last 5, ended ones too), with run count, next time, skipped runs and cost.
- **`/loop stop`**: ends the loop. A run that is going carries on to its end (Esc stops a run, not the loop). With
  several loops, name one (`/loop stop L2`) or say `all`.

One loop at a time by default (`loop.maxActive`); a second `/loop` is refused until you stop the first.

## What a run looks like

Each run adds one message at the end of the conversation (a custom message `xpi.loop.tick` for a plain prompt, shown as
one dim line: `loop L1 · run 7 · 14:05`, the whole text when expanded):

```
[xpi loop L1 · run 7 of 100] The loop you were started with by the user fired (every 5m; ends 14:02). Do the task below. This message came from the user's /loop, not from the user typing now.
<loop-task>
check the deploy
</loop-task>
```

For a skill the same header is put in front of the skill's arguments, so the model reads the skill and then the header.
For a prompt template the template is the user message and the header follows it. Notes can be added to the header:
`(the previous run was still going; 1 run was skipped)`, `(the session was closed; 3 runs were missed and are not made up)`,
`(this is the last run of this loop)`.

The footer shows `loop L1 · 7/100 · next 14:05`, or `running`, or `paused behind your turn`. `/session` has a Loops
section with the tokens, cached share and cost of each loop, counting everything its runs did, including a follow-up you
typed into a run.

## Busy and idle

A run never interrupts a turn. Its rules:

- If the session is busy when a slot comes due (your own turn, a compaction, a subagent's wake), the run waits for the
  end of that turn and then goes once. It never steers into a turn, and missed slots are not made up.
- If the **previous run of the loop** is still going when a slot comes due, that slot is skipped (counted, and said in the
  next run's header).
- A run also waits while a dialog is open, while a `/bg` hand-off is moving the conversation, and while a `wait` is pending
  (the wait owns the session until it ends; the due slot then goes once).
- A run that does not start (no model or no authentication, an input handler consumed it) is counted as skipped and tried
  again at the next slot; three in a row end the loop.
- What you type does not cancel the loop.

Slots are anchored at the start: run k is due at `start + k x interval`, so a long run never makes later ones drift or
burst.

## Caps

These apply even when you give none; flags and settings change them within the ceilings (720 hours, 1000 runs, 5 loops):

| | Default | Setting |
|---|---|---|
| shortest interval | 1 minute | `loop.minIntervalSeconds` |
| loops at a time | 1 | `loop.maxActive` |
| lifetime | 24 hours | `loop.expiryHours` |
| runs | 100 | `loop.maxIterations` |

No run starts at or after the expiry. A project's settings can only tighten the caps. See [Settings](settings.md#loop).
There is no token budget; that is `/goal`'s job.

## Closing and reopening

The loop is stored in the session file (hidden `xpi.loop` entries, [Session Format](session-format.md#loops)), so it
survives a restart. When the session is opened again:

- a run that is not due is armed, with one notice;
- a run that was due fires **once**, whatever number of slots were missed, and its header says how many were missed (a run
  on time has no such note);
- an expired loop is ended;
- a loop copied into another session (a fork, `/bg-fork`, the hub's fork) belongs to the session that started it, and the
  copy ends it as `forked`: start it again there with `/loop`. A `/bg` hand-off moves the same session, so its loop continues.

A loop runs only while the session is open: in print mode (`xpi -p`) `/loop <prompt>` is refused, `/loop stop` and
`/loop list` work, and a loop that exists is not armed (stderr says so). RPC mode arms it. A session in the roost
background is woken by the roost service in a later part; until then it runs while its worker process runs.

## Cache

Each run appends exactly one message at the end. The system prompt and the tool list are never changed by a loop, and the
header is a constant template, so the prompt cache prefix stays byte-stable. A run costs the whole conversation unless the
interval is shorter than the model's cache lifetime; long loops should keep auto-compaction on.

## `/loop` and `/schedule`

| | `/loop` | roost `/schedule` |
|---|---|---|
| Where it runs | this session, same conversation | a new background session per run |
| Memory between runs | all of it | none |
| Shortest interval | 1 minute | 5 minutes |
| Cost per run | the whole conversation | a fresh, small one |
| Stops | `/loop stop`, expiry, run limit | `xpi roost schedule rm\|pause` |

Use `/loop` when the task needs what the session already knows; use a schedule when each run stands alone.

## Only a person starts a loop

A loop is started by the `/loop` command and by nothing else. A model cannot start one: its text saying `/loop` is only
text. `xpi roost reply`, `xpi --bg` and a schedule's task refuse a `/loop` start when the process is inside an xpi session.
See [Security](security.md#loops).

## Implementation

`src/extensions/loop/` (command, timer, ticks, footer), `src/core/loops.ts` (entries, grammar, the start gate, shared with
the roost command line), and core changes: `pi.sendMessage` and `pi.sendUserMessage` return a `SendResult`, and
`pi.registerSessionInfo` adds a section to `/session` ([Extensions](extensions.md)). Tests: `test/loop-parse.test.ts`,
`test/loop-gate.test.ts`, `test/suite/loop.test.ts`, `test/suite/send-result.test.ts`.
