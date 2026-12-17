# 三个相关任务的修复计划

## Context

用户未配 `max_tokens` 时，Agent 的 `maxOutputTokens` 使用模型默认值（讯飞 2048），导致多步 Agent 流程被截断。同时存在 LLM API 错误被静默吞掉的问题。三个任务：

1. **Bug 修复**：软件默认 `max_tokens = 100000`，不依赖模型默认值
2. **UI 改进**：设置面板添加 max_tokens 说明文字
3. **错误处理增强**：LLM API 非预期错误要显示到聊天框，含错误翻译表

---

## 任务 1：max_tokens 默认值 + TDD 测试

### 核心改动

**`packages/backend/src/services/chat-service.ts`**

1. 顶部新增导出常量：
```ts
export const DEFAULT_MAX_OUTPUT_TOKENS = 100000;
```

2. 第 339-341 行，从条件赋值改为始终赋值：
```ts
// 之前
if (llmConfig.max_tokens) {
  streamOptions.maxOutputTokens = llmConfig.max_tokens;
}
// 之后
streamOptions.maxOutputTokens = llmConfig.max_tokens || DEFAULT_MAX_OUTPUT_TOKENS;
```

3. 第 349 行日志：
```ts
max_tokens: llmConfig.max_tokens || DEFAULT_MAX_OUTPUT_TOKENS,
```

4. 第 366 行日志：
```ts
max_output_tokens: llmConfig.max_tokens || DEFAULT_MAX_OUTPUT_TOKENS,
```

**`packages/backend/src/agents/agent-flow.ts`**

1. 导入 `DEFAULT_MAX_OUTPUT_TOKENS`
2. 第 257 行：`llmConfig.max_tokens ?? 0` → `llmConfig.max_tokens || DEFAULT_MAX_OUTPUT_TOKENS`
3. 第 473 行：`llmConfig.max_tokens ?? "default"` → `llmConfig.max_tokens || DEFAULT_MAX_OUTPUT_TOKENS`
4. 第 552 行：`llmConfig.max_tokens ?? 0` → `llmConfig.max_tokens || DEFAULT_MAX_OUTPUT_TOKENS`

**`packages/backend/src/routes/chat.ts`** 第 308-317 行

添加 `max_tokens: llmConfig.max_tokens`

**`packages/backend/src/routes/replay-routes.ts`** 第 280-289 行

同上，添加 `max_tokens: llmConfig.max_tokens`

### TDD 测试（agent-flow.test.ts）

在 Error Handling describe 块后新增 describe：

```
describe("maxOutputTokens default", () => {
  it("uses DEFAULT_MAX_OUTPUT_TOKENS when llmConfig.max_tokens is undefined")
  it("uses user-configured max_tokens when provided")
  it("uses DEFAULT_MAX_OUTPUT_TOKENS when llmConfig.max_tokens is 0")
})
```

测试逻辑：
- mock LLM 不设置 `max_tokens` → 运行 agent flow → 检查 trace 日志/step_finish 事件中 `configured_max_tokens === 100000`
- mock LLM 设置 `max_tokens: 50000` → 确认使用 50000
- 在 `runAgentFlow` 的 `llmConfig` 参数中控制是否有 `max_tokens`

需要在 mock model 或 TestContext 中支持验证 `maxOutputTokens` 被正确传递。方式：在 `doStream` 的参数中检查 `maxOutputTokens` 值并记录，测试中断言。

---

## 任务 2：SettingsPanel max_tokens 说明文字

**`packages/frontend/src/components/SettingsPanel/SettingsPanel.tsx`**

第 721 行 placeholder：
```
"留空则使用模型默认值" → "留空则默认 100000"
```

第 726-728 行提示文字改为：
```tsx
<div style={{ fontSize: 11, color: "#999", marginTop: 2 }}>
  每次回复最大输出 token 数，上限 131072。建议设为 30000 以上，
  低于 30000 可能导致复杂任务（如生成介绍页面）被截断中断。
</div>
```

---

## 任务 3：LLM API 错误处理增强

### 3.1 后端：agent-flow.ts 添加 `case "error":` 分支

当前 `fullStream` 的 switch 中没有 `case "error":`，LLM API 返回 429/401/500 时落入 `default` 被静默吞掉。

在第 579 行 `default:` 之前添加：
```ts
case "error": {
  const errPart = part as { type: "error"; error: unknown };
  const errMsg = errPart.error instanceof Error ? errPart.error.message : String(errPart.error ?? "unknown error");
  const errorType = classifyError(errMsg);
  yield { type: "error", content: errMsg, errorType } as SSEEvent;
  break;
}
```

### 3.2 后端：`finish_reason: "length"` 无工具调用时也 yield 错误

当前只有 `pendingToolErrors` 非空时才在 `finish-step` 中 yield 截断提示。添加逻辑：

