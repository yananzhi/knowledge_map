# Claude Code 上下文机制深度分析

> **文档状态：⚠️ 部分过时**（2026-06 审计）
>
> 本文档分析的是Claude Code工具本身的上下文机制，不是本项目的设计文档。核心洞察仍有效，但部分细节可能因Claude Code版本迭代而过时。本项目的Agent上下文实现参考了本文档的结论，当前实现与文档分析方向一致。

> 基于 Claude Code 源代码逆向分析，提炼其上下文管理的核心设计模式，
> 为 knowledge_map 项目的上下文优化提供参考。

---

## 1. 上下文整体架构

Claude Code 发送给 LLM 的请求由三部分组成：

| 组成部分 | 管理模块 | 作用 | 缓存策略 |
|---------|---------|------|---------|
| System Prompt | `constants/prompts.ts` → `getSystemPrompt()` | 角色定义 + 工具使用规范 + 环境信息 | 对话内缓存（prompt cache） |
| User Context | `context.ts` → `getUserContext()` | CLAUDE.md内容 + 当前日期 | 对话内缓存 |
| System Context | `context.ts` → `getSystemContext()` | Git状态 + 缓存破坏标记 | 对话内缓存 |
| Message History | `QueryEngine.ts` → `mutableMessages` | 对话消息流（含工具调用/结果） | 逐条追加 |

### 组装流程（QueryEngine.submitMessage）

```
1. fetchSystemPromptParts() → 获取 defaultSystemPrompt + userContext + systemContext
2. 拼接 systemPrompt = [customPrompt | defaultSystemPrompt] + [memoryPrompt] + [appendPrompt]
3. processUserInput() → 处理斜杠命令、附件、用户消息
4. query(messages, systemPrompt, userContext, systemContext, ...) → 进入主查询循环
```

**关键洞察**：systemPrompt + userContext + systemContext 三者构成 API 请求的缓存前缀（cache-key prefix），在对话期间保持不变以命中 prompt cache。只有 Message History 部分逐轮增长。

---

## 2. 上下文组合原则

### 2.1 分层注入

Claude Code 将上下文分为 **稳定层** 和 **动态层**：

| 层级 | 内容 | 变化频率 | 缓存命中率 |
|------|------|---------|-----------|
| L1: System Prompt | 角色、工具规范、环境 | 对话内不变 | 最高 |
| L2: User Context | CLAUDE.md、日期 | 对话内不变 | 高 |
| L3: System Context | Git状态（快照） | 对话内不变 | 高 |
| L4: Compact Summary | 压缩摘要 | 压缩时替换 | 中 |
| L5: Message History | 用户/助手/工具消息 | 每轮追加 | 最低 |

**设计原则**：高缓存命中率的层放前面，频繁变化的层放后面。这样 API 只需重新计算变化部分，节省大量 prompt cache read tokens。

### 2.2 环境上下文快照化

```typescript
// context.ts: getSystemContext()
// Git status 是对话开始时的快照，不会在对话中更新
return {
  ...(gitStatus && { gitStatus }),  // "This is the git status at the start of the conversation. Note that this status is a snapshot in time..."
  ...(cacheBreaker ? { cacheBreaker } : {}),
}
```

**原则**：环境信息只取一次快照，而非实时查询。避免每轮重复 I/O，也保持缓存键稳定。

### 2.3 CLAUDE.md 作为持久上下文

```typescript
// context.ts: getUserContext()
return {
  ...(claudeMd && { claudeMd }),  // 用户的自定义指令
  currentDate: `Today's date is ${getLocalISODate()}.`,
}
```

CLAUDE.md 文件的内容会作为 user context 注入每轮对话，类似于系统提示词的扩展。这是用户自定义行为规则的标准方式。

---

## 3. 自动压缩（Auto-Compact）机制

这是 Claude Code 最核心的上下文管理能力。

### 3.1 触发条件

```typescript
// autoCompact.ts

const AUTOCOMPACT_BUFFER_TOKENS = 13_000  // 预留缓冲
const MAX_OUTPUT_TOKENS_FOR_SUMMARY = 20_000  // 摘要最大输出

