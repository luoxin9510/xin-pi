# 02 pi 系现状：xin-pi、上游 pi、oh-my-pi、生态里的 memory

调研日期 2026-11-29。只读，只用一手资料。读 xin-pi 用 `origin/main`（主 checkout 落后约 133 个提交，未动工作区）；下文 `origin/main:` 前缀省略，路径都相对仓库根，`CA` = `packages/xpi-coding-agent`。

钉版本：
- xin-pi：`origin/main`（本次读取时的头，未记 sha）
- 上游 pi：`upstream/main` = `b9aae3596`（2026-11-29，本地 remote 引用）
- oh-my-pi：`/Users/nuckcole/Developer/oh-my-pi` @ `f0200abf`（2026-11-10）
- 笔记库 `/Users/nuckcole/Developer/omp-study` 只当线索，下面 C 节的事实都已回源码或 docs 核过

---

## A. xin-pi 现状（origin/main）

### A1. 现在有什么东西在起"跨会话记忆"的作用

**xin-pi 的主会话没有 memory 功能，但 subagent 已有一套 Claude Code 式的 agent memory（见 A4）。** 下表是主会话里已有的跨会话载体。

| 载体 | 机制 | 实现位置 |
|---|---|---|
| Context files（AGENTS.md / CLAUDE.md） | 每个目录按 `AGENTS.override.md` > `AGENTS.md` > `AGENTS.MD` > `CLAUDE.md` > `CLAUDE.MD` 取第一个存在的。顺序是：全局 `agentDir`（`~/.pi/agent`）一份，再从 cwd 往上走到根，祖先在前、cwd 最后。linked worktree 的同名文件会遮蔽主仓库那份，避免重复加载。`--no-context-files` / `-nc` 关掉 | `CA/src/core/resource-loader.ts:217-236`（候选名）、`:247-263`（worktree 遮蔽）、`:265-307`（`loadProjectContextFiles`）、`:724-731`（调用处，`noContextFiles` 判断）；`CA/src/cli/args.ts:415` |
| 进 system prompt | 每个文件渲染成 `<project_instructions path="...">` 放进 `project_context` 段。路径显示相对 cwd（项目内）、`~/...`（家目录内）或绝对 | `CA/src/core/system-prompt.ts:126-138`（`renderProjectContext`）、`:237`（挂进 sections）、`:112-124`（`displayContextPath`） |
| System prompt 拼装 | 有序、分段、可单独替换。顺序：`preamble` → `tools` → `rules` → `docs` → `schemes` → `addendum`（`appendSystemPrompt`）→ `project_context` → `skills` → 自定义 `sections` → `cwd` →（可选）`instructions` 尾。每段包成 `<name>…</name>`。带 `tail` 时分成"共享头"和"尾"两个缓存区，各有 cache breakpoint | `CA/src/core/system-prompt.ts:12-54`（选项）、`:187-271`（`buildSystemPromptSections`）、`:278-282`（`buildSystemPromptCacheBreakpoints`） |
| Skills | 以 `<skills>` 段列在 prompt 里，模型按需 `read` SKILL.md。有 project 内 skill 时位置挪到 `cwd` 之后以保缓存 | `CA/src/core/skills.ts`；`system-prompt.ts:238-264` |
| Settings | `~/.pi/agent/settings.json` + 项目 `.pi/settings.json`；每个内置扩展有自己的块（如 `checks`、`subagent`）。项目设置受 project trust 控制 | `CA/src/core/settings-schema.ts`（`checks` 定义在 `:522-533`，挂到顶层在 `:1033`）、`settings-defaults.ts:35`、`CA/docs/settings.md` |
| 会话文件 | JSONL，路径 `~/.pi/agent/sessions/--<path>--/<timestamp>_<session-id>.jsonl`；是树（每条 entry 有 id/parent），支持 fork、`/tree` 分支切换、`/resume` | `CA/docs/session-format.md:8-16`（路径）、`CA/src/core/session-manager.ts`（`appendCustomEntry:1350`、`appendCustomMessageEntry:1399`、`branchWithSummary:1665`、`createBranchedSession:1697`、`static forkFrom:1908`） |
| 会话 entry 类型 | `message`、`model_change`、`thinking_level_change`、`usage`、`compaction`、`context_edit`、`branch_summary`、`custom`（不进 LLM 上下文）、`custom_message`（进上下文）、run marker、wait、`label`、`session_info` | `CA/docs/session-format.md:62-246`；`session-manager.ts:136`（`custom`）、`:167`（`custom_message`） |
| Compaction | 触发：`contextTokens > contextWindow - reserveTokens`（默认 16384），`/compact`，或溢出恢复。先 prune 旧工具输出（`context_edit` 条目，原文仍留在文件里），再切点（`keepRecentTokens` 默认 20k）、调 LLM 生成结构化摘要、追加 `CompactionEntry{summary, firstKeptEntryId}`。重复压缩用 `<previous-summary>` 做增量更新 | `CA/docs/compaction.md`；`CA/src/core/compaction/compaction.ts:509`（`SUMMARIZATION_PROMPT`）、`:542`/`:579`（`UPDATE_*`）、`:933`（turn prefix 摘要）；`compaction/pruning.ts` |
| Branch summary | `/tree` 切分支时可生成分支摘要（`BranchSummaryEntry`），文件操作累计追踪 | `CA/src/core/compaction/branch-summarization.ts:272`（`BRANCH_SUMMARY_PROMPT`）；`session_before_tree` 事件可接管 |
| 自己的"配置目录" | `getAgentDir()`，`XPI_CODING_AGENT_DIR` 或 `--agent-dir` 可改 | `CA/src/config.ts:649-690` |

