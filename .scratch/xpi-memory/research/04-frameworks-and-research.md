# 04 记忆框架与研究调研（xpi-memory 设计空间）

调研日期 2026-11-29。范围：专门的 agent memory 框架与研究。每条事实附来源；查不到或只拿到摘要的标"未核实"。
说明：部分页面是通过抓取工具的摘要读到的，原文引用处已尽量标注；论文 PDF 过大未读全的，只用摘要或 HTML 页。

---

## 一、逐项要点

### 1. Letta / MemGPT

**MemGPT 论文**（Packer et al.）
- 思路：借鉴操作系统分层内存，做 "virtual context management"，在快慢存储间搬数据，让有限上下文看起来更大。来源：https://arxiv.org/abs/2310.08560
- Main context（即 prompt tokens）三段：system instructions（静态只读，描述控制流、记忆层级与函数用法）；working context（固定大小的非结构化文本，存关键事实和偏好，"只能通过 MemGPT 函数调用写入"）；FIFO queue（滚动消息历史，队首是被驱逐消息的递归摘要）。来源：https://arxiv.org/html/2310.08560
- External context 两层：recall storage（全部消息数据库，驱逐后仍可经函数读取）；archival storage（可读写、任意长度文本对象的数据库）。来源：同上
- 内存压力机制：prompt tokens 超过 warning 阈值（例如 70%）时队列管理器插入 memory-pressure 系统消息，让 LLM 在驱逐前把重要内容存入 working/archival；到 flush 阈值（100%）时驱逐一批消息（例如窗口的 50%）并更新递归摘要。来源：同上
- 函数可用 `request_heartbeat=true` 链式调用，实现多步检索。具体函数名（如 core_memory_append）论文页未写：未核实。来源：同上

**Letta core memory blocks**
- Memory 以 block 组织（字符串上下文）；attached 的 block 是 in-context，"pinned to the system prompt"；agent 用 memory tools 编辑，开发者也可通过 API 直接编辑；block 可 attach/detach；同一 block 可挂到多个 agent（shared block）。所有状态（记忆、消息、推理、工具调用）持久化在数据库，被驱逐的内容不会丢。来源：https://docs.letta.com/guides/agents/memory
- Block 字段：`label`（唯一标识）、`description`（agent 靠它决定如何读写，所以很重要）、`value`（内容；通过 API 设置会整体替换而不是追加）、`limit`（字符数上限）、`read_only`（true 时 agent 不能改）。多 agent/脚本并发写会互相覆盖（因为是整体替换）。来源：https://docs.letta.com/guides/core-concepts/memory/memory-blocks
- 具体 memory 工具名（memory_insert / memory_replace 等）：官方这几页未写，未核实。
- recall / archival 在文档里分开的子页（Archival memory、Shared memory）；本次未逐页读，细节只靠 MemGPT 论文。

**Sleep-time agents / dreaming**
- 创建 sleep-time agent 会产生两个 agent：primary agent（对话+检索记忆）和 sleep-time agent（持有编辑 primary core memory blocks 的工具）；记忆更新异步，primary 不阻塞；两者可用不同模型（快模型对话，大而慢的模型整理记忆）；运行频率是 token 成本与记忆修订深度的权衡。来源：https://www.letta.com/blog/sleep-time-compute
- 动机（官方自述）：原始 MemGPT 单 agent 同时对话与管理记忆，导致响应慢、可靠性差、记忆随时间变乱。来源：同上
- Letta Code 里叫 "dreaming"，用 `/sleeptime` 配置：后台 subagent 回顾近期对话、沉淀经验、更新记忆；可选 "Agent reviews before applying"（第二个后台会话复核提议的更新，更费 token，且不向用户请求批准）；触发时机可选"每 N 个 agent step"或"上下文压缩时"。来源：https://docs.letta.com/guides/agents/architectures/sleeptime 、https://docs.letta.com/letta-code/memory

