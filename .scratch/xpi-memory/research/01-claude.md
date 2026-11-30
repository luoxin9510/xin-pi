# 01 - Anthropic / Claude 一方的 agent memory 规格调研

调研日期：2026-11-29。只用一手资料（官方文档、官方仓库、官方工程博客、官方帮助中心）。每条事实后附来源；查不到的写"未核实"。文档页面通过 `.md` 后缀直接取原文（Anthropic 文档站支持），下文来源 URL 均为页面本身。

来源简称：
- [CC-MEM] https://code.claude.com/docs/en/memory
- [CC-SUB] https://code.claude.com/docs/en/sub-agents
- [CC-CTX] https://code.claude.com/docs/en/context-window
- [CC-CL] https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md
- [API-MEM] https://platform.claude.com/docs/en/agents-and-tools/tool-use/memory-tool
- [API-CE] https://platform.claude.com/docs/en/build-with-claude/context-editing
- [MA-MEM] https://platform.claude.com/docs/en/managed-agents/memory
- [MA-SH] https://platform.claude.com/docs/en/managed-agents/self-hosted-sandboxes-memory
- [MA-DREAM] https://platform.claude.com/docs/en/managed-agents/dreams
- [SDK-CCF] https://platform.claude.com/docs/en/agent-sdk/claude-code-features
- [SDK-TS] https://github.com/anthropics/anthropic-sdk-typescript （clone 于 commit 554d74b）
- [BLOG-CE] https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents
- [BLOG-MA] https://www.anthropic.com/engineering/multi-agent-research-system
- [BLOG-LR] https://www.anthropic.com/engineering/effective-harnesses-for-long-running-agents
- [HC-MEM] https://support.claude.com/en/articles/11817273-use-claude-s-chat-search-and-memory-to-build-on-previous-conversations

---

## 1. Claude Code 的 memory

Claude Code 有两套机制，官方定位明确区分：CLAUDE.md 是"你写的指令"，auto memory 是"Claude 自己写的笔记"。

> "Each Claude Code session begins with a fresh context window. CLAUDE.md files and auto memory carry knowledge across sessions" [CC-MEM]

| | CLAUDE.md files | Auto memory |
| :- | :- | :- |
| Who writes it | You | Claude |
| What it contains | Instructions and rules | Learnings and patterns |
| Scope | Project, user, or org | Per repository, shared across worktrees |
| Loaded into | Every session | Sessions with auto memory on, up to the first 200 lines or 25KB of `MEMORY.md` |

（表格摘自 [CC-MEM]）

### 1.1 CLAUDE.md 层级

存放位置与加载顺序（从宽到窄，后者在上下文里更靠后）[CC-MEM]：

| 作用域 | 位置 |
| - | - |
| Managed policy | macOS `/Library/Application Support/ClaudeCode/CLAUDE.md`；Linux/WSL `/etc/claude-code/CLAUDE.md`；Windows `C:\Program Files\ClaudeCode\CLAUDE.md`；也可用 managed settings 的 `claudeMd` 键内联 |
| User | `~/.claude/CLAUDE.md`（另有 `~/.claude/rules/`） |
| Project | `./CLAUDE.md` 或 `./.claude/CLAUDE.md`（进版本控制） |
| Local | `./CLAUDE.local.md`（加入 .gitignore） |

- 格式：纯 markdown。[CC-MEM]
- 何时读入：启动时，从当前工作目录向上每一级目录的 `CLAUDE.md` 与 `CLAUDE.local.md` 全部拼接（不是覆盖），顺序从文件系统根到工作目录，同目录内 `CLAUDE.local.md` 在 `CLAUDE.md` 之后。子目录下的 CLAUDE.md 不在启动时加载，而是"Claude 读/写/编辑该子目录里的文件时"按需加载（一次）。[CC-MEM]
- 投递方式：内容作为 system prompt 之后的 user message 投递，不是 system prompt 本身，所以没有严格遵守保证。原文："CLAUDE.md content is delivered as a user message after the system prompt, not as part of the system prompt itself. Claude reads it and tries to follow it, but there's no guarantee of strict compliance, especially for vague or conflicting instructions." [CC-MEM]
- 定性："Claude treats CLAUDE.md files and auto memory as context. They aren't enforced configuration. To block an action regardless of what Claude decides, use a PreToolUse hook instead." [CC-MEM]
- 谁写：人写；用户也可以让 Claude "add this to CLAUDE.md"，或用 `/memory` 打开编辑。`/init` 让 Claude 分析代码库生成起始 CLAUDE.md，已存在则"suggests improvements rather than overwriting it"；`CLAUDE_CODE_NEW_INIT=1` 时走多阶段交互式流程（可选生成 CLAUDE.md / skills / hooks）。[CC-MEM]
- 何时加该条：官方给的触发条件：Claude 第二次犯同一错误；code review 抓到 Claude 应知道的事；你把同一条纠正又打了一次；新队友需要同样背景。多步骤流程或只和部分代码相关的内容应移到 skill 或 path-scoped rule。[CC-MEM]
- 大小限制：建议每个文件 200 行以内（"Longer files consume more context and reduce adherence"）；超过 4 MiB 的文件整个跳过不加载；启动时若单文件超推荐长度或合计超限会在启动和 `/status` 里警告。子目录 CLAUDE.md、按需 rules、path-scoped rules 有额外单文件上限：200K 窗口 40,000 字符；1M 窗口 Opus 4.6/Sonnet 4.6 为 200,000 字符，更新模型 150,000 字符；超出时只给开头加一条"用 Read 读剩余部分"的提示。[CC-MEM]
- 防膨胀/防过期：HTML 块级注释 `<!-- -->` 在注入前剥掉（给维护者留笔记不耗 token，代码块内的保留）；`/doctor prompt-audit`（v2.1.283+）检查过时/互相矛盾/引用不存在文件的指令，只出报告不改文件；`/doctor` 可提议裁剪 CLAUDE.md（删掉能从代码推出的目录结构、依赖列表、架构概述，保留陷阱、理由、与默认不同的约定）；`claudeMdExcludes` 在 monorepo 里排除别人的 CLAUDE.md（managed 的不可排除）。[CC-MEM]
- 冲突处理：所有层级累加，没有硬优先级。"if two instructions contradict each other, Claude may pick one arbitrarily"；user rule 与 project rule 冲突时"Claude may follow either one"。[CC-MEM][SDK-CCF]
- AGENTS.md：v2.1.277+ 若工作目录及上层没有任何 `CLAUDE.md`/`.claude/CLAUDE.md`/`CLAUDE.local.md`，则直接读 `AGENTS.md`；有则只读 CLAUDE.md（可用 `/config` 的 Project instructions 改为 `claude-md-and-agents-md` 等）；推荐 CLAUDE.md 里 `@AGENTS.md` 导入以共享。`/init` 还会吸收 `.cursor/rules/`、`.github/copilot-instructions.md` 等。[CC-MEM]