### A2. 扩展 API 里可用于 memory 的钩子

类型都在 `CA/src/core/extensions/types.ts`（行号为 `on(...)` 重载处，`:1820-1893`；事件定义处另列）。`pi` = `ExtensionAPI`，`ctx` = `ExtensionContext`。

**系统提示注入**
- `before_agent_start`（`:1862`；事件 `:1044-1080`；结果 `:1693`）：事件含 `systemPrompt`（只读渲染结果）和 `systemPromptOptions`（可变，含 `sections`、`appendSystemPrompt`、`promptGuidelines`、`selectedTools`、`contextFiles`、`tail`）。`messageType` 为 `"user" | "custom" | "continue"`。返回 `{ systemPrompt?, message? }`：`systemPrompt` 整体替换，`message`（`customType/content/display/details`）作为一条自定义消息随这一轮注入。
- **推荐用法**：改 `systemPromptOptions.sections`（新增 `memory` 段）。`CA/docs/extensions.md:664` 写明：Pi 把改动后的 sections 和模型已有的 prompt 做 diff，**只追加一条 system 消息补丁改变的段**；支持中途 system 消息的模型原地打补丁、保留缓存前缀，其余模型每次改动 miss 一次。整体返回 `systemPrompt` 或设 `forceSystemPrompt` 则是缓存 miss。
- `ctx.getSystemPromptOptions()`（`docs/extensions.md:1527`）随时读当前选项。
- 段名规则：`/^[a-z][a-z0-9_-]*$/`，不能叫 `preamble`，带 `tail` 时不能叫 `instructions`（`system-prompt.ts:76`、`:206-211`）。
- 工具自己的 `promptGuidelines`（`types.ts:661`）会进 `rules` 段。

**上下文变换**
- `context`（`:1847`；事件 `:974-977`）：每次 LLM 调用前可改 `messages`（不含 system）。
- `context_with_system`（`:1848`；`:984-987`）：全量含 system，结果原样发出，扩展自己负责 prompt 和工具声明。
- `before_provider_request`（`:1855`）：能改 payload。`request_start`（`:1849`）：每次请求前触发，可 `appendEntry`。

**会话生命周期**
- `session_start`（`:1824`；`:842-848`）：`reason: "startup" | "reload" | "new" | "resume" | "fork"`，`previousSessionFile`。
- `session_shutdown`（`:1840`；`:913-918`）：`reason: "quit" | "reload" | "new" | "resume" | "fork"`。适合落盘、等后台提炼任务。
- `session_before_switch`（`:1826`，可取消）、`session_before_fork`（`:1830`，可取消、`skipConversationRestore`）、`session_info_changed`（`:1825`）。
- `agent_start` / `agent_end`（`:1865-1866`；`agent_end` 带 `messages`）、`agent_before_settle` / `agent_settled`（`:1867-1871`）、`turn_start` / `turn_end`（`:1874-1875`；`turn_end` 可返回结果，checks 扩展用它注入下一轮消息）、`message_end`（`:1879`，可替换消息）、`input`（`:1893`，可拦截/改写用户输入）。
- `tool_call` / `tool_result`（`:1890-1891`）：`tool_call` 事件带 `effect: "read" | "write" | "exec"`（checks 用它判断是否改了东西，`CA/src/extensions/checks/index.ts:71`）。

**压缩相关**
- `session_before_compact`（`:1834`；`:872-884`）：带 `preparation`、`branchEntries`、`customInstructions`、`reason: "manual"|"threshold"|"overflow"`、`willRetry`、`signal`；返回 `{ cancel?, compaction? }`，即**扩展可以自己提供摘要**（`SessionBeforeCompactResult`，`:1708-1711`）。
- `session_compact`（`:1838`；`:887-895`）：成功后触发，带 `compactionEntry`、`fromExtension`。`session_compact_failed`（`:1839`）。
- `session_before_tree`（`:1842`；`:921-940`）：可返回自定义 `summary`、`customInstructions`、`replaceInstructions`、`label`。`session_tree`（`:1846`）。
- 注意：自动压缩先 prune；若 prune 后已低于阈值，**不会触发 `session_before_compact`**（`CA/docs/compaction.md` "Pruning Old Tool Output First"）。所以"压缩前抢救记忆"不能只挂这个事件。

**持久化与消息**
- `pi.appendEntry(customType, data)`（`:1984`）：追加 `custom` 条目，**不进 LLM 上下文**，随会话树走（分支/fork 可见）。`pi.sendMessage(...)`（`:1968`，`deliverAs: "steer"|"followUp"|"nextTurn"`，`triggerTurn`）追加 `custom_message`，进上下文。`pi.sendUserMessage`（`:1978`）。
- `ctx.sessionManager`（`:367`，只读）读树和 entry。写会话文件提前落盘的 API 在 `:1986-1990`（graph 扩展用）。
- `registerEntryRenderer`（`:1958`）、`registerMessageRenderer`（`:1949`）：给自定义条目画 TUI。

**侧模型调用**
- `ctx.complete(options)`（`:403`；类型 `CA/src/core/side-call.ts:26-58`）：`{ model: "inherit" | 别名 | provider/id, prompt|messages, systemPrompt?, schema?, maxTokens?, signal?, purpose }`，返回 `{ text, value?, usage, model }`。带 schema 时会校验 JSON；按错误种类重试；**成本记入会话 usage `ext:<purpose>`**。xpi-memory 的"后台用模型从会话里提炼"直接用它，不必自己管鉴权和计费。