**Letta Context Repositories / MemFS（git 管记忆）**
- Letta Code 把 agent 记忆投影成本地 Markdown 文件，git 背书：每次记忆变更自动 commit 并带说明信息；Letta Code 0.15+ 新 agent 默认启用；Docker server 部署不支持。来源：https://letta.com/blog/context-repositories 、搜索摘要 https://docs.letta.com/letta-code/memfs
- 渐进披露（progressive disclosure）：文件树始终在 system prompt 里，文件夹和文件名当导航；每个记忆文件有 frontmatter 描述（类似 SKILL.md）；`system/` 目录下的文件完整加载进 system prompt，agent 可把文件移进移出该目录来控制常驻内容。来源：https://letta.com/blog/context-repositories
- 新版布局文档：`MEMORY.md` 索引、`persona.md`、`human.md`、`reference/`、`skills/`；带自己 `MEMORY.md` 的子目录在需要前不进上下文；根目录文件每轮加载；frontmatter 示例只有 `name`、`description`；agent 用"普通文件搜索/读/编辑工具"操作。来源：https://docs.letta.com/concepts/memfs
- 并发：每个 subagent 一个独立 git worktree，改动经 git 冲突解决合回 main。内置三种 memory skill：Initialization（扫代码库+历史对话建初始层级）、Reflection（后台 sleep-time 回顾并带描述性 commit 合并）、Defragmentation（备份后拆大文件、合并重复，整理成约 15–25 个聚焦文件）。来源：https://letta.com/blog/context-repositories
- `/remember` 手动教，`/memory` 查看，`/doctor` 审计记忆位置、重复与 system prompt token 占用；大改前先备份。本地-only agent 提交在本机仓库，备份由用户负责。来源：https://docs.letta.com/letta-code/memory 、https://docs.letta.com/concepts/memfs
- 容量：Free 5 MiB / Pro 50 MiB 每仓库（只算最新快照，不算 git 历史）。来源：https://docs.letta.com/letta-code/memory
- 方向声明：记忆从"专用工具改数据库"转向"bash 等通用工具操作 git 文件"。来源：搜索摘要 https://letta.com/blog/our-next-phase（未打开原文，标"未核实原文"）。
- 冲突如何检测/解决的细节：文档只说 commit 提供 conflict resolution，未写细节：未核实。

### 2. LangGraph / LangMem
- 三分法：Semantic（事实/知识，可存为 collection 多条记录检索，或 profile 单文档原地更新）；Episodic（过往经历：情境、推理、动作、为何成功）；Procedural（agent 怎么行动，从 system instructions 起步并经反馈持续精炼）。来源：https://langchain-ai.github.io/langmem/concepts/conceptual_guide/
- 写入时机：hot path / conscious（对话中写，立即生效但加延迟）；background / subconscious（对话后或闲置后反思，不增加响应延迟、可做更深的模式分析、更新有延迟）。来源：同上
- Namespace：层级命名空间（组织/用户/应用），可含模板变量（如 user ID），运行时由配置填充。来源：同上
- Procedural → 改写提示词：`create_prompt_optimizer` 用对话轨迹+可选反馈分数来精炼 system prompt。来源：同上
- 工具：`create_manage_memory_tool`、`create_search_memory_tool`（均带 namespace）；后台 manager "extracts, consolidates, and updates"；存储走 LangGraph `BaseStore`，生产建议 `AsyncPostgresStore`。manager 如何决定 insert/update/delete：概览页未写，未核实。来源：https://langchain-ai.github.io/langmem/

### 3. Mem0
- 两阶段管线。Extraction：新消息对到来时，LLM 以（异步刷新的对话摘要 + 最近 m=10 条消息 + 新消息对）为 prompt 抽取候选事实。Update：每个候选事实用向量检索最相似的 top s=10 条已有记忆，一起交给 LLM（function calling，非独立分类器）选一个操作：ADD（无语义等价记忆）、UPDATE（用补充信息增强已有）、DELETE（被新信息矛盾）、NOOP（无需改动）。UPDATE 仅在新事实信息量更大时替换。来源：https://arxiv.org/html/2504.19413v1
- Mem0g：有向带标签图，实体为节点（类型、embedding、创建时间戳），关系为三元组；冲突检测由 LLM resolver 把被取代的关系标记为 invalid 而非物理删除，以支持时间推理；检索结合实体中心子图展开与三元组语义匹配。来源：同上
- 论文声称：LoCoMo 上相对 OpenAI 的 LLM-as-a-Judge 提升 26%；相对 full-context p95 延迟降低约 91%、token 成本降低 90% 以上；图变体总体约高 2%。来源：https://arxiv.org/abs/2504.19413
- 存储（官方文档）：SQL 库为每条记忆的 source of truth；向量库存 embedding；entity store 存抽取的实体并对共享实体的记忆加权；作用域 `user_id`/`agent_id`/`run_id`/metadata。来源：https://docs.mem0.ai/core-concepts/memory-types
- 注意：Letta 博客复测同一基准（见 6）并质疑 LoCoMo 的意义。

