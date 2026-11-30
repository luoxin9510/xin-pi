# 05 Anthropic / Claude 一方的"精确加载"做法调研

调研日期 2026-11-29。只用一手资料（platform.claude.com 文档、code.claude.com 文档、anthropic.com/engineering 博客）。引文为英文原文逐字；"未核实"表示没在一手页面里找到。

URL 缩写（下文每条事实后面括号里是缩写，完整 URL 在这里）：

- [TS] https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-search-tool
- [TSC] https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-use-with-prompt-caching
- [PTC] https://platform.claude.com/docs/en/agents-and-tools/tool-use/programmatic-tool-calling
- [DEF] https://platform.claude.com/docs/en/agents-and-tools/tool-use/define-tools
- [MCPC] https://platform.claude.com/docs/en/agents-and-tools/mcp-connector
- [ADV] https://www.anthropic.com/engineering/advanced-tool-use
- [CEM] https://www.anthropic.com/engineering/code-execution-with-mcp
- [SK-OV] https://platform.claude.com/docs/en/agents-and-tools/agent-skills/overview
- [SK-BP] https://platform.claude.com/docs/en/agents-and-tools/agent-skills/best-practices
- [SK-BLOG] https://www.anthropic.com/engineering/equipping-agents-for-the-real-world-with-agent-skills
- [CC-MCP] https://code.claude.com/docs/en/mcp
- [CC-SK] https://code.claude.com/docs/en/skills
- [CC-MEM] https://code.claude.com/docs/en/memory
- [CC-CTX] https://code.claude.com/docs/en/context-window
- [CC-COST] https://code.claude.com/docs/en/costs
- [CC-PC] https://code.claude.com/docs/en/prompt-caching
- [API-PC] https://platform.claude.com/docs/en/build-with-claude/prompt-caching
- [WTA] https://www.anthropic.com/engineering/writing-tools-for-agents
- [CTX] https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents

---

## 1. Tool Search Tool（API）

**常驻什么**
- 只有 tool search 工具本身，加上没标 `defer_loading` 的工具。"Initially, Claude's context contains only the tool search tool and any non-deferred tools." [TS]
- 至少一个工具必须不延迟："At least one tool, normally the tool search tool itself, must stay non-deferred." 给搜索工具自己设 `defer_loading: true` 会 400。[TS]
- 官方建议常驻 3–5 个最常用工具："Keep your 3–5 most frequently used tools non-deferred so Claude can call them without searching first." [TS]；博客同："Keep your three to five most-used tools always loaded, defer the rest." [ADV]
- 建议在 system prompt 里加一段工具类别说明："Add a system prompt section describing available tool categories: 'You can search for tools to interact with Slack, GitHub, and Jira.'" [TS]

**什么触发加载**
- 模型调用搜索工具。两个变体：`tool_search_tool_regex_20251119`（模型写 Python `re.search()` 正则，大小写不敏感，模式最长 200 字符）和 `tool_search_tool_bm25_20251119`（自然语言，查询最长 500 字符）。[TS]
- 搜索范围："Both tool search variants (`regex` and `bm25`) search tool names, descriptions, argument names, and argument descriptions." [TS]
- 也可自写搜索（embedding 等）：自定义工具返回 `tool_reference` 块，"Every tool referenced must have a corresponding tool definition in the top-level `tools` parameter, normally with `defer_loading: true`." [TS]

**加载时给多少**
- 默认返回最多 5 个："The API runs the search and returns the matching tools as `tool_reference` blocks (up to 5 by default, although Claude can set a `limit` in its search input)." `limit` 范围 1 到 10,000。[TS]
- 返回的是 `tool_reference` 块，API 自动展开成完整定义（含 `input_examples`）："The API automatically expands these references into full tool definitions." "when Claude discovers a deferred tool, the API expands its `input_examples` along with its definition." [TS]
- 完整定义每次请求仍要全量发给 API（服务端要用来搜索和展开），只是不进上下文："`defer_loading` controls what enters the context window, not what you send in the request: You still send every tool's full definition in the `tools` array on every request, including the deferred ones." [TS]
- 展开后的引用留在历史里，之后轮次不用重搜："Claude can reuse discovered tools in later turns without re-searching." [TS]
- 没命中返回空 `tool_references` 数组，不是错误。[TS]
- 上限：每请求最多 10,000 个延迟工具。[TS]

**prompt cache 影响**
- "Internally, the API excludes deferred tools from the system-prompt prefix. When Claude discovers a deferred tool through tool search, the API appends a `tool_reference` block inline in the conversation, then expands it into the full tool definition before passing it to Claude." [TS]
- "Deferred tools are not included in the system-prompt prefix. ... The prefix is untouched, so prompt caching is preserved." "You can start a conversation with a small set of always-loaded tools (cached), let the model discover additional tools as needed, and keep the same cache hit across every turn." [TSC]
- 博客："Tool Search Tool doesn't break prompt caching because deferred tools are excluded from the initial prompt entirely." [ADV]
- 约束：`defer_loading: true` 的工具不能带 `cache_control`（400），断点放在非延迟工具上。[TS]
- strict mode 的语法按完整工具列表构建，所以 defer 不会触发重新编译语法。[TS]