**工具、命令、状态栏、设置**
- `pi.registerTool`（`:1900`；`ToolDefinition` `:649`，含 `promptGuidelines`、`executionMode`）。
- `pi.registerCommand`（`:1909`）、`registerShortcut`（`:1912`）、`registerFlag`（`:1921`，有 `validate`）。
- UI：`ctx.ui.setStatus(key, text)`（`:192`）、`setWidget`（`:214`）、`notify/select/confirm/input`（`:803`）。
- `pi.getSettings()`（`:2017`）：checks 每次使用时现读、不缓存（`checks/index.ts:23-32`）。
- `pi.registerScheme(name, handler)`（`:2166`）：让 read/write/edit/ls/grep/find 解析 `name://...` 路径，并在 prompt 的 `schemes` 段里列一行（`system-prompt.ts:140-145`）。可做 `memory://`（omp 就这么做，见 C 节）。设计文档：`.scratch/xin-pi-ext-api/04-path-schemes.md`。
- 内置扩展里，`resources_discover`（`:1820`）可补充资源路径。

### A3. 内置扩展怎么组织（`builtin:memory` 照着做）

- **注册表**：`CA/src/extensions/index.ts:18-57`，`builtInExtensions: InlineExtension[]`，每项 `{ name, factory, builtin: true, replaceable? }`。**handler 按数组顺序执行**，所以顺序有语义：`shadow-git` 必须第一（它的 `session_start` 设 `GIT_DIR`，后面的扩展要看见）；`wait` 在 `graph` 前。注释里要写清"Replaceable / Not replaceable、怎么关"。
- **目录结构**：每个扩展一个目录 `CA/src/extensions/<name>/index.ts`，默认导出 `(pi: ExtensionAPI) => void`。需要测试替身的把工厂写成 `createXExtension(deps)`（checks 的 `createChecksExtension(runner)`，`checks/index.ts:34`）。CLI 子命令用 `cli.ts` + `cli.lazy.ts`（lazy 加载，roost/mcp/shadow-git 都这样）。子模块纯函数化（`checks/parse.ts`、`render.ts`、`runner.ts`）。
- **开关**：`settings.extensions` 里写 `-builtin:<name>`（项目设置里的 `+/-builtin:` 覆盖用户设置）；`--no-extensions` 全关；`-e builtin:<name>` 显式加载，`-e` 不能关（`CA/docs/settings.md:182`；加载过滤在 `resource-loader.ts:641`，`disabledBuiltinExtensions` 在 `:330/:373/:444`）。`settings.md:182` 的内置清单要把 `builtin:memory` 加进去。
- **settings 命名空间**：顶层一个块，名字就是扩展名（`checks`、`subagent`、`web`、`protect`、`roost`…）。需要改三处：`settings-schema.ts`（TypeBox schema，`additionalProperties: true` + description，如 `:533`；挂顶层 `:1033`）、`settings-defaults.ts`（`SETTINGS_DEFAULTS.<name>`，如 `:35`）、`docs/settings.md`（章节 + 表格，如 checks 在 `:221-228`）。项目级设置是否生效取决于 project trust，**memory 写进项目目录的设置要考虑未受信项目**。
- **环境变量惯例**：统一 `XPI_` 前缀。现有：`XPI_CODING_AGENT_DIR`、`XPI_OFFLINE`、`XPI_SUBAGENT_DEPTH`、`XPI_SUBAGENT_MEMORY_DIR`、`XPI_SG_SANDBOX`、`XPI_SESSION_FILE`、`XPI_SESSION_ID`、`XPI_TEAM*`、`XPI_GRAPH_LIMITS`、`XPI_CODEMODE_MAX_WORKERS`、`XPI_EXPERIMENTAL*`（用 `git grep -o 'XPI_[A-Z_]+'` 统计，`CA/docs/environment-variables.md` 是文档）。子进程继承与否由 subagent runner 明确构造（`subagent/resolve.ts:154-158` `withMemoryDir`）。
- **文档惯例**：每个扩展有 `CA/docs/<name>.md`（checks、protect、relay、roost、shadow-git、graph、wait、web、mcp…），另有 porting 文档（`CA/docs/porting.md`、`subagent-porting.md`、`web-porting.md`）——项目硬规则要求新功能同 PR 更新 porting guide。`docs/xin-pi.md` 是总设计文档。
- **设计流程惯例**：`.scratch/<name>/`（`01-*.md` 规格、`decisions.md`、`issues/`）。本调研所在的 `.scratch/xpi-memory/` 就是这个位置。
- **测试**：vitest；子代理相关有 `test:subagent` 离线 `node:test`（`docs/xin-pi.md:613`）。

### A4. subagent / relay / roost 与 memory 的交集