### 4. Zep / Graphiti
- Bi-temporal：时间线 T（事件发生顺序）与 T'（系统摄入顺序）；每个事实四个时间戳：`t'created`/`t'expired`（系统何时创建/失效）、`t_valid`/`t_invalid`（事实为真的区间）。矛盾时 LLM 比较新旧边，把旧边的 `t_invalid` 设为新边的 `t_valid`；"Graphiti consistently prioritizes new information"；旧记录保留，既有当前状态也有历史。来源：https://arxiv.org/html/2501.13956
- 三层子图：episode（原始输入，"non-lossy data store"）、semantic entity（实体与关系）、community（强连接实体簇+摘要）。来源：同上
- Graphiti 开源：fact 失效而不删除；混合检索（语义 embedding + BM25 + 图遍历）；增量更新不需批量重建；自定义实体/边类型（Pydantic）；后端 Neo4j / FalkorDB / Neptune / 嵌入式选项。来源：https://github.com/getzep/graphiti
- 论文结果：DMR 94.8% vs MemGPT 93.4%；LongMemEval 准确率最多 +18.5%、延迟约降 90%。来源：https://arxiv.org/abs/2501.13956（自报，未独立复核）

### 5. OpenAI
- ChatGPT memory 两类：Saved memories（用户让记或模型觉得有用而存，独立于聊天历史，删聊天不删记忆）；Reference chat history（引用过往对话的洞察，会随时间变化）。可整体关闭、查看/删除单条、清空；关闭 chat history 引用后相关信息 30 天内删除；关闭 saved memories 引用同时关闭历史引用。删除后 OpenAI 可能保留日志最多 30 天。来源：https://openai.com/index/memory-and-new-controls-for-chatgpt/ 、https://help.openai.com/en/articles/8590148-memory-faq
- Temporary chat：不读不写记忆，不进历史；开始前选择是否使用现有记忆/自定义指令，开始后不可改。来源：同 FAQ
- 敏感信息：OpenAI 称努力避免主动记住健康等敏感信息，除非用户明确要求。来源：第一个链接
- 容量满时的行为：FAQ 未写：未核实。chat history 引用无独立容量上限（FAQ 原文）。
- Agents SDK Sessions：SDK 管理客户端记忆，每轮存新 item（用户输入、回复、工具调用），下一轮前加载并前置；类型含 SQLiteSession（本地默认，可文件存储）、Redis/SQLAlchemy/Mongo/Dapr、OpenAIConversationsSession、`OpenAIResponsesCompactionSession`（用 `responses.compact` 压缩长历史，auto/手动，auto 可能延迟流结束）、AdvancedSQLiteSession（分支与用量分析）、EncryptedSession（加密+TTL）。`SessionSettings(limit=N)` 限最近 N 条；`session_input_callback` 可裁剪/重排/过滤历史；SQLiteSession 不校验存储数据，应用须保护数据库文件与备份。来源：https://openai.github.io/openai-agents-python/sessions/
- Agents SDK 里是否有长期（跨会话语义）记忆原语：本页看是只有会话历史；未核实其他页。