**MCP toolset 的 defer 配置**
- 不在单个工具上设，而是在 `mcp_toolset` 上："set it once on the `mcp_toolset` entry's `default_config` for the whole server, or per tool in its `configs`." [TS]
- 示例（整台 server 延迟，只常驻 `search_files`）：`"default_config": {"defer_loading": true}, "configs": {"search_files": {"defer_loading": false}}`。[ADV][MCPC]

**官方数字**
- 五个 server（GitHub 35 个工具 ~26K、Slack 11 个 ~21K、Sentry 5 个 ~3K、Grafana 5 个 ~3K、Splunk 2 个 ~2K）共 58 个工具约 55K tokens；"At Anthropic, we've seen tool definitions consume 134K tokens before optimization." [ADV]
- 只载搜索工具约 500 tokens，发现 3–5 个工具约 3K，总约 8.7K，对比传统约 77K："This represents an 85% reduction in token usage"。[ADV]
- 准确率：Opus 4 从 49% 升到 74%，Opus 4.5 从 79.5% 升到 88.1%。[ADV]
- 选择准确率拐点："Claude's ability to pick the right tool degrades once you exceed 30–50 available tools." [TS]
- 官方文档表述："Tool search typically reduces this by over 85 percent, loading only the 3–5 tools Claude needs for a given request." [TS]

**适用规模**
- 用：10+ 工具；定义超 10k tokens；选择准确率下降；聚合多 MCP server（200+ 工具）；工具库在增长。[TS][ADV]
- 不用："fewer than 10 tools, every tool is used in every request, or your tool definitions are small (less than 100 tokens total)." [TS]
- 命名建议："Use consistent namespacing in tool names: prefix by service or resource (for example, `github_`, `slack_`) so one search matches the whole group." "Use keywords in descriptions that match how users describe tasks." "Monitor which tools Claude discovers to refine your descriptions." [TS]
- 反例/正例（博客）：好 `search_customer_orders` + 详细描述；差 `query_db_orders` + "Execute order query"。[ADV]

---

## 2. Programmatic Tool Calling（API）

**常驻什么**
- code execution 工具（需 `code_execution_20260120` 或更新版本；Haiku 4.5 接受该版本但不支持 PTC）+ 被标成可由代码调用的工具的定义。[PTC]
- 工具以"异步 Python 函数"呈现给模型的代码："Tools that allow a code execution caller are exposed to Claude's code as async Python functions, so Claude can run them in parallel with `asyncio.gather`. Each function takes a single dict of arguments and returns a string". [PTC]

**什么触发**
- 给工具加 `allowed_callers`：`["direct"]`（默认）、`["code_execution_20260120"]`、或两者都有。官方建议二选一："Choose either `["direct"]` or `["code_execution_20260120"]` for each tool rather than enabling both, as this provides clearer guidance to Claude". [PTC]
- `allowed_callers` 只是引导不是安全边界："it is not a hard API-level block on direct calls ... Do not rely on `allowed_callers` as a security boundary." [PTC]
- 响应里每个 `tool_use` 带 `caller` 字段，程序化调用的 `caller.tool_id` 指向发起的 `server_tool_use`。[PTC]

**加载时给多少（结果去哪）**
- 流程："When a tool function is called, code execution pauses and the API returns a `tool_use` block. You provide the tool result, and code execution continues (intermediate results are not loaded into Claude's context window)." [PTC]
- 计费口径："Tool results from programmatic calls do not count toward your input/output token usage. Only the final code execution result and Claude's response count." [PTC]
- 只有代码最终输出（stdout）进模型。[ADV][PTC]

**官方数字**
- 复杂研究任务平均 token 从 43,588 降到 27,297，"a 37% reduction"；内部知识检索 25.6% → 28.5%，GIA 基准 46.5% → 51.2%。[ADV]
- 预算合规例子：20 人 2,000+ 条费用行（50KB+），"reducing consumption from 200KB of raw expense data to just 1KB of results"。[ADV]
- BrowseComp / DeepSearchQA 上叠加 PTC：平均提升 11%，输入 token 少 24%。[PTC]
- 延迟：20+ 次调用在一个代码块里，"you eliminate 19+ inference passes"。[ADV]
- 超时：工具结果 4 分钟内没回，代码里抛 `TimeoutError`。[PTC]

