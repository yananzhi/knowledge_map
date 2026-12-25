# 用户消息 → LLM 请求：完整上下文注入分析

> **实现状态审查（2026-06-16）**
>
> **未实现功能点**：
>
> | # | 功能点 | 说明 |
> >|---|---|---|
> >| 1 | recent_actions 数据注入 | context.ts:467 硬编码空数组，渲染逻辑已就位(line 638-644)但永远不会执行。文档已标注MVP阶段不注入 |
>
> **已过时设计点**：
> - 1.1 BASE_SYSTEM_PROMPT 已扩展至约320行（文档描述39-145行），新增 evaluate_quiz_answers、extract_quiz_questions、edit_html、search_html、read_html_range、explore_html、review_animation 等工具说明
> - 1.3 多步间 System Prompt 刷新：MAP_DIRTY_TOOLS 已改为从工具元数据动态派生，文档中指出的 merge_nodes/add_intermediate_node 缺失不一致已修复
> - 2.1 会话历史新增滑动窗口截断(CONTEXT_TRUNCATE_THRESHOLD=80)，超过时保留最近60条并插入截断提示，文档未提及

> - 2026-12-25 补充：会话历史进入 LLM 前会先应用 `session.compaction` 检查点（手动 `/compact`）。有有效检查点时发送“早期摘要 + 未覆盖的近期原文”，并跳过 80/60 滑动截断；无检查点时仍按原滑动截断。自动压缩尚未实现。详见 [会话上下文压缩-Compact使用说明.md](会话上下文压缩-Compact使用说明.md) 与 `packages/backend/src/services/chat-service.ts`。

本文档追踪用户输入消息从 HTTP 请求到达 LLM API 调用的完整路径，列出所有注入的 system prompt、上下文信息、工具定义，以及各自的条件和时机。

## 全局流程概览

```
用户输入 (POST /api/chat/:userId)
  │
  ├─ 1. 路由层：解析请求，确保会话存在
  ├─ 2. Agent Flow 入口：构建 AgentContext + System Prompt + Tools
  ├─ 3. ChatService.chatStream：组装消息历史 + 调用 streamText()
  └─ 4. LLM API 请求：system + messages + tools + maxOutputTokens
```

## 一、System Prompt

System prompt 由两部分拼接而成：**BASE_SYSTEM_PROMPT**（静态）+ **动态上下文段**（条件注入）。

### 1.1 BASE_SYSTEM_PROMPT（始终注入）