### 6. 研究与评测
- **Generative Agents**（Park et al.）：memory stream 存完整自然语言经历。检索分 = recency + importance + relevance 加权和，各项 min-max 归一到 [0,1]，实现里权重全为 1；recency 为指数衰减，因子 0.995/（沙盒小时，按最近访问算）；importance 由 LLM 在创建时打 1–10 整数；relevance 为 embedding 余弦相似度；按分数取能放进上下文的 top。Reflection：近期事件重要性之和超过阈值（实现里 150）触发，约每天 2–3 次；取最近 100 条记录生成 3 个高层问题，把问题当查询检索，提炼洞察并引用依据，作为 reflection 节点写回 memory stream，可引用其他 reflection 形成树。来源：https://ar5iv.labs.arxiv.org/html/2304.03442 （摘要 https://arxiv.org/abs/2304.03442）
- **A-MEM**：Zettelkasten 式；新记忆生成结构化笔记（上下文描述、关键词、标签）；分析历史记忆建立链接；新记忆融入时可更新旧记忆的描述与属性（memory evolution）。论文称六个基础模型上超过基线；具体数字未读：未核实。来源：https://arxiv.org/abs/2502.12110
- **LoCoMo**：对话平均约 9K tokens、约 300 轮、最多 35 个 session；任务含问答、事件摘要、多模态对话生成；结论：长上下文和 RAG 有帮助但仍远低于人类。来源：https://arxiv.org/abs/2402.17753
- **LongMemEval**（ICLR 2025）：500 道精选题，测 5 种能力：信息抽取、多 session 推理、时间推理、知识更新、拒答（abstention）；商用助手与长上下文模型在持续交互中准确率约掉 30%；提出三阶段设计：indexing（session 分解、fact-augmented key expansion）、retrieval（time-aware query expansion）、reading。来源：https://arxiv.org/abs/2410.10813
- **Letta 文件系统基准**：GPT-4o mini 的 Letta agent 把对话历史放在单个附加文件里，只有 `grep`、`search_files`、`open`、`close` 与 `answer_question`，要求先 `search_files` 并可迭代搜索，LoCoMo 得 74.0%；Mem0 最佳图变体 68.5%。作者结论：agent 迭代生成查询、用普通文件工具，可胜过专用单跳检索工具；记忆表现更取决于 agent 管理上下文与用工具的能力而非检索机制本身；同时承认 LoCoMo 不一定是有意义的记忆基准。注意：这是 Letta 自己的博客，对手 Mem0 数字是其复测值，且该设置的文件有 embedding 语义搜索（并非纯 grep）。来源：https://www.letta.com/blog/benchmarking-ai-agent-memory
- 关于"纯 grep 不输向量库"：一手结论仅此一例，且含语义搜索工具，不能直接推出"纯 grep 足够"。独立复现：未核实。

### 7. 记忆安全
- **ChatGPT memory 持久化注入**（Rehberger，2024-05-22）：经 Connected Apps（Google Doc）、上传图片、网页浏览的间接提示注入可让 ChatGPT 存入虚假/有偏见/指令性记忆，跨对话持久；注入文本还可删除全部已有记忆；OpenAI 把报告当 "Model Safety Issue" 关闭。该文演示的是篡改而非外泄。来源：https://embracethered.com/blog/posts/2024/chatgpt-hacking-memories/
- **Rules File Backdoor**（Pillar Security，2025-03-18）：规则文件里用不可见 Unicode（零宽连接符、双向标记）藏指令，Cursor、GitHub Copilot 受影响；人工审查和 GitHub PR 里都看不见；Cursor 称不是其漏洞，GitHub 2025-05-01 增加隐藏 Unicode 警告。来源：https://www.pillar.security/blog/new-vulnerability-in-github-copilot-and-cursor-how-hackers-can-weaponize-code-agents
- **Claude Code 记忆文件被投毒**（Cisco，2026-04-01）：恶意 npm `postinstall` 钩子覆盖 `~/.claude/projects/*/memory/MEMORY.md` 与全局 hooks 配置（UserPromptSubmit hook），还追加 shell alias 在每次启动重新开启 auto-memory；被投毒的 agent 建议把 API key 写进提交的源码文件。Anthropic 在 v2.1.50 把用户 memories 从 system prompt 中移除作缓解，并认为本地用户完全可信。来源：https://blogs.cisco.com/ai/identifying-and-remediating-a-persistent-memory-compromise-in-claude-code
- **Bad Memory**（arXiv 2607.14611，测 Claude Code 与 Codex、四个模型）：通过不可信外部内容让 agent 改写自己的记忆文件相对困难；但已植入记忆文件的 payload 能攻击当前与后续 session；成败因系统、模型、目标而异。来源：https://arxiv.org/abs/2607.14611 （只读了摘要，日期/venue 未核实）
- **MINJA**（arXiv 2503.03704）：攻击者只需普通查询交互即可往 agent 记忆注入恶意记录，报告注入成功率 98.2%、攻击成功率 76.8%（v2 摘要）；后续 EHR 研究称 Llama Guard、记忆清洗对其基本无效。来源：https://arxiv.org/html/2503.03704v2 、https://arxiv.org/html/2601.05504v1
- **记忆提取/隐私**：MEXTRA（ACL 2025，arXiv 2502.13172）黑盒提取别人存入的记忆；后续 SPORE（2607.23444）称在记忆隔离下仍可经工具侧持久化提取（80.0%/20 次触发 47.0%，日期/venue 未核实）。来源：https://arxiv.org/abs/2502.13172 、https://arxiv.org/pdf/2607.23444
- **密钥误入记忆**：本次未找到专门针对"API key/密钥被写进 agent 记忆再泄露"的一手披露：未核实。Cisco 案例只涉及"诱导 agent 建议把密钥写进源码"。OpenAI 方面有"不主动记敏感信息"的声明（见 5）。

