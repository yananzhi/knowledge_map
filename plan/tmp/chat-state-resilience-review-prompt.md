---
name: chat-state-resilience-review
description: ChatPanel 与后端 chat 消息状态一致性 review 提示词，用于在另一个 session 中引导全面审查
metadata:
  type: reference
---

# ChatPanel 消息状态韧性 Review 提示词

## 核心问题

**用户发送一条消息后，前端的状态（streaming、聊天消息、地图刷新）必须最终一定能回到"消息处理结束"的终态，不管：**

1. 前端有没有重启 / 组件有没有重新挂载（Electron Ctrl+R、Layout 切换导致 ChatPanel unmount/remount、页面刷新）
2. 后端有没有异常（进程被杀、SSE 流中断、agent-flow 报错、超时）
3. 网络有没有异常（断网、代理中断、请求超时）

## 已知 Bug（已修复但设计需 review）

刚修的一个 bug：后端进程被 SIGKILL 后重启，前端 SSE 断连，走了 polling 恢复路径，但 polling 检测到 assistant 消息后没有调用 `onMapUpdate()`，导致知识地图不刷新。

修复 patch 在 `packages/frontend/src/components/ChatPanel/ChatPanel.tsx` 的 `startPollingForAssistantReply`，两处加了 `onMapUpdate()`。这只是打补丁，不是系统性设计。

## 需要审查的代码

### 前端关键文件

1. **`packages/frontend/src/components/ChatPanel/ChatPanel.tsx`** — 消息发送、SSE 流处理、polling 恢复、地图刷新的核心逻辑
2. **`packages/frontend/src/services/http-transport.ts`** — SSE 流的读取和解析，done 事件丢失时的 fallback
3. **`packages/frontend/src/services/transport.ts`** — `StreamCallbacks` 接口定义，`dispatchSSEEvent`
4. **`packages/frontend/src/services/api.ts`** — `apiSendMessage`、`apiGetSession` 等 API 调用

### 后端关键文件

5. **`packages/backend/src/routes/chat.ts`** — SSE 流发送，`done` 事件的 `updated_nodes`
6. **`packages/backend/src/agents/agent-flow.ts`** — agent 执行循环，`done` 事件生成，`updated_nodes` 收集

### Electron 进程管理

7. **`packages/electron/src/backend-process.ts`** — 后端进程崩溃重启、SSE 连接在进程重启后必然断开

## 当前状态机分析（请审查确认）

消息发送后，前端可能经过以下路径回到终态：

```
用户点击发送
  │
  ├─ 路径 A: SSE 正常完成
  │   apiSendMessage → SSE 流 → onDone(data) → setStreaming(false) + onMapUpdate(updated_nodes)
  │   ✅ 最理想路径，地图精确刷新
  │
  ├─ 路径 B: SSE 流中断（后端被杀/网络断开）
  │   http-transport: reader.read() 返回 done=true，但没收到 SSE done 事件
  │   → callbacks.onDone()（无参数）→ fallback 检查 tool_results → onMapUpdate()
  │   ⚠️ 问题：如果 onDone 之前组件已 unmount（abortRef 被 abort），onDone 被跳过
  │
  ├─ 路径 C: 页面刷新 / 组件 remount 时发现"上次没完成"
  │   loadSession → 最后一条是 user 消息 → startPollingForAssistantReply
  │   → 轮询 apiGetSession → 发现 assistant → setStreaming(false) + onMapUpdate()
  │   ⚠️ 问题：如果后端还在处理中（没 assistant），polling 会持续直到超时
  │   ⚠️ 问题：如果后端处理完了但没存 assistant 消息（极端异常），永远不会检测到
  │
  ├─ 路径 D: SSE 流报错
  │   callbacks.onError → setStreaming(false)
  │   ❌ 没有 onMapUpdate()！后端可能已经部分执行了 create_node
  │
  └─ 路径 E: 用户手动停止（点击停止按钮）
      abortRef.current.abort() → controller.signal.aborted
      → SSE 的所有回调都跳过 → setStreaming(false)
      ❌ 没有 onMapUpdate()！后端可能正在执行工具
```