**适合 / 不适合**
- 强适合："Fan-out or parallel operations across many items"、"Large tool results that can be filtered, aggregated, or summarized before reaching Claude's context"、"Agentic search and retrieval". [PTC]
- 弱适合："Strictly sequential workflows where each call depends on Claude reasoning over the previous result"；"A small number of tool calls with small responses, especially on the first turn"；"Tools that require immediate user feedback between calls". [PTC]
- 博客的补充：适合 3+ 个依赖调用、过滤排序、并行 50 个端点；不适合单次调用、需要模型看全部中间结果。适合 opt-in 的工具："Tools that can run in parallel (independent operations)"、"Operations safe to retry (idempotent)". [ADV]
- 官方："Programmatic tool calling trades a small fixed overhead (container startup, script generation) for large savings on tool-result tokens and model round trips." 拿不准就实测："measure billed input tokens with and without `allowed_callers`". [PTC]

**对工具文档的要求（直接相关 codemode）**
- "Provide detailed descriptions of your tool's output format in the tool description. If you specify that the tool returns JSON, Claude attempts to deserialize and process the result in code. The more detail you provide about the output schema, the better Claude can handle the response programmatically." [PTC]
- 最佳实践三条："Provide detailed output descriptions", "Return structured data: JSON or other machine-readable formats work best", "Keep responses concise". [PTC]
- 博客示例在 description 里写 `Returns:` 段，逐字段列类型：`id (str)`, `total (float)`, `status (str): One of 'pending', 'shipped', 'delivered'`, `items (list): Array of {sku, quantity, price}`. [ADV]
- 为什么有效："Claude is trained on large amounts of code, so presenting tools as callable Python functions lets it use that strength". [PTC]
- 限制：`strict: true` 的工具不支持 PTC；不能用 `tool_choice` 强制程序化调用；递归 `$ref` 的 schema 不能开 PTC。[PTC]
- 自实现替代方案：官方明说这是"a generalizable pattern that can also be implemented on your own infrastructure"，并比较了"client-side direct execution"（风险：运行不受沙箱保护的代码）与"self-managed sandboxed execution"。[PTC]

---

## 3. Tool Use Examples（`input_examples`）

**常驻什么**：例子随工具定义一起进 prompt，所以每个例子都是常驻 token（工具被延迟时则随展开一起加载）。[DEF][TS]

**格式**：工具定义里的可选字段 `input_examples`，"an array of example input objects"，"Each example must be valid according to the tool's `input_schema`". API 通常对不合法例子返回 400，但带 `pattern` 的 schema 可能跳过检查，让模型看到不合法例子。[DEF]

**token 成本**："Each example adds input tokens: about 100 for an example with a few flat values and about 200 for one with nested objects." [DEF]

**数量与写法**（博客）："Keep it concise: 1-5 examples per tool"；"Use realistic data (real city names, plausible prices, not 'string' or 'value')"；"Show variety with minimal, partial, and full specification patterns"；"Focus on ambiguity (only add examples where correct usage isn't obvious from schema)". [ADV]

**官方数字**："In our own internal testing, tool use examples improved accuracy from 72% to 90% on complex parameter handling." [ADV]

**什么时候有用**
- 解决 schema 表达不了的东西："JSON schemas define what's structurally valid, but can't express usage patterns: when to include optional parameters, which combinations make sense, or what conventions your API expects." [ADV]
- 有用：深层嵌套、可选参数多且"包含模式"重要、领域约定（日期格式 `YYYY-MM-DD`、ID 形如 `USR-XXXXX`、label 用 kebab-case）、相似工具需区分（`create_ticket` vs `create_incident`）。[ADV]
- 没用：单参数简单工具、URL/邮箱等模型已懂的格式、能用 JSON Schema 约束解决的校验。[ADV]
- 优先级：描述优先，例子补充："Prioritize descriptions, but consider using `input_examples` for complex tools." 描述应该"at least 3–4 sentences for each tool description"，"This is by far the most important factor in tool performance." [DEF]

---

## 4. 博客 "Introducing advanced tool use" 的组合论述

来源 [ADV]（2025-11-24）。

- 三件事分别对应三类瓶颈："Context bloat from tool definitions → Tool Search Tool; Large intermediate results polluting context → Programmatic Tool Calling; Parameter errors and malformed calls → Tool Use Examples".
- 先解决最大瓶颈，再叠加："Not every agent needs to use all three features for a given task. Start with your biggest bottleneck".
- 互补："Tool Search Tool ensures the right tools are found, Programmatic Tool Calling ensures efficient execution, and Tool Use Examples ensure correct invocation."
- 前提：代码适合做编排，推理适合做判断，"Agents need the flexibility to choose between code execution and inference based on the task at hand."
- 引用到 Cloudflare Code Mode 与 "Code Execution as MCP" 为灵感来源。
- Claude for Excel 用 PTC 读写上千行表格而不撑爆上下文。
- 三者组合的接口交汇点：延迟工具展开时 `input_examples` 一并展开 [TS]；要给 PTC 用的工具，描述里要写返回格式 [ADV]；命名空间对搜索命中很关键 [DEF][TS]。

---

## 5. 博客 "Code execution with MCP"（codemode 最直接的参照）

来源 [CEM]（2025-11-04）。