function getAutoCompactThreshold(model: string): number {
  const effectiveContextWindow = contextWindow - reservedTokensForSummary
  return effectiveContextWindow - AUTOCOMPACT_BUFFER_TOKENS
}

async function shouldAutoCompact(messages, model): boolean {
  const tokenCount = tokenCountWithEstimation(messages) - snipTokensFreed
  return tokenCount >= autoCompactThreshold  // ≈ 上下文窗口 - 33K tokens
}
```

**触发时机**：每轮查询前检查，当 token 使用量达到 `上下文窗口 - 33K` 时自动触发。

**阈值层级**：

| 阶段 | 阈值（相对有效窗口） | 动作 |
|------|---------------------|------|
| 正常 | < 90% | 无动作 |
| 警告 | ≥ 90% - 20K | 前端显示黄色警告 |
| 错误 | ≥ 90% - 20K | 前端显示红色错误 |
| 自动压缩 | ≥ 90% - 13K | 自动触发压缩 |
| 阻塞 | ≥ 100% - 3K | 拒绝新请求，强制手动压缩 |

### 3.2 压缩执行流程

```
shouldAutoCompact() = true
  → trySessionMemoryCompaction()     // 优先尝试会话记忆压缩
  → compactConversation()            // 回退到LLM摘要压缩
    → stripImagesFromMessages()      // 移除图片，避免压缩请求超限
    → analyzeContext()               // 分析上下文结构
    → getCompactPrompt()             // 构建压缩提示词
    → runForkedAgent() / queryModelWithStreaming()  // 调用LLM生成摘要
    → formatCompactSummary()         // 格式化摘要（移除analysis块）
    → 创建 compact_boundary 消息     // 标记压缩边界
    → runPostCompactCleanup()        // 清理压缩后状态
```

### 3.3 压缩提示词设计

压缩提示词是精心设计的，确保摘要质量：

```
CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.     ← 防止LLM调用工具
...
<analysis>                                                  ← 思考草稿区（会被移除）
  1. 按时间分析每条消息...
</analysis>

<summary>                                                   ← 最终摘要（保留）
  1. Primary Request and Intent
  2. Key Technical Concepts
  3. Files and Code Sections（含完整代码片段）
  4. Errors and fixes
  5. Problem Solving
  6. All user messages
  7. Pending Tasks
  8. Current Work
  9. Optional Next Step
</summary>
```

**关键设计**：
- **analysis 块是草稿**：让 LLM 先思考再总结，但草稿在 `formatCompactSummary()` 中被移除，不进入后续上下文
- **9段式摘要结构**：覆盖用户意图、技术概念、代码细节、错误修复、待办任务等
- **Current Work 精确描述**：包括文件名和代码片段，确保压缩后能无缝继续
- **Next Step 直接引用**：引用最近对话原文，防止任务漂移

### 3.4 压缩后的上下文重建

```typescript
// prompt.ts: getCompactUserSummaryMessage()
`This session is being continued from a previous conversation that ran out of context.
The summary below covers the earlier portion of the conversation.

${formattedSummary}

If you need specific details from before compaction, read the full transcript at: ${transcriptPath}

Recent messages are preserved verbatim.

Continue the conversation from where it left off without asking the user any further questions.
Resume directly — do not acknowledge the summary, do not recap what was happening...`
```

**关键洞察**：
- 压缩后，摘要替换早期消息，但**最近的消息保留原文**
- 如果需要压缩前的精确细节，LLM 可以读取 transcript 文件
- 明确指示 LLM "直接继续，不要回顾"，避免浪费 tokens 在过渡性回复上

### 3.5 局部压缩（Partial Compact）

除了全量压缩，还支持局部压缩——只压缩部分消息：

| 模式 | direction | 说明 |
|------|-----------|------|
| from | 保留早期，压缩近期 | 近期消息被摘要替换 |
| up_to | 压缩早期，保留近期 | **最常用**：摘要放在前面，近期消息原文跟在后面 |

`up_to` 模式的摘要多了第9节 "Context for Continuing Work"，因为后续消息会跟在摘要后面，需要提供衔接上下文。

### 3.6 熔断机制

```typescript
const MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES = 3

