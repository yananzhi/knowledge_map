# Agent上下文机制分析

> **文档状态：⚠️ 约70%有效，增量过时**（2026-06 审计）
>
> **核心架构仍有效**：手动上下文构建/两层截断/prepareStep刷新/分层读取/LoopBreaker参数/Guard策略
>
> **过时点**：工具~15个→19个(新增evaluate_quiz/extract_quiz/merge_nodes/add_intermediate/review_animation)；SILENT_TOOLS/MAP_DIRTY_TOOLS从硬编码→元数据动态派生；search_html maxMatches 10→5；read_html_range DEFAULT_MAX_LINES 200→150；get_node大文件从截断→骨架；新增review_animation读写子代理；辅助LLM调用点缺plan_intro_page/review_animation

> 本文档分析 knowledge_map 项目中 Agent 的 LLM 上下文如何生成、管理、截断和刷新，
> 以及大文件场景下的内容控制策略。

---

## 1. 上下文组成与模块归属

Agent 发送给 LLM 的请求由三部分组成：

| 组成部分 | 管理模块 | 文件 | 大小估计 |
|---------|---------|------|---------|
| System Prompt | `context.ts` | `buildSystemPrompt()` | ~3500字(BASE) + ~800字(模式提示) + ~200字(动态上下文) |
| Message History | `chat-service.ts` | `readHistory()` + 截断逻辑 | 最多60条消息 |
| Tools Schema | `tools.ts` | `createAgentTools()` 的 JSON Schema | ~15个工具，每个~200-500字 |

### 模块职责总览

| 模块 | 文件 | 职责 |
|------|------|------|
| 上下文构建 | `context.ts` | System Prompt拼接、动态节点/地图上下文 |
| 消息历史 | `chat-service.ts` | 历史读取、截断、归档 |
| 工具定义 | `tools.ts` | 工具Schema定义、执行逻辑 |
| 工具包装 | `wrapTool.ts` | 循环断路、守卫检查、串行队列、trace日志 |
| 工具守卫 | `guard.ts` | 策略检查（跨学科放置等） |
| 循环断路器 | `loop-breaker.ts` | 防止同一工具无限循环调用 |
| HTML搜索 | `html-search.ts` | searchInHtml / readHtmlRange / extractDomSkeleton |
| HTML探索子代理 | `explore-html-agent.ts` | 隔离LLM上下文中的HTML探索 |
| HTML编辑 | `file-edit.ts` | applyEditWithValidation |
| 上下文刷新 | `agent-flow.ts` | dirty标记 + prepareStep回调 |
| 前端警告 | `agent-flow.ts` | CONTEXT_WARNING_THRESHOLD |
| 会话归档 | `chat-service.ts` | ARCHIVE_THRESHOLD |

---

## 2. 上下文构建模式：手动构建，非 AI SDK 自动管理

### 2.1 结论

**项目完全不使用 Vercel AI SDK 的自动上下文管理机制。** 所有 LLM 调用的上下文（system prompt、messages、prompt）都是手动组装的：

- **消息历史**：自己从 JSON 文件读取、自己截断、自己拼 `messages` 数组
- **系统提示词**：自己读节点数据、自己拼接字符串（`buildSystemPrompt()`）
- **多步刷新**：自己通过 `prepareStep` 回调检测脏标记并重建系统提示词
- **无 `useChat`**：前端不用 AI SDK 的 `useChat` hook，后端不依赖 AI SDK 管理的会话存储

AI SDK 唯一的"自动"行为是：`streamText` 在 `maxSteps=30` 内部，LLM 返回工具调用时 SDK 自动执行工具并把结果追加到 `messages` 再传给 LLM——这是**工具调用循环机制**，不是上下文管理。

### 2.2 全项目 LLM 调用点一览

| 文件 | 函数 | 传参方式 | 有工具？ | 说明 |
|------|------|---------|---------|------|
| `chat-service.ts` | `chatStream()` | `system` + `messages`（完整对话历史） | ✅ 有（guarded tools） | **主聊天路径**，唯一传递完整多轮历史 |
| `chat-service.ts` | `generateSessionTitle()` | `messages` only | ❌ | 生成会话标题 |
| `generate-chat-guidance.ts` | `generateChatGuidance()` | `system` + `messages`（单轮） | ❌ | 引导词生成，上下文嵌在单条 user message 中 |
| `generate-node-guidance.ts` | `generateNodeGuidance()` | `system` + `messages`（单轮） | ❌ | 节点引导词，节点元数据嵌在单条 user message 中 |
| `guard.ts` | `checkRelevanceWithLLM()` | `messages` only（单条） | ❌ | 相关性检查，整个 prompt 是单条 user message |
| `quiz-evaluate.ts` | `executeQuizEvaluation()` | `prompt` only | ❌ | 考试评估，所有内容拼成一个字符串 |
| `explore-html-agent.ts` | `runExploreHtmlAgent()` | `system` + `prompt` | ✅ 只读工具 | HTML 探索子代理，完全隔离上下文 |

