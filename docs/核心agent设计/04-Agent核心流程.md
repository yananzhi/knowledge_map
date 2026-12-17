# 04 Agent核心流程：端到端设计

> **实现状态审查（2026-06-16）**
>
> **未实现功能点**：
>
> | # | 功能点 | 说明 |
> |---|---|---|
> | 1 | recent_actions 始终为空数组 | context.ts:467 硬编码 []，refreshAgentContext 也不追加操作。record_progress 写入 actions.jsonl 但无读取逻辑注入AgentContext |
> | 2 | validateToolInput 确定性校验函数不存在 | 文档 Step 6 设计通用外层校验，实际参数校验下放到各 tool execute 用 Zod schema 完成 |
> | 3 | onToolCall 回调刷新 AgentContext 未按设计实现 | 改为 prepareStep 回调中按 step 刷新(非按单个 tool call)，功能效果等价但位置不同 |
> | 4 | SSE type:"intent" 事件已弃用但残留 | 后端不再产出，但前端 transport.ts:22 仍保留 onIntent 回调，ChatPanel.tsx:417 仍处理。遗留代码未清理 |
>
> **已过时设计点**：
> - maxToolRoundtrips: 5 → 实际 maxSteps=30（agent-flow.ts:173）
> - wrapTool 架构已演进：Loop Breaker 拆为独立模块，确定性校验融入各 tool execute，tool queue 拆为 tool-queue.ts
> - MAP_DIRTY_TOOLS 改为从工具元数据动态派生，非硬编码列表

## 1. 现状流程

```
用户输入 → detectIntent(generateText) → handleIntent → streamText → SSE(text+intent+done)
```

问题：
- 两次 LLM 调用，意图识别和回复生成割裂
- 上下文信息不足（缺少选中节点、操作历史）
- tool 执行结果只能通过 reply_hint 间接影响回复

## 2. 新流程