// 连续3次压缩失败后，停止尝试
if (tracking.consecutiveFailures >= MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES) {
  return { wasCompacted: false }
}
```

防止上下文不可恢复时反复发起注定失败的 API 调用。

---

## 4. 子Agent（Explore Agent）设计

### 4.1 设计哲学

Claude Code 的 Explore Agent 与 knowledge_map 的 `explore_html` 子代理理念相同：
**将大范围探索隔离在独立上下文中，只返回摘要报告给主代理**。

### 4.2 Explore Agent 定义

```typescript
// exploreAgent.ts
export const EXPLORE_AGENT: BuiltInAgentDefinition = {
  agentType: 'Explore',
  disallowedTools: [AGENT_TOOL_NAME, FILE_EDIT_TOOL_NAME, FILE_WRITE_TOOL_NAME, ...],
  model: 'inherit',            // 继承主代理的模型
  omitClaudeMd: true,          // 不加载CLAUDE.md，节省~5-15K tokens
  getSystemPrompt: () => getExploreSystemPrompt(),
}
```

**关键特性**：

| 特性 | 值 | 说明 |
|------|---|------|
| 只读 | 禁止 Edit/Write/Agent 工具 | 只搜索，不修改 |
| 省略 CLAUDE.md | `omitClaudeMd: true` | 省去不相关的项目规则，节省 5-15K tokens |
| 省略 Git 状态 | Explore/Plan 类型自动跳过 | 省去 ~40KB 的 git status 快照 |
| 继承模型 | `model: 'inherit'` | Ant 用户继承主模型，外部用户用 Haiku（更快更便宜） |

### 4.3 Explore Agent 系统提示词

```
You are a file search specialist for Claude Code. You excel at thoroughly navigating and exploring codebases.

=== CRITICAL: READ-ONLY MODE - NO FILE MODIFICATIONS ===
...

Your strengths:
- Rapidly finding files using glob patterns
- Searching code and text with powerful regex patterns
- Reading and analyzing file contents

NOTE: You are meant to be a fast agent that returns output as quickly as possible.
- Make efficient use of the tools
- Wherever possible, try to spawn multiple parallel tool calls
```

**设计要点**：
- 明确只读约束，防止 LLM 尝试修改文件
- 强调速度和效率，鼓励并行工具调用
- 没有复杂的输出格式要求，直接以消息形式返回

### 4.4 子Agent的上下文构建

```typescript
// runAgent.ts

// 1. 上下文消息：Fork模式继承父代理对话，否则为空
const contextMessages = forkContextMessages ? filterIncompleteToolCalls(forkContextMessages) : []
const initialMessages = [...contextMessages, ...promptMessages]

// 2. 用户上下文：可选择性省略CLAUDE.md
const resolvedUserContext = shouldOmitClaudeMd ? userContextNoClaudeMd : baseUserContext

// 3. 系统上下文：Explore/Plan省略Git状态
const resolvedSystemContext = (agentType === 'Explore' || agentType === 'Plan')
  ? systemContextNoGit : baseSystemContext

// 4. 系统提示词：Agent自定义prompt + 环境详情增强
const agentSystemPrompt = await getAgentSystemPrompt(agentDefinition, ...)