**subagent 已经实现了 Claude Code 式 agent memory**（这是调研里最重要的现状）：
- agent 定义 frontmatter 有 `memory: user | project | local`（`CA/src/extensions/subagent/definition.ts:46`，解析 `:287-289`；名字必须能当目录名，`:149`、`:227-230`）。文档 `CA/docs/subagent.md:689-711`、移植说明 `CA/docs/subagent-porting.md:154-164`。
- **目录沿用 Claude Code 的路径，不是 `~/.pi`**：`user` = `~/.claude/agent-memory/<name>/`，`project` = `<主 checkout>/.claude/agent-memory/<name>/`，`local` = `<主 checkout>/.claude/agent-memory-local/<name>/`（首次写入仓库 `info/exclude`）（`subagent/resolve.ts:160-172`）。主 checkout 取调用者 cwd 所在仓库根（linked worktree 也指向主 checkout），不取 agent 自己的 worktree（`agent-tool.ts:352-353`）。
- 注入：prompt 的 `# Persistent memory` 段，在 skills 之后、`# Environment` 之前；内容 = 目录路径 + 指令（"保持 MEMORY.md 是短索引、一条一行、指向主题文件、更新而非重复、删掉过时的"）+ `MEMORY.md` 头 200 行或 25000 字节（`resolve.ts:174-222`，`memorySection`；调用 `:489`）。
- 写入：**没有专门的 memory 工具**，agent 自己用 Read/Write/Edit 改文件；agent 定义的 `tools` 列表缺这三个时自动补上（`resolve.ts:274-277`、`:312`）。`disallowedTools` 禁了 Write/Edit 则退化成只读，并给结果加 warning（`:276-289`）。`permissionMode: plan` 也是只读。
- 缓存设计：memory 在**尾部**（per-agent 易变区），memory 编辑只让尾部失效，头部共享区不变（`.scratch/xin-pi-cache/spec.md:14-24`、`:35`；实测 memory 编辑后 89% 读缓存，`xin-pi-cache/issues/02-subagent-prompt-layout-and-paths.md:41-43`）。
- shadow-git 沙箱：沙箱内子进程只能写自己的 memory 目录，通过 `XPI_SUBAGENT_MEMORY_DIR` 传入；别的 agent 的 memory 拒写（防止"给别人埋指令"）；`project` 范围的 memory 在主工作区里，沙箱写会被拒（`CA/docs/shadow-git.md:468-472`、`:529`；`subagent/resolve.ts:145-150`；`shadow-git/policy-check.ts:28-37`；`shadow-git/index.ts:278`）。
- 子 agent 继承的上下文：只有"一行 preamble + 项目 context files（AGENTS.md/CLAUDE.md，除非 `omitClaudeMd` → `--no-context-files`，`resolve.ts:517`）+ agent body（`<instructions>` 尾）+ 预载 skills + memory + 环境块"（`CA/docs/subagent.md:80-90`）。**不继承主会话的对话**（除了 `fork` 类型）。子 agent 用独立 `xpi` 子进程跑，会话存在父会话目录的 `subagents/<parent session id>/` 下（`subagent.md:192`）；默认模型是 haiku（`:119`）。
- `fork`：保留类型，启动时复制主会话完整对话（`subagent.md:605-617`，`subagent/fork.ts`，`session-manager.ts:1908 forkFrom`）。fork 会继承主 agent 看到的一切，包括 xpi-memory 注入的段（若放在 system prompt 里）。
- subagent 子进程里内置扩展照常加载（"MCP 等同设置"，`resolve.ts:231`）。**所以 `builtin:memory` 在子 agent 里也会跑**，必须有 `XPI_SUBAGENT_DEPTH` 之类判断，决定子 agent 是否注入/提炼（omp 的做法是子 agent 跳过自动 recall/提炼，见 C 节）。
- **relay**：lead/worker 角色，worker 有自己的上下文上限和压缩次数上限；`CA/docs/relay.md:308` 写"worker 阶段写的摘要是 worker 的工作记忆，不是 lead 的"。relay 用 `session_before_compact` 同类机制和 route `contextLimit` 触发压缩（`compaction.md` "A route context limit"）。memory 若通过压缩摘要持久化，要区分 worker 摘要和 lead 摘要。relay 的目的是透明、可观测、省钱，一对多编排不往里加（用户记忆 `feedback-relay-purpose`）。
- **roost（daemon + hub）**：后台会话是普通 xpi 会话，由 daemon 保活；在非受信文件夹里启动的后台会话"项目扩展、skills、context files 都不加载"（`CA/docs/roost.md:54-58`）。memory 的项目级部分要遵守同一信任边界。roost 有 `recap.ts`（`CA/src/extensions/roost/recap.ts`，会话回顾；内容**未核实**），`earlier-history.ts`；会话 `/bg` 交接、`respawn` 从会话文件重启——**会话文件是唯一真源，所以 memory 的状态应该进会话文件（`appendEntry`）或磁盘文件，不能只在内存里**。
- **graph/wait/durable**：状态都放会话 branch，"handlers read it ... and keep nothing in memory"（`CA/src/extensions/graph/index.ts:8`、`docs/xin-pi.md:85`）——这是 xin-pi 的既定风格，memory 也应遵守。

### A5. 仓库 docs / .scratch 里已有的 memory 设计想法

`git grep -il memory origin/main -- docs .scratch` 的相关命中（排除 in-memory、out-of-memory 之类）：
- **`.scratch/xin-pi-ext-api/decisions.md:10-12`**：扩展 API 路线图里把 memory 列入"第二批：advisor、memory、auto-thinking、ast-grep"（owner 2026-11-10 排序，第一批是 `/review`、`/commit`、安全包、post-edit diagnostics、TTSR、secrets placeholders）。就这一处，**没有 memory 的规格**。
- `.scratch/xin-pi-cache/spec.md`、`issues/02-…`：subagent 的 agent memory 与 prompt cache 布局（上文已引）。
- `.scratch/shadow-git/01-shadow-git.md:654-673`：沙箱对 agent memory 目录的写入策略。
- `.scratch/xin-pi-workflows/08-mcp-permission-extensions.md:70`：plan 模式下 agent memory 只读。
- `.scratch/xin-pi/spec.md:29,67,116` 和 `issues/05-port-features-and-tests.md`：把 pipipi 的 agent memory 移植进 xin-pi，`memory` 测试套件。
- `README.md:18`、`CA/README.md:17`：功能列表里提到 "agent memory"。
- 没有找到主会话级 memory（跨会话用户偏好、项目事实）的任何设计文档。**未发现**与 `builtin:memory` 或 `xpi-memory` 相关的 spec 或 issue。