```
                              用户
                               │
                               ▼
                    ┌──────────────────────┐
                    │  用户输入 + 选中节点  │
                    │  (message,            │
                    │   selected_node_id)   │
                    └──────────┬───────────┘
                               │
                               ▼
                    ┌─ 生成 trace_id ──────────────────────────────────┐
                    │  trace_id = `t_${Date.now()}_${randomSuffix}`    │
                    └────────┬──────────────────────────────────────────┘
                             │
                             ▼
                    ┌─ 组装 AgentContext ─────────┐
                    │ • selected_node (含mastery)  │
                    │ • recent_actions             │
                    │ • map_summary                │
                    │ • trace_id                   │
                    └────────┬─────────────────────┘
                             │
                             ▼
                    ┌─ 构建 system prompt ──────┐
                    │ • 角色设定                 │
                    │ • AgentContext 注入        │
                    │ • 可用工具说明              │
                    └────────┬──────────────────┘
                             │
          ┌──────────────────▼──────────────────────────────────────────┐
          │        多轮自主循环 (maxToolRoundtrips: 5)                  │
          │                                                             │
          │  ┌─ 调用 LLM (streamText) ────────────────────────────┐   │
          │  │  model + system + messages + tools                  │   │
          │  └──────────────┬─────────────────────────────────────┘   │
          │                 │                                         │
          │      ┌──────────┼──────────┐                              │
          │      ▼          ▼          ▼                              │
          │  纯文本回复  tool_calls   无 tool call                    │
          │      │       (一个或多个)      │                          │
          │      │          │               │                        │
          │      │          ▼               │                        │
          │      │   ┌─ wrapTool 外层校验 ─┐ │                        │
          │      │   │                     │ │                        │
          │      │   │ ┌─ Loop Breaker ──┐│ │                        │
          │      │   │ │ 同一tool连续次数？│ │                        │
          │      │   │ └──┬──────────────┘│ │                        │
          │      │   │    │ 通过           │ │                        │
          │      │   │    ▼                │ │                        │
          │      │   │ ┌─ 确定性校验 ───┐│ │                        │
          │      │   │ │ 参数格式合法？  ││ │                        │
          │      │   │ │ 目标节点存在？  ││ │                        │
          │      │   │ │ 状态转换合法？  ││ │                        │
          │      │   │ └──┬─────────────┘│ │                        │
          │      │   │    │ 通过          │ │                        │
          │      │   └────┼───────────────┘ │                        │
          │      │        │                 │                        │
          │      │        ▼                 │                        │
          │      │   ┌─ tool.execute() ───┐ │                        │
          │      │   │                    │ │                        │
          │      │   │ ┌ 教育策略 Guard ┐ │ │                        │
          │      │   │ │ 未验证 mastery？│ │ │                        │
          │      │   │ │ 直接给答案？    │ │ │                        │
          │      │   │ │ 难度适合学生？  │ │ │                        │
          │      │   │ └──┬─────────────┘ │ │                        │
          │      │   │    │ 通过           │ │                        │
          │      │   │    ▼                │ │                        │
          │      │   │  执行业务逻辑      │ │                        │
          │      │   │    │                │ │                        │
          │      │   │    ▼                │ │                        │
          │      │   │  返回 ToolResult   │ │                        │
          │      │   └────┬────────────────┘ │                        │
          │      │        │                  │                        │
          │      │        ▼                  │                        │
          │      │   ┌─ 执行结果 ──────────────────────────────────┐  │
          │      │   │                                             │  │
          │      │   ├─ success ──→ SSE + Trace                    │  │
          │      │   │                                             │  │
          │      │   ├─ rejected ──→ SSE(拦截原因) + Trace        │  │
          │      │   │                                             │  │
          │      │   └─ error ──→ 错误原因返回 LLM                │  │
          │      │    │            │                                │  │
          │      │    │            ▼                                │  │
          │      │    │     ┌───────────────┐                       │  │
          │      │    │     │ LLM 自纠错   │                       │  │
          │      │    │     │ 分析错误原因 │                       │  │
          │      │    │     │ 修正后的call │                       │  │
          │      │    │     └───────────────┘                       │  │
          │      │   └─────────────┬───────────────────────────────┘  │
          │      │                 │                                  │
          │      │                 ▼                                  │
          │      │    ┌─ 刷新 AgentContext ───────────────────────┐   │
          │      │    │ 重新读取 map_summary / selected_node    │   │
          │      │    │ 下一轮 LLM 能看到最新的地图状态        │   │
          │      │    └────────┬─────────────────────────────────┘   │
          │      │             │                                     │
          │      │             └───→ 继续下一轮 ←────────────────────┘
          │      │                                                   │
          │      ▼                                                   │
          │   SSE: type:"text" → 结束循环                             │
          │                                                          │
          └──────────────────────────────────────────────────────────┘
                             │
                             ▼
               ┌─── SSE 最终推送 ──────────────────┐
               │  type:"done"                       │
               │  (含 trace_id + updated_nodes)     │
               └────────┬───────────────────────────┘
                        │
                        ▼
               ┌─────────────────────────────────────────────────────┐
               │               写入 Trace Log                        │
               │  全链路可追踪: traceId → 上下文 → LLM调用 → tool执行 │
               └─────────────────────────────────────────────────────┘
```

### 流程关键设计

**1. 意图识别 = LLM 选择调用哪个 tool**

没有独立的意图分类步骤。LLM 通过 tool calling 自行决定行为：
- **纯文本回复**：LLM 不调用任何 tool（简单问答/闲聊/追问用户）
- **知识地图操作**：LLM 调用 create_node / generate_page / update_status 等 tool
- **需求不明确**：LLM 在回复文本中主动追问用户

意图识别不再是一个前置步骤，而是贯穿在每一轮 LLM 调用中的持续判断。

**2. 多轮自主循环取代显式 Task 调度**

不再有代码层的"Task"数据结构和调度器。复杂请求通过 `maxToolRoundtrips: 5` 的多轮循环自然展开：

```
用户: "帮我学分数"
    │
    ▼
第1轮 LLM: 调用 create_node({ label: "分数", parent: "数学" })
    │  tool_result: success → 节点已创建
    ▼
  刷新 AgentContext → map_summary 反映新节点
    │
    ▼
第2轮 LLM: 看到更新后的地图，调用 generate_page({ nodeId: "分数", type: "intro" })
    │  tool_result: success → 页面已生成
    ▼
  刷新 AgentContext
    │
    ▼
第3轮 LLM: 调用 record_progress({ nodeId: "分数", event: "start" })
    │  tool_result: success
    ▼
第4轮 LLM: 纯文本回复 "我已经为你创建了分数节点..."
```

每一轮 LLM 都能看到前一轮 tool 执行的结果，以及刷新后的地图状态。LLM 自行决定下一步调用什么 tool，或是否结束。