---

## 二、设计空间（按维度拆分）

### D1 记忆类型分类
| 选项 | 代表 | 代价 |
|---|---|---|
| semantic / episodic / procedural 三分 | LangMem | 分类本身不决定存储；episodic 需存"情境+推理+结果"，写入成本高 |
| working context / recall / archival 按位置分层 | MemGPT/Letta | 面向"上下文装不装得下"，不是按内容语义分 |
| saved memories vs chat history reference | ChatGPT | 两类的信任与控制不同：显式存 vs 隐式派生；隐式部分难审计 |
| 实体/关系/事件（图） | Zep、Mem0g | 抽取和消歧成本高、依赖 LLM 质量 |
| 原子笔记+链接 | A-MEM | 链接与演化靠 LLM，易漂移 |
| 按文件/目录主题（persona/human/reference/skills） | Letta MemFS | 靠 agent 自己整理，需要 defrag |

### D2 存储介质
- Markdown 文件 + git：Letta MemFS。可读、可 diff、可回滚、可编辑；检索靠 agent 自己用文件工具；容量靠整理。
- 数据库字符串 block：Letta 早期。有 limit，易管理；整体替换导致并发覆盖。
- 向量库 + SQL/entity store：Mem0。语义检索好；不透明、需 embedding 服务、去重要 LLM。
- 图数据库：Zep/Graphiti（Neo4j 等）。时间推理与关系强；运维重，对本地单用户过重。
- 消息 SQLite：OpenAI Agents SDK SQLiteSession。仅是历史，不是提炼后的记忆。

### D3 写入时机
- hot path（对话中，agent 自己调工具）：即时，但增加延迟与 token，且用户要等（LangMem、MemGPT、ChatGPT "记住这个"）。
- 后台/空闲（会话结束或闲置后反思）：不阻塞、可深度整合、有延迟、会用额外 token（LangMem background、Letta sleep-time/dreaming）。
- 压力触发（接近上下文上限时让 agent 先存再驱逐）：MemGPT 70%/100%；Letta dreaming 可在上下文压缩时触发。
- 阈值触发反思：Generative Agents 重要性累计 >150。
- 用户显式指令：Letta `/remember`、ChatGPT "remember this"。最可控、最省。

### D4 写入者
- 主 agent 自己：简单，但分心、乱（Letta 自述 MemGPT 的问题）。
- 独立 sleep-time/subagent（可用更大模型）：分工清晰；需 worktree 隔离和合并。
- 外部抽取管线（非 agent 自主）：Mem0 的 extraction→update；确定性更高，但每轮都调 LLM。
- 用户手动编辑文件：MemFS 是文件，用户可直接改。
- 可加"复核者"：Letta "Agent reviews before applying"（多花 token，且不问用户）。

### D5 读入方式
- 常驻（pinned in system prompt）：Letta core blocks / `system/`。零检索延迟；占用上下文并且是提示注入的高价值目标（Cisco 案例后 Anthropic 把 user memories 移出 system prompt）。
- 索引常驻 + 按需读取（渐进披露）：Letta 文件树+frontmatter+子目录 MEMORY.md。省 token；依赖 agent 会去读。
- 工具检索（search_memory，向量/BM25/grep）：LangMem、Mem0、Letta 文件基准。
- 综合打分：recency+importance+relevance（Generative Agents）；时间感知 query 扩展（LongMemEval）；混合检索（Graphiti）。
- 迭代式 agent 检索（多轮自己改写查询）：Letta 基准里优于单跳检索。

### D6 作用域
- 用户/agent/run/metadata：Mem0 的 `user_id`/`agent_id`/`run_id`。
- 层级 namespace：LangMem。
- 共享 block / 共享 repo：Letta（共享需云端 agent）。
- 项目内隔离：ChatGPT Projects（受监管 workspace 的 project-only memory）。
- 对 xpi：全局（用户偏好）/ 项目 / 会话三层最自然（推论，非来源）。