### 2.3 主聊天路径的消息组装流程

`agent-flow.ts` → `ChatService.chatStream()` → `streamText()` 的完整链路：

1. **`readHistory(userId)`**：从磁盘 JSON 文件读取会话消息
2. **滑动窗口截断**：`> 80` 条时只保留最后 `60` 条（详见第 3 节）
3. **手动组装 `messages` 数组**：
   ```
   messages = [...truncatedHistory, { role: "user", content: userMessage, ts: ... }]
   ```
4. **构建 `streamText` 参数**：
   ```typescript
   streamOptions = {
     model,
     system: systemPrompt,     // ← buildSystemPrompt() 手动构建
     messages,                  // ← 手动组装的数组
     tools,                     // ← createAgentTools() 的 guarded tools
     stopWhen: stepCountIs(30),
     prepareStep,               // ← 回调：地图脏时刷新 systemPrompt
     onStepFinish,              // ← 回调：标记 mapDirtyInStep
     maxOutputTokens,
     abortSignal,
     timeout,
   }
   ```
5. **返回** `streamText` 结果 + `updatedHistory` + `messages`（用于日志）

### 2.4 辅助 LLM 调用的上下文策略

所有辅助调用都是**单轮**（无对话历史），相关上下文嵌入单条消息内：

| 调用 | 上下文来源 | 嵌入方式 |
|------|----------|---------|
| 引导词生成 | 最近 2-3 条聊天消息 | 作为文本嵌入 `buildPostConversationPrompt()` 构造的 user message |
| 节点引导词 | 节点元数据（label/status/mastery/children/scores） | `buildNodeGuidancePrompt()` 构造的 user message |
| Guard 相关性检查 | 用户消息 + 选中节点 + 工具参数 | 模板替换 `RELEVANCE_CHECK_PROMPT` |
| 考试评估 | 题目 + 用户答案 + 知识上下文 | `buildQuizEvaluateInput()` 拼接成 `prompt` 字符串 |
| HTML 探索子代理 | 探索任务 + 节点 ID | `system` + `prompt`，只读工具在隔离上下文中操作 |

### 2.5 消息持久化

消息存储在 `data/{userId}/chat-sessions/{sessionId}.json`，使用 `ChatMessage` schema：

```typescript
ChatMessageSchema = z.object({
  role: z.enum(["user", "assistant"]),
  content: z.string(),
  ts: z.string().datetime(),
});
```

无 AI SDK 管理的会话存储——`ChatService` 自己负责持久化和读取。

---

## 3. System Prompt 构建

`buildSystemPrompt(context, introGenerationMode)` 拼接以下部分：

### 2.1 BASE_SYSTEM_PROMPT（硬编码，~350行）

包含：
- **角色定义**：面向小学生的AI学习伙伴
- **15个工具的使用规范**：create_node、edit_html、search_html、explore_html等
- **HTML内容规范**：CSS类名、考试页面约定、LaTeX规则
- **介绍页面内容要求**：可视化、现实联系、前置概念、反直觉之处
- **运行限制**：每轮最多30次create_node、循环断路器30次

### 2.2 模式提示（二选一）

| 模式 | 提示内容 | 触发条件 |
|------|---------|---------|
| `SINGLE_FILE_INTRO_PROMPT` | 单文件模式，动画内联，CSS作用域+JS隔离规则 | `introGenerationMode === "single-file"` |
| `SIMPLE_INTRO_PROMPT` | 单步模式，禁止空占位符 | `introGenerationMode === "simple"` |

### 2.3 动态上下文 `## 当前上下文`

```
## 当前上下文
### 用户选中的节点
- 名称：{label}
- ID：{id}
- 状态：{status}
- 学段：{level}
- 年级：{grade}
- 掌握度：{mastery}
- 标签：{tags}
- 类型：{node_type}
- HTML文件：{html_files}
- 子节点：{children}

### 知识地图概览
- 数学：5个子节点（1 mastered, 2 need_review, 2 unvisited）
- 物理：3个子节点（...）
...

### 最近操作
（MVP阶段为空数组）
```