## 需要回答的问题

### 1. 终态保证

对于每条用户消息，是否存在**任何**路径让前端永远卡在 streaming 状态？请逐一检查：

- SSE 正常 → `onDone` → ✅
- SSE 断连（后端被杀） → `http-transport` 的 fallback `onDone()` → ✅？
- SSE 断连 + 组件 unmount → abort → ??? 
- 页面刷新 → polling → ✅（刚修的）
- `onError` 回调 → `setStreaming(false)` 但 ❌ 没有 `onMapUpdate`
- 用户手动停止 → ❌ 没有 `onMapUpdate`
- `apiSendMessage` 的 Promise reject → ???
- `fetch` 本身报错（网络断开） → ???

### 2. 地图刷新保证

后端执行了 map-modifying 工具（create_node、edit_html 等）后，前端是否**一定**会刷新地图？请逐一检查：

- SSE done 事件有 `updated_nodes` → `onMapUpdate(updated_nodes)` → ✅
- SSE done 没有 `updated_nodes` 但有 map-modifying tool → fallback `onMapUpdate()` → ✅？
- SSE 断连、http-transport fallback onDone → fallback 检查 `tool_results` → ??? 但此时 `tool_results` 可能不完整
- Polling 恢复 → `onMapUpdate()` → ✅（刚修的），但不知道哪些 node 被更新了
- `onError` / 用户手动停止 → ❌ 完全没有刷新

### 3. 后端 `updated_nodes` 的可靠性

- `agent-flow.ts` 中 `updatedNodes` 是从 `toolOutput.updated_nodes` 收集的
- Guard 拒绝的工具调用**不返回** `updated_nodes` → 正确
- 但如果 `done` 事件没来得及通过 SSE 发送（后端被 SIGKILL），`updated_nodes` 就丢了
- 后端 session 中存储了 `updated_nodes` 吗？`apiGetSession` 能拿到吗？如果不能，polling 恢复时永远无法知道哪些 node 被更新了

### 4. 组件 unmount/remount 的状态丢失

- `_remountCache` 保存了 `streaming`、`activeSessionId`、`allMessages`、`input`
- 但 unmount 时 abort 了 SSE → `onDone`/`onError` 都因为 `controller.signal.aborted` 被跳过
- remount 后 polling 走的是路径 C → 能恢复，但有延迟
- **关键问题**：unmount → abort → onDone 跳过的这段时间，有没有状态泄漏？`streamingSessionIdRef` 被清了吗？

### 5. 并发与竞态

- 用户快速连发消息会怎样？
- polling 和新消息的 SSE 同时存在会怎样？
- `cancelPolling` 在 `handleSend` 中调用了，但在 remount 路径中呢？

## 建议的审查产出

1. **画出完整的状态机图**：从"用户点击发送"到"前端回到 idle 状态 + 地图刷新"的所有路径
2. **列出所有"不保证终态"的路径**：哪些路径可能导致 streaming 永远为 true、或地图永远不刷新
3. **提出系统性修复方案**：不是继续打补丁，而是设计一个统一的状态恢复机制
4. **评估"地图刷新是否可以变成幂等操作"**：每次消息结束（无论成功/失败/中断）都无条件刷新地图，代价多大？能否通过增量 API 减少代价？
5. **评估"后端是否应该在 session 中持久化 updated_nodes"**：这样 polling 恢复时可以精确知道哪些 node 需要刷新

## 相关设计文档

- `docs/how_to_debug.md` — Agent 调试方法
- `docs/跨平台设计/跨平台设计.md` — 双模式架构

## 相关记忆

- [[chat-state-resilience-bug]] — 本次发现的 polling 恢复不刷新地图 bug