**3. 每轮刷新 AgentContext**

tool 执行会改变地图状态（创建节点、更新 status 等）。下一轮 LLM 必须看到最新的地图，否则会产生冲突操作（如重复创建节点）。刷新策略：

- **map_summary**：每轮 tool 执行后重新计算
- **selected_node**：如果 tool 修改了当前选中节点，重新读取
- **recent_actions**：追加本轮的操作记录

刷新发生在 AI SDK 的 `onToolCall` 回调中：tool 执行完毕后、下一轮 LLM 调用前。

**4. Guard 分层：外层通用校验 + 内层领域策略**

```
tool call 到达
    │
    ▼
┌─ wrapTool (外层) ──────────────┐  ← 所有 tool 共用，不改 tool 代码
│  Loop Breaker: 同一tool连续次数 │
│  确定性校验: 参数/节点/状态合法性│
└────┬───────────────────────────┘
     │ 通过
     ▼
┌─ tool.execute() (内层) ────────┐  ← 各 tool 自己实现
│  教育策略 Guard:               │
│  - 未验证的 mastery？          │
│  - 直接给答案？                │
│  - 难度适合学生？              │
└────┬───────────────────────────┘
     │ 通过
     ▼
   执行业务逻辑
```

外层 `wrapTool` 是一个通用 wrapper 函数，给所有 tool 套上 Loop Breaker + 确定性校验。内层 Guard 留在各 tool 的 execute 内，因为教育策略是领域逻辑，每个 tool 的判断规则不同。

**5. Tool 出错自纠错循环**

当 tool 执行返回 error 时，错误原因作为 tool result 返回给 LLM。LLM 分析错误后可生成修正后的 tool call：

```
tool call → error → LLM 分析 → 修正后的 tool call → success
```

最多允许 5 轮（maxToolRoundtrips），防止无限循环。Loop Breaker 也会在同 tool 连续调用时拦截。

**6. 已有内容修改（增量能力）**

当用户对已有页面提出修改需求时，LLM 可通过 generate_page 的 content 参数在原有内容基础上修改，而非每次重新生成。

## 3. 详细步骤

### Step 1: 接收请求 + 生成 trace_id

```typescript
// POST /api/chat/:userId
interface ChatRequest {
  message: string;
  selected_node_id?: string | null;  // 前端传入当前选中节点
}

// 生成 trace_id，贯穿本次请求的所有日志和操作
const traceId = `t_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
```

### Step 2: 组装 & 刷新 AgentContext

```typescript
async function buildAgentContext(userId: string, selectedNodeId?: string | null): Promise<AgentContext> {
  // 2.1 读取选中节点详情（含学习过程数据）
  let selected_node = null;
  if (selectedNodeId) {
    try {
      const node = await mapService.readNode(userId, selectedNodeId);
      selected_node = {
        id: node.id,
        label: node.label,
        status: node.status,
        parent_id: node.parent,
        children: node.children,
        level: node.level,
        grade: node.grade,
        tags: node.tags,
        mastery: node.mastery,       // 学习程度描述
        last_topic: node.last_topic, // 最近学习内容
      };
    } catch {
      // 节点不存在，忽略
    }
  }

  // 2.2 读取最近操作
  const recent_actions = await readRecentActions(userId, 10);

  // 2.3 计算地图摘要
  const map_summary = await computeMapSummary(userId);

  return { selected_node, recent_actions, map_summary };
}

/**
 * 每轮 tool 执行后刷新 AgentContext。
 * 保证下一轮 LLM 能看到最新的地图状态。
 */