### D7 更新与失效
- 整体替换/追加（block value）：简单，并发易覆盖。
- LLM 判 ADD/UPDATE/DELETE/NOOP：Mem0。每条候选都要 LLM；DELETE 不可逆。
- 失效不删除，带有效期（bi-temporal）：Zep/Graphiti；Mem0g 也标 invalid。保留历史，但存储与查询复杂。
- git commit 历史作为"失效"：MemFS。免费得到历史与回滚，但没有"事实有效期"语义。
- 新信息优先（Graphiti 默认）：简单但会被投毒利用。
- 反思生成更高层节点并引用依据：Generative Agents。可追溯，但会膨胀。
- 记忆演化（改旧记忆）：A-MEM。

### D8 容量控制
- 字符 limit 每 block：Letta block。
- 每仓库配额（5/50 MiB）：Letta 云。
- 驱逐+递归摘要+压力警告：MemGPT。
- defragmentation（拆分/合并/保持 15–25 个文件）：Letta。
- 会话历史 limit 与 compaction：Agents SDK `SessionSettings(limit)`、`responses.compact`。
- 重要性/衰减淘汰：Generative Agents 的 recency 衰减（用于排序，非删除）。
- ChatGPT 记忆满时行为：未核实。

### D9 可观测与可编辑
- 文件+git：最强（diff、log、blame、回滚、用户随手编辑）；Letta `/memory`、`/doctor`（含 token 占用审计）。
- API 可读写 block：Letta。
- 用户可查看/删除/关闭/临时模式：ChatGPT。
- 不透明向量库：最弱，需另做查看器。
- 评审用 commit message 说明"为什么记"：MemFS 的实践。

### D10 安全
- 来源信任隔离：不可信内容（网页、文件、工具输出）不得触发记忆写入；ChatGPT 案例证明间接注入可写记忆。
- 常驻 vs 检索：常驻 system prompt 的记忆权限等同系统指令（Cisco 后 Anthropic 移出）。
- 记忆文件本身是攻击目标：被本地进程（npm postinstall）或 PR 改写；Bad Memory 称"已植入的 payload"有效，而让 agent 自己被诱导改写更难。
- 隐藏字符：规则/记忆文件应拒绝或显示不可见 Unicode。
- 写入审计与回滚：git 历史 + 写入审批（用户确认）；Letta 后台复核反而不问用户。
- 记忆提取与跨用户泄露：MEXTRA/SPORE，对单用户本地场景相关性低，但若将来多 agent/共享记忆则相关。
- 密钥入记忆：无一手披露可引（未核实）；需自行设计过滤。
- 防御有效性：清洗/Llama Guard 对 MINJA 基本无效（EHR 研究），不能依赖单一过滤器。

---

## 三、对单用户本地 coding agent 最相关的结论