### 1.2 `@import`

- 语法 `@path/to/import`；相对路径相对于"含 import 的文件"而非工作目录；支持绝对路径和 `@~/...`；递归最多 4 跳；路径含空格要用反斜杠转义，加引号则不会被导入；代码块和行内 code span 里的 `@xxx` 不解析（要写字面量就用反引号包）。[CC-MEM]
- 导入"不减少上下文成本"：被导入文件随导入者一起加载。[CC-MEM]
- 安全：项目级文件里解析到工作目录之外的 import 属于 external，首次遇到弹审批对话框，拒绝后该项目永久禁用且不再弹；用户级文件（`~/.claude/CLAUDE.md`、`~/.claude/rules/`）的 import 不弹窗直接信任（Cowork 会话例外，会跳过目录外的 import 和符号链接）。指向网络路径（UNC、`/net`、`/Network`）的符号链接不跟随。[CC-MEM]

### 1.3 `.claude/rules/`

- 位置：项目 `.claude/rules/`（递归发现所有 `.md`，可建子目录），用户级 `~/.claude/rules/`。无 `paths` frontmatter 的规则"loaded at launch with the same priority as `.claude/CLAUDE.md`"。用户级规则先于项目规则加载（项目规则在上下文里更靠后）。[CC-MEM]
- 条件加载：frontmatter 里 `paths` 是 Claude Code 唯一读取的字段（其他字段静默忽略，frontmatter 在注入前被去掉），接受 YAML 列表或逗号分隔字符串，glob 相对于规则所在项目目录（用户级规则则相对于会话主工作目录），支持花括号展开（一条规则共用 1,000 个展开模式 / 4 MiB 预算）。示例：
  ```
  ---
  paths:
    - "src/api/**/*.ts"
  ---
  ```
  触发条件："A path-scoped rule loads when Claude uses the Read, Write, or Edit tool on a matching file"，也包括对单文件的 `cat`/`head` 之类 Bash 读取。frontmatter YAML 解析失败则当作没有 `paths`（无条件加载）。[CC-MEM]
- 符号链接：支持，循环链接被检测；目录外的链接目标按 external import 对待，需审批，批准后仍只加载无 `paths` 的。[CC-MEM]
- 官方说明："Rules load into context every session or when matching files are opened. For task-specific instructions that don't need to be in context all the time, use skills instead"。[CC-MEM]

### 1.4 `/memory` 与 `/init`

- `/memory`：列出 user 与 project 范围内的 CLAUDE.md、CLAUDE.local.md 等 memory 文件（不存在的也列，选中即创建）；有 auto memory 开关（写入 `~/.claude/settings.json` 的 `autoMemoryEnabled`）；可打开 auto memory 文件夹；选文件用编辑器打开。[CC-MEM]
- `/context all` 里 **Memory files** 列表可核对哪些文件已加载（子目录 CLAUDE.md 不在其中，因为按需加载；加载时终端出现 `Loaded` 行）。`InstructionsLoaded` hook 可记录何时、为何加载了哪个 CLAUDE.md/rules。[CC-MEM]
- 用户说"always use pnpm, not npm"之类 "remember ..." 时，Claude 存到 auto memory；要进 CLAUDE.md 须明说。[CC-MEM]

### 1.5 Auto memory

**写什么**：Claude 自己存四类笔记，类型记在 memory 文件 frontmatter 的 `type` 字段：
- `user`: your role, expertise, and working preferences
- `feedback`: corrections you give Claude and approaches you confirm
- `project`: ongoing work, deadlines, and decisions that Claude can't derive from the code or git history
- `reference`: where to find information outside the project, such as an issue tracker or dashboard

**不写什么/何时写**（逐字）："Claude skips anything it can derive from the codebase, such as architecture, file paths, or debugging fixes. It also skips anything your CLAUDE.md files already say." / "Claude doesn't save something every session. It decides what's worth remembering based on whether the information would be useful in a future conversation." [CC-MEM]

**开关**：本地会话默认开；`/memory` 里切换（保存 `autoMemoryEnabled` 到用户设置）；项目级用 settings 里 `"autoMemoryEnabled": false`；环境变量 `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`。后台会话和"被另一个 Claude Code 会话启动的会话"里只能关不能开；自托管环境默认关（Claude Tag 会话除外）。`claude --bare` 完全禁用 auto memory。[CC-MEM][CC-CL: "Added `--bare` flag ... auto-memory fully disabled"]

