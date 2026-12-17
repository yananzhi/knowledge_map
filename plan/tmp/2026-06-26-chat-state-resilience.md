# Chat 消息状态韧性设计 — 实现计划

> 持久化副本，与 `.claude/plans/replicated-finding-frost.md` 同步

## Context

用户发送消息后，前端状态（streaming、聊天消息、地图刷新）必须最终回到"消息处理结束"的终态。当前代码是通过多条分散的路径（SSE 正常完成、SSE 断连 fallback、polling 恢复、错误回调等）分别处理终态，缺乏统一保证。已修复的 polling 不刷新地图 bug 只是补丁，不是系统设计。

目标：建立统一的"消息终态保证"机制，使每条消息无论经过什么路径，最终一定能回到 idle + 地图刷新的状态。

---

## 第一章：指导思想 — "终态三保证"

一条消息从发送到完成，前端必须保证三个不变量：

### 保证 1：Streaming 必然终止
- 每条消息的 `streaming=true` 必然在某时刻变为 `streaming=false`
- 不存在任何路径让前端永远卡在 streaming 状态
- 终止方式：正常完成 / 错误 / 超时 / 用户手动停止

### 保证 2：地图必然刷新
- 每条消息结束后，如果后端可能修改了地图（执行了任何 map-modifying 工具），前端必须刷新地图
- 刷新方式：精确刷新（带 updated_nodes）或全量刷新（无参数）
- **关键原则：宁可多刷新一次，不可漏刷新**——地图刷新是幂等操作，代价可控

### 保证 3：用户必然可输入
- 每条消息结束后，用户一定能再次输入新消息
- 不存在"卡死无法输入"的状态

### 统一出口模式

当前代码中，终态逻辑分散在 `onDone`、`onError`、`handleStop`、polling 超时等多处。改为：

```
任何导致 streaming 结束的路径 → 调用统一的 completeCurrentMessage(reason, updatedNodes?) 函数
  → setStreaming(false)
  → setStatus("")
  → streamingSessionIdRef.current = null
  → if (needMapRefresh) onMapUpdate(updatedNodes)
  → refreshSessionList()
```

---

## 第二章：场景清单

### 场景分类维度

| 维度 | 取值 |
|---|---|
| 前端状态 | 正常运行 / 浏览器刷新 / Electron Ctrl+R / 组件 unmount+remount / 浏览器关闭再打开 |
| 后端状态 | 正常完成 / 被杀重启 / LLM 配置错误 / Agent 报错 / 超时 |
| 网络状态 | 正常 / 断连 / 代理中断 |
| 用户操作 | 正常等待 / 手动停止 / 快速连发消息 / 切换会话 |
| 部署模式 | Electron 桌面 / 浏览器服务器模式 / 两端同时开 |

### 具体场景（需逐一测试）

#### A. SSE 正常路径
1. **A1**：发送消息 → SSE 正常完成 → done 事件有 updated_nodes → 地图精确刷新
2. **A2**：发送消息 → SSE 正常完成 → done 事件无 updated_nodes 且无 map-modifying 工具 → 不刷新
3. **A3**：发送消息 → SSE 正常完成 → done 事件无 updated_nodes 但有 map-modifying 工具 → fallback 全量刷新

#### B. SSE 断连路径
4. **B1**：发送消息 → 后端被 SIGKILL → SSE 流断 → http-transport fallback onDone() → 地图刷新
5. **B2**：发送消息 → 网络断开 → SSE 流断 → http-transport fallback onDone() → 地图刷新
6. **B3**：发送消息 → 后端重启（Electron 自动拉起）→ SSE 断 → 前端检测到 → 地图刷新

#### C. 前端重启/重载路径
7. **C1**：浏览器刷新（F5）→ 重新加载 → loadSession 发现最后一条是 user → polling → 地图刷新
8. **C2**：Electron Ctrl+R → 同 C1
9. **C3**：组件 unmount+remount（Layout 切换 desktop/mobile）→ remountCache 恢复 → polling → 地图刷新
10. **C4**：浏览器关闭再打开 → localStorage 有 session ID → loadSession → 如有未完成消息则 polling
11. **C5**：Electron 应用重启 → 同 C4