// 5. 独立查询循环
for await (const message of query({
  messages: initialMessages,
  systemPrompt: agentSystemPrompt,
  userContext: resolvedUserContext,
  systemContext: resolvedSystemContext,
  ...
})) { ... }
```

### 4.5 Fork 子代理 vs Fresh 子代理

| 特性 | Fork（继承上下文） | Fresh（新上下文） |
|------|-------------------|------------------|
| 触发 | 省略 `subagent_type` | 指定 `subagent_type: "Explore"` |
| 初始消息 | 继承父代理完整对话 | 只有 prompt 消息 |
| 模型 | 必须同模型（共享cache） | 可用不同模型 |
| 适用场景 | 研究型任务，需要父上下文 | 专用Agent，独立任务 |
| cache共享 | ✅ 共享父代理prompt cache | ❌ 独立cache |

**Fork的核心优势**：因为继承父代理的完整消息历史，API 请求的前缀与父代理完全一致，可以命中 prompt cache，极大降低成本和延迟。

### 4.6 Agent Tool 的提示词教育

Claude Code 在 Agent Tool 的描述中花大量篇幅"教育"主代理如何正确使用子代理：

```
## Writing the prompt
Brief the agent like a smart colleague who just walked into the room — 
it hasn't seen this conversation, doesn't know what you've tried...

**Never delegate understanding.** Don't write "based on your findings, fix the bug" 
or "based on the research, implement it." Those phrases push synthesis onto the 
agent instead of doing it yourself.
```

**关键原则**：
- 给子代理提供足够的上下文（像给刚进来的同事讲解）
- 不要把理解/综合工作推给子代理
- 明确告诉子代理是"研究"还是"实现"

---

## 5. 对 knowledge_map 的改进启示

### 5.1 短期可借鉴的设计

| Claude Code 机制 | knowledge_map 对应改进 | 优先级 |
|-----------------|----------------------|-------|
| token估算 + 自动压缩 | 添加token估算，达到阈值时自动压缩历史 | 高 |
| 压缩提示词9段结构 | 设计适合教育场景的摘要结构（节点ID、编辑历史、用户意图） | 高 |
| 压缩后"直接继续"指令 | 压缩后指示LLM不要回顾，直接继续工作 | 中 |
| Explore Agent省略CLAUDE.md | 子代理按需加载/省略系统提示词 | 中 |
| 熔断机制 | 压缩/请求连续失败时停止重试 | 低 |

### 5.2 中期架构改进

1. **分层上下文缓存**：将系统提示词分为稳定层（角色+工具规范）和动态层（节点状态+最近操作），稳定层保持不变以命中缓存
2. **压缩管线**：实现类似Claude Code的自动压缩流程——token估算 → 阈值检查 → LLM摘要 → 边界标记 → 上下文重建
3. **Fork子代理模式**：让explore_html可以选择继承主代理上下文（用于需要上下文的探索）或完全隔离（用于纯搜索）

### 5.3 摘要结构建议

针对 knowledge_map 场景，压缩摘要应包含：

```
1. 用户意图：当前学习目标、选中的节点
2. 知识地图状态：已创建/修改的节点列表（ID + 名称 + 状态）
3. HTML编辑记录：修改的文件 + 关键变更摘要
4. 错误与修复：Playwright验证失败 + 修复方式
5. 用户反馈：用户明确的偏好/纠正
6. 当前任务：正在进行的操作（含节点ID和文件路径）
7. 下一步：直接引用用户最近的请求
```

---

## 6. 关键源文件索引

| 文件 | 职责 |
|------|------|
| `context.ts` | 系统/用户上下文构建（Git状态、CLAUDE.md、日期） |
| `QueryEngine.ts` | 查询生命周期管理、消息状态、压缩边界处理 |
| `utils/queryContext.ts` | fetchSystemPromptParts：系统提示词+上下文组装 |
| `services/compact/autoCompact.ts` | 自动压缩触发判断、阈值计算、熔断器 |
| `services/compact/compact.ts` | 压缩执行主流程（消息分组、LLM摘要、边界标记） |
| `services/compact/prompt.ts` | 压缩提示词模板（BASE/PARTIAL/UP_TO三种） |
| `services/compact/sessionMemoryCompact.ts` | 会话记忆压缩（优先于LLM摘要） |
| `tools/AgentTool/built-in/exploreAgent.ts` | Explore Agent定义（只读、省略CLAUDE.md） |
| `tools/AgentTool/runAgent.ts` | 子Agent执行引擎（上下文构建、查询循环） |
| `tools/AgentTool/prompt.ts` | Agent Tool使用提示词（教育主代理如何委派） |