**存放路径**：`~/.claude/projects/<project>/memory/`。`<project>` 派生自 git 仓库，所以同一仓库的所有 worktree 和子目录共享一个目录；非 git 目录则用项目根。可用 `autoMemoryDirectory`（绝对路径或 `~/` 开头；可在 user/project/local/policy/`--settings` 任一作用域设置）覆盖，也可用 `CLAUDE_CODE_PROJECT_DIR_NAME`（v2.1.234+）。机器本地，不跨机器/云环境共享。[CC-MEM]
- 安全：项目 settings 里设置的 `autoMemoryDirectory` 遵循与 settings 里 hooks 相同的 workspace trust 规则；开启 `permissions.blockReadsOutsideWorkingDirectories` 时，由仓库提供的 settings 选定的目录既不加载也不写入。[CC-MEM][CC-CL: "a memory directory chosen by a repository's settings is no longer loaded into the prompt, recalled, indexed, or used by memory extraction"]

**目录结构**（逐字）：
```
~/.claude/projects/<project>/memory/
├── MEMORY.md           # Index, one line per memory, loaded at session start
├── user_role.md        # One memory
├── feedback_testing.md # One memory
└── ...                 # Any other topic files Claude creates
```
"MEMORY.md acts as an index of the memory directory. Claude reads and writes files in this directory throughout your session, using MEMORY.md to keep track of what's stored where." [CC-MEM]

**读入时机与限额**："While auto memory is on, the first 200 lines or 25KB of MEMORY.md, whichever comes first, load at session start. Claude keeps MEMORY.md concise by moving detailed notes into separate topic files." topic 文件启动时不加载，Claude "reads them on demand using its standard file tools"。（该限额只适用 MEMORY.md；CLAUDE.md 是整文件加载。）[CC-MEM]

**膨胀控制（程序化的）**：每次写 MEMORY.md 之后，Claude Code 量一下 200 行/25KB；接近上限就提醒 Claude 缩短（"keep one line per entry, move detail into topic files, and merge or drop stale entries"）；已超限则写入仍成功，但返回一个错误让 Claude 重写索引，"because everything past the limit is dropped on the next load"。[CC-MEM]；演进史见 [CC-CL]（"MEMORY.md index now truncates at 25KB as well as 200 lines"；"Memory writes that leave a MEMORY.md index over its read limit now produce an explicit error instead of silent truncation"；"Improved the MEMORY.md truncation warning to say how many lines were cut and where the cut starts"）。

**防过期**：写入以 YAML frontmatter 开头的 memory 文件时，Claude Code 自动在 `modified` 字段写入 ISO 8601 时间戳——"The timestamp shows how current the fact is, both to you and to Claude when it reads the memory back." [CC-MEM]。changelog 还提到"restored memory file's age note"（读回时附带年龄说明）曾导致 compaction/resume 后 prompt cache 失效，已修复 [CC-CL，条目 "Fixed a restored memory file's age note changing between requests after a compaction or resume, which caused prompt cache misses"]。注意：有"age note"这一机制可从 changelog 确认，具体措辞和阈值未核实（未找到官方文档说明）。

**保留期**：session transcript 受 `cleanupPeriodDays` 清理，但 memory 文件被排除在清理之外，"stay until you or Claude edits or deletes them"。[CC-MEM]

**可审计**：全是 plain markdown，随时可读/改/删；界面会出现 "Saved 2 memories" / "Recalled 2 memories" 提示。[CC-MEM]

**安全**：
- changelog：auto-memory 加载时，MEMORY.md 和召回的 memory 笔记里"invisible characters and tags that imitate Claude Code's own markup are neutralized ... before they reach Claude"（防注入）。[CC-CL]
- changelog：Claude 编辑自己 auto-memory 笔记曾被当作敏感文件写入拦截，已修复（即 memory 目录在权限层有专门放行）。[CC-CL]
- 以上之外，auto memory 的具体 system prompt 原文（Claude 被告知怎么写/何时召回）在官方文档里未公开：**未核实**。changelog 提到存在 "memory extraction" 与 "recalled memory notes"（召回），说明有独立的抽取/召回环节，具体算法未核实。[CC-CL]

**subagent 与 auto memory**：主会话的 auto memory 不会加载进（非 fork 的）subagent；fork 继承父会话和 system prompt。[CC-MEM][CC-SUB]

### 1.6 subagent 的 `memory:` frontmatter

```yaml
---
name: code-reviewer
description: Reviews code for quality and best practices
memory: user
---
```
作用域与路径 [CC-SUB]：

| Scope | Location | Use when |
| :- | :- | :- |
| `user` | `~/.claude/agent-memory/<name-of-agent>/` | 跨所有项目记住 |
| `project` | `.claude/agent-memory/<name-of-agent>/` | 项目专属、可经版本控制共享 |
| `local` | `.claude/agent-memory-local/<name-of-agent>/` | 项目专属、不入版本控制 |

- 它是 auto memory 的一部分：关掉 auto memory 则 `memory` 字段失效。[CC-SUB]
- 启用后：system prompt 含读写 memory 目录的指令；system prompt 同样含该目录 `MEMORY.md` 的前 200 行或 25KB，并附"curate MEMORY.md if it exceeds that limit"的指令；Read/Write/Edit 工具自动启用。[CC-SUB]
- 官方建议：`project` 为推荐默认；让 subagent 开工前查 memory、完工后更新 memory；可在 subagent markdown 里写（逐字）："Update your agent memory as you learn the team's preferences, project constraints, and the reasons behind key decisions. This builds up institutional knowledge across conversations. Write concise notes about what you learned and why it matters." [CC-SUB]
- 非 fork subagent 启动上下文包含：自己的 system prompt、任务消息、CLAUDE.md 全层级（Explore/Plan/web-fetch 内置 agent 跳过；`omitClaudeMd: true` 可跳过 user/project/local，只留 managed）、git status、预载 skill；不含主会话 auto memory。[CC-SUB]