---

## B. 上游 pi（earendil-works/pi）

- **立场（一手原文）**：根 `README.md:19` 和 `packages/coding-agent/README.md:19`（`upstream/main`，也见 https://github.com/earendil-works/pi ）："Pi ships with powerful defaults but skips features like sub-agents and plan mode. Ask Pi to build what you want, or install a package that does it your way." 第 17 行："Adapt Pi to your workflows, not the other way around. Customize Pi with extensions, skills, prompt templates, and themes. Bundle them as Pi packages"。
- **对 memory 没有任何明文表态**：`upstream/main` 的 README 和 `packages/coding-agent/docs/*.md` 里 grep `memory|memories`，除了 in-memory / 显存之类无关命中，没有关于记忆功能的段落。可推断但**未核实**的立场：与 sub-agents、plan mode 同类，"不内置，做扩展/包"。
- 上游的内置跨会话手段与 xin-pi 同源：AGENTS.md/CLAUDE.md 发现加载、skills、压缩、会话树。
- **官方 examples（`packages/coding-agent/examples/extensions/`，README 同目录）里没有 memory 示例**。最相关的几个：
  - `handoff.ts`：`/handoff <goal>`，不压缩，而是提炼要点开一个新的聚焦会话（"Instead of compacting (which is lossy)"）；
  - `custom-compaction.ts`：自定义压缩，用别的模型总结整个对话（README "System Prompt & Compaction" 节）；
  - `claude-rules.ts`：扫描 `.claude/rules/` 把规则**清单**（不含全文）列进 system prompt，模型按需 `read`——这是"索引进 prompt、正文按需读"模式的官方样本；
  - `prompt-customizer.ts`、`system-prompt-header.ts`：改 system prompt；
  - `trigger-compact.ts`、`summarize.ts`、`session-name.ts`、`todo.ts`、`subagent/`。
- 上游也有一个包目录 `packages/durable/src/storage/memory.ts`——那是持久化存储的内存实现，**与 agent 记忆无关**。
- 上游 npm 上还有 `@earendil-works/pi-telemetry`（遥测契约）等，与 memory 无关。

---

## C. oh-my-pi（omp）

**omp 有内置 memory，而且很重。** 核实对象：`/Users/nuckcole/Developer/oh-my-pi` @ `f0200abf`，文档 `docs/memory.md`、`docs/mnemosyne-memory-backend.md`。（笔记 `omp-study/05-扩展与特色功能/记忆系统-五种后端.md` 与源码一致；但笔记"与 xpi 对照"里说 xpi 没有任何记忆后端，漏了 subagent 的 agent memory。）

### 总体设计
- 互斥后端接口 `MemoryBackend`：`packages/coding-agent/src/memory-backend/types.ts:16`（`"off" | "local" | "hindsight" | "mnemopi" | "sharpshooter"`）、`:108-190`（接口）。`resolve.ts` 动态 import 非 local 后端。配置 `memory.backend`，**默认 `off`**。旧的 `memories.enabled: true` 自动迁移为 `local`（`config/settings.ts:3302`）。
- 接口钩子（`types.ts`）：`start(options)`（每会话一次，**必须不抛错**，`:118`）；`buildDeveloperInstructions(agentDir, cwd, settings, session)`（每次重建 base prompt 都调，返回追加到 system prompt 的 Markdown，`:125`）；`beforeAgentStartPrompt(session, promptText, signal)`（"唯一能影响新会话首个回答的地方"，返回带 `commit()` 的 `MemoryPromptPreparation`，`:167`）；`preCompactionContext(messages, ...)`（给压缩摘要的 prompt 追加 `extraContext`，`:183`）；`clear / status / search / save / queuePreview / applySettings`。`/memory` 子命令：`view|stats|diagnose|queue|sync|clear|reset|enqueue|rebuild|mm`（`docs/memory.md` "/memory slash command"）。
- **缓存纪律**：第一轮 recall 结果存成会话条目 `memory_recall`（`memory-backend/recall-entry.ts:15`），恢复/切换/fork 时原样重用，不重新 recall，所以 system prompt 和厂商 prompt cache 跨进程稳定；`learn` 不改本会话已缓存的前缀，下个会话才生效。
- 子 agent：local 流水线对子 agent 和未落盘会话**跳过**；hindsight 子 agent 共享父客户端与 bank 但不自动 recall/retain；sharpshooter 跳过子 agent（`docs/memory.md`）。

