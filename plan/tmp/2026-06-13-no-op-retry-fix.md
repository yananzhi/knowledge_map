# 修复 GLM-5.1 编辑大文件时 Agent 提前终止的问题

## Context

线上环境使用 GLM-5.1（推理模型，通过 Anthropic 协议适配 huolilink），用户反馈"修复筷子折射动画"时，Agent 读了几段代码后就输出一句"让我仔细查看当前动画的代码，定位问题。"然后停止，没有调用 `edit_html`。

### 根因

从 raw LLM log 分析第三次交互（trace `t_1781363470440_n30dwj`）：

- **Step 0-4**：LLM 调了 5 个只读工具（get_node, search_html, 3×read_html_range），finish_reason = `tool-calls`
- **Step 5**：LLM 只输出了 19 字文本"让我仔细查看当前动画的代码，定位问题。"，**没有工具调用**，finish_reason = `other`
- 循环终止，`updatedNodes = []`

AI SDK `streamText` 的循环终止条件（`index.js:7725-7734`）：

```js
(clientToolCalls.length > 0 && clientToolOutputs.length === clientToolCalls.length
  || pendingDeferredToolCalls.size > 0)
  && !await isStopConditionMet({stopConditions, steps})
```

**当 step 没有 tool calls 时，`clientToolCalls.length === 0`，条件为 false，循环直接终止。**

这是 AI SDK 的正确设计——防止无限循环。但推理模型（GLM-5.1）在上下文膨胀时容易"先想想再说"，输出纯文本后循环就被杀死了。

### 直接触发条件

- 对话历史已经有 3 轮（含大量 HTML 代码讨论），上下文 106287 tokens
- LLM 在 Step 5 产生了纯文本 + `finish_reason: other`，而不是 `tool-calls`
- 所有之前的工具调用都是只读的（search_html / read_html_range / get_node），没有任何 `MAP_DIRTY_TOOLS` 被调用

## 修复方案

在 `agent-flow.ts` 中，当主 `chatStream` 循环完成后，检测"Agent 只读了没写"的情况，自动追加一轮对话让 LLM 继续操作。

### 具体实现

1. **在 `agent-flow.ts` 中追踪工具调用分类**：已有 `sessionToolCalls` 数组，在循环结束后检查是否有 `MAP_DIRTY_TOOLS` 被调用

2. **续行条件**：
   - `fullContent` 非空（LLM 输出了文字）
   - `updatedNodes.length === 0`（没有实际修改）
   - `sessionToolCalls` 中有至少一个工具调用（Agent 确实在工作）
   - `sessionToolCalls` 中没有任何 `MAP_DIRTY_TOOLS` 的调用（只读不写）
   - `roundIndex < 30`（还有剩余步数）
   - 没有已经续行过（设置 flag 防止无限循环）

3. **续行方式**：
   - 将当前的 `fullContent` 作为 assistant 消息
   - 追加一条 user 消息：`"[系统提示：你刚才只查看了代码但没有进行修改。请立即使用 edit_html 工具完成修改，不要只输出文字描述。]"`
   - 用相同的 `systemPrompt` + `tools` + `llmConfig` 调用第二次 `chatStream`
   - 第二次 chatStream 的 `maxSteps` 设为 `30 - roundIndex`（剩余步数）
   - 将第二次的结果流式输出给前端，合并 `fullContent` 和 `updatedNodes`

4. **防无限循环**：设置 `retryAfterNoOp` flag，最多续行一次

### 关键文件

- [agent-flow.ts](packages/backend/src/agents/agent-flow.ts) — 主要修改：循环结束后增加续行逻辑
- [chat-service.ts](packages/backend/src/services/chat-service.ts) — `chatStream` 方法：需确认是否支持在已有历史基础上追加消息后再次调用
- [guard.ts](packages/backend/src/agents/guard.ts) — Guard 可能需要感知续行状态（续行轮的 tool calls 不应被 LoopBreaker 误判为重复）

### 实现细节

在 `agent-flow.ts` 的 `stream_text_done` 事件之后、`updated_nodes` 之前，插入续行逻辑：

```ts
// --- No-op retry: if Agent only read but didn't write ---
const hadToolCalls = sessionToolCalls.length > 0;
const hadDirtyToolCalls = sessionToolCalls.some(
  (tc) => tc.result === "success" && MAP_DIRTY_TOOLS.has(tc.tool_name)
);

if (fullContent && updatedNodes.length === 0 && hadToolCalls && !hadDirtyToolCalls && roundIndex < 30 && !retryAfterNoOp) {
  retryAfterNoOp = true;
  
  agentLog(traceId, "no_op_retry", { roundIndex, fullContent_length: fullContent.length });
  
  // Save the partial assistant reply to history
  // (already done later in the save section, but we need it now)
  if (effectiveSessionId) {
    await chatService.appendMessage(userId, effectiveSessionId, {
      role: "user",
      content: userMessage,
      ts: new Date().toISOString(),
    });
    await chatService.appendMessage(userId, effectiveSessionId, {
      role: "assistant",
      content: fullContent,
      ts: new Date().toISOString(),
    });
  }
  
  // Append nudge message and call chatStream again
  const nudgeMessage = "[系统提示：你刚才只查看了代码但没有进行修改。请立即使用 edit_html 工具完成修改，不要只输出文字描述。]";
  
  const remainingSteps = 30 - roundIndex;
  
  // Call chatStream again with the nudge
  const retryResult = await chatService.chatStream(
    userId, nudgeMessage, llmConfig as any, systemPrompt,
    guardedTools, modelOverride, remainingSteps,
    prepareStep, onStepFinish, input.abortSignal,
    input.timeoutSeconds ? input.timeoutSeconds * 1000 : undefined,
  );
  
  // Stream the retry result to frontend
  for await (const part of retryResult.result.fullStream) {
    // ... handle text-delta, tool-call, tool-result etc.
    // Merge updatedNodes from retry
  }
}
```

### 需要确认的细节

1. `chatService.chatStream` 接受 `userMessage` 并自动从历史读取——续行时的 `nudgeMessage` 会被当作新用户消息加入历史，这样 LLM 能看到之前的 assistant 回复 + 新的 user 提示
2. 需要重新流式输出 retry 的结果——复用现有的流式输出 SSE 逻辑
3. 避免重复保存用户消息——续行时第一次的 user+assistant 已存入历史，后续的保存逻辑需要跳过

## 验证步骤

1. 启动应用，选择"光的折射介绍"节点
2. 发送"筷子动画折射点不对，请修复"
3. 观察后端日志：如果第一次循环只读不写，应触发 `no_op_retry` 日志
4. 续行后 LLM 应调用 edit_html
5. 前端应收到 HTML 已修改的通知
6. 运行 `npm test` 确保 mock 测试通过
7. 运行 `cd packages/backend && npm run test:all` 确保全量测试通过