### 1.7 Compaction 之后

[CC-CTX] "What survives compaction"：
- Project-root CLAUDE.md 和无 `paths` 的 rules：从磁盘重新注入。
- **Auto memory：从磁盘重新注入。**
- 带 `paths:` 的 rules、子目录 CLAUDE.md：不重注入，按需重新加载（它们作为消息历史里的内容会被摘要掉；要持久就去掉 `paths` 或移到根 CLAUDE.md）。
- 只在对话里说过的指令会丢；"Add conversation-only instructions to CLAUDE.md to make them persist." [CC-MEM]
- 最近读/改的文件重读最多 5 个（>5,000 tokens 的只给路径引用）。[CC-CTX]
- SessionStart hook 可匹配 `compact` 源重新注入上下文。[CC-CTX]
- changelog：曾修复"自动 compaction 后 Claude 看到过期的 MEMORY.md/CLAUDE.md 内容"。[CC-CL]

### 1.8 其他与 memory 相关的 Claude Code 点

- Claude Tag（Slack 里的 Claude）有 workspace/channel memory files，管理员可在 Activity 页 Memory tab 增删改（changelog 条目）。[CC-CL]
- Agent view 里的后台会话不能自行打开 auto memory。[CC-MEM]

---

## 2. Claude API memory tool（`memory_20250818`）

来源 [API-MEM]，除另注。

### 2.1 本质

- 客户端工具："Claude requests file operations, and your application runs them." 记忆完全存在你的应用里；`/memories` 只是一个前缀，由你的 handler 映射到真实存储（每用户目录、数据库键等）。
- 配置：`tools: [{"type": "memory_20250818", "name": "memory"}]`，"the `name` must be `memory`, and you don't define an input schema"。无需 beta header；所有 Claude 4 及更新模型可用；ZDR 与 HIPAA 可用（客户端存储，数据留存由你控制）。
- 定位：just-in-time 上下文检索——"Rather than loading all relevant information up front, an agent records what it learns in memory files and reads them back on demand."

### 2.2 命令集

| command | 参数 | 成功返回 / 关键错误（文档推荐文案） |
| - | - | - |
| `view` | `path`，可选 `view_range: [start, end]`（`[n, -1]` 到末尾） | 目录：列 2 层深、人类可读大小、排除隐藏文件和 `node_modules`、size 与 path 之间用 tab，头部 `Here're the files and directories up to 2 levels deep in {path}, excluding hidden items and node_modules:`；文件：头部 `Here's the content of {path} with line numbers:`，行号宽 6 右对齐 + tab，1-indexed，超 999,999 行报错。不存在：`The path {path} does not exist. Please provide a valid path.` |
| `create` | `path`, `file_text` | `File created successfully at: {path}`；已存在：`Error: File {path} already exists`（文档指出 Claude 的工具描述说 create "creates or overwrites"，所以会遇到对已存在路径的 create，报错是参考行为，覆盖也是合法实现选择） |
| `str_replace` | `path`, `old_str`, 可选 `new_str`（省略即删除 old_str） | `The memory file has been edited.` + 带行号片段；未找到/多处匹配各有错误文案（多处时列出行号要求唯一） |
| `insert` | `path`, `insert_line`, `insert_text` | 插在第 `insert_line` 行之后，0 为文件开头；`The file {path} has been edited.` |
| `delete` | `path` | 文件或目录（递归）；`Successfully deleted {path}`；工具描述告诉 Claude 不能删 `/memories` 本身，handler 应拒绝 |
| `rename` | `old_path`, `new_path` | `Successfully renamed {old_path} to {new_path}`；目标已存在则报错不覆盖；同样不能 rename 根 |

补充：文档强调"These specifications describe the recommended behaviors and return strings: Claude reads whatever text your tool result contains, so you can return different strings"。出错用 `is_error: true`。工具描述还说 `view` 能显示 `.jpg/.jpeg/.png`，并且对超过 16,000 字符的文本视图会截断，所以要预期 Claude 对图片路径和长文件做带 range 的后续 view。

### 2.3 自动注入的 system prompt（逐字）

"When the memory tool is present in your request's `tools`, the API automatically adds this instruction to the system prompt. You don't need to send it yourself:"

```text
IMPORTANT: ALWAYS VIEW YOUR MEMORY DIRECTORY BEFORE DOING ANYTHING ELSE.
MEMORY PROTOCOL:
1. Use the `view` command of your `memory` tool to check for earlier progress.
2. ... (work on the task) ...
   - As you make progress, record status / progress / thoughts etc in your memory.
ASSUME INTERRUPTION: Your context window might be reset at any moment, so you risk losing any progress that is not recorded in your memory directory.
```

另："Claude's tool description already tells it to keep the memory directory organized, so you don't need to repeat that instruction. If Claude still creates cluttered memory files, you can reinforce it in your prompt:"（逐字）

```text
Note: when editing your memory folder, always try to keep its content up-to-date, coherent and organized. You can rename or delete files that are no longer relevant. Do not create new files unless necessary.
```

还可以限定写什么，例如 "Only write down information relevant to <topic> in your memory system."

### 2.4 读入/写入时机