### local 后端（磁盘文件 + 后台模型提炼）
- **存储**：`<agentDir>/memories/<encodeProjectPath(normalizeScopeCwd(cwd))>/`（`memories/index.ts:1407` `getMemoryRoot`；Windows 大小写折叠见 `memories/storage.ts:40-61`），内含 `MEMORY.md`（长期文档）、`memory_summary.md`（注入启动 prompt 的紧凑摘要）、`skills/<name>/SKILL.md`（生成的可复用流程）、`learned.md`（`learn` 工具追加的教训，≤100 条、新→旧、去重、脱敏，单条内容 ≤2000 字符、上下文 ≤400，`memories/index.ts` 的 `LEARNED_LESSONS_FILE` 等常量）。作业队列/线程登记用 SQLite（`memories/storage.ts`，表 `stage1_outputs` 等）。
- **写入（后台用模型从会话里提炼）**：启动时后台两阶段（`docs/memory.md` "How it works"）。阶段 1：对自上次处理后变动过、且不太新不太旧不在活动的历史会话，用 `default` 角色模型提取"决策、约束、已解决的失败、重复工作流"，产出原始记忆块 + 一句话概要；阶段 2：用 `smol` 角色模型（回退 `default`、当前模型、注册表第一个）跨会话合并，产出 `MEMORY.md`/`memory_summary.md`/`skills/`。SQLite 租约 + 心跳防多进程重复跑；落盘前对密钥/token 脱敏。提示词在 `packages/coding-agent/src/prompts/memories/`（`stage_one_system.md`、`stage_one_input.md`、`consolidation_system.md`、`consolidation.md`、`read-path.md`）。
- **注入**：会话启动时把摘要 + 教训注入 system prompt 的 **Memory Guidance** 块，共享 `memories.summaryInjectionTokenLimit`（默认 5000）。读路径提示词约定：memory 是启发式上下文，不是权威，与当前仓库/用户指令冲突时视为过期，用 memory 改计划时要引用 memory 文件路径。启动固结晚于首次 prompt 构建时，活动会话的摘要快照会刷新；教训固定在初始快照。
- **读**：`memory://root`、`memory://root/MEMORY.md`、`memory://root/learned.md`、`memory://root/skills/<name>/SKILL.md` 由 `read` 工具读（`internal-urls/memory-protocol.ts`）。local 后端**没有** recall/retain/reflect/memory_edit 工具。`learn` 工具需 `autolearn.enabled`。
- **配置**（`docs/memory.md` "Configuration"）：`memories.maxRolloutAgeDays=30`、`minRolloutIdleHours=12`、`maxRolloutsPerStartup=64`、`threadScanLimit=300`、`maxRawMemoriesForGlobal=200`、`stage1Concurrency=8`、`stage1LeaseSeconds=120`、`phase2LeaseSeconds=180`、`phase2HeartbeatSeconds=30`、`rolloutPayloadPercent=0.7`、`phase1InputTokenLimit=4000`、`fallbackTokenLimit=16000`、`summaryInjectionTokenLimit=5000`。

### mnemopi 后端（本地 SQLite 记忆引擎）
- 包 `@oh-my-pi/pi-mnemopi`（`packages/mnemopi/`，Mnemosyne 的 TS 移植，文档称 Bun/TS）。DB 路径默认 `<agentDir>/memories/mnemopi/mnemopi.db`（`mnemopi/config.ts:76`），可 `mnemopi.dbPath`。
- 机制（`docs/mnemosyne-memory-backend.md`）：首轮 recall → `<memories>` 块注入；每 `retainEveryNTurns`（默认 4）个用户回合 retain 一次；压缩时作 `preCompactionContext`；工具 `recall / retain / reflect / memory_edit`（`memory://<id>` 读全文后才能 update）。作用域 `mnemopi.scoping` = `global | per-project（默认）| per-project-tagged`；项目 bank 名取主 checkout 根（linked worktree 同一个）的小写 basename + 路径哈希。可选 ONNX 本地向量（默认 `BAAI/bge-base-en-v1.5`，`multilingual` 变体 `intfloat/multilingual-e5-large`）；`mnemopi.llmMode` = `smol | remote | none`（没 LLM 走确定性启发式）。其余设置见文档表（`autoRecall`、`autoRetain`、`recallLimit=8`、`injectionTokenLimit=5000`、`polyphonicRecall`、`proactiveLinking` 等）。检索组件文件存在（`episodic-graph.ts`、`polyphonic-recall.ts`、`mmr.ts` 等），内部算法**未逐个核实**。

### hindsight 后端（远端）
- 需要一个可达的 Hindsight 服务（`https://hindsight.vectorize.io/`，默认 `http://localhost:8888`）。`recall/retain/reflect` 工具，默认 `per-project-tagged`；工具发起的 retain/learn 先写 `<agentDir>/hindsight-outbox/`（脱敏，不含 token）再报"已排队"，服务接受后删，失败指数退避，坏消息进 `quarantine/`；`/memory clear` 只清本地状态，**不删服务端数据**（`docs/memory.md` Hindsight 节；源码 `hindsight/outbox.ts`、`backend.ts`）。

### sharpshooter 后端（友好门控的项目决策文件）
- 无服务。每条主会话用户提示（短于 `minPromptLength`=16 字符的、斜杠命令、子 agent 跳过）交给抽取模型，记录**用户做出的**架构/产品/风格决策、约束、被否决方案、纠正，作为 delta 进每会话队列；调度器每 60 秒 tick，距上次 `intervalMinutes`（默认 5）后一次模型调用合并进 `architecture.md / product.md / style.md`；注入 system prompt，上限 `injectionTokenLimit=15000`。文件在 `<agentDir>/memories/sharpshooter/<bank>/`（`sharpshooter/paths.ts:18-35`；`extract.ts`、`consolidate.ts`、`backend.ts`）。

### 与 xpi-memory 相关的取舍点
- omp 的主打是"宿主级、可换后端"。五套后端 + 两套 SQLite + 一个远端协议，维护面很大。
- 值得借鉴：`memory://` 路径方案、首轮 recall 入会话文件保缓存、learn 不动本会话前缀、子 agent 跳过自动提炼、脱敏、项目 bank 按主 checkout 根归一（linked worktree 共用）、`/memory` 子命令族、"memory 是启发式、与仓库状态冲突时过期"的读路径措辞。
- 注意：omp 把 memory 放在 `<agentDir>/memories/`，**不进项目目录**；xin-pi 的 agent memory 放 `.claude/agent-memory`。两者落点不同，需要决策。