async function refreshAgentContext(
  context: AgentContext,
  userId: string,
  toolName: string,
  toolResult: ToolResult,
): Promise<AgentContext> {
  // 判断哪些字段需要刷新：只有修改了地图的 tool 才需要重算 map_summary
  const mapDirtyTools = ["create_node", "update_status", "move_node", "delete_node", "update_node", "merge_nodes", "add_intermediate_node"];
  const shouldRefreshMap = mapDirtyTools.includes(toolName);

  // 判断选中节点是否被修改
  const shouldRefreshNode = context.selected_node
    && toolResult.updated_nodes?.includes(context.selected_node.id);

  return {
    selected_node: shouldRefreshNode
      ? await readSelectedNode(userId, context.selected_node!.id)
      : context.selected_node,
    recent_actions: [...context.recent_actions, { ts: Date.now(), detail: `${toolName} → ${toolResult.result}` }],
    // ⚠️ 当前 recent_actions 始终为空数组（context.ts:148 硬编码 []），待实现从 actions.jsonl 读取
    map_summary: shouldRefreshMap
      ? await computeMapSummary(userId)
      : context.map_summary,
  };
}
```

### Step 3: 构建 system prompt

```typescript
function buildSystemPrompt(context: AgentContext): string {
  let prompt = BASE_SYSTEM_PROMPT;

  // 注入上下文
  prompt += "\n\n## 当前上下文\n";
  if (context.selected_node) {
    prompt += `**用户选中的节点**：${context.selected_node.label} (${context.selected_node.id})，状态：${context.selected_node.status}`;
    if (context.selected_node.children.length > 0) {
      prompt += `，子节点：${context.selected_node.children.join(", ")}`;
    }
  } else {
    prompt += `**用户未选中任何节点**`;
  }

  // 注入地图摘要
  prompt += "\n\n**知识地图概览**：\n";
  for (const s of context.map_summary.subjects) {
    prompt += `- ${s.label}：${s.total_children}个子节点`;
    const parts = [];
    if (s.status_count.learning > 0) parts.push(`学习中${s.status_count.learning}`);
    if (s.status_count.mastered > 0) parts.push(`已掌握${s.status_count.mastered}`);
    if (s.status_count.need_review > 0) parts.push(`待复习${s.status_count.need_review}`);
    if (s.status_count.unvisited > 0) parts.push(`未访问${s.status_count.unvisited}`);
    if (parts.length > 0) prompt += `（${parts.join("，")}）`;
    prompt += "\n";
  }

  // 注入最近操作
  if (context.recent_actions.length > 0) {
    prompt += "\n**用户最近操作**：\n";
    for (const a of context.recent_actions.slice(-5)) {
      const time = new Date(a.ts).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
      prompt += `- [${time}] ${a.detail}\n`;
    }
  }

  return prompt;
}
```

### Step 4: 调用 streamText + tools（多轮自主循环）

```typescript
const tools = createAgentTools(userId, config.dataDir);

const result = streamText({
  model,
  system: systemPrompt,
  messages: chatHistory,
  tools,
  maxToolRoundtrips: 5,  // 多轮：LLM 自主决定何时结束
  onToolCall: async (toolCall) => {
    // 每轮 tool 执行后刷新上下文，下一轮 LLM 能看到最新地图
    agentContext = await refreshAgentContext(agentContext, userId, toolCall.toolName, toolCall.result);
    // 更新 system prompt 中的地图状态
    // (AI SDK 支持 onToolCall 回调，可在此处做上下文刷新)
  },
});
```

LLM 在每一轮中自行决定：
- 调用什么 tool（或不再调用 tool → 结束循环）
- tool 执行失败时如何修正参数（自纠错）
- 看到刷新后的地图状态后，是否继续操作

### Step 5: SSE 推送 + 上下文刷新

```typescript
// 5.1 流式推送文本
for await (const chunk of result.textStream) {
  reply.raw.write(`data: ${JSON.stringify({ type: "text", content: chunk })}\n\n`);
}

// 5.2 执行 tool calls 并推送结果
// AI SDK 的 streamText + maxToolRoundtrips > 1 会自动处理多轮：
// - 每轮 tool call 执行完毕后，结果自动返回给 LLM
// - LLM 可根据结果生成新的 tool call（自纠错）或文本回复（结束）
// - 直到 LLM 不再调用 tool 或达到 maxToolRoundtrips 上限
const toolResults: ToolCallResult[] = [];