源码：[context.ts:39-145](../../packages/backend/src/agents/context.ts#L39-L145)

内容构成：

| 段落 | 行号 | 内容 |
|------|------|------|
| 角色定义 | 39-43 | "你是一个面向小学生的AI学习伙伴" + 4条职责 |
| 工具使用规范总则 | 46-47 | "当用户请求涉及知识地图操作时，必须调用相应工具" |
| create_node | 49-57 | 使用时机、参数格式、示例 |
| update_node | 59-63 | 用途、可修改/不可修改的字段 |
| update_status | 65-68 | 使用时机、合法转换规则、mastered前置条件 |
| update_mastery | 70-73 | 使用时机、mastery/last_topic 格式 |
| search_nodes | 75-76 | 参数自由组合 |
| get_node | 78-79 | 内部查询，不展示给用户 |
| record_progress | 81-82 | 静默执行 |
| move_node | 84-85 | 重组知识结构 |
| add_relation | 87-88 | 双向关联 |
| delete_node | 90-91 | 仅限叶子节点，30天可恢复 |
| HTML 内容规范 | 93-101 | body片段格式、CSS类、按钮、LaTeX强制、postToHost通信 |
| 多页面创建策略 | 103-107 | 3页以上先计划再逐个创建 |
| 运行限制 | 109-113 | 30次create_node、循环断路器规则、策略拦截响应 |
| 节点类型说明 | 115-125 | knowledge/page:intro/page:exercise/page:review/page:quiz/page:reference/page:other |
| 创建知识点+介绍页推荐模式 | 127-131 | 两步模式示例 |
| merge_nodes | 132-135 | 合并兄弟节点 |
| add_intermediate_node | 137-139 | 创建中间层级 |
| 子节点过多提醒 | 141-142 | 基于学习科学原则建议分组 |
| HTML内容保留规则 | 144-145 | 旧文件不删除 |

**条件**：始终注入，无前置条件。

### 1.2 动态上下文段（条件注入）

源码：[context.ts:255-320](../../packages/backend/src/agents/context.ts#L255-L320) 的 `buildSystemPrompt()` 函数

在 BASE_SYSTEM_PROMPT 之后追加 `## 当前上下文` 标题，然后按条件注入以下内容：

#### 1.2.1 用户选中节点信息

**条件**：请求中携带 `selected_node_id` 且节点存在

**内容**：节点标签、ID、状态 + 以下可选字段（仅非空时追加）：

| 字段 | 条件 | 格式 |
|------|------|------|
| 学段 (level) | level 存在且非 "general" | `，学段：{level}` |
| 年级 (grade) | grade 非空 | `，年级：{grade}` |
| 学习程度 (mastery) | mastery 非空 | `，学习程度：{mastery}` |
| 最近学习 (last_topic) | last_topic 非空 | `，最近学习：{last_topic}` |
| 标签 (tags) | tags 数组非空 | `，标签：{tags.join(", ")}` |
| 节点类型 (node_type) | 非空且非 "knowledge" | `，类型：{node_type}` |
| HTML页面文件 | html_files 非空 | `，页面文件：{html_files.join(", ")}` |
| 子节点列表 | children 非空 | `，子节点：{children.join(", ")}` |
| 子节点过多警告 | children.length >= 10 | `⚠️ 该节点有N个子节点，建议用merge_nodes或add_intermediate_node进行整理。` |

**条件**：请求中未携带 `selected_node_id` 或节点不存在

**内容**：`**用户未选中任何节点**`

#### 1.2.2 知识地图概览

**条件**：`map_summary.subjects.length > 0`（用户至少有一个学科节点）

**内容**：逐学科列出：
- 学科名称 + 子节点总数
- 各状态计数（学习中、已掌握、待复习、未访问），仅非零状态显示

#### 1.2.3 用户最近操作

**条件**：`recent_actions.length > 0`

**内容**：最近5条操作，含时间戳

**当前状态**：MVP 阶段硬编码为空数组（[context.ts:161](../../packages/backend/src/agents/context.ts#L161)），**始终不注入**。

### 1.3 多步骤间的 System Prompt 刷新

源码：[agent-flow.ts:106-113](../../packages/backend/src/agents/agent-flow.ts#L106-L113)

Agent 以最多 30 步循环执行。每步结束后通过 `prepareStep` 回调检查是否需要刷新 system prompt：

**条件**：上一步执行了"地图脏操作"工具（mapDirtyInStep = true）

**地图脏工具**列表（[agent-flow.ts:37](../../packages/backend/src/agents/agent-flow.ts#L37)）：
- `create_node`
- `update_status`
- `move_node`
- `delete_node`
- `update_node`

**注意**：`merge_nodes` 和 `add_intermediate_node` 在 `refreshAgentContext` 中也被视为脏操作（[context.ts:200](../../packages/backend/src/agents/context.ts#L200)），但 `agent-flow.ts:37` 的 `MAP_DIRTY_TOOLS` 未包含它们——这是一个细微的不一致：merge/intermediate 造成的地图变化不会触发 prepareStep 刷新。

**刷新逻辑**（[context.ts:193-214](../../packages/backend/src/agents/context.ts#L193-L214)）：
- 地图摘要（map_summary）：脏工具执行后重新计算
- 选中节点（selected_node）：仅当该节点在 updatedNodeIds 中时刷新

---

## 二、消息历史（Messages）

源码：[chat-service.ts:262-312](../../packages/backend/src/services/chat-service.ts#L262-L312)

### 2.1 会话历史

**条件**：始终注入

**来源**：`chatService.readHistory(userId)` 读取当前活跃会话的所有历史消息

**格式**：`ChatMessage[]`，每条消息包含：
- `role`: "user" | "assistant"
- `content`: 文本内容
- `ts`: ISO 8601 时间戳

### 2.2 当前用户消息

**条件**：始终注入

**来源**：追加到历史数组末尾，`{ role: "user", content: userMessage, ts: new Date().toISOString() }`

### 2.3 AI SDK 传参方式

Vercel AI SDK 的 `streamText()` 接收：
- `system: systemPrompt` — system prompt 作为**独立参数**，不在 messages 数组中
- `messages` — 完整会话历史 + 当前用户消息

---

## 三、工具定义（Tools）

源码：[tools.ts:263-1089](../../packages/backend/src/agents/tools.ts#L263-L1089)

### 3.1 工具列表（始终注入）

12 个工具，每个包含 `description`（自然语言说明）和 `inputSchema`（JSON Schema）：

| # | 工具名 | 用途 | JSON Schema 位置 |
|---|--------|------|-----------------|
| 1 | `create_node` | 创建知识节点（可选 HTML 页面） | tools.ts:69-84 |
| 2 | `update_mastery` | 更新学习描述 | tools.ts:98-107 |
| 3 | `get_node` | 查询节点详情（静默） | tools.ts:115-122 |
| 4 | `update_status` | 更新学习状态 | tools.ts:128-136 |
| 5 | `search_nodes` | 搜索节点 | tools.ts:143-158 |
| 6 | `record_progress` | 记录学习进度（静默） | tools.ts:170-181 |
| 7 | `move_node` | 移动节点 | tools.ts:189-197 |
| 8 | `add_relation` | 建立关联 | tools.ts:204-212 |
| 9 | `delete_node` | 删除节点 | tools.ts:219-226 |
| 10 | `update_node` | 更新节点元数据/HTML | tools.ts:232-246 |
| 11 | `merge_nodes` | 合并兄弟节点 | tools.ts:853-864（内联schema） |
| 12 | `add_intermediate_node` | 创建中间层级 | tools.ts:989-1000（内联schema） |

### 3.2 工具包装层（始终注入）

工具传给 `streamText` 前经过三层包装：

#### 层1：ToolExecutionQueue（串行化）

源码：[tool-queue.ts](../../packages/backend/src/agents/tool-queue.ts)

**作用**：将所有工具执行序列化，避免 AI SDK `Promise.all` 并发执行导致的竞态问题。

#### 层2：LoopBreaker（循环断路器）

源码：[loop-breaker.ts](../../packages/backend/src/agents/loop-breaker.ts)

**配置**：

| 规则 | 值 | 说明 |
|------|-----|------|
| maxConsecutiveSameTool | 30 | 同一工具连续调用超过30次则拦截 |
| maxIdenticalCalls | 2 | 相同工具+相同参数重复调用超过2次则拦截 |
| resetOnDifferentTool | true | 调用不同工具时重置连续计数 |

**拦截时**：返回 `{ success: false, result: "rejected", rejection_reason }`，LLM 收到拒绝原因后可调整行为。

#### 层3：Guard（策略护栏）

源码：[guard.ts](../../packages/backend/src/agents/guard.ts)

按工具名分发到不同的 guard 函数：

| 工具 | Guard 规则 | 拦截条件 |
|------|-----------|---------|
| `create_node` | `guardCreateNode` | ① 本次对话 create_node >30 次 ② 非page类型节点嵌套>20层（按连字符数估算） ③ HTML含Unicode数学符号 ④ 内容含敏感词 |
| `update_status` | `guardUpdateStatus` | 标记 mastered 时，本会话中该节点无 quiz_result 的 record_progress 记录 |
| `update_mastery` | `guardUpdateMastery` | 仅通用敏感词检查 |
| `add_relation` | `guardAddRelation` | 无额外限制（relation数量在tool execute中检查） |
| `update_node` | `guardUpdateNode` | ① HTML含Unicode数学符号 ② 通用敏感词检查 |
| `merge_nodes` | `guardMergeNodes` | ① node_ids <2 或 >5 ② 通用敏感词 |
| `add_intermediate_node` | `guardAddIntermediateNode` | ① child_ids <2 或 >10 ② 通用敏感词 |
| 其他所有工具 | `guardGeneral` | 通用敏感词检查（自杀、暴力、色情） |

**敏感词列表**：`["自杀", "暴力", "色情"]`（[guard.ts:19](../../packages/backend/src/agents/guard.ts#L19)）

### 3.3 静默工具

源码：[agent-flow.ts:36](../../packages/backend/src/agents/agent-flow.ts#L36)

以下工具的调用不向前端发送 `tool_call_start`/`tool_call_end` SSE 事件，但工具仍正常执行，结果反馈给 LLM：

- `record_progress`
- `search_nodes`
- `get_node`
- `update_mastery`

### 3.4 工具移除（仅错误重试路径）

源码：[agent-flow.ts:366-385](../../packages/backend/src/agents/agent-flow.ts#L366-L385)

**条件**：首次 `streamText` 调用抛出异常 **且** 工具列表非空

**行为**：重试时传入 `tools: undefined`，即不带任何工具定义，退化为纯对话模式。System prompt 和消息历史保持不变。

---

## 四、LLM 配置解析

源码：[config-service.ts](../../packages/backend/src/services/config-service.ts)

### 4.1 有效配置解析顺序

1. 读取用户配置 `data/{userId}/config.json`
2. 若 `active_llm` 指向一个已配置的命名 LLM，使用该配置（缺失字段用环境变量默认值填充）
3. 否则使用服务端环境变量默认值（`protocol`、`provider`、`model`、`apiKey`、`baseUrl`）
4. Zod 校验 + API key 非空检查

**2026-12-25 现状（连接式配置）**：`config.json` 版本为独立的 `CURRENT_CONFIG_VERSION = 18`；`llms` 的 value 是 `LlmConnectionSchema`（`models[]` 可含多个模型），`active_llm` 存连接 ID。当前解析顺序为：会话级覆盖（`session.llm_selection` / 旧 `llm_name`、可独立的 `thinking_effort`）→ 全局 `active_llm` 连接的 `default_model`（`resolveSessionEffectiveLlm`，`packages/backend/src/services/session-llm-resolver.ts`）。未配置可用 API key 时直接报 `LLM API key not configured`，不再回退到服务端环境变量默认值。`max_tokens` 配置在模型级，缺省时使用 `DEFAULT_MAX_OUTPUT_TOKENS`（当前 100000）。

### 4.2 maxOutputTokens

**条件**：`llmConfig.max_tokens` 有值时注入

**作用**：传给 `streamText` 的 `maxOutputTokens` 参数

---

## 五、完整请求组装时序

```
1. POST /api/chat/:userId 到达
   ├─ body: { message, selected_node_id?, session_id? }
   │
2. 路由层 (chat.ts:104-203)
   ├─ 确保活跃会话存在（无则创建，有则按session_id切换）
   ├─ 设置 SSE 响应头
   ├─ 构建 AgentFlowInput（含用户配置的 LLM 参数）
   └─ 可选：git state pre-prompt commit
   │
3. executeAgentFlow() (agent-flow.ts:48-96)
   ├─ 生成 traceId
   ├─ 解析有效 LLM 配置（用户配置 > 环境默认）
   ├─ Zod 校验 + API key 检查
   ├─ 写 trace: request 事件
   ├─ buildAgentContext() → 读取选中节点 + 计算地图摘要
   ├─ buildSystemPrompt() → BASE_SYSTEM_PROMPT + 动态上下文
   ├─ createAgentTools() → 12 个原始工具
   ├─ wrapTools() → 工具串行化 + 循环断路器 + 策略护栏
   └─ 初始化 mapDirtyInStep = false, roundIndex = 0
   │
4. chatService.chatStream() (chat-service.ts:262-312)
   ├─ readHistory() → 读取活跃会话历史
   ├─ 追加当前用户消息
   ├─ createModel() → 根据 protocol/provider 创建 LLM 实例
   └─ 组装 streamText 参数：
       ├─ model: LLM 实例
       ├─ system: 完整 system prompt
       ├─ messages: 历史消息 + 当前消息
       ├─ tools: 包装后的12个工具
       ├─ stopWhen: stepCountIs(30)
       ├─ prepareStep: 地图脏操作后刷新上下文
       ├─ onStepFinish: 标记脏状态 + 记录trace
       └─ maxOutputTokens: 如配置则传入
   │
5. streamText() (Vercel AI SDK)
   └─ 发起 LLM API 请求：
       ├─ system prompt（角色+规则+上下文）
       ├─ messages（历史+当前）
       ├─ tool definitions（JSON Schema）
       └─ max_tokens
```

---

## 六、条件注入速查表

| 注入项 | 源码位置 | 条件 | 阶段 |
|--------|---------|------|------|
| BASE_SYSTEM_PROMPT | context.ts:39-145 | 始终 | 初始构建 |
| 选中节点上下文 | context.ts:261-290 | selected_node_id 非空且节点存在 | 初始构建 + 每步刷新 |
| "未选中节点" 标记 | context.ts:292 | selected_node_id 为空或节点不存在 | 初始构建 + 每步刷新 |
| 地图概览 | context.ts:296-307 | 至少有一个学科节点 | 初始构建 + 脏操作后刷新 |
| 子节点过多警告 | context.ts:287-288 | 选中节点 children >= 10 | 初始构建 + 选中节点刷新时 |
| 用户最近操作 | context.ts:311-317 | recent_actions 非空 | **当前始终不注入**（MVP 空数组） |
| 会话历史 | chat-service.ts:273 | 始终 | 每次请求 |
| 当前用户消息 | chat-service.ts:277 | 始终 | 每次请求 |
| 12个工具定义 | tools.ts:263-1089 | 始终（重试时移除） | 初始构建 |
| 工具串行化包装 | wrapTool.ts:38 | 始终 | 初始构建 |
| 循环断路器 | loop-breaker.ts | 始终 | 初始构建 |
| 策略护栏 | guard.ts | 始终 | 工具执行时 |
| System prompt 步间刷新 | agent-flow.ts:106-113 | 上一步执行了地图脏工具 | 多步循环中 |
| maxOutputTokens | chat-service.ts:304-306 | llmConfig.max_tokens 有值 | 每次请求 |
| 工具移除（重试） | agent-flow.ts:366-385 | 首次调用异常且有工具 | 错误重试 |

---

## 七、多步循环中的上下文演变

Agent 最多执行 30 步。每一步 LLM 调用接收的完整上下文如下：

### 第1步

```
system:   BASE_SYSTEM_PROMPT + 动态上下文（初始）
messages: 会话历史 + 当前用户消息
tools:    12个包装后工具
```

### 第N步（N > 1）

```
system:   BASE_SYSTEM_PROMPT + 动态上下文（可能已刷新）
messages: 历史消息 + 用户消息 + [第1步的assistant回复 + tool_call + tool_result] + ...
tools:    12个包装后工具
```

AI SDK 自动在 messages 中追加每步的 assistant 输出和 tool 调用/结果。System prompt 通过 `prepareStep` 回调在脏操作后刷新。

### 关键区别

- **messages** 是累积的：每步的工具调用和结果都追加到数组中
- **system** 是替换的：`prepareStep` 返回新的 system prompt 替换旧的，不保留旧版本
- **tools** 始终不变：正常流程中不会增减工具

---

## 八、会话标题生成（独立 LLM 调用）

源码：[chat-service.ts:315-340](../../packages/backend/src/services/chat-service.ts#L315-L340)

**条件**：会话首条消息（assistant 消息数 <= 1）且会话无标题

**行为**：独立的 `generateText()` 调用，不使用 system prompt，不使用工具。

**注入内容**：
- `prompt`: "根据以下对话内容，生成一个不超过20字的会话标题。只输出标题本身，不要加引号或其他格式。\n\n用户：{userMessage前200字}\n助手：{assistantContent前300字}"
- `maxTokens`: 50
- `model`: 与主流程相同的 LLM 实例

此调用异步执行，不阻塞主流程。