- 读：因注入的 prompt，Claude 在每个任务开头先 `view /memories`（"Claude automatically checks its memory directory before starting a task"）；没有自动把内容塞进上下文，全是模型主动 tool call。
- 写：模型自己决定，"As you make progress, record status / progress / thoughts"。
- 作用域：只有一个根 `/memories`，更细的作用域（每用户/每项目）由你的 handler 映射决定；"A later conversation continues from the same memory when it sends the same `tools` entry and your handler serves the same store."

### 2.5 与 context editing / compaction 配合

- [API-CE]："When your conversation context approaches the configured clearing threshold, Claude receives an automatic warning to preserve important information. This allows Claude to save tool results or context to its memory files before they're cleared from the conversation history." 好处：先把重要的 tool result 写进 memory 再被清掉；以后按需读回。
- context editing 策略：`clear_tool_uses_20250919`（清最旧的 tool result，按时间顺序，用占位文本替换；`clear_tool_inputs: true` 可连 tool call 参数一起清）、`clear_thinking_20251015`。可选参数 `trigger`（如 `{"type":"input_tokens","value":30000}`）、`keep`（如 `{"type":"tool_uses","value":3}`）、`clear_at_least`、`exclude_tools`（如 `["web_search"]`）。beta header 示例为 `context-management-2025-06-27`。清 tool result 会使缓存的 prompt 前缀失效，所以要 `clear_at_least` 保证值得。[API-CE]
- compaction：[API-MEM] "Context editing clears specific tool results on the client. Compaction automatically summarizes the whole conversation on the server ... For long-running agents, consider using both: compaction keeps the active context small without client-side bookkeeping, and memory preserves the information that must survive summarization."

### 2.6 安全要求

- 路径穿越（逐字警告）："A malicious path such as `/memories/../../secrets.env` can reach files outside the `/memories` directory. Your implementation must validate every path in every command to prevent directory traversal attacks." 建议：所有路径必须以 `/memories` 开头；解析为规范路径并确认仍在 memory 目录内；拒绝 `../`、`..\\` 等模式；注意 URL 编码穿越（`%2e%2e%2f`）；用语言内置路径工具（如 Python `pathlib.Path.resolve()` + `relative_to()`）。
- 敏感信息："Claude usually refuses to write sensitive information to memory files. For stronger guarantees, add validation that strips sensitive data before your handler writes the file."
- 体积："Track memory file sizes and cap how large a file can grow. Consider capping how many characters the `view` command returns, and let Claude page through the rest with `view_range`."
- 过期："Periodically delete memory files that haven't been accessed in a long time."

### 2.7 SDK helper

- 文档：Python/C# 继承 `BetaAbstractMemoryTool`，TypeScript 用 `betaMemoryTool`，Java 实现 `BetaMemoryToolHandler`；Python 与 TypeScript 另带现成本地文件系统实现 `BetaLocalFilesystemMemoryTool`；Go/Ruby 无 helper，PHP 用通用 `BetaRunnableTool`。helper 与 tool runner 在 SDK 的 beta 命名空间，但 memory tool 本身不需要 beta header。[API-MEM]
- 官方 TS 源码实现（`src/helpers/beta/memory.ts`，37 行）：`betaMemoryTool(handlers)` 返回 `{type:'memory_20250818', name:'memory', parse, run}`，`run` 按 `args.command` 分派到 handler，缺失则 `throw new Error(\`${command} not implemented\`)`。[SDK-TS]
- `src/tools/memory/node.ts`（411 行）的 `BetaLocalFilesystemMemoryTool`，值得参考的实现细节 [SDK-TS]：
  - `validatePath`：必须以 `/memories` 开头，否则抛 `Path must start with /memories`；`path.resolve` 后检查仍在 memoryRoot 内；再用 `fs.realpath` 逐级向上查找，防符号链接逃逸（`Path would escape /memories directory via symlink`）。
  - `atomicWriteFile`：写临时文件 `.tmp-<pid>-<uuid>`（`wx` 打开）+ `sync` + `rename`，保证读者只看到旧内容或新内容。
  - `MAX_LINES = 999999`；`create` 对已存在文件抛 `File ... already exists`；`delete`/`rename` 拒绝对根操作（`Cannot delete the /memories directory itself`）；rename 目标已存在则报错。
  - `view` 目录时 2 层、排除隐藏项（与文档一致）。

### 2.8 官方推荐的多会话模式

[API-MEM] "Multisession software development pattern"：initializer session 先建 progress log、feature checklist、启动脚本引用；后续会话开头读这些文件；会话结束前更新进度。关键原则："Work on one feature at a time. Mark a feature complete only after end-to-end verification confirms it works, not when the code is written." 详见 [BLOG-LR]。

---

## 3. Claude Agent SDK 与 Managed Agents

### 3.1 Agent SDK：memory 靠 Claude Code 的文件机制，而不是 memory tool

- 省略 `settingSources` 时，`query()` 读取与 CLI 相同的文件系统设置：user/project/local settings、CLAUDE.md、`.claude/` 下 skills/agents/commands；要禁用传 `settingSources: []`。[SDK-CCF]
- `settingSources` 取值与 CLAUDE.md 对应：`"project"` → `<cwd>` 及每个父目录的 CLAUDE.md 和 `.claude/rules/*.md`（子目录 CLAUDE.md 按需加载）；`"local"` → `CLAUDE.local.md`；`"user"` → `~/.claude/CLAUDE.md` 与 `~/.claude/rules/*.md`。省略等价于 `["user","project","local"]`。所有层级累加，无硬优先级。[SDK-CCF]
- **auto memory 不受 `settingSources` 控制**：`~/.claude/projects/<project>/memory/` "Loaded into the system prompt at session start. The agent writes new memories there with the standard `Write` and `Edit` tools rather than a dedicated memory tool, so those tools must be enabled for the agent to save memories"。关闭：settings 里 `autoMemoryEnabled: false` 或 env `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`。[SDK-CCF]
- 多租户警告（逐字）："Do not rely on default `query()` options for multi-tenant isolation. Because the inputs above are read regardless of `settingSources`, an SDK process can pick up host-level configuration and per-directory memory. For multi-tenant deployments, run each tenant in its own filesystem and set `settingSources: []` plus `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` in `env`." [SDK-CCF]
- 也可用 `systemPrompt` 直接注入上下文代替 CLAUDE.md。[SDK-CCF]
- 会话间持久化（resume/fork 的 session 机制）：只抓到页面 https://platform.claude.com/docs/en/agent-sdk/sessions 但未细读，会话持久化细节**未核实**。