#### D. 错误路径
12. **D1**：LLM 配置错误 → agent-flow 立即 yield done(error=true) → onDone 处理 → streaming 结束
13. **D2**：LLM API Key 无效 → SSE error 事件 → onError 回调 → streaming 结束（但 ❌ 无地图刷新）
14. **D3**：后端超时 → agent-flow yield error + done → SSE 发出 → 前端处理
15. **D4**：fetch 本身报错（网络断开时 apiSendMessage 抛异常）→ ??? 当前可能未处理

#### E. 用户操作路径
16. **E1**：用户点击停止 → abort → handleStop → streaming 结束（但 ❌ 无地图刷新）
17. **E2**：用户快速连发消息 → 第二条被 streaming 门控拒绝 → 正确
18. **E3**：用户在 streaming 中切换会话 → cancelPolling + loadSession → 需确保旧消息终态

#### F. 双端场景
19. **F1**：Electron 和浏览器同时打开同一用户 → 两个前端各自独立 SSE → 后端只服务一个请求
20. **F2**：Electron 前端在 streaming，用户切换到浏览器 → 浏览器 loadSession → polling 恢复

#### G. 后端持久化问题
21. **G1**：后端被 SIGKILL，agent-flow 未完成 → session 中只有 user 消息，无 assistant → polling 一直等待直到超时
22. **G2**：后端完成了但 done 事件未通过 SSE 发出 → updated_nodes 丢失 → polling 无法精确刷新

---

## 第三章：当前代码与场景的差距分析

### 已确认的 bug / 缺陷

| ID | 路径 | 问题 | 严重度 |
|---|---|---|---|
| BUG-1 | onError 回调 | `setStreaming(false)` 但**无 onMapUpdate()**，后端可能已执行了 create_node | 高 |
| BUG-2 | handleStop | `setStreaming(false)` 但**无 onMapUpdate()**，后端可能正在执行工具 | 高 |
| BUG-3 | apiSendMessage 抛异常 | fetch 本身报错时没有 catch 来 setStreaming(false)，可能卡在 streaming | 高 |
| BUG-4 | 后端 SIGKILL | session 中只有 user 消息无 assistant，polling 最多 60s 后超时，超时后有 onMapUpdate 但用户等待太久 | 中 |
| BUG-5 | updated_nodes 丢失 | 后端 done 事件未通过 SSE 发出时，updated_nodes 不存储在 session 中，polling 无法精确刷新 | 低 |
| BUG-6 | 组件 unmount 时 abort | onDone/onError 因 signal.aborted 被跳过 → 依赖 remount 后 polling 恢复，但有时间窗口 | 中 |

### 关键发现

1. **localStorage 只存 session ID 和 draft，不存 streaming 状态** — 这是正确的设计
2. **后端 session 不存 updated_nodes** — polling 恢复时只能全量刷新
3. **后端 user 消息在 agent-flow 开始时就保存了** — polling 能看到 user 消息，"最后一条是 user"是可靠的"正在处理"信号

---

## 第四章：修复方案

### 修复 1：统一终态函数

在 ChatPanel.tsx 中新增 `completeCurrentMessage` 函数，所有终态路径调用此函数。

### 修复 2：apiSendMessage 异常处理

在 await apiSendMessage 外加 try-catch，确保 fetch 异常也能到达终态。

### 修复 3：onError 回调补充地图刷新

### 修复 4：handleStop 补充地图刷新

### 修复 5：（可选增强）后端 session 持久化 updated_nodes

### 修复 6：polling 超时时间调整（60s → 3min）

---

## 第五章：测试计划

### 前端单元测试（ChatPanel.test.tsx）

为每个场景编写测试用例，重点覆盖 BUG-1/2/3 的修复验证。

---

## 第六章：任务拆分

### Phase 1：统一终态函数 + 修复核心 bug（最高优先级）
### Phase 2：场景测试补全
### Phase 3：后端增强（可选）
### Phase 4：设计文档