---

## D. pi 生态里现成的 memory 扩展/包

来源：npm registry 搜索（`https://registry.npmjs.org/-/v1/search?text=pi-memory` 和 `keywords:pi-package memory`，2026-11-29）返回约 40 个相关包，说明这是个拥挤赛道。下面挑 6 个机制各异的，机制取自各包在 npm 的 README 开头和 description，**没有逐个读源码，下列行为都是它们自己的声明**。

1. **`pi-memory`（jayzeng）** https://github.com/jayzeng/pi-memory ，v0.4.2。纯 Markdown：长期 `MEMORY.md`、每日日志、scratchpad，可选 [qmd](https://github.com/tobi/qmd) 做关键词/语义/混合搜索。README 自称"官方 pi 包目录里最流行的 memory 扩展"（自称，未核实）。靠模型"被告知记住"时写文件。
2. **`@henryqw/pi-memory`（pi-harness）** https://github.com/HenryQW/pi-harness ，v10.3.2。仿 Hermes Agent：容量受限的 `MEMORY.md`/`USER.md` 条目存储（默认 `~/.pi/agent/config/pi-memory/memory/`），**会话开始冻结快照**注入（缓存稳定）；`/remember` 经候选评审后写入并处理冲突；`/dream` 做晋升/整理；依赖 `pi-task-models`、`pi-ask-question`；子线程可排除 parent-only 注入。要求 Pi 1.5.0+。
3. **`pi-observational-memory`（elpapi42）** https://github.com/elpapi42/pi-observational-memory ，v3.1.4。把 memory 做进**压缩**：分层压缩 + observations + reflections，目标"让长会话感觉无尽"、对缓存友好。思路是改写 compaction 本身，不是外挂文件。（另有 fork `@hheei/pi-ext-memory`。）
4. **`pi-memory-lite`（piousp）** https://github.com/piousp/llm-skills ，v0.3.0。全局 SQLite（FTS5）库，**永不向 system prompt 注入记忆内容**，只暴露 `memory_write/search/read/delete` 四个工具（默认全部声明约 1410 字符），设置块在 `~/.pi/agent/settings.json` 的 `pi-memory-lite`。代表"零注入、全靠工具"这一极。
5. **`@tylerho/pi-memory`（tylerho5/pi-extensions）** https://github.com/tylerho5/pi-extensions/tree/main/packages/pi-memory ，v0.3.0。移植 Claude Code 2.1.220 的持久文件记忆：每个工作目录一个文件夹、`MEMORY.md` 索引每会话加载进 system prompt；**不注册任何 memory 工具**，模型用 `read/write/edit` 读写，规则通过 `before_agent_start` 注入；逐轮 recall 和空闲触发的"dream"整理。与 xin-pi subagent memory 同一路线。
6. **`@samfp/pi-memory`（samfoy）** https://github.com/samfoy/pi-memory ，v1.6.1。**会话结束时用 LLM 巩固**提取纠正/偏好/项目模式；之后按每条 prompt 检索相关记忆，**插在用户消息之前、不碰 system prompt**。同作者有 `pi-total-recall` 整合包（memory + 会话历史搜索 + 本地知识搜索）。

其他值得记一笔（只读了 npm description）：`pi-hermes-memory`（token 感知、策略优先、会话搜索、密钥扫描）、`@pify/memory`（markdown 两层 + node:sqlite FTS5 + 密钥扫描）、`pi-memory-md`（用 git 仓库存结构化 markdown，Letta 风格）、`@buyong/pi-codex-memory`（Codex memory v2：后台提取、整合、分作用域 recall）、`pi-obsidian-memory`、`pi-sleep-agent`（"sleep/dream"整理循环）、`@jackice/pi-memory-rust`（Rust + Turso + Tantivy + ONNX）。

生态上的**共性**：存储几乎都是 Markdown 或 SQLite；注入方式分三类（system prompt 冻结快照 / 用户消息前插入 / 零注入靠工具）；整理方式分三类（会话末 LLM 巩固 / 空闲 dream / 嵌进压缩）。

---

## 对 xpi-memory 的含义

### 现有可直接复用的钩子
- **注入**：`before_agent_start` 里改 `systemPromptOptions.sections.memory`（A2）。官方文档保证改 sections 只追加一条补丁消息、不破缓存前缀；比返回整个 `systemPrompt` 好得多。若 memory 要进"共享头"还是"尾"，要看它是否随项目/随时间变——放在 `cwd` 之前的 sections 属头部区，会随内容变而使头部缓存失效（`system-prompt.ts:253-264` 的顺序），**需要决定位置并实测**（xin-pi-cache 已有实测手段，`xpi-subagent:cache`）。
- **提炼**：`ctx.complete({ model, purpose: "memory", schema })`（带 schema 校验、重试、usage 记 `ext:memory`）+ `agent_end`/`session_shutdown`/`session_compact` 触发；`agent_end` 带 `messages`。
- **持久化**：`pi.appendEntry("memory_*", data)` 存"哪次 recall 注入了什么"，跟着会话树走，fork/resume 可复现（对应 omp 的 `memory_recall`），保缓存。
- **工具/命令/状态**：`registerTool`、`registerCommand`（`/memory`）、`ctx.ui.setStatus`、`registerEntryRenderer`；`registerScheme("memory", …)` 做 `memory://`。
- **扩展骨架**：`CA/src/extensions/memory/index.ts` + `createMemoryExtension(deps)` + 注册表加一项 + settings 三处 + `docs/memory.md` + porting guide。
- **压缩联动**：`session_before_compact`（自己提供摘要/抢救）、`session_compact`（压缩后重新注入）。

