# Session File Format

Sessions are stored as JSONL (JSON Lines) files. Each line is a JSON object with a `type` field. Session entries form a tree structure via `id`/`parentId` fields, enabling in-place branching without creating new files.

For programmatic creation, persistence, and tree navigation, see the [`SessionManager` API](sdk.md#session-storage).


## File Location

```
~/.pi/agent/sessions/--<path>--/<timestamp>_<session-id>.jsonl
```

By default, `<session-id>` is a UUID. Callers can supply a custom ID through the SDK or `--session-id`. For `<path>`, Pi removes the leading path separator and replaces `/`, `\\`, and `:` with `-`.

## Deleting Sessions

Sessions can be removed by deleting their `.jsonl` files under `~/.pi/agent/sessions/`.

Pi also supports deleting sessions interactively from `/resume` (select a session and press `Ctrl+D`, then confirm). When available, pi uses the `trash` CLI to avoid permanent deletion.

## Session Version

Sessions have a version field in the header:

- **Version 1**: Linear entry sequence (legacy, auto-migrated on load)
- **Version 2**: Tree structure with `id`/`parentId` linking
- **Version 3**: Renamed `hookMessage` role to `custom` (extensions unification)

Existing sessions are automatically migrated to the current version (v3) when loaded.

## Source Files

Source on GitHub ([pi](https://github.com/earendil-works/pi)):
- [`packages/xpi-coding-agent/src/core/session-manager.ts`](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/session-manager.ts) - Session entry types and SessionManager
- [Message Types](message-types.md) - Shared message and content-block reference
- [`packages/xpi-coding-agent/src/core/messages.ts`](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/messages.ts) - Extended message types
- [`packages/xpi-ai/src/types.ts`](https://github.com/earendil-works/pi/blob/main/packages/ai/src/types.ts) - Base message and content-block types
- [`packages/xpi-agent-core/src/types.ts`](https://github.com/earendil-works/pi/blob/main/packages/agent/src/types.ts) - Extensible `AgentMessage` union

For TypeScript definitions in your project, inspect `node_modules/xpi-coding-agent/dist/` and `node_modules/xpi-ai/dist/`.

## Messages

A `message` entry stores an [`AgentMessage`](message-types.md). Message content blocks, roles, usage, and message timestamps are defined in [Message Types](message-types.md).

Session entry timestamps are ISO 8601 strings. The nested message timestamp is a Unix timestamp in milliseconds.

## Entry Base

All entries (except `SessionHeader`) extend `SessionEntryBase`:

```typescript
interface SessionEntryBase {
  type: string;
  id: string;           // Usually an 8-char hex ID; may fall back to a full UUID
  parentId: string | null;  // Parent entry ID (null for a root entry)
  timestamp: string;    // ISO timestamp
}
```

## Entry Types

### SessionHeader

First line of the file. Metadata only, not part of the tree (no `id`/`parentId`).

```json
{"type":"session","version":3,"id":"uuid","timestamp":"2024-12-03T14:00:00.000Z","cwd":"/path/to/project"}
```

For sessions with a parent (created via `/fork`, `/clone`, or `newSession({ parentSession })`):

```json
{"type":"session","version":3,"id":"uuid","timestamp":"2024-12-03T14:00:00.000Z","cwd":"/path/to/project","parentSession":"/path/to/original/session.jsonl"}
```

### SessionMessageEntry

A message in the conversation. The `message` field contains an `AgentMessage`. System messages carry the prompt and tool loadout: the first request of a session persists one with every prompt section and tool declaration, and later changes persist as system messages that patch `sections` by name (`null` removes one) and list `toolsAdded`/`toolsRemoved`. Replaying them in order yields the current prompt and tools; there is no separate prompt state entry.

```json
{"type":"message","id":"a0b1c2d3","parentId":null,"timestamp":"2024-12-03T14:00:00.000Z","message":{"role":"system","content":"","sections":{"preamble":"You are an expert coding assistant...","tools":"<tools>\n- read: ...\n</tools>","cwd":"/project"},"toolsAdded":[{"name":"read","description":"...","parameters":{}}],"timestamp":1733234400000}}
{"type":"message","id":"d4e5f6g7","parentId":"c3d4e5f6","timestamp":"2024-12-03T14:04:00.000Z","message":{"role":"system","content":"","sections":{"skills":"<skills>...</skills>"},"toolsRemoved":[{"name":"write"}],"timestamp":1733234640000}}
```

Sessions created before system messages existed have no leading system message; the first request declares the current prompt as a later system message, which replays the same way.

```json
{"type":"message","id":"a1b2c3d4","parentId":"prev1234","timestamp":"2024-12-03T14:00:01.000Z","message":{"role":"user","content":"Hello","timestamp":1733234401000}}
{"type":"message","id":"b2c3d4e5","parentId":"a1b2c3d4","timestamp":"2024-12-03T14:00:02.000Z","message":{"role":"assistant","content":[{"type":"text","text":"Hi!"}],"api":"anthropic-messages","provider":"anthropic","model":"claude-sonnet-4-5","usage":{...},"stopReason":"stop","timestamp":1733234402000}}
{"type":"message","id":"c3d4e5f6","parentId":"b2c3d4e5","timestamp":"2024-12-03T14:00:03.000Z","message":{"role":"toolResult","toolCallId":"call_123","toolName":"bash","content":[{"type":"text","text":"output"}],"isError":false,"timestamp":1733234403000}}
```

Assistant messages name the model that produced them. Newer messages also record `thinkingLevel`, the Pi thinking level requested for that response.

### ModelChangeEntry

Emitted when the user switches models mid-session. The latest entry is the selected model, which may be a [virtual model](virtual-models.md); assistant messages then name the physical model that answered.

```json
{"type":"model_change","id":"d4e5f6g7","parentId":"c3d4e5f6","timestamp":"2024-12-03T14:05:00.000Z","provider":"openai","modelId":"gpt-4o"}
```

### ThinkingLevelChangeEntry

Emitted when the user changes the thinking/reasoning level.

```json
{"type":"thinking_level_change","id":"e5f6g7h8","parentId":"d4e5f6g7","timestamp":"2024-12-03T14:06:00.000Z","thinkingLevel":"high"}
```

### UsageEntry

Records model-attributed usage that is not an assistant message and does not participate in LLM context. `kind` is an arbitrary string identifying the operation; for example, cache warming uses `"cache_warm"`. A refresh that keeps a held prefix warm (a virtual model's `route().cache`) has the `note` `held prefix: <key>`. Extensions write usage entries with [`pi.appendUsage()`](extensions.md#piappendusagerecord).

```json
{"type":"usage","id":"f6g7h8i9","parentId":"e5f6g7h8","timestamp":"2024-12-03T14:08:00.000Z","kind":"cache_warm","provider":"anthropic","model":"claude-sonnet-4-5","usage":{"input":0,"output":0,"cacheRead":50000,"cacheWrite":0,"totalTokens":50000,"cost":{"input":0,"output":0,"cacheRead":0.015,"cacheWrite":0,"total":0.015}}}
```

Usage entries contribute to session token and cost totals. Pi hides them from the conversation tree. Consumers should treat unknown `kind` values as normal usage rather than rejecting them.

A codemode script that kept making calls after it moved to the background records their usage as `kind: "nested_tool_calls"` entries when it ends: one per physical model that spent it, and the rest under `provider: "unknown"`, `model: "unattributed"`. Sessions written before that have one entry under the model selected then (possibly a virtual one).

The cost breakdown of `/session` groups usage by `provider/model`: assistant messages by the model that answered, a tool result's `usageByModel` by its models, and what no model is named for (the rest of a tool result's `usage`, `unknown/unattributed` entries) under `Tools/unattributed`; compaction and branch summaries under `Tools/summaries`. In sessions written before `usageByModel`, all of a tool result's usage is under `Tools/unattributed` (it was under `Tools/summaries`).

### CompactionEntry

Created when context is compacted. Stores a summary of earlier messages and a complete system prompt/tool checkpoint.

```json
{"type":"compaction","id":"f6g7h8i9","parentId":"e5f6g7h8","timestamp":"2024-12-03T14:10:00.000Z","summary":"User discussed X, Y, Z...","firstKeptEntryId":"c3d4e5f6","tokensBefore":50000,"systemMessage":{"role":"system","content":"You are a coding assistant.","toolsAdded":[],"timestamp":1733235000000}}
```

`firstKeptEntryId` is required. It identifies the first entry retained from before the compaction entry. When rebuilding context, Pi replaces older summarized entries with the compaction summary and keeps the range beginning at this entry. A retain-none compaction stores its own ID in this field, so no preceding entries are retained.

Optional fields:
- `systemMessage`: The replayed prompt sections and tool declarations at the compaction boundary; it becomes the leading system message of the compacted context, and system messages among the kept entries are dropped in its favor. It is absent on older session entries.
- `usage`: LLM usage from generating the summary; included in session token and cost totals
- `details`: Implementation-specific data (e.g., `{ readFiles: string[], modifiedFiles: string[] }` for default, or custom data for extensions)
- `fromHook`: `true` if generated by an extension, `false`/`undefined` if pi-generated (legacy field name)
- `contextLimit`: The route context limit (prompt tokens) of a virtual model that triggered this compaction, see [Virtual models](virtual-models.md#limit-the-context). Written by the core whoever supplied the summary, whenever a route limit was exceeded and was the smaller of the limit and the usual threshold, in the check before a routed request. Readers that do not know the field can ignore it.

### ContextEditEntry

Append-only edit of one earlier context-producing entry. It changes only future model context; the target entry and its metadata remain unchanged in raw history, UI, exports, and session accounting.

```json
{"type":"context_edit","id":"g6h7i8j9","parentId":"f6g7h8i9","timestamp":"2024-12-03T14:11:00.000Z","targetId":"c3d4e5f6","replacement":null}
```

Targets may be user, assistant, tool-result, or custom-message entries. `replacement: null` omits the target from model context. A non-null `replacement` replaces only the target message content. String replacements for assistant and tool-result entries are normalized to one text block because those roles require content arrays. If several edits target the same entry, the latest edit on the active branch wins. Edits are branch-relative: navigating to a point before the edit reveals the target's original contribution again.

Pre-compaction pruning appends edits with the optional field `"prune": true` (the replacement is a placeholder text block for an old tool result). The field only marks where the edit came from: compaction's cut-point rule ignores prune edits when deciding whether a replacement blocks the cut advance past an omitted recovery attempt. Readers that do not know the field can ignore it.

### BranchSummaryEntry

Created when switching branches via `/tree` with an LLM generated summary of the left branch up to the common ancestor. Captures context from the abandoned path.

```json
{"type":"branch_summary","id":"g7h8i9j0","parentId":"a1b2c3d4","timestamp":"2024-12-03T14:15:00.000Z","fromId":"f6g7h8i9","summary":"Branch explored approach A..."}
```

`parentId` is the entry from which the new branch continues. `fromId` is the previous leaf whose abandoned path was summarized.

Optional fields:
- `usage`: LLM usage from generating the summary; included in session token and cost totals
- `details`: File tracking data (`{ readFiles: string[], modifiedFiles: string[] }`) for default, or custom data for extensions
- `fromHook`: `true` if generated by an extension, `false`/`undefined` if pi-generated (legacy field name)

### CustomEntry

Extension state persistence. Does NOT participate in LLM context.

```json
{"type":"custom","id":"h8i9j0k1","parentId":"g7h8i9j0","timestamp":"2024-12-03T14:20:00.000Z","customType":"my-extension","data":{"count":42}}
```

Use `customType` to identify your extension's entries on reload. Interactive mode can render custom entries via `pi.registerEntryRenderer(customType, renderer)`, but they still do not participate in LLM context.

Pi stores [virtual model](virtual-models.md) router state as custom entries with `customType` `pi.virtual-model-state` and `data` `{ provider, modelId, state }`.

### CustomMessageEntry

Extension-injected messages that DO participate in LLM context.

```json
{"type":"custom_message","id":"i9j0k1l2","parentId":"h8i9j0k1","timestamp":"2024-12-03T14:25:00.000Z","customType":"my-extension","content":"Injected context...","display":true}
```

Fields:
- `content`: String or `(TextContent | ImageContent)[]` (same as UserMessage)
- `display`: `true` = show in TUI with distinct styling, `false` = hidden
- `details`: Optional extension-specific metadata (not sent to LLM)

The built-in `codemode` extension appends a `codemode-namespaces` message when a namespace appears or goes away after its description was committed (`details: { added: { name, line }[], removed: string[], templates?: { added: string[], removed: string[] } }`; `content` lists the new lines). `details.templates` is present when a [codemode template](codemode-templates.md) appeared or went away; it holds dotted names (`mcp__tickets.triage`, or `triage` for a template with no namespace), and `content` has lines such as `- mcp__tickets: 1 new template (triage_open)`. The `codemode` tool result's `details.templates` is a different field: the names of the templates compiled for that script. The description itself is not stored anywhere else: the leading system message and later `toolsAdded` declarations of the `codemode` tool hold the text, and a resumed or forked session reuses the last one (see [Codemode](codemode.md#the-description-is-frozen)).

The built-in `memory` extension (see [Long-term memory](memory.md)) writes these custom entries and messages:

- `memory-index` (custom message): the frozen index of the memories, sent once at the first request, stored before the first user message; `details` is `{ counts, tokens, built, layers, marks?, reissued? }`; `marks` maps `layer/name` to the marks on that memory's line (`(unverified: ...) (review due) (suspect)` or `(suspect: reason)`), computed once at the build and never recomputed. The new memory file fields (`review_after`, `confirmed`, `anchors`, `suspect`, `suspect_from`) live in the store's files, not in the session. A resume, fork or `/reload` reuses it; a compaction may append a copy with `reissued: true` (the same bytes).
- `memory-changes` (custom message): changes the model did not make (`/memory edit`, `undo`, `review`), `details.lines`; after a compaction one consolidated copy (re-sent after a re-sent index, or when an earlier record fell out of the kept region; `reissued: true`).
- `memory-reminder` (custom message): one short reminder to save, appended after your next message when the model said it would remember something and nothing was saved in that run; `details: { at }`. See [Long-term memory](memory.md#a-promise-to-remember-with-nothing-saved).
- `memory-write` (custom entry): `{ op, layer, name, commit, origin, by }` for each write, read by `/memory undo`.
- `memory-said` (custom entry): `{ text, source, at, spans }`, the text you typed at each input (never an extension's message) with its pasted spans; it is the only text a `told` quote is matched against. It stores your typed text twice in the session file (as the user message and as this entry).
- `memory-taint` (custom entry): `{ source, at }`, the first outside-content call of the branch (a web tool, any MCP tool, an open-world tool).

`/memory purge` removes a memory from the store and its history but cannot edit session files: the text of a purged memory remains in the session files that saved or read it (`memory__save` call and result, `memory-write`, `memory-said`, `memory-index`), and the command lists them.

### Run markers and interrupted runs

Each model run writes two hidden custom entries with `customType` `xpi.run`, which do not reach the model: one when the run starts and one when it ends.

```json
{"type":"custom","customType":"xpi.run","data":{"phase":"start","id":"r1","at":1732112400000}}
{"type":"custom","customType":"xpi.run","data":{"phase":"end","id":"r1","at":1732112460000,"outcome":"completed"}}
```

`data` is `{ phase: "start" | "end", id, at, outcome? }`. `outcome` is on `end` only: `completed`, `aborted`, `error`, or `recovered` (a cut-off run that a later run closed).

A run is cut off, because the process ended during it, when the current branch's last `xpi.run` entry is a `start` and no `end` for that run exists anywhere in the session file. Moving with `/tree` to a point inside a finished run is not cut off. A session written before the markers existed has none and is never cut off.

When the next run starts (or `/continue` runs), the session repairs the branch and appends an `end` entry with outcome `recovered`:

- Each tool call of the run's last assistant message without a result gets a `toolResult` message with `isError: true`, `details: { interrupted: true }` and a fixed text saying the call may have run in full, in part, or not at all.
- A `custom_message` with `customType` `xpi.interrupted` and `display: true` tells the model the previous run stopped early. It is skipped if one already follows the open `start`.
- When the run's last message is a complete reply, nothing was lost and only the `end` entry is written.

`createBranchedSession` (`/fork`, `/clone`, creating a session from a path) appends an `end` entry with outcome `aborted` for each run started on the copied path and not ended on it, so a fork is never cut off. `forkFrom` copies the whole file, markers included, as they are.

### Waits

A wait the model asked for with `tools.wait` ([Waits](wait.md)) is a hidden custom entry `xpi.wait`, written when its run ends; how it ended is a hidden custom entry `xpi.wake`; the note the model reads is a `custom_message` `xpi.woke` (`display: true`).

```json
{"type":"custom","customType":"xpi.wait","data":{"id":"w1","at":1732112400000,"wakeAt":1732116000000,"reason":"wait for CI","check":{"command":"gh pr checks 155","everyMs":120000,"timeoutMs":120000}}}
{"type":"custom","customType":"xpi.wake","data":{"id":"w1","at":1732113000000,"why":"check","output":"..."}}
```

`xpi.wait`: `{ id, at, wakeAt, reason, check? }` (times in epoch ms; with a `check`, `wakeAt` is the deadline and checks run at `at + k × everyMs`). `xpi.wake`: `{ id, at, why, output? }`, `why` one of `due`, `check`, `deadline`, `user`, `continue`, `cancel`, `blocked`; `output` is the last 50 lines of the last check. A wait is pending when the branch's last `xpi.wait` has no `xpi.wake` with its id anywhere in the session. `createBranchedSession` appends a `cancel` wake for a pending wait on the copied path.

### Loops

A loop started with `/loop` ([Loops](loop.md)) is a series of hidden custom entries `xpi.loop`, each a full snapshot of one
loop; a loop's state is the **last** snapshot of its `id` in the whole file (not the branch, so `/tree` does not bring an
ended loop back). A snapshot is written when the loop starts, when a run is sent (count and next time, before the run), at
the run's end (usage, with the run's other end-of-run entries), when a slot is skipped and when the loop ends. The message
the model reads for each run is a `custom_message` `xpi.loop.tick` (`display: true`, `details: { loopId, n, kind, at }`);
a skill tick is a user message instead.

```json
{"type":"custom","customType":"xpi.loop","data":{"id":"L1","state":"active","kind":"fixed","prompt":"check the deploy","startedAt":1733227200000,"expiresAt":1733313600000,"maxIterations":100,"everyMs":300000,"periodMs":300000,"anchor":1733227200000,"nextAt":1733227500000,"owner":"0192...","iterations":1,"skipped":0,"quietStreak":0,"usage":{"runs":1,"input":812,"cacheRead":0,"cacheWrite":0,"output":64,"cost":0.004}}}
```

An until or while loop has `kind: "until"` or `"while"`, `condition: { cmd, timeoutMs }` and `lastCheck: { exit, output }` (the last check's exit code and last lines; `exit: null` with no `nextAt` means the check was stopped with Esc and the loop is paused: it waits for `/loop stop` or its expiry); with an interval it has `everyMs` and slots, without one its `nextAt` is set right after a check says "go on". A self-paced loop has no `everyMs`; its `nextAt` is set when a run ends (`lastDelayMs`, `paceReason` from `loop_next`, `quietStreak` counts consecutive `noop` runs). `state` is `active` or `ended` (`endedAt`, `endedWhy`: `stopped`, `model`, `esc`, `expired`, `max`, `command-gone`, `no-pace`,
`condition`, `error`, `forked`, `disabled`). `owner` is the id of the session that started the loop: a copy of the file in
another session ends the loop as `forked` when it opens.

### LabelEntry

User-defined bookmark/marker on an entry.

```json
{"type":"label","id":"j0k1l2m3","parentId":"i9j0k1l2","timestamp":"2024-12-03T14:30:00.000Z","targetId":"a1b2c3d4","label":"checkpoint-1"}
```

Set `label` to `undefined` to clear a label.

### SessionInfoEntry

Session metadata (e.g., user-defined display name). Set via `/name`, `--name` / `-n`, or `pi.setSessionName()` in extensions.

```json
{"type":"session_info","id":"k1l2m3n4","parentId":"j0k1l2m3","timestamp":"2024-12-03T14:35:00.000Z","name":"Refactor auth module"}
```

The session name is displayed in the session selector (`/resume`) instead of the first message when set.

## Tree Structure

Entries normally form one tree, but navigation APIs can create multiple roots:
- A root entry has `parentId: null`; the first entry is initially the root
- Each non-root entry points to its parent via `parentId`
- Branching creates new children from an earlier entry
- The "leaf" is the current position in the tree
- Calling `resetLeaf()` or `branchWithSummary(null, ...)` allows a later entry to become another root

```
[user msg] ─── [assistant] ─── [user msg] ─── [assistant] ─┬─ [user msg] ← current leaf
                                                            │
                                                            └─ [branch_summary] ─── [user msg] ← alternate branch
```

## Context Building

`buildContextEntries()` walks from the current leaf to the root, producing the active entry list while honoring compaction:

1. Collects all entries on the path
2. If one or more `CompactionEntry` values are on the path, uses the latest one:
   - Includes the compaction entry first
   - Includes non-system entries from `firstKeptEntryId` up to, but not including, the compaction entry
   - Includes entries after the compaction entry
3. Preserves non-message entries in the selected range so interactive mode can render them

`buildSessionProjection()` then applies the latest `context_edit` for each selected target. It returns the model-visible messages together with their source entries. Omitted targets produce no message; replacements retain the source entry's role and metadata while changing only content. The raw selected entries are not modified.

`buildSessionContext()` builds on that projection to produce the message list for the LLM:

1. Extracts current model and thinking level settings from the full path
2. Converts selected entries to messages:
   - `message` -> stored `AgentMessage`
   - `compaction` -> complete system checkpoint followed by `compactionSummary`
   - `branch_summary` -> `branchSummary`
   - `custom_message` -> `CustomMessage`
   - `context_edit` -> no context message of its own
   - `usage` and `custom` -> no context message

The compaction summary replaces entries before `firstKeptEntryId`. Pre-compaction system messages are folded into the complete checkpoint rather than replayed from the retained range. Retained non-system entries and all entries after the compaction remain available to the LLM.

## Parsing Example

```typescript
import { readFileSync } from "fs";

const lines = readFileSync("session.jsonl", "utf8").trim().split("\n");

for (const line of lines) {
  const entry = JSON.parse(line);

  switch (entry.type) {
    case "session":
      console.log(`Session v${entry.version ?? 1}: ${entry.id}`);
      break;
    case "message":
      console.log(`[${entry.id}] ${entry.message.role}: ${JSON.stringify(entry.message.content)}`);
      break;
    case "compaction":
      console.log(`[${entry.id}] Compaction: ${entry.tokensBefore} tokens summarized`);
      break;
    case "branch_summary":
      console.log(`[${entry.id}] Branch from ${entry.fromId}`);
      break;
    case "usage":
      console.log(`[${entry.id}] Usage (${entry.kind}): ${entry.usage.totalTokens} tokens`);
      break;
    case "custom":
      console.log(`[${entry.id}] Custom (${entry.customType}): ${JSON.stringify(entry.data)}`);
      break;
    case "custom_message":
      console.log(`[${entry.id}] Extension message (${entry.customType}): ${entry.content}`);
      break;
    case "label":
      console.log(`[${entry.id}] Label "${entry.label}" on ${entry.targetId}`);
      break;
    case "model_change":
      console.log(`[${entry.id}] Model: ${entry.provider}/${entry.modelId}`);
      break;
    case "thinking_level_change":
      console.log(`[${entry.id}] Thinking: ${entry.thinkingLevel}`);
      break;
  }
}
```