### 3.2 Managed Agents memory stores（beta）

来源 [MA-MEM]，beta header `agent-memory-2026-07-22`（memory store 调用）；session 端点仍用 `managed-agents-2026-04-01`；两者不能同时发在 memory store 请求上（400）。不符合 ZDR（自托管 Managed Agents 除外）。

- 模型："A memory store is a workspace-scoped collection of text documents optimized for Claude." 每条 memory 有 `path`，可经 API 或 Console 直接读/改（调优、导入、导出）。创建 store 需 `name` + `description`，description 会传给 agent 告知内容。
- 挂载：session 创建时在 `resources` 里挂 `{"type":"memory_store","memory_store_id":...,"access":"read_write"|"read_only","instructions":"..."}`；**只能在创建时挂，不能对运行中的 session 增减**；`instructions` 上限 4,096 字符；每 session 最多 8 个 store。
- 访问方式：挂载为沙箱里 `/mnt/memory/<store 名 slug>/` 目录（实际路径看 resource 的 `mount_path`）；agent 用普通 agent toolset 的文件工具读写（不是专用 memory tool）；每个挂载的描述（显示名、路径、访问模式、description、instructions）"automatically added to the system prompt"。`/mnt/memory/` 其他路径写入失败（父目录只读）。`access` 在文件系统层强制。
- 大小限制：单条 memory ≤ 100 kB（约 25k tokens），一个 store 最多 10,000 条；"Structure memory as many small focused files, not a few large ones."；达到 10,000 条后新建失败，已有的仍可读写。
- 版本与审计：每次变更产生不可变 `memver_...` 版本；版本保留 30 天（活 memory 最近若干版本总是保留）；无专门 restore 接口，回滚=读旧版本再写回；`redact` 可从历史版本里抹内容但保留审计轨迹（当前 head 版本不可 redact）。乐观并发：更新可传 `content_sha256` 前置条件，不匹配则重读重试。
- 生命周期管理：`archive`（只读，不可再挂，不可 unarchive）、`delete`（连同 memories 和 versions）。
- 防膨胀官方建议："Use focused stores"（每用户一个、共享领域知识一个、项目一个）；及时修剪；store 增长过大时挂新 store、旧的改 `read_only`；写权限最小化。
- 安全（逐字警告）："Memory stores attach with `read_write` access by default. If the agent processes untrusted input (user-supplied prompts, fetched web content, or third-party tool output), a successful prompt injection could write malicious content into the store. Later sessions then read that content as trusted memory. Use `read_only` for reference material, shared lookups, and any store the agent does not need to modify."
- 自托管沙箱 [MA-SH]：store 在 worker 本地是副本，不是实时挂载；默认 15 秒同步间隔（工具调用后若超间隔则同步）；会话结束或空闲（默认 60 秒）后最终同步，最长 60 秒，未传完的改动丢失；优雅停止不会发送删除，agent 删掉的 memory 仍留在 store；每个目录有标记文件 `.anthropic-memory-store`，被改动/缺失且目录非空时 worker 不同步也不删目录。
- **Dreams**（research preview，header `dreaming-2026-04-21`）[MA-DREAM]：异步任务，输入一个 memory store + 1–100 个过去 session transcript，输出一个**新的、重组过的** memory store（合并重复、用最新值替换过期/被推翻的条目、提炼新洞见）；输入 store 永不被修改，可审阅后丢弃；可传 `instructions` 引导（偏综合而非行级编辑，"imperative directives that target specific lines ... generally produce no change"）；耗时几分钟到几小时。官方的动机："Agents write to their memory stores as they work, but these writes are local and incremental: over many sessions a memory store accumulates duplicates, contradictions, and stale entries."

---

## 4. Anthropic 工程博客中与 memory 直接相关的论述

### 4.1 Effective context engineering for AI agents [BLOG-CE]
- Structured note-taking（逐字）："Structured note-taking, or agentic memory, is a technique where the agent regularly writes notes persisted to memory outside of the context window. These notes get pulled back into the context window at later times." / "This strategy provides persistent memory with minimal overhead. Like Claude Code creating a to-do list, or your custom agent maintaining a NOTES.md file ..."
- Claude 玩 Pokémon 案例：无提示的情况下自发形成地图、成就、战斗策略笔记，上下文重置后读笔记继续数小时任务。
- 与 memory tool 的关系：随 Sonnet 4.5 发布 memory tool 公测，"makes it easier to store and consult information outside the context window through a file-based system"。
- Compaction 是"first lever"；"the art of compaction lies in the selection of what to keep versus what to discard"；先最大化召回再提精度；最轻的 compaction 是 tool result clearing。Claude Code 的 compaction 后"continue with this compressed context plus the five most recently accessed files"。
- Just-in-time / progressive disclosure：agent 维持轻量标识符（路径、查询、链接），运行时再用工具加载；"file sizes suggest complexity; naming conventions hint at purpose; timestamps can be a proxy for relevance"；Claude Code 是混合模式（CLAUDE.md 预加载，glob/grep 即时探索）。
- 选择指南："Compaction maintains conversational flow for tasks requiring extensive back-and-forth; Note-taking excels for iterative development with clear milestones; Multi-agent architectures handle complex research and analysis where parallel exploration pays dividends."

