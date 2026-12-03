# Settings Reference

This reference lists user-configurable settings, their types, defaults, and purposes. Project settings override agent-directory settings. Resource lists are combined. See [Configuration](configuration.md) for file locations and trust behavior.

Add `"$schema": "https://pi.dev/schemas/settings.schema.json"` to `settings.json` for editor validation and completion.

## Model and thinking

<a id="model-cycling"></a>

| Setting | Type | Default | Description |
|---|---|---|---|
| `defaultProvider` | string | Automatic | Startup AI provider. |
| `defaultModel` | string | Automatic | Startup model ID. |
| `defaultThinkingLevel` | `"off" \| "minimal" \| "low" \| "medium" \| "high" \| "xhigh" \| "max"` | `"medium"` | Startup thinking level. |
| `modelThinkingLevels` | object | None | Per-model startup thinking levels keyed by exact `provider/modelId`. |
| `thinkingBudgets` | object | Built-in budgets | Token budgets for `minimal`, `low`, `medium`, and `high` thinking levels. |
| `enabledModels` | `string[]` | All available models | Model patterns used for startup selection and model cycling. Uses the same format as `--models`. |
| `models` | `Record<string, string>` | None | Model aliases, alias to a model reference (`provider/id`, an id or a pattern, or `inherit`). Overrides the built-in aliases `opus`, `sonnet`, `haiku`, `fable`. Shared by extensions (`ctx.complete({ model: "cheap" })`, see [Extensions](extensions.md#ctxcompleteoptions)) and subagents; `subagent.models` wins for subagents. |
| `hideThinkingBlock` | boolean | `false` | Hide thinking blocks in the transcript. |
| `notices.cacheMisses` | boolean | `false` | Show a notice when a response re-bills a significant part of the prompt cache, such as after a model switch or an idle gap. |
| `notices.cacheWarming` | boolean | `false` | Show the cost of cache warming requests. |
| `notices.compactionCosts` | boolean | `false` | Show the cost of compactions and branch summaries. |
| `notices.reasoningDrops` | boolean | `false` | Show a notice when a provider drops reasoning items from a request, such as OpenAI reasoning items after a prefix mismatch or Anthropic thinking blocks during recovery. |
| `cacheWarming` | `"off" \| "streaming" \| "idle"` | `"streaming"` | Keep eligible provider prompt caches warm during active runs or, with `"idle"`, for up to 30 minutes between runs. Global setting only. |
Cache warming runs only when the model declares a cache lifetime and Pi estimates at least $0.05 in avoided cache-miss cost. Refresh usage counts toward session totals but does not enter model context. `/session` shows the next decision; extensions can override it with `cache_warming_decision`. A virtual model can also ask for the cached prefix of one of its roles to be held while another role has the work; `cacheWarming: "off"` disables that too, and it ends with the agent run in every mode (see [Virtual models](virtual-models.md#keep-a-prefix-cached)). See [Prompt Cache Lifetimes](models.md#describe-model-input-and-caching).

See [Choose a Model](models.md) for model selection and thinking controls.

## Interaction

| Setting | Type | Default | Description |
|---|---|---|---|
| `steeringMode` | `"all" \| "one-at-a-time"` | `"one-at-a-time"` | How queued steering messages are delivered. |
| `followUpMode` | `"all" \| "one-at-a-time"` | `"one-at-a-time"` | How queued follow-up messages are delivered. |
| `externalEditor` | string | `$VISUAL`, `$EDITOR`, then platform default | Command opened by the external-editor keybinding. |
| `doubleEscapeAction` | `"tree" \| "fork" \| "none"` | `"tree"` | Action for double Escape with an empty editor. |
| `treeFilterMode` | `"default" \| "no-tools" \| "user-only" \| "labeled-only" \| "all"` | `"default"` | Initial filter used by `/tree`. |
| `defaultProjectTrust` | `"ask" \| "always" \| "never"` | `"ask"` | Fallback project-trust behavior. **Can only be set in agent-directory settings.** |

## Tools

| Setting | Type | Default | Description |
|---|---|---|---|
| `defaultTools` | `string[]` | `read`, `bash`, `edit`, `write`, `codemode` | Tools enabled at startup. Plain names replace the defaults; `+name` adds a tool and `-name` removes one. An empty array disables all built-in tools but not extension or SDK tools. |
| `staleEditGuard` | boolean | `true` | Make `edit`, and `write` over an existing file, fail when the file was not read in this session or changed since it was last read or written. See [Edit and write safety](#edit-and-write-safety). |
| `codemode.coreTools` | `string[]` | `read`, `edit`, `write`, `bash` | Tools whose full declarations the `codemode` description carries, in this order. Exact names; one that is not registered (`powershell` on Linux) is skipped. A tool you use all the time (`web_fetch`) belongs here. Applies to new sessions. |
| `codemode.inlineBudget` | number | `3000` | Estimated tokens (characters / 4) the core declarations may spend in the `codemode` description. Core tools that do not fit, cheapest first, get a line instead. `0` declares none. |
| `codemode.indexBudget` | number | `1200` | Estimated tokens the one-line entries of the other namespaces may spend (the lead-in and the closing "N more" line are not counted). The lines that do not fit are left out, and the description says how many; `await listNamespaces()` lists them all. `0` shows only that count. |
| `codemode.describeBudget` | number | `4000` | Estimated tokens the signatures of one namespace may spend in a `describeNamespace()` result. Within it all signatures are returned at once; past it the result lists one line per tool (name, top-level parameter names with `?` on optional ones, first sentence) and points to `describeTool([...])` for object parameters and exact types. The namespace's instructions are always returned. Each namespace of one call is judged by itself. |

Available built-in tools are `read`, `bash`, `powershell`, `edit`, `write`, `grep`, `find`, and `ls`. `defaultTools` can also name `codemode` and `tool_search`, which built-in extensions register, and other extension tools registered inactive. `codemode` is in the defaults; `tool_search` is not.

A list of only `+name` and `-name` entries changes the inherited selection instead of replacing it. For example, this turns `codemode` off and keeps the other default tools:

```json
{
  "defaultTools": ["-codemode"]
}
```

This replaces `bash` with `powershell` and enables `grep`: `["-bash", "+powershell", "+grep"]`. Project settings apply on top of user settings: a project list with only `+name` and `-name` entries changes the user's selection, and a project list with a plain name replaces it. In one list, plain names form the selection, and `+name` and `-name` then apply in order.

`/reload` enables tools newly added to `defaultTools`. It does not disable tools removed from it or re-enable unchanged tools you turned off. `--tools` with plain names, `--no-tools`, and `--no-builtin-tools` override `defaultTools`, also on reload.

CLI tool options override this setting for one invocation. `--tools` with only `+name` and `-name` entries changes the resolved `defaultTools` selection instead, for example `pi --tools -codemode`. On `/reload`, these entries apply to the reloaded setting too, so a tool removed with `-name` stays removed. See [Command Line](cli.md#tools).

### Codemode templates

[Codemode templates](codemode-templates.md) have no settings of their own. Pi reads `<agent-dir>/codemode-templates/` (`~/.pi/agent/codemode-templates/` by default) and `.pi/codemode-templates/`; the project directory is read only when the project is [trusted](security.md#understand-project-trust). The `protect.readOnly` default lists `codemode-templates/`, so the model cannot write there ([Protect](#protect)).

### Edit and write safety

`edit` and `write` over an existing file compare the file on disk with what the session last saw. The session records the content of every text file `read` returns (a paged read with `offset`/`limit` counts as a read of the whole file; an image read records nothing) and of every file `edit` or `write` leaves behind. The call fails, and the file is not touched, when:

- the file was not read or written in this session: `File <path> has not been read in this session. Read it before editing.` (`write` says `before overwriting it`)
- the file changed since then, whoever changed it (bash, a codemode script, a subagent, an editor): `File <path> changed since you last read it. Read it again before editing.` (`write`: `before overwriting it`)

Trailing spaces, tabs and CR at line ends are ignored when comparing. Creating a new file with `write` needs no read, and edits in a row to the same file need no read in between. Calls from codemode scripts follow the same rules. Nothing is saved with the session: after resume, fork or `/new`, and in a subagent, the first edit of a file needs a read. Set `staleEditGuard` to `false` to turn the check off.

## Sessions and context

| Setting | Type | Default | Description |
|---|---|---|---|
| `sessionDir` | string | Agent session directory | Session storage directory. Relative paths resolve from the working directory. `XPI_CODING_AGENT_SESSION_DIR` and `--session-dir` override this setting. |
| `sessionShareDestination` | `"auto" \| "gist" \| "radius"` | `"auto"` | Destination used by `/share`. `auto` uses Radius when authenticated and otherwise creates a GitHub gist. `gist` always uses a gist. `radius` requires Radius authentication and never falls back to a gist. |

### Compaction

| Setting | Type | Default | Description |
|---|---|---|---|
| `compaction.enabled` | boolean | `true` | Enable automatic compaction. |
| `compaction.reserveTokens` | number | `16384` | Free context tokens below which automatic compaction starts. |
| `compaction.keepRecentTokens` | number | `20000` | Recent tokens retained without summarization. |
| `compaction.prune.enabled` | boolean | `true` | Before compacting, replace old tool output with a placeholder; skip the summary if that is enough. |
| `compaction.prune.protectTokens` | number | `40000` | Newest tool output (estimated tokens) kept whole. |
| `compaction.prune.minSavingsTokens` | number | `20000` | Nothing is pruned unless it saves at least this many tokens. |
| `compaction.modelOverrides` | object | None | Per-model token settings keyed by exact `provider/modelId`. |

<a id="per-model-compaction-overrides"></a>

Compaction token values must be non-negative safe integers. Each value resolves independently from the matching model override, then the ordinary compaction setting, then the built-in default. Project and user objects merge before model lookup.

See [Compaction Reference](compaction.md) for trigger, summarization, and validation behavior.

### Branch summaries

| Setting | Type | Default | Description |
|---|---|---|---|
| `branchSummary.reserveTokens` | number | `16384` | Tokens reserved when summarizing branch history. |
| `branchSummary.skipPrompt` | boolean | `false` | Skip the branch-summary prompt and default to no summary. |

## Terminal and display

| Setting | Type | Default | Description |
|---|---|---|---|
| `theme` | string | `"system"` | Built-in or custom theme name. `system` derives colors from the terminal theme. |
| `quietStartup` | boolean \| `"header"` | `false` | `true` hides the startup header and loaded-resource listing. `"header"` keeps the header (version and key hints) but hides the model scope line and loaded-resource listing. |
| `tuiMode` | `"regular" \| "fullscreen"` | `"fullscreen"` | Interactive terminal UI mode. |
| `fullscreenExitOutput` | `"transcript" \| "resume-hint"` | `"transcript"` | Output printed when fullscreen mode exits. |
| `fullscreenScrollbar` | `"auto" \| "always" \| "hidden"` | `"auto"` | Fullscreen transcript scrollbar behavior. |
| `fullscreenCopyOnSelect` | boolean | `true` | Copy selected text automatically in fullscreen mode. |
| `fullscreenWheelScrollLines` | `"auto"` \| number | `"auto"` | Lines per mouse-wheel event in fullscreen mode, from 1 to 100. `"auto"` moves one line per event in local macOS terminals, which already accelerate wheel and trackpad input; elsewhere, and over SSH, it speeds up fast wheel spins to at most 6 lines per event. Alt+wheel moves five times as far. |
| `editorPaddingX` | number | `0` | Horizontal editor padding from 0 to 3 cells. |
| `outputPad` | `0 \| 1` | `1` | Horizontal transcript padding for messages, tool output, `!` command output, and summary blocks. |
| `autocompleteMaxVisible` | number | `5` | Visible autocomplete entries, from 3 to 20. |
| `showHardwareCursor` | boolean | `false` | Use the terminal cursor instead of Pi's drawn cursor. Pi still positions it for input methods. |
| `terminal.showImages` | boolean | `true` | Display inline images when supported. |
| `terminal.imageWidthCells` | number | `60` | Preferred inline image width in terminal cells. |
| `terminal.clearOnShrink` | boolean | `false` | Clear empty rows when rendered content shrinks. When unset, `XPI_CLEAR_ON_SHRINK=1` enables it. |
| `terminal.showTerminalProgress` | boolean | `false` | Show OSC 9;4 progress in the terminal tab. |
| `terminal.hyperlinks` | `boolean \| "auto"` | `"auto"` | Override OSC 8 hyperlink detection. |
| `terminal.images` | `"kitty" \| "iterm2" \| "auto" \| false` | `"auto"` | Override inline-image protocol detection. |
| `terminal.trueColor` | `boolean \| "auto"` | `"auto"` | Override true-color detection. |
| `images.autoResize` | boolean | `true` | Resize images to at most 2000 by 2000 pixels before sending them to a model. |
| `images.blockImages` | boolean | `false` | Prevent images from being sent to models. |
| `markdown.codeBlockIndent` | string | `"  "` | Prefix used to indent rendered code blocks. |
| `markdown.mermaid` | `"off" \| "final" \| "streaming"` | `"streaming"` | Mermaid rendering mode. |

See [Themes](themes.md) and [Terminal Setup](terminal-setup.md) for format and platform details.

## Network and retries

| Setting | Type | Default | Description |
|---|---|---|---|
| `transport` | `"auto" \| "sse" \| "websocket" \| "websocket-cached"` | `"auto"` | Preferred transport for AI providers that support multiple transports. |
| `httpProxy` | string | None | Proxy URL applied as `HTTP_PROXY` and `HTTPS_PROXY` for Pi-managed HTTP clients. **Can only be set in agent-directory settings.** |
| `httpIdleTimeoutMs` | number \| `"disabled"` | `300000` | HTTP header and body idle timeout in milliseconds. Set to `0` or `"disabled"` to disable. |
| `websocketConnectTimeoutMs` | number \| `"disabled"` | `15000` | WebSocket connection timeout in milliseconds. Set to `0` or `"disabled"` to disable. |
| `retry.enabled` | boolean | `true` | Enable automatic agent-level retry for transient failures and rate limits. |
| `retry.maxRetries` | number | `3` | Maximum agent-level retry attempts. |
| `retry.baseDelayMs` | number | `2000` | Initial exponential-backoff delay in milliseconds. |
| `retry.maxAgentDelayMs` | number | `60000` | Maximum agent-level retry delay in milliseconds. Also the longest provider-requested wait (`retry-after`) Pi accepts: a longer wait stops the retry at once and the error names the wait. |
| `retry.provider.timeoutMs` | number | `httpIdleTimeoutMs` | Provider request timeout in milliseconds. |
| `retry.provider.maxRetries` | number | `0` | Provider-level retry attempts. |
| `retry.provider.maxRetryDelayMs` | number | `60000` | Maximum server-requested delay in milliseconds. Set to `0` to disable the limit. |

Agent-level retry reads the failure's `errorKind` (see [Message Types](message-types.md)): only `transient` and `rate_limit` are retried. Usage limits, authentication failures, context overflow (handled by compaction) and invalid requests are not. When the provider sent a `retry-after`, Pi waits that long instead of the exponential backoff. Compaction and branch-summary calls follow the same rules. Messages without an `errorKind` (older sessions) are judged by their error text as before.

Keep `retry.provider.maxRetries` at `0` unless provider-level retries are required. Provider retries can delay Pi from handling quota and usage-limit errors itself.

## Shell

| Setting | Type | Default | Description |
|---|---|---|---|
| `shellPath` | string | Platform default | Custom shell executable path. Supports a leading `~`. |
| `shellCommandPrefix` | string | None | Prefix prepended to every shell command. |
| `npmCommand` | `string[]` | `npm` | Command and arguments used for npm package lookup and installation. |
| `selfUpdateCommand` | `string[]` | None | Unused in xpi (self-update is disabled). Command and arguments `pi update` ran to update Pi itself, with `{packageName}`, `{version}`, and `{installSpec}` placeholders. `XPI_SELF_UPDATE_COMMAND` takes precedence. **Can only be set in agent-directory settings.** See [Custom update command](cli.md#custom-update-command). |

See [Shell aliases](shell-aliases.md) for shell setup and [Pi Packages](packages.md) for package-manager behavior.

## Resources

Resource paths in user settings resolve from the agent directory. Paths in project settings resolve from the project `.pi` directory. Absolute paths and `~` are supported.

| Setting | Type | Default | Description |
|---|---|---|---|
| `packages` | array | `[]` | npm, git, or local Pi package sources. See [Pi Packages](packages.md). |
| `extensions` | `string[]` | `[]` | Extension files or directories. |
| `skills` | `string[]` | `[]` | Skill files or directories. |
| `prompts` | `string[]` | `[]` | Prompt-template files or directories. |
| `themes` | `string[]` | `[]` | Theme files or directories. |
| `enableSkillCommands` | boolean | `true` | Register skills as `/skill:name` commands. |
| `claudeSkills` | object | `{ "user": false, "plugins": false, "exclude": [] }` | Read the skills of Claude Code from `CLAUDE_CONFIG_DIR` or `~/.claude`: `user` the personal skills, `plugins` those of enabled plugins, `exclude` names to leave out. See [Skills from Claude Code](skills.md#skills-from-claude-code). A project's settings can switch a source off and add to `exclude`, never switch one on. |

Resource arrays support glob exclusions with `!pattern`, exact inclusion with `+path`, and exact exclusion with `-path`. Pi loads resources listed in both user-level and project settings.

The built-in extensions are named `builtin:mcp`, `builtin:llama.cpp`, `builtin:codemode`, `builtin:tool-search`, `builtin:subagent`, `builtin:relay`, `builtin:graph`, `builtin:upstream`, `builtin:commit`, `builtin:checks`, `builtin:protect`, `builtin:memory`, `builtin:roost`, `builtin:wait`, `builtin:loop`, and `builtin:web` in `extensions`. They load by default; `-builtin:mcp` disables one. A `+builtin:<name>` or `-builtin:<name>` entry in project settings overrides the user setting. `pi config` lists them under Built-in. `--no-extensions` disables them too, and `-e builtin:<name>` loads one explicitly; `-e` cannot disable one (`-e -builtin:<name>` is an error).

## Subagents

The built-in `subagent` extension reads its settings from a `subagent` block (`models`, `defaultModel`, `toolMap`,
`maxConcurrent`, `maxAgentsPerScript`, `childCodemode`, `backgroundScripts`, `fork`, `staggerStart`,
`shutdownGraceMs`, `panelLingerMs`, `stallMs`, `piCommand`). They are listed with their defaults in
[Subagents: Config](subagent.md#config). The settings schema describes the block, so editors complete and check it;
the extension itself validates it at session start and names the wrong key. `subagent.toolMap` also decides how a skill's `allowed-tools` names map to pi tools ([Skills](skills.md#allowed-tools)).

## Agent teams

Experimental. `agentTeams` is `true`, `false` or a block; `true` is short for `{ "enabled": true }`.

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `agentTeams.enabled` | boolean | `false` | Turn on agent teams: an `Agent` call with `name` starts a teammate. `XPI_EXPERIMENTAL_AGENT_TEAMS=1` also turns it on. |
| `agentTeams.maxTeammates` | integer | `8` | Teammates that are not stopped (running, queued or idle) at once. |
| `agentTeams.taskRetentionDays` | number | `30` | Task directories whose newest file is older than this many days (at least 1) are removed when a team is created. |

Read at session start and on `/reload`; only in the interactive TUI, in a saved session. See
[Subagents: Agent teams](subagent.md#agent-teams).

## Relay

The built-in `relay` extension reads a `relay` block (`lead`, `worker`, `leadThinking`, `workerThinking`, `maxRounds`,
`acceptanceTimeoutMs`, `diffChars`, `objective`, `workerRecord`, `minuteCost`, `workerContext`, `leadContext`, `warmLead`, `quoteLead`, `steps`), listed with defaults in [Relay: Settings](relay.md#settings). `workerContext` and `leadContext` limit the context of each role (see [Relay: The worker's context limit](relay.md#the-workers-context-limit)); `limit` is `"tier"`, `"off"`, a number of prompt tokens, or a percentage of the model's context window such as `"30%"` (default `"tier"` for the worker, `"30%"` for the lead); a limit below `compaction.keepRecentTokens` plus 20,000 tokens is an error. `warmLead` (default `true`; must be a boolean) keeps the lead's cached prefix warm during a worker phase (see [Relay: The lead's cached prefix](relay.md#the-leads-cached-prefix)). `quoteLead` (default `true`; must be a boolean) gives the worker the conversation up to the handover as a quote in one user message (see [Relay: The lead's work as a quote](relay.md#the-leads-work-as-a-quote)). `steps` (default `false`; must be a boolean) lets the lead give a handover a list of steps that the worker ticks off and that is shown above the editor (see [Relay: The step list](relay.md#the-step-list)). The settings schema
describes the block.

## Commit

The built-in `commit` extension (`/commit`) reads a `commit` block:

| Setting | Type | Default | Description |
|---|---|---|---|
| `commit.model` | string | `"haiku"` | Model that drafts the commit message: an alias from the `models` setting, `"provider/model"`, or `"inherit"` for the session model. |

## Memory

The built-in `memory` extension keeps the owner's long-term preferences and decisions ([Memory](memory.md)). It is on by
default. Its settings are read from the **user** settings only (and `--agent-dir` / `XPI_CODING_AGENT_DIR` move the store with
the agent directory): a repository's `memory` block could otherwise lower the gate or switch memory off, so it is ignored, and
`/memory` says so once. `-builtin:memory` in the user `extensions` list and `--no-memory` (one run) turn the extension off like `memory.enabled: false`; `-builtin:memory` in a repository's settings is ignored and the session says so. The model can save memories only while [protect](protect.md) is loaded and on.

| Setting | Type | Default | Description |
|---|---|---|---|
| `memory.enabled` | boolean | `true` | The extension is on. |
| `memory.maxIndexTokens` | number | `4000` | Estimated tokens the frozen index of both layers may take. A save over it fails and names the five least-used memories (fewest reads, from `usage.json`). |
| `memory.maxLineChars` | number | `200` | Characters of one index line. |
| `memory.maxBodyBytes` | number | `4096` | Bytes of one memory body. |
| `memory.dedup.enabled` | boolean | `true` | Check a new memory against the saved ones with a small model (one side call per save; always one for a memory you told, to judge your quote). `false` uses word overlap only, which warns and never refuses (except that in a session that read outside content a `told` save is then refused, because its quote cannot be judged). |
| `memory.dedup.model` | string | `"haiku"` | Model of that call: an alias (`haiku` is `anthropic/claude-haiku-5-5`, overridable in `models`), `provider/id` or a pattern. If it cannot be resolved or has no credentials, word overlap runs instead. |
| `memory.dedup.timeoutMs` | number | `8000` | Milliseconds the call may take before word overlap runs instead (a `told` save in a session that read outside content is refused instead). |
| `memory.dedup.overlap` | number | `0.6` | Word-overlap score (0 to 1) at which the fallback warns that a save looks like a repeat. |
| `memory.review.project` | string | `"6m"` | Review period of a project memory: `"<n>d"`, `"<n>w"`, `"<n>m"`, `"<n>y"` or `"never"`. Past it the index line is marked `(review due)`. |
| `memory.review.reference` | string | `"6m"` | The same for a reference memory. |
| `memory.review.state` | string | `"1m"` | The same for a project or reference memory whose text has state words ("in progress", "PR open", 进行中, ...); an anchor that still exists never renews it. |
| `memory.review.observed` | string | `"3m"` | Period of every `observed` memory (the shorter of this and its type's wins). An observed memory nobody confirms is archived 30 days after it; `"never"` turns the archive off. |
| `memory.review.user`, `memory.review.feedback` | string | `"never"` | Periods of a user or feedback memory (an observed one still has the observed period). |
| `memory.review.unusedSessions` | number | `20` | Sessions without a read after which `/memory review` lists a memory as "never read". |
| `memory.tidy.model` | string | `"haiku"` | Model of `/memory tidy` (alias, `provider/id` or pattern); it is sent the text of your memories. |
| `memory.instructionOverlap` | number | `0.85` | Share (0 to 1) of a sentence's 4-grams that a loaded instruction file must already hold for a save to be refused as "already said"; the sentence must be found within three adjacent lines, and sentences under 20 letters and digits are not counted. |

## Checks

The built-in `checks` extension runs your check commands after a turn that changed something and tells the model the new
errors ([Checks after edits](checks.md)). It is off until `checks.commands` is set. A project's `checks.commands` is read
only when the project is trusted, so an untrusted repository's commands never run.

| Setting | Type | Default | Description |
|---|---|---|---|
| `checks.commands` | string[] | none | Shell commands run in the working directory, in order. None: the feature does nothing. |
| `checks.timeoutMs` | number | `60000` | Per command; a longer one is killed and skipped for that check. |
| `checks.maxErrors` | number | `20` | Most errors listed in one message to the model. |

## Protect

The built-in `protect` extension blocks the file tools, and `bash` commands it can read, from reading secrets and from
writing protected paths ([Protected paths](protect.md)). It is on by default. Both lists hold gitignore patterns; the extension reads its
defaults first, then the user's entries, then the project's, and the last match wins (`!pattern` undoes one). The lists
of user and project settings are concatenated, not replaced. A project's entries are read only when the project is
trusted.

| Setting | Type | Default | Description |
|---|---|---|---|
| `protect.secret` | string[] | `.env`, `.env.*`, `!.env.example`, `!.env.sample`, `*.pem`, `*.key`, `id_rsa*`, `id_ed25519*`, `!*.pub` | Patterns of paths that can be neither read nor written. Your entries come after the defaults. |
| `protect.readOnly` | string[] | `.git/`, `node_modules/`, `codemode-templates/` | Patterns of paths that can be read but not written. |
| `protect.bash` | boolean | `true` | Read `bash` commands before they run (redirections, `tee`, `cp`, `mv`, `rm`, `sed -i`, and reads of secret paths by `cat`, `grep` and the like) and block those that touch a protected path. `false` leaves the file tools protected and the commands unread. |
| `protect.bashExempt` | string[] | `node_modules/` | Patterns of `readOnly` paths a `bash` command may write. Never lifts `secret`; no effect on the file tools or on reads. Your entries come after the default. |

## Web search and fetch

The `web` block configures the built-in web tools (`web_search`, `web_fetch`, `web_read`, `web_check`; see [Web search and fetch](web.md)).
Keys and header values are literals, `$NAME` or `${NAME}` (an environment variable) or `!command` (its output), as in
`models.json`. The environment variables of pi-web-access are not read: write `"$BRAVE_API_KEY"`. Only your user
settings set keys, base URLs, `customProviders` and `allow`; a trusted project's settings may set only `web.search.order`
and `web.fetch.jinaReader` (and only to `false`), and anything else there is ignored with one notice. Not registered
under `--offline`; `"extensions": ["-builtin:web"]` turns it off.

| Setting | Type | Default | Description |
|---|---|---|---|
| `web.exa.apiKey`, `web.exa.baseUrl` | string | none | Optional key for Exa; its keyless hosted endpoint is used without one. |
| `web.brave.apiKey`, `web.tavily.apiKey`, `web.jina.apiKey` | string | none | API key of the provider (Jina here is Jina Search). The provider is used when it has a key. |
| `web.<provider>.baseUrl` | string | the provider's | Replaces the API root (a gateway, a mirror); reached even on a private address. |
| `web.searxng.baseUrl`, `web.searxng.headers` | string, object | none | A self-hosted SearXNG; the provider is used when it has a base URL. Reached even on a private address. |
| `web.customProviders` | object | none | Search providers you define, by name (lowercase letters, digits, `-`; not a built-in name): `url`, `method`, `apiKey` with `apiKeyHeader` (and `apiKeyPrefix`) or `apiKeyQuery`, `headers`, `query`, `body`, `results`, `fields`. |
| `web.search.order` | string[] | SearXNG, OpenAI, Brave, Tavily, Jina, Kimi, custom, then Exa, then DuckDuckGo | Provider ids tried first, in this order. A project's settings may set it. |
| `web.fetch.jinaReader` | boolean | `true` | Send a page to Jina Reader when the local fetch fails or extracts nothing (never for a refused URL, a 404 or 410). A project's settings may only set `false`. |
| `web.allow` | string[] | none | Hosts (`example.com`, `*.example.com`) or CIDR ranges that `web_fetch` may reach although they are private. |

OpenAI and Kimi search take their credentials from xpi's model registry (your login), not from this block.

## Background sessions

The `roost` block configures background sessions (`xpi --bg`, the hub, `/bg`, `xpi roost`, schedules; see
[Background Sessions](roost.md)). The daemon of an agent directory reads `reapIdleMinutes` and `cleanupDays` from
`<agent dir>/settings.json` itself, each time it uses them, so they come from your settings only (it reads the three `notify*` keys again when the file changes). `xpi --bg`, `/bg` and
the hub read the block of the directory they run in: a trusted project's `.pi/settings.json` adds to yours key by key, but never the environment keys (marked
"user only"): a cloned repository must not choose which of your environment reaches its sessions. A `roost.json` file
is not read. Keys of the wrong type are ignored.

| Setting | Type | Default | Description |
|---|---|---|---|
| `roost.reapIdleMinutes` | number | `60` | A session that is idle, not attached and not pinned for this long is stopped; it can be started again. |
| `roost.cleanupDays` | number | `30` | Records of sessions that ended this many days ago are removed (`0` keeps them; at most `3650`). |
| `roost.inheritEnv` | boolean | `true` | User only. A session starts with the environment of the shell that started it, less `envDenyList`; `false` carries only `envAllowList`. |
| `roost.envAllowList` | `string[]` | `[]` | User only. Variables carried even when `inheritEnv` is off or `envDenyList` names them. |
| `roost.envDenyList` | `string[]` | `[]` | User only. Variables never carried; `"PREFIX*"` names a prefix. |
| `roost.workspaceEnv` | `"shell" \| "direnv" \| "off"` | `"shell"` | User only. The session directory's own environment on top: what its shell's cd hooks set (direnv, mise, fnm, ...), direnv only, or nothing. |
| `roost.dispatchModel` | string | Session default | Model of a new background session (`xpi --bg`, the hub, a schedule made without `--model` or edited with `--model default`), `"provider/model"`; `--model` or `--provider` on the `xpi --bg` command line, or the hub's `/model`, wins. |
| `roost.dispatchThinking` | string | Session default | Thinking level of a new background session; `--thinking` on the command line, or the hub's `/thinking`, wins. |
| `roost.presets` | object | None | Saved choices for new sessions by name: `{ "fast": { "model": "provider/model", "thinking": "low", "dir": "sub/dir" } }`. `dir` is relative to the hub's directory and never above it. The user's and a project's presets merge by name, a project's winning. The hub's `/preset save` and `/preset rm` change your own. |
| `roost.leftArrowOpensAgents` | boolean | `true` | The left arrow on an empty editor hands the conversation over (`/bg`) and opens the hub. |
| `roost.groupBy` | `"state" \| "directory"` | `"state"` | How the hub groups sessions; Ctrl+S in the hub saves it to your settings. |
| `roost.fullscreen` | boolean | `true` | `/agents` covers the whole terminal; `false` shows the hub in place of the editor. `xpi roost hub` always covers it. |
| `roost.rowDetails` | boolean | `true` | Each row of the hub shows its model and context use. |
| `roost.notify` | `"auto" \| "osc9" \| "osc777" \| "bell" \| "off"` | `"auto"` | How the hub makes the terminal notify. |
| `roost.notifyCommand` | string | none | User only. A command the daemon runs (`/bin/sh -c`) when a session needs you, finishes, fails or holds a message for you, with the hub closed. The event comes in `ROOST_NOTIFY_*` environment variables, never in the command text. See [Notify me](roost.md#notify-me). |
| `roost.notifyOn` | `("needs_input" \| "done" \| "failed" \| "held")[]` | all four | User only. Which events `notifyCommand` runs for. |
| `roost.notifySettleSeconds` | number | `10` | User only. Seconds a question must still wait before `notifyCommand` runs (0 to 300); finished and failed wait 2. |

The environment and dispatch keys apply to each session `xpi --bg`, `/bg`, `/bg-fork` and the hub start. What the hub
changes (a preset, the grouping) is written to your own `settings.json`, never to a project's.

## Messages between sessions

The `xsession` block configures the built-in `xsession` extension: `ListAgents`, `SendMessage` to other sessions and
`/inbox` (see [Messages between sessions](roost.md#messages-between-sessions)). `-builtin:xsession` and `--no-xsession`
(one run) also turn it off.

| Setting | Type | Default | Description |
|---|---|---|---|
| `xsession.enabled` | boolean | `true` | Off: no tools, no registration, no escape handlers. A project's `false` applies; a project's `true` over your `false` does not. |
| `xsession.inbound` | `"accept" \| "hold" \| "refuse"` | `"accept"` | What happens to a message another session sends this one: delivered, kept for you (`/inbox`), or turned away. A project's value can only tighten it (the stricter wins); any other value is `"hold"` with a warning. |
| `xsession.printInbox` | boolean | `false` | User only. `xpi -p` (and `--mode json`) registers an inbox for the run; otherwise it can send and list but replies cannot reach it. |
| `xsession.holdHours` | number | `24` | User only. Hours a held message waits for you (1 to 168). The daemon reads it from your `settings.json`. |
| `xsession.mailboxDays` | number | `7` | User only. Days a message waits in the mailbox of an ended background session (1 to 30). The daemon reads it. |

A change of `enabled` or `inbound` applies at the next `/reload` or start, not mid-session.

### loop

The `loop` block configures the built-in `loop` extension: `/loop` (see [Loops](loop.md)). `-builtin:loop` also turns it
off. A project's settings can only tighten these values: a higher `minIntervalSeconds`, lower `maxActive`, `expiryHours`
and `maxIterations`, and a project's `enabled: true` does not override your `false`. A value outside its range is clamped
with a warning. `/loop` flags (`--max`, `--for`) override the defaults, never the ceilings.

| Setting | Type | Default | Description |
|---|---|---|---|
| `loop.enabled` | boolean | `true` | Off: `/loop <prompt>` says it is turned off and nothing is armed; `/loop list` and `/loop stop` still work. |
| `loop.minIntervalSeconds` | number | `60` | Shortest fixed interval, 10 to 86400. A shorter interval is rejected; it is also the lower bound of `loop_next`'s delay. |
| `loop.maxActive` | number | `1` | Loops running at one time in a session, 1 to 5. |
| `loop.expiryHours` | number | `24` | A loop's default lifetime, 1 to 720. `--for` may ask for more, up to 720. |
| `loop.maxIterations` | number | `100` | A loop's default run limit, 1 to 1000. `--max` may ask for more, up to 1000. |

A change applies at the next `/reload` or start.

## Updates and warnings

| Setting | Type | Default | Description |
|---|---|---|---|
| `collapseChangelog` | boolean | `false` | Show a condensed changelog after an update. Also condenses extension package changelogs to one line per package. |
| `enableAnalytics` | boolean | `false` | Opt in to analytics data sharing. Currently used only by the experimental first-run setup. |
| `warnings.anthropicExtraUsage` | boolean | `true` | Warn when Anthropic subscription authentication may use paid extra usage. |