for await (const event of result) {
  if (event.type === "tool_call") {
    const call = event;

    // 推送 tool_call_start（前端显示 loading），静默 tool 除外
    const isSilent = call.toolName === "record_progress" || call.toolName === "search_knowledge";
    if (!isSilent) {
      reply.raw.write(`data: ${JSON.stringify({
        type: "tool_call_start",
        tool_name: call.toolName,
        args: call.args,
        call_id: call.callId ?? `${call.toolName}-${Date.now()}`,
      })}\n\n`);
    }

    // tool 执行结果（外层 wrapTool 已完成 Loop Breaker + 确定性校验，
    // 内部 execute 已完成教育策略 Guard + 业务逻辑）
    const toolResult = call.result;
    const callId = call.callId ?? `${call.toolName}-${Date.now()}`;

    // 写入 trace log
    appendTraceLog(traceId, {
      event: "tool_call",
      tool_name: call.toolName,
      args: call.args,
      result: toolResult.success ? "success" : (toolResult.result === "rejected" ? "rejected" : "error"),
      duration_ms: /* 执行耗时 */,
    });

    toolResults.push({
      tool_name: call.toolName,
      args: call.args,
      result: toolResult.result ?? (toolResult.success ? "success" : "error"),
      display: toolResult.display,
      detail: toolResult.detail,
      rejection_reason: toolResult.rejection_reason,
    });

    // 推送 tool_call_end
    if (toolResult.display) {
      reply.raw.write(`data: ${JSON.stringify({
        type: "tool_call_end",
        call_id: callId,
        result: {
          tool_name: call.toolName,
          args: call.args,
          result: toolResult.result ?? (toolResult.success ? "success" : "error"),
          display: toolResult.display,
          detail: toolResult.detail,
          rejection_reason: toolResult.rejection_reason,
        }
      })}\n\n`);
    }

    // Tool error 时，AI SDK 自动将错误结果返回给 LLM，
    // LLM 可在下一轮生成修正后的 tool call（自纠错循环），
    // 无需我们手动处理重试逻辑。
    // 上下文刷新已在 onToolCall 回调中完成。
  }
}

// 5.3 推送完成（含 trace_id）
const updatedNodes = toolResults
  .filter(r => r.updated_nodes)
  .flatMap(r => r.updated_nodes!);

reply.raw.write(`data: ${JSON.stringify({
  type: "done",
  updated_nodes: updatedNodes.length > 0 ? updatedNodes : undefined,
  trace_id: traceId,
})}\n\n`);
```

## 4. 错误处理

### Tool 执行失败

tool 的 execute 函数应该 try/catch，返回 `{ success: false, result: "error", display: "操作失败：xxx" }`，不要 throw。AI SDK 会自动将 error 结果返回给 LLM，LLM 可在下一轮生成修正后的 tool call（自纠错循环），直到成功或达到 maxToolRoundtrips 上限。

### LLM 不支持 tool calling

如果 LLM 不调用任何 tool（如 GLM-5.1 有时不会调用），那就像普通聊天一样，只返回文本。不会丢失功能。

### Tool calling 超时

单个 tool 执行超时（如文件写入卡住），设置 5s 超时，超时返回 error。

### Guard 策略拦截

当 tool 被教育策略拦截（如未经验证的 mastery、直接给答案），返回 `{ success: false, result: "rejected", rejection_reason: "..." }`。前端折叠框显示拦截原因，LLM 收到 rejection 后应在回复中解释。

### Loop Breaker 拦截

同一 tool 被循环断路器拦截时，返回 `{ success: false, result: "rejected", rejection_reason: "连续调用过多" }`。所有拦截事件写入 trace log。

## 6. Guard + Execute 分层设计

### 外层: wrapTool（所有 tool 共用）

```typescript
/**
 * 通用外层 wrapper：Loop Breaker + 确定性校验
 * 所有 tool 都经过此函数，不改 tool 代码。
 */