**子节点≥10时**追加⚠️提醒，避免LLM尝试一次性创建过多子节点。

---

## 3. 消息历史管理

### 3.1 读取流程

```
chatService.readHistory(userId, sessionId)
  → 读取 data/{userId}/chat-sessions/{sessionId}.json
  → 返回消息数组
```

### 3.2 两层截断机制

#### L1: 前端警告（agent-flow.ts）

```typescript
CONTEXT_WARNING_THRESHOLD = 50
```

- 历史消息 > 50条 → 向前端发送 `context_warning` SSE事件
- 建议"新建会话以获得更好的回复质量"
- **不截断**，仅警告

#### L2: 滑动窗口截断（chat-service.ts）

```typescript
ARCHIVE_THRESHOLD = 100          // 会话归档阈值
CONTEXT_TRUNCATE_THRESHOLD = 80  // 截断触发阈值
CONTEXT_KEEP_COUNT = 60          // 保留最近消息数
```

- 历史消息 > 80条 → 截断保留最近60条
- 截断时在消息开头插入提示：
  > `[系统提示：早期对话历史因长度限制被截断，你只看到最近的对话]`
- 历史消息 ≥ 100条 → 自动归档会话

### 3.3 无摘要压缩

当前**没有**对话摘要/压缩机制，只有简单滑动窗口截断。被截断的早期消息完全丢失，LLM无法获取其中的信息（如早期创建的节点ID引用）。

---

## 4. 工具结果对上下文的影响

工具执行结果通过 AI SDK 的 `tool-result` 消息自动注入到 LLM 上下文中。

### 4.1 SILENT_TOOLS — 不向前端广播

以下工具的结果不向前端发送 `tool_call` SSE事件（但结果仍返回给LLM）：

```typescript
const SILENT_TOOLS = new Set([
  "record_progress", "search_nodes", "get_node", "update_mastery",
  "search_html", "read_html_range", "explore_html"
]);
```

### 4.2 工具结果控制

| 控制层 | 机制 | 说明 |
|-------|------|------|
| LoopBreaker | 同一工具连续调用≤30次，相同参数≤2次 | 拒绝并返回rejection_reason |
| Guard | 策略检查（跨学科放置等） | 拒绝并返回rejection_reason |
| ToolQueue | 串行化工具执行 | 避免AI SDK Promise.all并发竞态 |
| HTML_SIZE_LIMIT | get_node返回HTML body截断到20KB | 超过则标记html_truncated=true |

### 4.3 ToolResult 结构

```typescript
interface ToolResult {
  success: boolean;
  result?: "success" | "error" | "rejected";
  display?: string;          // 前端展示文本
  detail?: string;           // 详细信息（返回给LLM）
  rejection_reason?: string; // 拒绝原因
  updated_nodes?: string[];  // 受影响的节点ID列表
  data?: Record<string, unknown>;
  duration_ms?: number;
  token_usage?: { input_tokens?: number; output_tokens?: number };
}
```

---

## 5. 大文件内容控制策略

这是最近新增的关键能力，解决"大HTML文件不能一次性放入LLM上下文"的问题。

### 5.1 分层读取架构

```
LLM请求内容
├── get_node(include_html=false)  → 只返回元数据，不返回HTML
├── get_node(include_structure=true) → 返回DOM骨架摘要（~500B-1KB）
├── search_html(query)            → 返回匹配行+上下文（~3KB）
├── read_html_range(start, end)   → 返回指定行范围（最多200行）
└── explore_html(task)            → 隔离子代理探索，只返回报告（~4KB）
```

### 5.2 search_html — 精准搜索

**管理模块**：`html-search.ts` → `searchInHtml()`

| 控制参数 | 默认值 | 作用 |
|---------|-------|------|
| `maxMatches` | 10 | 最多返回10个匹配窗口 |
| `contextLines` | 5 | 每个匹配前后5行上下文 |
| `case_sensitive` | false | 默认不区分大小写 |

**关键设计**：
- **重叠窗口合并**：相邻匹配的上下文窗口自动合并，避免重复内容
- **截断标记**：超过maxMatches时返回 `truncated: true` + 提示文本
- **典型输出大小**：10个匹配 × (1匹配行 + 10上下文行) ≈ 110行 ≈ ~3KB

