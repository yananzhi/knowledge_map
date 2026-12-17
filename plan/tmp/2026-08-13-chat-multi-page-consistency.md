# 2026-08-13 多页面聊天消息一致性（终极保障）— 正交场景设计

## Context

**现象**：同一会话在多个网页（同机/异机）打开时，聊天消息框内容可能不一致——尤其其中一个页面曾"停止生成"（abort）。

**根因（已调研确认）**：
1. assistant 消息只在流成功结束时持久化（`agent-flow.ts:1124`）；abort 路径（`agent-flow.ts:1017-1037`）直接 return，从不保存 assistant → 文件里只有 user 消息。
2. 前端 `handleStop` 在本地追加 `*已中断*` 装饰，不落盘。
3. 没有跨页面通知机制（地图有 `useMapSyncPoller` revision 轮询，聊天没有）→ 空闲页面永远陈旧。
4. 消息无 id/status 字段，无法幂等合并与状态渲染。

**方案**（已与用户确认：纯 revision 轮询 + 中断内容持久化）：
- 后端 session 文件始终是"当前真相"：消息带 `id` + `status`（complete/streaming/interrupted/error）；流进行中节流增量落盘；所有终止路径（done/error/abort/timeout/断连）都写终态。
- 新增 per-user chat revision 计数器 + `GET /api/chat/:userId/revision` 轮询端点（镜像 map revision）。
- 新增 turn 状态查询 `GET /api/chat/:userId/sessions/:sessionId/turn`（基于 activeTurnRegistry），替代前端盲轮询 60s。
- 前端 `useChatSyncPoller`（镜像 useMapSyncPoller）：revision 变化 → 重拉 active session → 全量对齐；本窗口流式时暂停；done/error/abort 后立即重拉一次。
- 移除本地 `*已中断*`/`*等待回复超时*` 装饰，改由 `status` 渲染。
- 数据迁移：`CURRENT_DATA_VERSION` 9→10，V9→V10 migrator 给旧消息补 id/status；`readSession` 惰性 backfill。

## 正交维度

### D1 消息状态机（status 转换）
- 流生命周期：占位(streaming) → 节流快照(streaming, 内容增长) → 终态。
- 终止路径 × 终态映射：
  - 正常完成 → `complete`（完整内容）
  - 用户停止/abort → `interrupted`（已积累内容，**保留**）
  - 流错误（provider error / retry 失败）→ `error`
  - 空响应（无内容无工具）→ `error`（无 assistant 落盘，仅有 user）
  - 断连（客户端 close → abortSignal）→ `interrupted`（同 abort 路径）
  - timeout（超时 abort）→ `interrupted`
- 非法转换：complete 后不允许再变回 streaming；interrupted/error 为终态。
- 兼容：旧消息无 id/status → 解析默认 `id`（合成）+ `status:"complete"`；读取后惰性写回补齐。

### D2 幂等 append（appendOrUpdateMessage）
- 同 id 重复写 → 替换不重复（防节流快照与终态写竞争重复）。
- 不同 id → 追加。
- user 消息 status 恒为 complete（无占位）。
- 消息顺序 = 文件内数组顺序（占位先入，快照替换位置不变）。

### D3 原子写（tmp+rename）
- session 文件写统一走 tmp+rename → 并发 GET 永不读到半截 JSON。
- 读失败路径（readJson catch）语义不变：返回 null。

### D4 chat revision 计数器
- 每次 session 文件变更（append/快照/终态/标题/删除/归档/backfill）bump。
- per-user 隔离（Map<userId, number>）。
- 只读操作不 bump。
- 进程重启归零（内存态）——轮询端以"首次建立基线不触发刷新"为准则（与 map 一致）。

### D5 turn 状态查询
- `idle`：无该 (user, session) 活跃 turn（含已结束/从未开始/未知 session）。
- `queued`：存在排队中的 turn（有 entry 但未获得写锁）。
- `running`：存在持有写锁的 turn。
- 注册表语义（activeTurnRegistry）：register 时入表（排队即入），dispose 出表；attachTraceId 不改变 queued/running 判定（判定依据：是否存在非 disposed entry + 是否在跑）。

### D6 前端 revision 轮询（useChatSyncPoller）
- 基线：首次 fetch 建立 baseline 不触发刷新（防挂载即重拉）。
- 变化：revision 变化 → 重拉 active session → setAllMessages（服务端为准）。
- 暂停条件：本窗口 streaming（SSE 已实时）或 tab 隐藏；恢复时立即 catch-up poll。
- 失败：吞错，下个 tick 重试（与 map poller 一致）。
- 会话切换：只重拉 active session；非 active 会话的变化不产生 churn。
- 双模式：走 `transport.request`，HTTP/Electron 均可用，异机同后端天然一致。

### D7 前端渲染与本地态
- React key = `msg.id`（替换掉数组下标——增量替换下下标 key 会闪乱）。
- status 渲染：streaming（打字动画/等待）、interrupted（"已中断"标记，保留内容）、error（错误标记）、complete（普通）。
- 移除本地 `*已中断*`/`*等待回复超时*` 文本装饰（后端 status 为准）。
- done/error/abort 后**立即重拉一次** session 对齐（不等下一个轮询 tick）。
- 发送中乐观 UI 保留（实时性），但同步以服务端快照为准。

### D8 轮询恢复改造（startPollingForAssistantReply 替代）
- 检测条件：加载后末尾消息 status==="streaming"，或末尾是孤立 user 消息。
- idle → 立即终态对齐（停止轮询，按文件现状渲染，不空等 60s）。
- running/queued → 轮询（保留现有轮询循环作为兜底）。