**核心做法**："a solution is to present MCP servers as code APIs rather than direct tool calls. The agent can then write code to interact with MCP servers."

**常驻什么**：几乎只有"怎么探索文件系统/怎么调 search_tools"的说明；工具定义本身不常驻。

**什么触发加载**
- 文件树形式："generate a file tree of all available tools from connected MCP servers"，每个工具一个文件（`./servers/google-drive/getDocument.ts`），文件里有 `interface` 类型 + 一句注释 + 薄封装调用 `callMCPTool`。
- "The agent discovers tools by exploring the filesystem: listing the ./servers/ directory to find available servers ..., then reading the specific tool files it needs ... This lets the agent load only the definitions it needs for the current task."
- 替代方案：加一个 `search_tools` 工具；"Including a detail level parameter in the search_tools tool that allows the agent to select the level of detail required (such as name only, name and description, or the full definition with schemas) also helps the agent conserve context and find tools efficiently."

**加载时给多少**：模型自己选，三档 detail（name only / name+description / 完整含 schema）。

**官方数字**："This reduces the token usage from 150,000 tokens to 2,000 tokens—a time and cost saving of 98.7%."

**其他要点**
- 大数据在代码里过滤，只打印少量：1 万行表格，代码里 `filter` 后"console.log(pendingOrders.slice(0, 5))"，"The agent sees five rows instead of 10,000."
- 控制流（循环、条件、轮询）放在代码里，也省"time to first token"。
- 隐私："intermediate results stay in the execution environment by default. ... the agent only sees what you explicitly log or return"；还可以在 harness 里对 PII 做 tokenize。
- 状态与 skills：可把数据写到 `./workspace/` 文件；可把成功的代码存成函数（`./skills/save-sheet-as-csv.ts`），"Adding a SKILL.md file to these saved functions creates a structured skill that models can reference and use. Over time, this allows your agent to build a toolbox of higher-level capabilities".
- 代价提醒："code execution introduces its own complexity. Running agent-generated code requires a secure execution environment with appropriate sandboxing, resource limits, and monitoring."
- 引用 Cloudflare 的 "Code Mode" 为同样发现。

---

## 6. Agent Skills 渐进披露三层

**常驻什么（Level 1）**
- 每个 skill 的 `name` + `description`，进 system prompt。约 "~100 tokens per Skill"。"This lightweight approach means you can install many Skills without context penalty: until a Skill is triggered, only its name and description occupy context." [SK-OV]
- `name` 最长 64 字符，小写字母/数字/连字符。[SK-BP]；description 的字符上限文档里另有规定，我只在 [SK-OV] 看到 name 的 64 限制，description 的 1024 上限**未核实**（grep 无命中）。

**什么触发加载（Level 2）**
- 请求匹配 description："When you request something that matches a Skill's description, Claude reads `SKILL.md` from the filesystem using bash. Only then does this content enter the context window." [SK-OV]
- 量级："Under 5k tokens" 的 SKILL.md 正文；最佳实践："Keep the `SKILL.md` body under 500 lines for optimal performance." [SK-OV][SK-BP]

**Level 3：附带文件与脚本**
- "Reference files load into context when read. Scripts run through bash, and only their output enters context." 成本："None until accessed". [SK-OV]
- 脚本不读入上下文的原话："When Claude runs `validate_form.py`, the script's code never loads into the context window. Only its output (such as 'Validation passed' or a specific error message) consumes tokens, which makes scripts far more efficient than having Claude generate equivalent code during the task." [SK-OV]
- 博客："Claude can run this script without loading either the script or the PDF into context." [SK-BLOG]
- "Skills can include comprehensive API documentation, large datasets, or extensive examples. There's no context penalty for bundled content that isn't used." [SK-OV]

**description 怎么写才被正确触发（官方 best practices）** [SK-BP]
- "The `description` field makes Skill discovery possible and should include both what the Skill does and when to use it."
- "Always write in third person. The description is injected into the system prompt, and inconsistent point-of-view can cause discovery problems."（好："Processes Excel files and generates reports"；差："I can help you process Excel files"。）
- "Be specific and include key terms. Include both what the Skill does and specific triggers/contexts for when to use it."
- "Claude uses it to choose the right Skill from potentially 100+ available Skills."
- 官方示例 description 形如 `pdf-processing - Extract text and tables from PDF files, fill forms, merge documents. Use when working with PDF files or when the user mentions PDFs, forms, or document extraction.` [SK-OV]

**披露结构的写法** [SK-BP]
- 引用只走一层："Keep references one level deep from `SKILL.md`." 原因："When encountering nested references, Claude might use commands such as `head -100` to preview content rather than reading entire files, resulting in incomplete information."
- 超 100 行的参考文件顶部要有目录，让部分读取时也能看到全貌。
- 文件名要语义化（`form_validation_rules.md` 而非 `doc2.md`），目录按领域组织（`reference/finance.md`）。
- "Prefer scripts for deterministic operations"；简洁："The context window is a public good."；默认假设："Claude is already very smart"，只加模型没有的信息。