### 4.2 How we built our multi-agent research system [BLOG-MA]
- LeadResearcher 先思考并"saving its plan to Memory to persist the context, since if the context window exceeds 200,000 tokens it will be truncated and it is important to retain the plan"。
- 长对话管理：agents 完成一个阶段后"summarize completed work phases and store essential information in external memory before proceeding to new tasks"；接近上限时可派生干净上下文的新 subagent 并经"careful handoffs"保持连续；可从 memory 取回研究计划。
- 产物外置："Subagent output to a filesystem to minimize the 'game of telephone'"：subagent 把工作存到外部系统，只回传轻量引用给协调者，避免多级转述造成信息损失并减少 token 开销。

### 4.3 Effective harnesses for long-running agents [BLOG-LR]
- 问题：每个新会话"begins with no memory of what came before"；仅靠 compaction 不够（"doesn't always pass perfectly clear instructions to the next agent"）。
- 方案：initializer agent（第一次会话建 `init.sh`、`claude-progress.txt`、初始 git commit、200+ 项的 feature list，初始全标 failing）+ coding agent（每次一个 feature，结束时提交 git 并写 progress 文件）。
- 关键洞见：靠 `claude-progress.txt` + git 历史让新上下文快速了解状态；每个会话开头固定流程：`pwd` → 读 git log 和 progress → 读 feature list 选最高优先级未完成项 → 跑 init.sh 做基础端到端验证。
- 格式选择（逐字）："we landed on using JSON for this, as the model is less likely to inappropriately change or overwrite JSON files compared to Markdown files."，并对 feature list 只允许改 `passes` 字段，用强措辞（"It is unacceptable to remove or edit tests ..."）。
- 失败模式：一次做太多；后期实例看到已有进展就宣布完工；未端到端测试就标记完成。

---

## 5. claude.ai 聊天产品的 memory（简述）

来源 [HC-MEM]（帮助中心，抓取日显示 "Updated this week"）。

- 两个能力：**搜索过往对话**（RAG，在对话中显示为 tool call；付费计划；范围=项目外所有聊天 + 各项目内部聊天，项目内搜索限于该项目；设置里可关）和 **memory**（从聊天生成）。
- memory 存储形式："Claude saves memory as a set of individual topics as you chat, rather than summarizing conversations after they end." 按主题存，边聊边存，也可说 "remember this" 直接存。（早期产品是定期合成的摘要；本页现描述为按主题存，旧形态未核实。）
- 项目级记忆：每个 project 有独立 memory；项目内工作时使用项目 memory + 项目外聊天的账户 memory，但不用其他项目的 memory；新 memory 存到项目；可在项目页关闭 "Use account memory" 以完全隔离。
- 用户可编辑：Settings > Your Claude > Manage，所有 memory 以 Topics 列表呈现，可读、编辑、删除；也可在聊天里让 Claude 记/改/忘；改动对之后所有对话生效。
- 控制：暂停（保留但不用不新增）/重置（永久删除全部含项目 memory）；单个聊天可关 memory（须在首条消息前，之后不能改）；Incognito 聊天不进 memory 也不进历史。
- 敏感信息：默认不存健康、种族、宗教、政治、性别认同等话题，可选开启，开启后每次保存会有提示，关闭则已存的敏感条目被删除；"Some information is never saved to memory, even if you ask. This includes government ID numbers, criminal history, financial account numbers, and immigration status."
- 过期/保留：会话被删除后，由其生成的 memory 条目不会被移除，但可单独删；组织设置了数据保留期时，超过保留期未更新的 memory 条目会被删除（项目 memory 除外）；所有 memory 数据包含在数据导出里。
- Team/Enterprise：owner 控制是否可用；memory 在 Chat 与云端 Cowork 之间共享，本地 Cowork 不用。
- 实现细节（检索算法、摘要生成频率等）官方未公开：**未核实**。

---

## 6. 值得 xpi-memory 借鉴的设计点与已知坑

