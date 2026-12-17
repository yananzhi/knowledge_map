# 02 Agent输出Schema：LLM返回的结构化结果

> **实现状态审查（2026-06-16）**
>
> **整体状态：✅ 核心设计已全面实现且有扩展**
>
> **未实现功能点**：无完全未实现的设计点。
>
> **已过时设计点**：
> - maxToolRoundtrips: 5 → 实际 maxSteps=30
> - SSE事件类型已扩展：新增 session_title、context_warning、step_progress、step_timing、html_validation_warning、chat_guidance 六种
> - ToolCallResult 接口扩展：新增 updated_nodes、data、link、duration_ms 字段
> - done 事件扩展：新增 step_timings、had_write_tool 字段
> - error 事件扩展：新增 errorType 字段（timeout/auth_error/provider_error）
> - IntentSchema/IntentType 仅存在于 shared schemas，后端代码无任何实际使用

## 1. 现状问题

- LLM 输出纯文本流，意图识别和回复生成分两次调用
- 无流式中间状态：tool 执行时用户界面"卡住"

## 2. 核心改动：Tool Calling 统一意图和动作

不再单独做意图识别，改为在 streamText 中注册 Tools。LLM 一次调用同时输出文本和 tool_calls。

## 3. SSE 事件扩展

```typescript
type SSEEvent =
  | { type: "text"; content: string }                   // 流式文本
  | { type: "tool_call_start"; tool_name: string; args: Record<string, unknown>; call_id: string }  // tool 开始执行
  | { type: "tool_call_end"; call_id: string; result: ToolCallResult }    // tool 执行完成
  | { type: "done"; updated_nodes?: string[]; trace_id: string }
  | { type: "error"; content: string }
```

### 流式中间状态（tool_call_start）

当 LLM 刚决定调用某个工具时，**立刻**推送 `tool_call_start`，前端先渲染 loading 折叠框。执行完成后推送 `tool_call_end` 更新结果。

这样用户不会看到"文本打完了然后界面卡住"的体验。

```typescript
interface ToolCallResult {
  tool_name: string;
  args: Record<string, unknown>;
  result: "success" | "error" | "rejected";  // rejected = 被策略拦截
  display?: string;        // 给用户看的描述
  detail?: string;         // 折叠框详情
  rejection_reason?: string; // 被拦截的原因
}
```

## 4. 混合 Fallback 方案

**Option C（推荐）**：先尝试 tool calling，如果 LLM 不支持或未调用任何 tool，fallback 到纯文本模式。

```typescript
// 伪代码
const result = streamText({ model, system, messages, tools, maxToolRoundtrips: 5 });

// 每轮 tool 执行后刷新上下文，LLM 能看到最新状态
// onToolCall 回调中调用 refreshAgentContext()
```

## 5. 与当前意图识别的对比

| 维度 | 当前（两阶段） | 新方案（Tool Calling 多轮循环） |
|------|-------------|-------------------|
| LLM 调用次数 | 2次 | 1~5轮（maxToolRoundtrips:5） |
| token 消耗 | 多 | 少 |
| 一致性 | 可能不一致 | 一致 |
| 扩展性 | 每加一种意图改两处 | 只需注册新 tool |
| 流式中间状态 | 无 | tool_call_start loading |
| 可追踪 | 无 traceId | 全链路 traceId |
| 上下文刷新 | 无 | 每轮 tool 执行后刷新 |

## 6. 迁移路径

1. **Phase 1**：保留当前意图识别作为 fallback，同时注册 tools
2. **Phase 2**：移除意图识别，完全依赖 tool calling + 混合 fallback
3. **Phase 3**：放开 maxToolRoundtrips 至 5，配合 wrapTool 外层校验（Loop Breaker + 确定性校验）+ 每轮上下文刷新