**博客的三层表述** [SK-BLOG]：元数据是"the first level of progressive disclosure"，正文是第二层，捆绑文件是"the third level (and beyond)"，"the amount of context that can be bundled into a skill is effectively unbounded."

---

## 7. Claude Code 侧

### 7.1 MCP 工具延迟加载（tool search）
- **常驻**：只有工具名和 server instructions。"Only tool names and server instructions load at session start, so adding more MCP servers has minimal impact on your context window." [CC-MCP]
- **默认开**，`ENABLE_TOOL_SEARCH` 取值：未设/`true` 全部延迟；`auto` 当延迟工具定义总量到上下文窗口 10% 才启用（"Tools that would otherwise be deferred load upfront while their definitions total under 10% of the context window"）；`auto:N` 自定义百分比（0–100，如 `auto:5`）；`false` 全部预加载。[CC-MCP]
- **例外**：server 配置 `alwaysLoad: true` 或工具 `_meta` 里 `"anthropic/alwaysLoad": true` 让工具常驻；"Use this for a small number of tools that Claude needs on every turn, since each upfront tool consumes context". [CC-MCP]
- **描述截断**：server instructions 和预加载工具描述最长 4,096 字符；经搜索加载的工具描述最长 16,384 字符。"put critical details near the start. When tool search matches Claude's query against a tool's description, it reads only the part within the shorter limit, so put the words Claude would search for near the start too." 可用 `CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH` 改。[CC-MCP]
- **server instructions 的作用**："Server instructions help Claude understand when to search for your tools, similar to how skills work." [CC-MCP]
- **搜索工具名叫 `ToolSearch`**；`permissions.deny: ["ToolSearch"]` 则 MCP 工具改为预加载。[CC-MCP]
- 先决条件：模型需支持（Sonnet 4 / Opus 4 / Haiku 4.5 及更新）；网关须转发 `defer_loading` 与 `tool_reference` 块，失败时 v2.1.305+ 可自动退回无 tool search 重试。[CC-MCP]
- 成本页："MCP tool definitions are deferred by default ... so only tool names and server instructions enter context until Claude uses a specific tool." 且"Prefer CLI tools when available ... they don't add any per-tool listing." [CC-COST]
- 上下文窗口页给的示例数字：开局 MCP tool names 约 120 tokens、skill descriptions 约 450 tokens、system prompt 4,200 tokens（示意值，"The counts are illustrative"）。[CC-CTX]

### 7.2 Skills 列表预算
- **常驻**：所有 skill 的名字 + 描述（描述受预算限制）。"The listing always contains every skill name, but if you have many skills, Claude Code drops some descriptions to fit the listing's character budget". [CC-SK]
- **预算**："The budget scales at 1% of the model's context window. When the listing overflows, Claude Code drops descriptions starting with the skills you invoke least". 调整：`skillListingBudgetFraction`（如 `0.02`=2%）或环境变量 `SLASH_COMMAND_TOOL_CHAR_BUDGET`（固定字符数）；`skillOverrides` 里设 `"name-only"` 让低优先 skill 只列名字。[CC-SK]
- **单条上限**："the combined `description` and `when_to_use` text is truncated at 1,536 characters in the skill listing"，可由 `skillListingMaxDescChars` 改；"Put the key use case first". [CC-SK]
- **完全不进上下文**：`disable-model-invocation: true` → "Description not in context, full skill loads when invoked". [CC-SK]
- **触发后**：正文以单条消息进入对话并留在里面，不再重读文件；"When Claude re-invokes a skill whose rendered content is identical to the copy already in context, Claude Code adds a short note that the skill is already loaded rather than a second copy". [CC-SK]
- **压缩后**：每个 skill 最多保留 5,000 tokens，合计 25,000 tokens，"Truncation keeps the start of the file, so put the most important instructions near the top". [CC-SK][CC-CTX]
- `context: fork`：skill 在独立 subagent 上下文跑，看不到对话历史。[CC-SK]

### 7.3 规则与 CLAUDE.md 的按需加载
- `.claude/rules/*.md` 带 `paths:` frontmatter（glob）则条件加载："A path-scoped rule loads when Claude uses the Read, Write, or Edit tool on a matching file." 也包括 `cat`/`head` 单文件读。[CC-MEM]
- 子目录 CLAUDE.md："Instead of loading them at launch, Claude Code loads each one once Claude reads, writes, or edits another file in that subdirectory." [CC-MEM]
- 建议每个 CLAUDE.md 小于 200 行；"Move instructions that matter for only part of the codebase into path-scoped rules"；`@import` 不省上下文（"imported files load together with the CLAUDE.md that imports them"）。[CC-MEM]
- 按需加载的文件有单文件大小上限，超了只给开头加一条"用 Read 读剩下的"的提示；具体上限数值本次**未核实**（页面只给了章节名 "Claude ignores the end of my subdirectory CLAUDE.md"，未抄到数字）。[CC-MEM]
- 自动记忆 `MEMORY.md`：开局只载前 200 行或 25KB，主题文件不启动加载，"Claude reads them on demand using its standard file tools". [CC-MEM]
- 压缩行为：项目根 CLAUDE.md 压缩后从磁盘重新注入；`paths:` 规则和子目录 CLAUDE.md 是进了消息历史的，压缩会被一起总结掉，之后需要再次触发加载。"If a rule must persist across compaction, drop the `paths:` frontmatter or move it to the project-root CLAUDE.md." [CC-CTX]