1. **"索引 + 主题文件"两级结构，索引硬限额且写入时即时校验。** Claude Code 把 `MEMORY.md` 当每行一条的目录，启动只载前 200 行/25KB，细节放 topic 文件按需读；每次写入后程序量尺寸，接近上限就提醒、超限则写入成功但返回错误要求重写（因为超出部分下次加载会被丢）。早期是静默截断，后来改为显式错误。xpi-memory 应从第一天就做"超限即显式反馈"而不是静默截断。[CC-MEM][CC-CL]
2. **四类型分类 + "只记推不出来的东西"。** `user / feedback / project / reference`，并明确排除"能从代码库推出的"（架构、路径、debug 修复）和 CLAUDE.md 已有的内容。这是控制噪声与过期的主要手段。[CC-MEM]
3. **指令层与记忆层分开：人写的 CLAUDE.md（可版本控制、层级累加）vs Claude 写的 auto memory（机器本地、默认不入库）。** 两者都是 context 而非强制配置，真正的强制要用 hook/权限。xpi 应在文档里同样声明"memory 不是执行层"。[CC-MEM]
4. **条件加载（`paths` glob rules）与按需加载（子目录 CLAUDE.md）是控制上下文成本的核心；但它们不跨 compaction。** compaction 后只有根 CLAUDE.md、无 `paths` 的 rules 和 auto memory 从磁盘重新注入，其余作为历史被摘要掉。xpi 的 compaction 实现要显式规定"哪些 memory 来源在压缩后重新注入"，并给 conditional memory 一个重新加载的路径。[CC-CTX][CC-MEM]
5. **自动写入时间戳并在读回时给 Claude 看年龄。** Claude Code 在 memory 文件写入时自动写 `modified` ISO 8601 frontmatter，读回时带 age note；但 age note 曾因每次请求内容变化破坏 prompt cache（已修复）。启示：新鲜度信息要稳定、不随请求变化，否则打爆缓存。官方没有自动淘汰过期条目的机制，靠模型在写 MEMORY.md 时"merge or drop stale entries"和用户审计。[CC-MEM][CC-CL]
6. **memory 是投毒面。** 官方三处明确警告：Managed Agents 的 read_write store 可被 prompt injection 写入恶意内容并在之后被当成可信记忆读回，建议默认 read_only；Claude Code 对 MEMORY.md/召回笔记做不可见字符和仿冒标签的中和；仓库提供的 settings 选定的 memory 目录在严格模式下不加载不写入（防恶意仓库把记忆目录指向别处）。xpi-memory 应：对读回内容做 sanitize，项目内配置不得悄悄改 memory 目录，不可信输入处理场景下提供只读模式。[MA-MEM][CC-CL][CC-MEM]
7. **memory tool 的路径安全要写成强制清单。** 前缀校验 + 规范化 + realpath 防符号链接逃逸 + 拒绝 `../` 与 URL 编码穿越 + 禁止删/改名根目录；官方 TS 实现用 `.tmp-<pid>-<uuid>` + fsync + rename 原子写。xpi 若暴露 memory 文件工具，直接照这套做，并给 `create` 已存在的路径选定语义（官方说 Claude 的工具描述写的是"创建或覆盖"，因此覆盖是更不容易让模型困惑的实现）。[API-MEM][SDK-TS]
8. **API memory tool 的"开头必须先 view 记忆目录"协议 + "ASSUME INTERRUPTION"提示。** 这段注入的 system prompt 是让模型主动读写 memory 的关键，可逐字参考（见 2.3）；与之配套的是 context editing 在临近清理阈值时提示模型先存档。xpi 在 compaction 或清理 tool result 之前应有同类"存档前预警"。[API-MEM][API-CE]
9. **多会话长任务用结构化进度文件 + git，而不是只靠 compaction；机器可改的状态用 JSON。** feature list 的 `passes` 字段 JSON 比 Markdown 更不易被模型误改；固定的会话开场流程（读 progress、读 git log、跑冒烟测试）；一次一个 feature、端到端验证后才标完成。适合 xpi-memory 的"任务态记忆"与"偏好/知识记忆"分开设计。[BLOG-LR][API-MEM]
10. **周期性整理（dreaming）：写入是局部增量的，必然积累重复、矛盾、过期。** Managed Agents 的方案是离线任务读旧 store + 过往 transcript，产出新 store，不改输入，可审阅后切换。xpi 可借鉴"整理产出新副本再人工/自动切换、原件不动"的做法，而不是原地改写。另有版本化（不可变版本、30 天保留、redact、`content_sha256` 乐观并发）可借鉴用于审计与回滚。[MA-DREAM][MA-MEM]
11. **规模约束与拆分原则。** 单条 memory ≤ 100 kB、store ≤ 10,000 条、每 session ≤ 8 个 store、CLAUDE.md 推荐 ≤ 200 行；官方一致的建议是"many small focused files"+ 多个职责单一的 store（每用户/共享知识/项目）+ 旧 store 转只读。作用域层级用目录而不是单一大文件表达（subagent 的 user/project/local 三级即此理）。[MA-MEM][CC-MEM][CC-SUB]
12. **已知坑：** (a) CLAUDE.md 多层内容冲突时模型"任意选一个"，无硬优先级——xpi 若要优先级必须自己实现并写进文档；(b) Agent SDK 默认会读宿主机 auto memory，多租户必须 `settingSources: []` + 禁用 auto memory；(c) 自托管同步型 store 有最长 60 秒的丢失窗口，且优雅停止不传播删除；(d) 符号链接 CLAUDE.md 时 Edit/Write 工具拒绝写入，需写目标文件；(e) auto memory 目录由 git 仓库派生，所有 worktree 共享，写入并发需考虑；(f) 会话/transcript 有清理周期而 memory 文件不受其影响，会无限长大，需要自己的清理策略。[SDK-CCF][MA-SH][CC-MEM]

---

## 附：未核实 / 未取得的内容

- Claude Code auto memory 实际注入的 system prompt 原文（如何指示 Claude 写笔记、何时召回、"Recalled N memories"的召回机制/算法/排序）：官方文档未公开，仅能从文档和 changelog 看到行为描述；闭源，未核实。
- 读回 memory 时 "age note" 的具体文案、阈值：仅确认存在，未核实。
- Agent SDK 的会话持久化（resume/fork/session 存储）细节：未细读，未核实。
- anthropic-sdk-python 中 `BetaAbstractMemoryTool` / `BetaLocalFilesystemMemoryTool` 的 Python 实现细节：只读了 TS 源码（clone 于 commit 554d74b），Python 版本未核实（文档称功能对等，但未逐行比对）。
- claude.ai memory 的底层检索/摘要实现，以及早期"可编辑记忆摘要"产品形态与现在"按主题"形态的差异：帮助中心只描述现状，历史未核实。另外 https://www.anthropic.com/news/memory（抓取的是"Bringing memory to teams"）未细读。
- Claude Code changelog 中 `Recalled`/`extraction` 相关条目只做了关键词检索，未通读全文。
