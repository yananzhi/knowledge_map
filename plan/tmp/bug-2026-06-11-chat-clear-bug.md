# 聊天框清空 Bug 分析

## 现象

用户在学习页面编辑到一半时，聊天框突然清空，对话消息丢失。

## 复现场景

1. 用户发送「我要学习一元一次方程」
2. LLM 正常执行 9 步（plan_intro_page → create_node × 2 → edit_html × 5 → record_progress）
3. SSE 流正常完成（finish_reason: stop, duration: 640803ms）
4. 之后聊天框突然清空

## 根因分析

在 `agent-flow.ts` 的 SSE 流结束后，有两个异步操作会读写 session 文件：

### Bug 1: generateSessionTitle 写竞争导致 session 文件被覆盖

**位置**: `agent-flow.ts` 主路径 ~L583, retry 路径 ~L740

**调用链**:
1. SSE 流结束后，主流程调用 `chatService.appendMessage()` 将 user + assistant 消息写入 session JSON 文件
2. 紧接着，`generateSessionTitle()` 用 `.then()` 异步执行（不阻塞）
3. `generateSessionTitle` 内部调用 `chatService.readSession()` 读取 session → 此时可能读到**刚写入的新数据**
4. 然后调用 `updateSessionTitle()`，该方法会：
   - 读取 session 文件
   - 修改 title 字段
   - **用 `ChatSessionSchema.parse(session)` 重新序列化并 `fse.writeJson` 覆盖整个文件**

**竞争条件**:
```
时间线:
  T1: appendMessage(userMsg)     → 写入 session.json (含新消息)
  T2: appendMessage(assistantMsg) → 写入 session.json (含新消息)
  T3: generateSessionTitle .then() 开始执行
  T4:   readSession() → 读到 T2 的完整数据
  T5:   updateSessionTitle() → 读文件、改 title、写回文件 ✅ (此时没问题)

但如果标题生成在 appendMessage 之前就开始了 readSession:
  T1: appendMessage(userMsg)     → 写入 session.json
  T2: generateSessionTitle .then() 开始执行
  T3:   readSession() → 读到 T1 的数据（只有 userMsg，没有 assistantMsg）
  T4: appendMessage(assistantMsg) → 写入 session.json (含完整消息)
  T5:   updateSessionTitle() → 用 T3 读到的旧数据覆盖文件 💥 (assistantMsg 丢失!)
```

**证据**: `generateSessionTitle` 的 `finish_reason` 日志显示为 `[object Promise]`（行 559），说明 `streamText` 返回的 `finishReason` 未被 `await`（行 424: `String((result as any).finishReason ?? "unknown")`），虽然这本身只是日志问题，但暴露了标题生成流程的异步时序不可控。

### Bug 2: generateChatGuidance 阻塞 SSE 流 + 同样存在 readSession 竞争

**位置**: `agent-flow.ts` 主路径 ~L608, retry 路径 ~L783

**问题**:
1. `generateChatGuidance` 是 `await` 的，会阻塞 SSE 流的 `done` 事件发送
2. 它内部也会调用 `chatService.readSession()` 获取 session title
3. 如果此时标题生成的 `.then()` 正在用旧数据覆盖 session 文件，`readSession` 可能读到不完整的数据
4. 前端在收到 `done` 事件后调用 `refreshSessionList()`，可能触发 `loadSession()` 重新加载消息，此时读到被覆盖的 session 文件，消息就丢失了

**SSE 事件时序问题**:
```
正常时序: text chunks → tool_call_start/end → done → chat_guidance → session_title
实际时序: text chunks → tool_call_start/end → [await generateChatGuidance] → done
                                                                    ↑ 阻塞了 done 事件
```

`generateChatGuidance` 的 `await` 阻塞了 `done` 事件的发送，而标题生成的 `.then()` 可能在 `await` 期间执行并覆盖 session 文件。

## 临时修复（当前已应用）

在 `agent-flow.ts` 中注释掉了所有 4 处调用：
- 主路径的 `generateSessionTitle` (~L583)
- 主路径的 `generateChatGuidance` (~L608)
- retry 路径的 `generateSessionTitle` (~L740)
- retry 路径的 `generateChatGuidance` (~L783)

## 正式修复方案

### 修复 Bug 1: 消除 session 文件写竞争

**方案 A（推荐）: 标题生成只更新 index，不重写 session 文件**

`updateSessionTitle()` 当前会同时更新 `index.json` 和 `session.json` 两个文件。标题信息其实只需要在 `index.json` 中维护（供会话列表显示），`session.json` 中的 title 字段是冗余的。

修改 `updateSessionTitle()`:
- 只更新 `index.json` 中的 title
- 不再读取和重写 `session.json` 文件
- `session.json` 中的 title 在下次 `readSession()` 时从 index 同步

**方案 B: 使用文件锁或版本号防竞争**

在 `appendMessage` 和 `updateSessionTitle` 之间加读写锁，或使用 CAS（compare-and-swap）模式确保不会用旧数据覆盖新数据。复杂度较高，不推荐。

### 修复 Bug 2: 调整 chat_guidance 和 session_title 的时序

1. `generateChatGuidance` 应该在 `done` 事件发送**之后**再执行（类似 `generateSessionTitle` 的 `.then()` 模式），不要阻塞 SSE 流
2. 或者将 `chat_guidance` 改为独立的 SSE 事件，前端在收到 `done` 后可以立即渲染消息，引导词稍后到达

### 修复 finish_reason 日志 bug

`chat-service.ts` 行 424:
```typescript
// 当前 (bug):
finishReason: String((result as any).finishReason ?? "unknown"),
// 修复:
finishReason: String(await (result as any).finishReason ?? "unknown"),
```

需要在 `generateSessionTitle` 方法中将 `const result = streamText(...)` 后的 `finishReason` 访问改为 `await`。

## 关键文件

| 文件 | 说明 |
|---|---|
| `packages/backend/src/agents/agent-flow.ts` | SSE 流主逻辑，标题生成和引导词生成的调用点 |
| `packages/backend/src/services/chat-service.ts` | `generateSessionTitle` (L363), `updateSessionTitle` (L220) |
| `packages/frontend/src/components/ChatPanel/ChatPanel.tsx` | 前端消息状态管理，`loadSession` 会 `setAllMessages` |
| `packages/frontend/src/services/transport.ts` | SSE 事件分发，`session_title` 和 `chat_guidance` 回调 |

## 验证步骤

1. 临时修复已应用，重启后端测试聊天框是否还会清空
2. 如果不再清空 → 确认是这两个操作导致的
3. 应用正式修复后，恢复注释的代码，再次测试
4. 确认标题生成和引导词生成功能正常工作且不再导致消息丢失