### 7.4 Subagent 隔离
- "a subagent handles the research in its own separate context window, so the large file reads stay out of yours. Only the summary and a small metadata trailer come back." 示例里子代理用了 9,890 tokens 自己的上下文，回主线只有 420 tokens 摘要。[CC-CTX]
- 内置 Explore/Plan 子代理"start without CLAUDE.md and git status to keep their context small". [CC-SK]
- "Delegate verbose operations to subagents ... so the verbose output stays in the subagent's context while only a summary returns". [CC-COST]
- 缓存：子代理有自己的 system prompt 和工具集，首次请求不读父缓存；父缓存不受影响（子代理调用和结果只是追加）；fork 则继承父的 system prompt、工具和历史，首请求读父缓存。[CC-PC]

### 7.5 大输出落盘只留预览/路径
- MCP：默认上限 25,000 tokens（`MAX_MCP_OUTPUT_TOKENS`）；超限时 "Claude Code saves it to a file and replaces it in the conversation with a message that names the file path, so Claude reads the file when it needs the content."；文本结果超过 50,000 字符也落盘（与 token 数无关）；10,000 tokens 起转录视图警告；server 作者可用 `_meta["anthropic/maxResultSizeChars"]` 提高到最多 500,000 字符。[CC-MCP]
- 错误结果超约 11,000 字符，只保留前 5,000 和后 5,000 字符，中间留一个说明删了多少字符的标记。[CC-MCP]
- 通用建议：hook 预处理，"Instead of Claude reading a 10,000-line log file to find errors, a hook can grep for `ERROR` and return only matching lines, reducing context from tens of thousands of tokens to hundreds." [CC-COST]
- Bash 工具输出的落盘/预览机制：本次**未核实**（只确认了 MCP 路径）。

---

## 8. Prompt caching 与"按需加载要追加"

**前缀顺序**："Prompt caching covers the full prefix: `tools`, `system`, and `messages` (in that order), up to and including the block designated with `cache_control`." [API-PC]

**失效表**（官方 invalidation 表，节选）[TSC][API-PC]
| 改动 | 失效范围 |
| --- | --- |
| 修改工具定义（名称、描述、参数） | 整个缓存（tools、system、messages）|
| 开关 web search / citations | system 与 messages |
| 改 `tool_choice` | messages |
| 改 `disable_parallel_tool_use` | messages |
| 图片出现/消失 | messages |
| 改 thinking 参数 | messages 总是失效，部分模型 tools/system 也失效 |

"The cache follows a prefix hierarchy (`tools` → `system` → `messages`), so a change at one level invalidates that level and everything after it". [TSC]

**由此推出按需加载的依据（官方原文）**
- tool search：延迟工具不进前缀，发现时以 `tool_reference` 追加在对话里，前缀不动。[TS][TSC]
- Claude Code 的缓存页："Each request ... New content is appended at the end, which means most of each request is identical to the one before it." "Plan mode and skill loading, for example, append their instructions as conversation messages, so the cached prefix stays intact." [CC-PC]
- "Claude Code never invalidates the cache for a plugin's skills, commands, agents, hooks, monitors, or themes. It appends their content after the existing conversation". [CC-PC]
- "Skills and commands inject their instructions as user messages at the point of invocation. Nothing earlier in the conversation changes." [CC-PC]
- 工具定义属于 system 层："Tool definitions sit in the system prompt layer, so the cache invalidates when the set of tool definitions in the request changes between turns." 有 tool search 时："Claude Code keeps the tool list from the conversation's first request for the whole conversation, so a server connecting or disconnecting mid-session doesn't disturb anything already cached. A server that finishes connecting after the first request supplies its tools as deferred definitions that Claude loads on demand." 无 tool search 时新增/移除定义都会使缓存失效。[CC-PC]
- 用 deny 规则移除整个工具：有 tool search 时请求里的工具定义不变，前缀存活；没有时移除会失效缓存。[CC-PC]
- 压缩会使对话层失效（新的更短历史没有共同前缀）。[CC-PC]
- 其他：缓存断点最多 4 个；服务端工具结果会被自动加断点（默认 5 分钟 TTL）。[TSC]
- 最小可缓存长度、TTL 价格等细节本次未逐条核对，不在此展开。

---

## 9. 两篇工程博客的直接结论