**内容选择逻辑**：
1. 逐行扫描HTML，收集所有包含query的行号
2. 取前maxMatches个匹配行
3. 为每个匹配行展开contextLines行的上下文窗口
4. 合并重叠的窗口
5. 格式化输出（带行号前缀）

### 5.3 read_html_range — 按行读取

**管理模块**：`html-search.ts` → `readHtmlRange()`

| 控制参数 | 值 | 作用 |
|---------|---|------|
| `DEFAULT_MAX_LINES` | 200 | 默认最大读取行数 |
| `HARD_MAX_LINES` | 200 | 硬性上限，不可超过 |

- 请求超过200行时截断并标记 `truncated: true`
- 输出带行号前缀（`   1: <div>...`），方便LLM引用行号进行edit_html操作
- 典型输出大小：200行 ≈ ~6-8KB

### 5.4 extractDomSkeleton — DOM骨架摘要

**管理模块**：`html-search.ts` → `extractDomSkeleton()`

**设计目标**：将46KB HTML压缩为~500B-1KB的骨架摘要

**压缩策略**：

| 策略 | 效果 |
|------|------|
| `<style>` 内容替换为 `(N rules)` 摘要 | 消除最大内容源 |
| `<script>` 内容替换为 `(N functions)` 摘要 | 消除第二大内容源 |
| 无id/无显著class的`<div>`跳过 | 大量包装div被忽略 |
| 内联标签（span/a/em等）跳过 | 除非有id或class |
| 最大深度5层 | 超出显示`...` |
| h1-h6和p标签只显示前20字符 | 内容预览而非全文 |
| 只保留有意义的CSS class | animation-container、example、tip、quiz等 |

**显著class列表**（SIGNIFICANT_DIV_CLASSES）：
```
section, animation, container, example, tip,
real-world, counter-intuitive, prerequisites,
quiz, question, interactive, viz
```

**输出格式**（树形结构）：
```
├── <h1>光的直线传播</h1>
├── <div class="animation-container" id="anim-chopstick">
│   └── <canvas id="chopstick-canvas">
├── <div class="example">
│   └── <p>影子的形成...</p>
├── <style> (12 rules) </style>
└── <script> (5 functions) </script>
```

### 5.5 explore_html — 隔离子代理

**管理模块**：`explore-html-agent.ts` → `runExploreHtmlAgent()`

这是最关键的设计：**explore_html运行在完全隔离的LLM上下文中**，不占用主代理的上下文窗口！

| 特性 | 值 | 说明 |
|------|---|------|
| 隔离模型 | 独立`generateText()`调用 | 与主代理的`streamText()`完全分离 |
| maxSteps | quick:3, medium:6, very thorough:10 | 子代理最多执行N步工具调用 |
| maxOutputTokens | 4096 | 子代理最终报告最多4096 tokens |
| 工具集 | 仅search_html + read_html_range | 只读，无修改能力 |
| 预加载HTML | 一次性读入bodyContent | 子代理工具操作内存中的字符串 |

**工作流程**：
1. 主代理调用 `explore_html` 工具，传入任务描述和thoroughness级别
2. 子代理在独立LLM上下文中启动，拥有自己的system prompt和工具集
3. 子代理使用search_html/read_html_range反复搜索HTML
4. 子代理生成文本报告（行号范围+关键标识符+3-5行代码片段）
5. 报告作为explore_html的工具结果返回给主代理
6. **只有最终报告进入主代理上下文**，中间搜索过程被隔离

**内容选择逻辑**：
- 子代理的system prompt指导其先搜索关键词，再按需read_html_range查看细节
- 彻底度(thoroughness)控制子代理的搜索步数上限
- 最终报告格式固定：行号范围 + 关键标识符 + 上下文摘要

---

## 6. 上下文刷新机制

### 6.1 Dirty标记

当以下工具（MAP_DIRTY_TOOLS）执行后，标记地图数据为脏：

```typescript
const MAP_DIRTY_TOOLS = new Set([
  "create_node", "update_status", "move_node", "delete_node",
  "update_node", "edit_html", "plan_intro_page", "add_relation",
  "merge_nodes", "add_intermediate_node", "evaluate_quiz_answers"
]);
```

### 6.2 prepareStep 回调

每轮LLM调用前，AI SDK触发 `prepareStep` 回调：