### 必须新增的东西
- 存储格式与位置（决策点：`~/.pi/agent/memory/`、项目 `.pi/memory/`，还是沿用 subagent 的 `.claude/agent-memory`？xin-pi 的 `getAgentDir()` 是 `~/.pi/agent`，但 subagent memory 刻意沿用 Claude Code 路径以便 agent 文件和 memory 互通）。
- **没有现成的"写 memory"工具**：subagent 靠 Read/Write/Edit 直接改 MEMORY.md；主会话若走同路线，要让 `protect`（保护路径写入）和 `shadow-git`（沙箱写策略）放行 memory 目录——shadow-git 现在只特例放行 `XPI_SUBAGENT_MEMORY_DIR`（`policy-check.ts:28-37`），需要新增 `XPI_MEMORY_DIR` 之类。
- 去重/过期/冲突处理、脱敏（omp 有，xin-pi 没有现成的）、容量上限（subagent 用 200 行/25000 字节截断，`resolve.ts:174-175`）。
- 项目作用域归一：用"主 checkout 根"（`agent-tool.ts:352` 已这么做；omp mnemopi 也这么做）。
- `settings.memory` 块 + 默认值 + schema + 文档；`builtin:memory` 加进 `settings.md:182` 清单。
- 项目信任：未受信项目的 memory 设置/文件不加载；roost 的非受信文件夹后台会话也不加载项目 context files（`roost.md:54-58`），memory 的项目部分要一致。

### 与现有功能的冲突点
- **subagent memory（最大的重叠）**：同一概念两套实现，路径、格式（MEMORY.md 索引 + 主题文件）、注入段名（`# Persistent memory`）都可能撞。要先定"主会话 memory 与 agent memory 是同一存储的两个视图，还是分开"。子 agent 里 `builtin:memory` 也会加载（`resolve.ts:231`），须判断 `XPI_SUBAGENT_DEPTH` 避免给子 agent 重复注入，或让它读同一份。
- **prompt cache**：memory 内容一变，头部缓存失效。subagent 方案把 memory 放尾部；主 agent 的 prompt 在 xin-pi 里"没有 tail，顺序不变"（`docs/xin-pi.md:418`）。若主会话也上 `tail`，会改变现有主 prompt 的缓存布局，需要权衡。会话内改 memory 后只应补丁，不应重建（omp 的"冻结快照 + 下个会话生效"也是这个原因）。
- **compaction**：prune 后可能完全不触发 `session_before_compact`（`compaction.md`）；compaction 摘要本身也是一种会话内记忆，memory 提炼要避免把压缩摘要当原始证据重复提炼。relay worker 的摘要不是 lead 的记忆（`relay.md:308`）。
- **fork 类型 subagent**：复制主会话对话，也带上已注入的 memory 段；memory 提炼应只对主会话做，不对 fork/子 agent。
- **shadow-git**：沙箱里写 memory 目录要显式放行；它注释写"不可替换、必须第一个"，`builtin:memory` 的 `session_start` 要排在它后面（`extensions/index.ts:18-23`）。
- **protect**：默认开，阻止读密钥、写受保护路径；memory 目录若在 `~/.pi/agent/` 下要确认不被拦（`protect` 具体规则**未核实**）。
- **roost/daemon**：后台会话无终端，memory 的交互式确认（如 omp hindsight 的 `/remember` 评审）不能依赖 UI；多个会话并发写同一 memory 文件需要锁或租约（omp 用 SQLite 租约+心跳）；`xpi roost restart` 后状态要能从会话文件/磁盘恢复。
- **checks / graph / wait**：都是"每次从会话 branch 读状态、不放内存"的风格；memory 的运行状态（如"本轮已提炼到哪条 entry"）也应存 `appendEntry`，否则 resume/restart 会重复提炼。
- **上游同步**：xin-pi 有 `builtin:upstream`（`CA/src/extensions/upstream/`）和 `docs/porting.md` 菜单，xin-pi 是 pi 的分叉；memory 全部放扩展目录，**不改 core**，才不增加与上游合并的冲突面。

---

## 没核实到的部分
- xin-pi `origin/main` 的具体 commit sha（只用 `origin/main` 引用，行号以本次读取为准，主 checkout 落后，行号在旧 checkout 上会不对）。
- `CA/src/extensions/roost/recap.ts` 的内容；`protect` 的默认规则和 memory 目录的相互作用；`docs/xin-pi.md:418` 以外的主 agent prompt 布局细节（只读了头部相关段）。
- 上游 pi 的"不做 memory"是否有明文：只找到"skips features like sub-agents and plan mode"，没有 memory 专门表述；未检索上游 RFC（https://rfc.earendil.com/keyword/pi）和 GitHub issues/discussions。
- omp 的 mnemopi 检索算法内部、`memory-backend/runtime.ts`/`global-scope.ts` 的细节、`sharpshooter` 的 `friction` 门控具体实现，只读了文档与接口。
- D 节所有生态包：只读了 npm registry 的 description 与 README 开头，没有读 GitHub 源码，机制是各包的自述；下载量/"最流行"之类说法未核实。