**Writing effective tools for agents** [WTA]
- 少而精，别包 API："More tools don't always lead to better outcomes. A common error we've observed is tools that merely wrap existing software functionality or API endpoints". 用 `search_contacts` 代替 `list_contacts`；合并链式操作：`schedule_event` 代替 `list_users`+`list_events`+`create_event`；`search_logs` 代替 `read_logs`；`get_customer_context` 代替三个 getter。
- 重叠有害："Too many tools or overlapping tools can also distract agents from pursuing efficient strategies."
- 命名空间："Namespacing (grouping related tools under common prefixes) can help delineate boundaries between lots of tools". 前缀 vs 后缀"have non-trivial effects on our tool-use evaluations. Effects vary by LLM", 用自己的评测决定。
- 返回值：用语义化标识，"merely resolving arbitrary alphanumeric UUIDs to more semantically meaningful and interpretable language (or even a 0-indexed ID scheme) significantly improves Claude's precision in retrieval tasks by reducing hallucinations."
- `response_format` 枚举（concise / detailed）："a simple response_format enum parameter in your tool, allowing your agent to control whether tools return 'concise' or 'detailed' responses". 官方数字：detailed 206 tokens，concise 72 tokens，"we use ~⅓ of the tokens"；concise 不含 `thread_ts` 等 ID，detailed 含，供后续调用使用。
- 响应格式（XML/JSON/Markdown）"there is no one-size-fits-all solution", 看评测。
- 省 token：分页、范围选择、过滤、截断，带合理默认值；"For Claude Code, we restrict tool responses to 25,000 tokens by default."
- 错误信息要可操作："you can prompt-engineer your error responses to clearly communicate specific and actionable improvements, rather than opaque error codes or tracebacks." 截断时也要给指引，鼓励"many small and targeted searches instead of a single, broad search"。
- 描述像给新同事写："think of how you would describe your tool to a new hire on your team"；参数名无歧义（`user_id` 而非 `user`）；"Even small refinements to tool descriptions can yield dramatic improvements."
- 评测驱动：用真实复杂任务评测；看指标"total number of tool calls, the total token consumption, and tool errors"；让 Claude 分析转录来改工具。

**Effective context engineering for AI agents** [CTX]
- 目标："find the smallest set of high-signal tokens that maximize the likelihood of your desired outcome."
- 工具集："One of the most common failure modes we see is bloated tool sets that cover too much functionality or lead to ambiguous decision points about which tool to use. If a human engineer can't definitively say which tool should be used in a given situation, an AI agent can't be expected to do better."
- 工具要"self-contained, robust to error, and extremely clear with respect to their intended use"，参数"descriptive, unambiguous".
- 示例："curate a set of diverse, canonical examples" 而不是堆边界情况清单。
- Just-in-time：智能体保存"lightweight identifiers (file paths, stored queries, web links, etc.)"，运行时用工具加载；"leverage Bash commands like head and tail to analyze large volumes of data without ever loading the full data objects into context"。
- 渐进披露："allows agents to incrementally discover relevant context through exploration. ... file sizes suggest complexity; naming conventions hint at purpose; timestamps can be a proxy for relevance."
- 混合策略（Claude Code 自身）："CLAUDE.md files are naively dropped into context up front, while primitives like glob and grep allow it to navigate its environment and retrieve files just-in-time".
- 长任务三招：compaction（最轻的一种是 tool result clearing："once a tool has been called deep in the message history, why would the agent need to see the raw result again?"）、结构化笔记、子代理（"returns only a condensed, distilled summary of its work (often 1,000-2,000 tokens)"）。

---

## 10. 可迁移到 codemode 的做法（约 10 条）

假设 codemode = 模型写 JS，在脚本里 `tools.x()` 调工具。