在 `finish-step` 分支末尾（`pendingToolErrors` 处理之后），如果 `isTruncation && pendingToolErrors.length === 0`，yield 一个 error SSE：
```ts
if (isTruncation && pendingToolErrors.length === 0) {
  yield {
    type: "error",
    content: "输出被截断（max_tokens 不足），请精简内容或在LLM配置中增大max_tokens",
    errorType: "output_truncated",
  } as SSEEvent;
}
```

### 3.3 前端：错误翻译表（friendlyErrorMsg 增强）

**`packages/frontend/src/components/ChatPanel/ChatPanel.tsx`** 的 `friendlyErrorMsg` 函数

当前只翻译 `auth_error`、`rate_limit`、`timeout`。扩展为完整翻译表：

```ts
function friendlyErrorMsg(error: string, errorType?: string): string {
  // 先按 errorType 翻译
  const typeMessages: Record<string, string> = {
    auth_error: "API 密钥验证失败，请检查密钥是否正确或是否已过期",
    rate_limit: "API 调用频率超限或配额已用完，请稍后重试",
    timeout: "AI 服务响应超时，请稍后重试",
    output_truncated: "AI 输出被截断，可能是 max_tokens 设置不足或任务过于复杂。建议在设置中将 max_tokens 调大到 30000 以上",
    provider_error: "AI 服务暂时不可用，请稍后重试",
  };
  if (errorType && typeMessages[errorType]) {
    return typeMessages[errorType];
  }
  // 再按错误内容关键词翻译
  if (/finish_reason.*length|max.output.token|output.truncated/i.test(error)) {
    return "AI 输出被截断，可能是 max_tokens 设置不足或任务过于复杂。建议在设置中将 max_tokens 调大到 30000 以上";
  }
  if (/429|rate.limit|too.many.request|quota/i.test(error)) {
    return "API 调用频率超限或配额已用完，请稍后重试";
  }
  if (/401|403|unauthorized|invalid.api.key|authentication/i.test(error)) {
    return "API 密钥验证失败，请检查密钥是否正确或是否已过期";
  }
  if (/500|502|503|internal.server|service.unavailable/i.test(error)) {
    return "AI 服务暂时不可用，请稍后重试";
  }
  if (/timeout|timed.out|abort/i.test(error)) {
    return "AI 服务响应超时，请稍后重试";
  }
  // 兜底
  return error;
}
```

### 3.4 前端：onDone 中 error=true 且有内容时也要显示错误

当前 `onDone` 只在 `last.content` 为空时才显示错误。改为：即使有内容，如果 `error: true`，也追加错误提示。

**`packages/frontend/src/components/ChatPanel/ChatPanel.tsx`** 的 `onDone` 回调中（约第 352-361 行）

### 3.5 任务 3 的测试

在 `agent-flow.test.ts` 的 Error Handling describe 块中新增：

```
it("fullStream error part: yields error SSE event to frontend")
it("finish_reason length without tool calls: yields output_truncated error")
it("finish_reason length with tool calls: yields output_truncated in tool_call_end")
```

测试方式：
- 用 `createMockModel` 构造返回 `error: { type: "...", message: "429 Too Many Requests" }` 的 mock → 断言 SSE 中有 `type: "error"` 事件
- 用 `malformedToolCalls` + `truncated: true` 但不产生 `tool-error` → 断言 SSE 中有 `type: "error", errorType: "output_truncated"` 事件

---

## 关键文件清单

| 文件 | 任务 | 改动 |
|------|------|------|
| `packages/backend/src/services/chat-service.ts` | 1 | DEFAULT_MAX_OUTPUT_TOKENS 常量 + 默认值逻辑 |
| `packages/backend/src/agents/agent-flow.ts` | 1, 3 | 导入常量 + token 诊断 + error case + length 无 tool 时 yield |
| `packages/backend/src/routes/chat.ts` | 1 | resolveEffectiveLlmConfig 添加 max_tokens |
| `packages/backend/src/routes/replay-routes.ts` | 1 | 同上 |
| `packages/backend/src/agents/agent-flow.test.ts` | 1, 3 | 新增测试用例 |
| `packages/frontend/src/components/SettingsPanel/SettingsPanel.tsx` | 2 | placeholder + 说明文字 |
| `packages/frontend/src/components/ChatPanel/ChatPanel.tsx` | 3 | friendlyErrorMsg 增强 + onDone error 处理 |

## 验证步骤

1. `npm run build` 全量编译通过
2. `cd packages/backend && npm test` — 新增测试用例通过
3. 启动应用，不配 `max_tokens`，创建节点+介绍页 → 不再截断
4. 启动应用，故意用错误 API key → 聊天框显示友好错误
5. 启动应用，配极小 `max_tokens`（如 100）→ 聊天框显示截断错误