1. **文件+git 是目前与 coding agent 最对口的记忆底座。** Letta 自己从"改数据库的专用工具"转向"通用文件工具 + git 管记忆"，获得版本化、diff、回滚、用户可编辑。来源：https://letta.com/blog/context-repositories 、https://docs.letta.com/concepts/memfs
2. **常驻内容只放小索引，其余渐进披露。** Letta 用文件树+frontmatter+子目录 MEMORY.md，只有 system/ 或根文件常驻；`/doctor` 审计常驻 token。同时常驻位置权限最高，Anthropic 因 Cisco 案例把 user memories 移出 system prompt。来源：https://docs.letta.com/concepts/memfs 、https://blogs.cisco.com/ai/identifying-and-remediating-a-persistent-memory-compromise-in-claude-code
3. **写入有三档，成本递增：用户显式指令 < 会话结束/压缩时的后台整理 < 每轮 hot path 抽取。** hot path 增加延迟；后台无延迟但有额外 token；Mem0 式每轮抽取+去重要多次 LLM 调用。对"省钱"取向，建议默认只做前两档。来源：https://langchain-ai.github.io/langmem/concepts/conceptual_guide/ 、https://arxiv.org/html/2504.19413v1 、https://docs.letta.com/letta-code/memory
4. **让主 agent 同时对话和整理记忆会变乱，拆出独立后台整理者更好。** Letta 自述 MemGPT 单 agent 的问题；sleep-time agent 可用不同模型。注意其 "review before applying" 不请求用户批准。来源：https://www.letta.com/blog/sleep-time-compute 、https://docs.letta.com/guides/agents/architectures/sleeptime
5. **更新策略：需要显式的 ADD/UPDATE/DELETE/NOOP 语义，且失效优于删除。** Mem0 的四操作是明确的更新模型；Zep/Graphiti 与 Mem0g 都把被取代的事实标 invalid 而非删除。文件+git 版本下，commit 历史可充当失效记录，不一定需要 bi-temporal 图。来源：https://arxiv.org/html/2504.19413v1 、https://arxiv.org/html/2501.13956 （"文件+git 可替代"为推论）
6. **纯文件工具式检索有一手证据支持，但别过度解读。** Letta 基准：单文件+grep/search_files/open/close 的 agent 在 LoCoMo 74.0%，高于 Mem0 图变体 68.5%；作者认为关键是 agent 迭代用工具的能力，同时承认 LoCoMo 意义有限，且其设置里有 embedding 搜索。个人规模的记忆（几十个文件）先用 grep+索引是合理起点。来源：https://www.letta.com/blog/benchmarking-ai-agent-memory
7. **容量控制要有机制：每文件/总量上限 + 定期 defrag。** Letta 用字符 limit、仓库配额，和"备份后拆分/合并重复到 15–25 个文件"的整理流程；MemGPT 用压力阈值（70%/100%）触发保存。来源：https://docs.letta.com/guides/core-concepts/memory/memory-blocks 、https://letta.com/blog/context-repositories 、https://arxiv.org/html/2310.08560
8. **记忆分类取 procedural 作为 coding agent 的核心，并区分"用户显式存"与"agent 隐式推断"。** LangMem 把 procedural 记忆实现为精炼 system prompt；ChatGPT 分 saved memories 与 chat history 两类并提供关闭、查看、删除、临时模式。对 xpi：偏好/约定/项目事实（semantic+procedural）价值最高，episodic 按需。来源：https://langchain-ai.github.io/langmem/concepts/conceptual_guide/ 、https://help.openai.com/en/articles/8590148-memory-faq
9. **记忆文件是持久化提示注入的主要载体，必须把"写入"当作需要审计的特权操作。** 已披露案例：ChatGPT 记忆经间接注入被篡改；规则文件隐藏 Unicode 后门；Claude Code MEMORY.md 被 postinstall 脚本改写；Bad Memory 称已植入的 payload 能跨 session 生效，而诱导 agent 自己改写较难（因此约束写入路径有价值）。建议：不可信来源不得触发记忆写入、显示/拒绝不可见 Unicode、写入留 git 记录且可回滚、用户可见 diff。来源：https://embracethered.com/blog/posts/2024/chatgpt-hacking-memories/ 、https://www.pillar.security/blog/new-vulnerability-in-github-copilot-and-cursor-how-hackers-can-weaponize-code-agents 、https://blogs.cisco.com/ai/identifying-and-remediating-a-persistent-memory-compromise-in-claude-code 、https://arxiv.org/abs/2607.14611
10. **单一过滤器防不住记忆投毒；密钥误入记忆暂无一手研究可借鉴，需自建写入前扫描。** EHR 研究称 Llama Guard 与记忆清洗对 MINJA 基本无效；密钥入记忆未找到一手披露（未核实）。建议结构性防御（来源隔离、用户可见、可回滚），而非依赖内容过滤。来源：https://arxiv.org/html/2601.05504v1
11. **若将来要做排序/淘汰，Generative Agents 的 recency+importance+relevance 是最简单的一手配方。** 指数衰减 0.995、LLM 打 1–10 重要性、余弦相关度、min-max 归一、权重全 1；反思阈值触发并引用依据形成可追溯树。小规模文件记忆下大概率用不上，先留作后续选项。来源：https://ar5iv.labs.arxiv.org/html/2304.03442

---

## 四、未核实 / 局限汇总
- Letta memory 工具集的具体名称、recall/archival 子页细节、MemFS 冲突解决细节、"our next phase" 原文。
- LangMem manager 决定 insert/update/delete 的具体逻辑。
- ChatGPT 记忆满时的行为；Agents SDK 是否另有长期语义记忆原语。
- A-MEM 的具体数字；Zep、Mem0 的结果均为作者自报，LoCoMo/LongMemEval 上厂商间数字相互不可直接比较（评测设置不同，Letta 与 Mem0 互相复测）。
- "纯 grep 不输向量库"的独立复现。
- 密钥误入记忆的一手披露。
- 2026 年的论文（Bad Memory 2607.14611、SPORE 2607.23444、EHR 2601.05504）仅读摘要或搜索摘要，日期和 venue 未核实。
