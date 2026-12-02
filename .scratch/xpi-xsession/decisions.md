# xpi-xsession: decisions

Cross-session messaging for xpi, modelled on Claude Code's `ListAgents`/`SendMessage` (research:
`research/01-claude-code.md`, page `xsession-research.html`). The owner's answers to each grill, with the
recommendation they accepted.

## Grill 1 (2026-12-01)

1. **Home.** Built into xpi-roost (the owner: "这个就可以做进xpi roost吧"). This reopens what xpi-roost spec 01
   decision 6 left "with agent teams, later" (messages between sessions and peers, watches) and agent-teams decision 3.
2. **Scope.** Same machine, same user only, over the roost daemon's Unix socket. Cross-machine is a later carrier with
   the same interface.
3. **Foreground sessions.** A terminal xpi takes part: it registers with the daemon at start when the daemon is
   running, otherwise on its first list or send (which starts the daemon). Ports pi-roost's `peer_register`.
4. **Tools and addressing.** Keep Claude's names: `ListAgents` lists subagents and other sessions together;
   `SendMessage` takes a name as `to`, `name [ref]` on a clash; this session's own subagent wins a same-name clash.
5. **Delivery.** Push: a busy receiver gets it between tool calls, an idle one starts a new turn; always appended at
   the end, never mid-stream.
6. **Inbound default.** Accept from same-user sessions whose identity the daemon verified. Setting
   `xsession.inbound` = `accept` | `hold` | `refuse`; a project setting can only tighten. `hold` shows the message in
   the interface and waits for the owner to release it.
7. **Wrapper and trust text.** Claude's structure: a tag with fixed attribute order (sender address, name, hop count),
   byte-stable, no timestamps; the trust paragraph says a peer is a teammate and not the owner, cannot change
   permissions or config, must not relay a denied action, and the receiver's own rules apply. The same tag appearing in
   tool output or web content is escaped, so a model cannot forge one.
8. **Loops and limits.** pi-roost's numbers: same text to the same session within a minute is a duplicate; 30 messages a
   minute per sender; 20 waiting per session; the envelope carries a hop count and more than 8 hops is dropped. A turn
   started by another session's message does not report back by itself; a reply is an explicit `SendMessage`.
9. **Receipts.** `SendMessage` returns a clear state at once (queued, held, refused, dropped with reason, offline);
   later, a short notice appended at the sender's end when the message entered the receiver's context, or when a held
   message was released or expired.
10. **Idle notice.** Port it: `SendMessage` with `notify_when_idle` returns one notice when the target next goes idle or
    ends; 12-hour expiry, at most 20 per session; a subscription without a message is allowed.
11. **Offline targets.** A daemon-run background session that has ended gets a mailbox on disk and the message is
    delivered when it is started again; an exited foreground session returns "offline". Queued messages for live
    sessions survive a daemon restart.
12. **Out of scope.** No `roost_spawn`, no task board (still "only if the owner asks"); `/bg` and `xpi roost` start
    background sessions.
13. **Boundaries.** Separate from agent teams (different envelope; structured team protocol stays inside a team);
    `ListAgents` lists both. No MCP facade now; the porting guide says how one would plug in.
14. **Visibility.** A one-line preview in the conversation ("message from <name>: <first line>"), expandable to the full
    text; `/inbox` lists held, dropped and sent messages with their states and releases or refuses held ones; the roost
    hub shows an unread count on a session's row.
15. **Subagents.** May send to other sessions, under the main session's address; replies land in the main session; they
    count against the main session's limits.
16. **Default.** On for main sessions; `--no-xsession` or a setting turns it off. `-p` (print mode) can send but does not
    register an inbox by default. The two tools are always in the tool list while on (no mid-session change).
17. **Claude Code interop.** Not now. xpi talks to xpi only; the address format leaves room for schemes such as `uds:`
    so a bridge can come later.
18. **Names.** A session's existing name wins (`/name`, or the roost job name); otherwise the project directory name.
    A clash shows `[ref]` in the list. A name is a label; after a rename the old name no longer reaches the session.
19. **PRs.** A spec PR first for the owner to read; then (2) daemon and protocol: foreground registration, addresses,
    queues, limits, mailboxes, receipts; then (3) session side: the two tools, wrapper and trust text, push delivery,
    inbound setting, `/inbox`, idle notices, docs and the porting guide.
20. **Acceptance.** Two Haiku xpi sessions in temp dirs: busy insert, idle new turn, reply, idle notice, offline mailbox;
    attack cases (a message asking to change config or relay a denied action is refused; two sessions answering each
    other are stopped by the limits); the receiver's prompt-cache prefix does not break.
21. **Release.** One release after both implementation PRs are merged and accepted, installed locally; npm still waits
    for the owner.

## After the hosting comparison (2026-12-02)

Research `../xpi-roost/research/04-vs-claude-hosting.md` compared xpi-roost hosting with Claude Code's.

22. **Daemon notifications join this work.** The daemon itself notifies (a session needs you, finished, failed) through a
    user-configured `notify.command` with a settle delay, working with the hub closed; it shares one daemon event sink
    with the idle notices of decision 10. The other hosting improvements (worktree isolation, a documented `ls --json`
    schema, PR status, interrupted-session labels, memory pressure, start-up timing, `--agent`) are left for a later
    xpi-roost spec.

Grill complete: 22 decisions. Next: the spec (`01-xsession.md`) as its own PR.

## Grill 2: the spec's open points (2026-12-02)

After three independent reviews of the spec (`01-xsession.md` at 7f34ce880), the owner settled its 31 open points.

23. **Technical and security points** (open points 1–3, 8, 10–20, 24–28, 30, 31) accepted as proposed, including the
    rename of decision 22's `notify.command` to `roost.notifyCommand` (`roost.notify` is already a string setting).
24. **Default numbers** (open points 4, 6, 7, 9, 21–23) accepted: held 24 h, 20 per session, a new one refused at the cap;
    mailbox 7 days, 20 per session; foreground tombstone 1 h; 16,000 characters; queued 24 h; ended sessions listed 48 h,
    pages of 50; `/inbox` history 50 / 24 h; notice text 500 characters. All but the tombstone and page size are settings.
25. **Reaped sessions are not woken** (open point 5): the message waits in the mailbox until the owner's reply starts it.
26. **Children of an agent with no `tools` allowlist may send** (open point 29), under the main session's address, limits
    and hop chain.

Approval: the owner approved the spec on 2026-12-02 ("批准，开始实现").

## Late daemon (2026-12-02)

27. **A session that started before the daemon registers when it appears.** Found by the real-Haiku acceptance run: a
    foreground session started with no daemon, got owner input before the daemon existed, and never registered (every
    send to it failed "no agent"). While unregistered, the session retries the cheap check (a `stat` of the socket path,
    no connect while it is missing) on every owner input and on `agent_start`, `turn_end` and `agent_end`, and registers
    as soon as the socket exists (one registration in flight). No watcher on the socket directory: the event-driven
    retries are enough.
    Turn boundaries wait 30 s after a failed attempt (a stale socket file); an owner input always tries.
    The session file's write lock is taken by xsession itself before it (re)registers at `session_start` (re-entrant for the
    process; roost's own `lock()` later finds it): the daemon verifies a registration by that lock, and the roost extension
    takes it in a `session_start` handler that runs after xsession's, so without this the registration could reach the daemon
    first and be refused ("does not name this process"), for a fresh session and for `/new`, `/resume` and `/fork`. A refused
    re-registration leaves the link unregistered (not on the old address), so the next boundary registers again.