function wrapTool(tool: AgentTool): AgentTool {
  const callCounts = new Map<string, number>(); // toolName → 连续调用次数
  const recentArgs = new Map<string, string[]>(); // toolName → 最近N次args的hash

  return {
    ...tool,
    async execute(input, context) {
      const key = tool.name;

      // ── Loop Breaker ──────────────────────────────────
      // 同一 tool 连续调用超过阈值 → 拦截
      const count = (callCounts.get(key) ?? 0) + 1;
      callCounts.set(key, count);
      if (count > 3) {
        return {
          success: false,
          result: "rejected",
          rejection_reason: `${tool.name} 连续调用次数过多(${count}次)，可能陷入循环`,
        };
      }

      // 相同 args 重复调用 → 拦截
      const argsHash = JSON.stringify(input);
      const recent = recentArgs.get(key) ?? [];
      if (recent.includes(argsHash)) {
        return {
          success: false,
          result: "rejected",
          rejection_reason: `${tool.name} 以相同参数重复调用`,
        };
      }
      recent.push(argsHash);
      if (recent.length > 3) recent.shift();
      recentArgs.set(key, recent);

      // ── 确定性校验 ──────────────────────────────────
      // 参数格式合法性
      // 目标节点/父节点存在性
      // 状态转换合法性
      const validation = await validateToolInput(tool.name, input, context);
      if (!validation.ok) {
        return {
          success: false,
          result: "rejected",
          rejection_reason: validation.reason,
        };
      }

      // ── 调用原始 tool.execute ────────────────────────
      // （内部包含教育策略 Guard + 业务逻辑）
      return tool.execute(input, context);
    },
  };
}
```

### 内层: tool.execute 中的教育策略 Guard

```typescript
// 示例：generate_page 的 execute 函数
async function execute(input, context) {
  // ── 教育策略 Guard（领域特定，每个 tool 不同）────────
  if (input.nodeId) {
    const node = await mapService.readNode(context.userId, input.nodeId);
    // 不允许给未访问的节点直接生成详细答案
    if (node.status === "unvisited" && input.type === "answer") {
      return {
        success: false,
        result: "rejected",
        rejection_reason: "该节点尚未开始学习，不宜直接查看答案。建议先浏览介绍内容。",
      };
    }
    // 难度检查
    if (input.difficulty && input.difficulty > node.level + 1) {
      return {
        success: false,
        result: "rejected",
        rejection_reason: `当前学习阶段不适合查看难度 ${input.difficulty} 的内容，建议从难度 ${node.level} 开始。`,
      };
    }
  }

  // ── 业务逻辑 ────────────────────────────────────────
  const page = await generatePageContent(input.nodeId, input.type);
  return { success: true, result: "success", display: page.html, detail: page.summary };
}
```

### 校验职责划分

| 校验 | 位置 | 原因 |
|------|------|------|
| Loop Breaker | 外层 wrapTool | 通用逻辑，与业务无关，所有 tool 共用 |
| 参数格式合法性 | 外层 wrapTool | Zod schema 校验是通用的 |
| 目标节点存在性 | 外层 wrapTool | 大部分 tool 都需要检查 nodeId，逻辑相同 |
| 状态转换合法性 | 外层 wrapTool | 状态机规则是全局的 |
| 教育策略 Guard | 内层 tool.execute | 领域逻辑，每个 tool 的判断规则不同 |
| 业务逻辑 | 内层 tool.execute | 各 tool 自己的核心功能 |

## 7. 与当前代码的映射

| 当前代码 | 新设计 | 变化 |
|---------|-------|------|
| `agents/intent.ts` detectIntent | **删除** | 被 tool calling 取代 |
| `agents/handlers.ts` registerHandler | **改造** → `agents/tools.ts` createAgentTools | handler → tool.execute |
| `routes/chat.ts` 两阶段调用 | **简化** → 单次 streamText + tools | 合并意图识别和回复生成 |
| `chat-service.ts` chatStream | **改造** | 增加 tools 参数，增加上下文注入 |
| `POST /api/chat/:userId` body | **扩展** | 增加 `selected_node_id` 字段 |
| SSE `type:"intent"` 事件 | **替换** → `type:"tool_call_start"` + `type:"tool_call_end"` | 更通用，支持 loading 状态 |
| SSE `type:"done"` | **扩展** | 增加 `updated_nodes` + `trace_id` 字段 |

## 8. 迁移步骤

1. 新建 `agents/tools.ts`，实现 createAgentTools（含教育策略 Guard，**不含** Loop Breaker 和确定性校验）
2. 新建 `agents/wrapTool.ts`，实现 wrapTool 外层 wrapper（Loop Breaker + 确定性校验 + validateToolInput）
3. 新建 `agents/context.ts`，实现 buildAgentContext + refreshAgentContext
4. 新建 `agents/guard.ts`，实现教育策略 Guard 函数（供各 tool.execute 调用）
5. 新建 `agents/trace.ts`，实现 traceId 生成和 trace log 写入
6. 修改 `routes/chat.ts`，用 streamText + tools 替代两阶段调用，maxToolRoundtrips: 5，onToolCall 回调中刷新上下文
7. 修改 `ChatPanel.tsx`，发送消息时附带 selectedNodeId
8. 修改 `KnowledgeMap.tsx`，选中节点时通知 Layout
9. 修改 `Layout.tsx`，维护 selectedNodeId 状态
10. 修改前端 SSE 解析，处理 `tool_call_start` / `tool_call_end` 事件
11. 测试通过后删除 `intent.ts` 和旧 `handlers.ts`