```
prepareStep({ stepCount, tools })
  → 检查 mapDirtyInStep 标记
  → 若脏：
    1. refreshAgentContext() — 重新读取选中节点和地图概览
    2. buildSystemPrompt() — 重建系统提示
    3. 返回 { system: newSystemPrompt } 给AI SDK替换
  → 若未脏：无操作
```

这确保了LLM在每轮工具调用后都能看到最新的地图状态。

### 6.3 HTML验证注入

单文件模式下，创建/修改节点后用Playwright验证HTML：

- 验证失败时，将错误信息追加到systemPrompt末尾：
  > `## 上一轮 HTML 验证警告\n节点 "xxx" 存在以下问题...`
- 这是一种"动态上下文注入"，根据验证结果向LLM提供修复指导

---

## 7. LLM上下文上限问题分析

### 7.1 当前状态：没有处理LLM上下文窗口上限

**结论：当前没有机制检测或处理LLM上下文窗口即将耗尽的情况。**

### 7.2 具体问题

| 问题 | 说明 |
|------|------|
| 消息条数阈值 ≠ token上限 | 用消息条数（80条截断、100条归档）做代理指标，但不同消息长度差异巨大 |
| 无token计数 | 代码中没有任何地方计算或估算当前上下文的token数 |
| AI SDK不提供剩余上下文 | `streamText()` 的 `usage` 只返回input/output tokens |
| 工具结果无总体大小限制 | search_html/read_html_range单次有上限，但多次调用的累积结果无限制 |
| edit_html的diff结果可能很大 | 修改大文件时返回的diff信息可能很大 |

### 7.3 间接保护机制

虽然缺乏直接的上下文上限处理，但存在以下间接保护：

| 机制 | 保护效果 |
|------|---------|
| LoopBreaker | 防止无限循环产生大量工具结果 |
| explore_html隔离 | 大文件探索不污染主上下文 |
| HTML_SIZE_LIMIT (20KB) | get_node返回的HTML body截断 |
| search_html的maxMatches (10) | 搜索结果数量限制 |
| read_html_range的HARD_MAX_LINES (200) | 读取行数硬上限 |
| explore_html的maxOutputTokens (4096) | 子代理报告大小限制 |
| CONTEXT_TRUNCATE_THRESHOLD (80条) | 滑动窗口截断 |
| SILENT_TOOLS | 减少前端SSE事件（不影响LLM上下文） |

### 7.4 潜在风险场景

| 场景 | 风险 |
|------|------|
| 连续修改多个大HTML文件 | 工具结果累积，可能超过上下文窗口 |
| 多步intro生成（plan→generate viz×N→compose） | 中间结果全部留在上下文 |
| 长对话中工具调用频繁 | 消息条数增长快但每条都很大 |
| 探索多个节点的大文件 | 多次explore_html报告+搜索结果累积 |
| 考试页面评估 | evaluate_quiz_answers可能返回大量评估结果 |

### 7.5 典型上下文消耗估算

以GPT-4o的128K上下文窗口为例：

| 组成部分 | 估算token消耗 |
|---------|-------------|
| System Prompt | ~3,000 tokens |
| Tools Schema (15个) | ~5,000 tokens |
| 消息历史 (60条，含工具结果) | ~30,000-60,000 tokens |
| 单轮工具结果 | ~500-5,000 tokens |
| **总计** | **~38,000-73,000 tokens** |

在极端情况下（大文件多次搜索+长对话），可能接近或超过上下文窗口限制。

---

## 8. 改进建议

### 8.1 短期改进（低成本）

1. **添加token估算日志**：在prepareStep中估算当前上下文token数，记录到trace日志
2. **工具结果大小限制**：对工具返回的detail字段设置总体大小上限（如10KB）
3. **上下文警告增强**：除了消息条数，还考虑最近N条消息的总大小

### 8.2 中期改进（中等成本）

4. **对话摘要压缩**：截断前对早期消息生成摘要，保留关键信息（创建的节点ID、修改历史等）
5. **按需加载工具Schema**：根据当前任务阶段只加载相关工具的Schema
6. **recent_actions填充**：实现最近操作记录，帮助LLM理解上下文

### 8.3 长期改进（高成本）

7. **token级别上下文管理**：实时跟踪token消耗，动态调整截断策略
8. **分层上下文架构**：类似explore_html的隔离模式，将更多操作放到子代理中
9. **上下文压缩管线**：对历史消息进行智能压缩（保留关键实体引用，删除冗余描述）
