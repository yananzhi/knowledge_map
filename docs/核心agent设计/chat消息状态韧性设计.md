# Chat 消息状态韧性设计

> 最终设计文档，2026-06-26

## 1. 指导思想 — 终态三保证

一条消息从用户发送到前端回到 idle 状态，必须保证三个不变量：

### 保证 1：Streaming 必然终止
- 每条消息的 `streaming=true` 必然在某时刻变为 `streaming=false`
- 不存在任何路径让前端永远卡在 streaming 状态

### 保证 2：地图必然刷新
- 消息结束后，如果后端可能修改了地图，前端必须刷新
- **宁可多刷新一次，不可漏刷新**——地图刷新是幂等操作

### 保证 3：用户必然可输入
- 消息结束后，用户一定能再次输入新消息

## 2. 统一终态机制

### completeCurrentMessage 函数

所有导致 streaming 结束的路径必须通过 `completeCurrentMessage(reason, updatedNodes?, forceMapRefresh?)` 函数：

```typescript
completeCurrentMessage = (reason, updatedNodes?, forceMapRefresh?) => {
  setStreaming(false);
  setStatus("");
  streamingSessionIdRef.current = null;
  abortRef.current = null;

  // 地图刷新逻辑
  if (reason === "done" && updatedNodes?.length) {
    onMapUpdate?.(updatedNodes);          // 精确刷新
  } else if (reason !== "done" || forceMapRefresh) {
    onMapUpdate?.();                       // 全量刷新
  }

  refreshSessionList();
}
```

### 调用路径映射

| 场景 | reason | updatedNodes | forceMapRefresh | 刷新方式 |
|---|---|---|---|---|
| SSE 正常完成 + 有 updated_nodes | `"done"` | `["node-a"]` | - | 精确 |
| SSE 正常完成 + 无 updated_nodes + 有 map-modifying 工具 | `"done"` | `undefined` | - | fallback setTimeout |
| SSE 正常完成 + 无 map-modifying 工具 | `"done"` | `undefined` | - | 不刷新 |
| SSE 断连 fallback onDone | `"done"` | `undefined` | - | fallback 检查 tool_results |
| Polling 恢复 | `"done"` | `undefined` | `true` | 全量 |
| SSE error 事件 | `"error"` | - | - | 全量 |
| fetch 异常 | `"error"` | - | - | 全量 |
| 用户点击停止 | `"stop"` | - | - | 全量 |
| 进入编辑模式中断 | `"stop"` | - | - | 全量 |
| Polling 超时 | `"timeout"` | - | - | 全量 |

## 3. 状态机

```
用户点击发送
  │
  ├─ 路径 A: SSE 正常完成
  │   onDone(data) → completeCurrentMessage("done", data.updated_nodes)
  │   ✅
  │
  ├─ 路径 B: SSE 断连（后端被杀/网络断开）
  │   http-transport fallback onDone() → completeCurrentMessage("done")
  │   + fallback 检查 tool_results → onMapUpdate() if map-modifying
  │   ✅
  │
  ├─ 路径 C: 页面刷新 / 组件 remount
  │   loadSession → 最后一条是 user → startPollingForAssistantReply
  │   → 发现 assistant → completeCurrentMessage("done", undefined, true)
  │   ✅
  │
  ├─ 路径 D: SSE error 事件
  │   onError → completeCurrentMessage("error")
  │   ✅（修复前 ❌ 无地图刷新）
  │
  ├─ 路径 E: 用户手动停止
  │   handleStop → completeCurrentMessage("stop")
  │   ✅（修复前 ❌ 无地图刷新）
  │
  ├─ 路径 F: fetch 本身报错
  │   catch → completeCurrentMessage("error")
  │   ✅（修复前 ❌ streaming 卡住）
  │
  ├─ 路径 G: 进入编辑模式中断
  │   editMode useEffect → completeCurrentMessage("stop")
  │   ✅（修复前 ❌ 无地图刷新）
  │
  └─ 路径 H: Polling 超时
      MAX_POLL_ATTEMPTS exceeded → completeCurrentMessage("timeout")
      ✅
```

## 4. 关键场景分析

### 4.1 前端浏览器关闭再打开

- localStorage 存 session ID，不存 streaming 状态
- 重新打开 → `loadSession(lastId)` → 最后一条是 user → polling 恢复
- ✅ 正确设计：streaming 状态不应持久化（后端可能已经完成）

### 4.2 组件 unmount + remount（Layout 切换 desktop/mobile）

- `_remountCache` 保存 streaming 状态
- remount 时如 `wasStreaming=true` → polling 恢复
- ✅ 正确设计：remount cache 只在同一页面加载内有效

### 4.3 双端同时打开（Electron + 浏览器）

- 两个前端各自独立 SSE
- 后端对同一 session 同时只能服务一个 SSE 连接
- 新连接可能导致旧连接断开 → 旧前端走 polling 恢复
- ✅ 可接受

### 4.4 后端 SIGKILL

- agent-flow 未完成 → session 只有 user 消息
- 前端 SSE 断连 → http-transport fallback onDone → polling
- Polling 检测到最后一条仍是 user → 持续 polling
- 最多 60s 后超时 → `completeCurrentMessage("timeout")` → 全量刷新
- ✅ 可接受（用户等待最多 60s）

### 4.5 竞态条件

- **onDone 后 onError**：onDone 先触发 completeCurrentMessage（streaming=false），onError 因 `controller.signal.aborted` 或 streaming 已经 false 被跳过
- **handleStop 后 late onDone**：abort signal 已设置 → onDone 中 `controller.signal.aborted` 为 true → 跳过
- **快速双击停止**：第二次 `handleStop` 时 `abortRef.current` 已为 null，无副作用

## 5. 已修复的 Bug

| Bug | 描述 | 修复方式 |
|---|---|---|
| BUG-1 | onError 回调无地图刷新 | `completeCurrentMessage("error")` → 全量刷新 |
| BUG-2 | handleStop 无地图刷新 | `completeCurrentMessage("stop")` → 全量刷新 |
| BUG-3 | fetch 异常时 streaming 卡住 | try-catch + `completeCurrentMessage("error")` |
| BUG-4 | editMode 中断无地图刷新 | `completeCurrentMessage("stop")` → 全量刷新 |
| BUG-5 | polling 恢复无地图刷新 | `completeCurrentMessage("done", undefined, true)` |

## 6. 测试覆盖

### 已有测试

- SSE 正常完成 + 精确/全量/不刷新
- onError → 地图刷新
- handleStop → 地图刷新
- fetch 错误 → streaming 结束 + 地图刷新
- polling 恢复 → 地图刷新

### 新增测试

- onDone + onError 双触发 → 不 double-call onMapUpdate
- onDone(error=true) + updated_nodes → 精确刷新
- handleStop + late onDone → 不 double-refresh
- onDone() 无参数 → 不崩溃
- editMode 中断 → onMapUpdate
- onIntent 非 chat 类型 → onMapUpdate
- onIntent chat 类型 → 不刷新

## 7. 后续优化方向

1. **后端 session 持久化 updated_nodes**：在 ChatSessionSchema 增加 `last_updated_nodes`，polling 恢复时可精确刷新
2. **Polling 超时时间可配置**：当前 60s，对于复杂任务可能不够
3. **http-transport.ts 统一错误处理**：当前 fetch 异常直接 throw，应在 stream() 中 catch 并调用 onError