### D9 数据迁移
- `CURRENT_DATA_VERSION` 9→10（shared/schemas/map.ts）。
- `migrateV9ToV10`：遍历 `chat-sessions/*.json` 与 `_archive/*.json`，消息补 `id`（uuid）+ `status:"complete"`；幂等（已有 id 的不动）；写回。注册进 migrators。
- 惰性 backfill：`readSession` 发现缺字段时补齐并写回（覆盖迁移后新增/未迁移场景）。
- 依赖 `chat-session.ts` 的 `ChatMessageSchema` 默认值解析先通过。

### D10 双模式与既有行为不回归
- 新 API 走 transport.request（HTTP + Electron）。
- 写锁串行（两页同时发消息排队）行为不变。
- SSE 事件格式不变（前端仍消费 text/tool_call_*/done/error）。
- 不触碰打包红线（无新依赖、无打包文件改动）。

## 维度组合（高风险区）

| 组合 | 场景 |
|---|---|
| D1×D2×D3 | 快照写与终态写竞争 → 幂等替换 + 原子写 |
| D1×D5×D8 | 流中断后 idle 判定 → 立即对齐，不空等 |
| D4×D6 | revision 变化只重拉 active session；本窗口流式暂停 |
| D9×D1 | 旧数据无 status → 迁移/backfill 后按 complete 渲染 |
| D1×D4 | 每次状态变化 bump revision（含 abort 的 interrupted 写） |
| D7×D1 | interrupted 内容渲染 = 持久化内容（双页一致） |

## 测试用例映射（维度覆盖）

### shared
- S1: ChatMessageSchema 新字段 id/status 默认值（旧格式 parse 通过）（D1/D9）
- S2: CURRENT_DATA_VERSION === 10（D9）

### backend services（chat-service）
- B1: appendOrUpdateMessage 同 id 幂等替换（D2）
- B2: appendOrUpdateMessage 不同 id 追加（D2）
- B3: 每次 session 写 bump chat revision（D4）
- B4: 只读操作（readSession/listSessions）不 bump revision（D4）
- B5: revision per-user 隔离（D4）
- B6: 原子写：tmp 文件不残留、目标文件完整（D3）
- B7: readSession 惰性 backfill 旧消息 id/status 并写回（D9/D1）
- B8: 迁移 V9→V10 幂等补 id/status（D9）
- B9: 并发读-写（读时正在 tmp+rename）不撕裂（D3，用连续读写冒烟）

### backend routes
- R1: GET /api/chat/:userId/revision 返回当前值（D4）
- R2: GET /api/chat/:userId/sessions/:sessionId/turn → idle（无 turn）（D5）
- R3: turn → running（注册后）（D5）
- R4: turn → queued（排队 entry）（D5）

### backend agent-flow
- A1: 流正常完成 → assistant 消息 status complete + 完整内容（D1）
- A2: abort（用户停止）→ 已积累内容 + status interrupted 落盘（D1，BUG 复现：原来不落盘）
- A3: 流错误 retry 失败 → status error 落盘（D1）
- A4: 空响应 → 无 assistant，仅 user（D1）
- A5: 快照节流：流中多次写，文件内容 = 最新已积累（D1/D2）
- A6: 断连（abortSignal）→ interrupted（D1，同 A2 通道）

### frontend
- F1: useChatSyncPoller 基线不触发刷新；变化触发 onStale（D6）
- F2: useChatSyncPoller paused 暂停 / resume catch-up（D6）
- F3: ChatPanel 渲染 streaming/interrupted/error 状态消息（D7）
- F4: ChatPanel 消息 key 用 id（D7，增量替换不闪乱）
- F5: 双页面收敛：A 页取消流 → B 页轮询到 interrupted 终态，两页一致（D1×D4×D6×D7）
- F6: 加载遇 streaming 尾部 + turn idle → 立即对齐不轮询（D1×D5×D8）
- F7: done 后立即重拉对齐（D7）

## 实施顺序

Phase 1 shared schema → Phase 2 chat-service + 路由 → Phase 3 agent-flow → Phase 4 前端 → Phase 5 端到端测试。

## 完成状态（2026-08-13）

- [x] Phase 1 shared：S1/S2 通过（shared 套件全绿）
- [x] Phase 2 chat-service + 路由：B1-B9 在 `chat-service-consistency.test.ts` 全过；R1-R4 在 chat-session-routes.test.ts 全过（31 用例）；revision 轮询端点 + session 写锁改造（detached-session 锁）
- [x] Phase 3 agent-flow：mock 路由响应本就正确（abort 已落盘 interrupted），修正 `chat-service-consistency.test.ts` 对该行为的断言；A1-A6 由 mock 覆盖
- [x] Phase 4 前端：useChatSyncPoller（F1/F2）+ ChatPanel 集成（F3/F5/F6/F7：badge 渲染、key 用 id、轮询恢复改 turn 查询、done 后立即重拉、会话切换只重拉 active）+ 移除本地 `*已中断*`/`*等待回复超时*` 装饰（D7）；新增 ChatPanel.sync.test.tsx（7 用例）与 useChatSyncPoller.test.ts（9 用例）
- [x] 验证：shared+backend+frontend 全量编译；`node scripts/test.mjs smoke` 全绿（backend 423→447 用例，frontend 638→654 用例）；frontend tsc 干净
- [ ] 双页面手工验证（需真实 LLM + 两个浏览器页面）：同会话两页，A 取消，B 轮询后一致

## 验证

- `npm run build -w @knowledge-world/shared && npm run build -w @knowledge-world/backend && npm run build -w @knowledge-world/frontend`
- `node scripts/test.mjs smoke` 全绿
- 双页面手工验证：同会话两页，A 取消，B 轮询后一致