1. **常驻只放"搜索入口 + 3–5 个最常用工具 + 一段类别说明"，其余全部延迟。** 官方在 API 和 Claude Code 里都这样做，数字是 55K → 约 8.7K（-85%）。常驻工具建议 3–5 个；system prompt 里写一句"你可以搜索 Slack/GitHub/Jira 相关工具"。[TS][ADV][CC-MCP]
2. **给 codemode 一个 `search_tools(query, detail)`，detail 三档：名字 / 名字+描述 / 完整签名与 schema。** 这是 code-execution-with-MCP 博客的原方案；默认返回 5 个、可带 `limit`；同时支持正则（精确前缀）与自然语言（BM25）两种查询。[CEM][TS]
3. **搜索结果展开成"可直接粘进脚本的签名"：TypeScript `interface` + 一句 JSDoc + 返回类型 + 1–2 个例子。** 官方 MCP-as-code 的工具文件就是这个形状；展开时连 `input_examples` 一起给（API 同样这么做）。[CEM][TS]
4. **工具描述必须写清返回格式（字段、类型、枚举取值），返回结构化 JSON。** 因为脚本要解析结果；官方明确要求，并给了 `Returns:` 逐字段范例。[PTC][ADV]
5. **工具结果默认只进脚本变量，不进模型上下文；模型只看 `console.log` 的输出，并要求脚本里先过滤/聚合/截取再打印。** 数字：200KB → 1KB，43,588 → 27,297 tokens (-37%)，1 万行只看 5 行。再加硬上限（Claude Code 对 MCP 输出 25,000 tokens，超限落盘留路径）。[PTC][ADV][CEM][CC-MCP]
6. **超大输出落盘，只在上下文里留"路径 + 摘要/开头预览"，让模型用 head/grep 之类按需读。** Claude Code 就是这么处理超限 MCP 结果的（>25,000 tokens 或 >50,000 字符）；错误信息过长则保留头 5,000 + 尾 5,000 字符。[CC-MCP][CTX]
7. **新发现的工具定义只能"追加"到消息历史，绝不修改 tools/system 前缀。** 缓存按 tools→system→messages 前缀匹配，改工具定义会让整个缓存失效；官方的做法是工具定义保留首次请求时的列表，之后发现的以追加块出现。skill 正文、plan mode 指令同理以用户消息追加。[TSC][CC-PC][API-PC]
8. **工具命名用统一前缀（`git_`、`fs_`、`web_`），描述前部放用户会用的关键词；合并同类动作到一个带 `action` 的工具；少而精，避免重叠工具。** 搜索按名称/描述/参数名/参数描述匹配，描述超长时只读前部（Claude Code 对搜索匹配只读前 4,096 字符）。[TS][DEF][WTA][CC-MCP]
9. **把"重复出现的成功脚本"存成 skill 式函数（带一句话 description），后续只常驻 name+description，正文按需读，脚本跑而不读。** 三层：元数据约 100 tokens/个，SKILL.md 正文 <5k tokens（<500 行），附带文件/脚本用到才读；引用只放一层；脚本"执行而不读入上下文"，只有输出进上下文。预算上参照 Claude Code：清单字符预算 = 上下文窗口的 1%，单条 description 封顶 1,536 字符，超了从最少用的开始丢描述。[CEM][SK-OV][SK-BP][CC-SK]
10. **工具返回提供 `response_format: "concise" | "detailed"`（或同义的 detail 参数），默认 concise，ID 只在 detailed 里给；错误信息写成"怎么改"，不要裸报错/堆栈。** 官方数字：206 → 72 tokens（约 1/3）。[WTA]
11. **按需加载的指令用路径作用域：规则文件带 `paths` glob，读/写/改匹配文件时才注入；子目录说明文件在碰到该目录文件时才加载。** 并注意它们作为消息进入历史，压缩后要能重新触发加载；必须常驻的放根部。[CC-MEM][CC-CTX]
12. **大范围探索放进子代理（独立上下文），主线只收 1,000–2,000 tokens 的摘要。** Claude Code 示例：子代理 9,890 tokens 工作量，主线只增加 420 tokens。子代理有自己的前缀缓存，不影响父缓存。[CTX][CC-CTX][CC-PC]
13. **按需上"重武器"：工具少于 10 个、定义小于 ~10k tokens 时别上搜索；脚本编排对"单次小调用 / 严格串行需要模型推理"的场景没有收益。先量化再启用。** [TS][PTC][ADV]
14. **给例子：只对复杂嵌套、可选参数多、有领域约定的工具加 `input_examples`，每个工具 1–5 个，用真实数据，覆盖最小/部分/完整三种形态；每个例子约 100–200 tokens，延迟工具的例子随展开才加载。** 官方数字 72% → 90%。[ADV][DEF][TS]
15. **评测驱动：记录每个工具被搜索/命中的情况、调用次数、token 消耗、错误率，据此调整描述与哪些工具常驻。** [TS][WTA]

---

## 未核实清单

1. Agent Skills `description` 字段的字符上限（1024）：在 [SK-OV][SK-BP] 里只确认了 `name` 最长 64 字符，description 上限没在抓到的文本里 grep 到。
2. 子目录 CLAUDE.md / 按需加载规则文件的"单文件大小上限"具体数值：[CC-MEM] 有该限制的章节，但本次没抄到数字。
3. Claude Code 内置 Bash/Read 工具输出的落盘与预览机制（只核实了 MCP 工具路径的落盘行为）。
4. Claude Code 内部 `ToolSearch` 使用 regex 还是 BM25 或别的算法：[CC-MCP] 只说明了名字和行为，没说明算法。
5. prompt caching 的最小可缓存 token 数、各 TTL 价格细节（本次不是重点，没逐条核对）。
6. 博客 [ADV] 的数字发布于 2025-11（模型是 Opus 4/4.5、Sonnet 4.5），当前文档中的新模型（如 Sonnet 5.5）上是否仍成立：官方未给出新数字。
7. 博客中示例的 beta 头（`advanced-tool-use-2025-11-20`）与当前文档里 `code_execution_20260120`、`anthropic-version: 2026-10-21` 的对应关系：文档已升级，但本次没核对 beta 头是否仍需要。
