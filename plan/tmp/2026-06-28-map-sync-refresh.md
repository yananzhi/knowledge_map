# 知识地图同步刷新机制（版本号轮询 + 手动刷新）

## Context（为什么做）

Electron 桌面端与 PC 浏览器中，Agent 在后台修改知识地图后，前端地图可能与后端不同步。现有机制仅在「当前窗口聊天轮次 SSE done」时**反应式**刷新（`ChatPanel` → `onMapUpdate` → `setMapRefreshKey`），跨窗口/跨标签页、Electron 重聚焦、SSE 刷新遗漏时地图会停留在旧状态，用户只能整页刷新。

目标：
1. **自动同步**：后端维护「内容版本号」，在一轮会话的多次修改**批量完成后**才递增（避免轮询中途看到半成品）；前端 3 秒轮询，不一致则重拉地图。
2. **手动刷新**：侧边栏顶部组新增刷新按钮 + 右键地图背景菜单「刷新知识地图」，兜底，对 Electron 与网页都生效。

**核心难点（用户特别强调）**：异常边界——取消/报错/断流时写工具可能已执行一半。版本号递增必须准确反映「磁盘数据是否真的变了」：变了就必须递增（让 UI 刷新出已持久化的半成品），没变就不递增（避免无谓刷新）。

## 异常边界行为定义表

| 场景 | 磁盘数据是否变化 | 是否递增 revision | 实现保证 |
|---|---|---|---|
| 正常轮次，Agent 用了写工具 | 是 | **是** | onWriteTool 回调置 flag，done 后 bump |
| 正常轮次，只读/纯对话 | 否 | 否 | flag 未置 |
| **用户中途取消，取消前已有写工具完成** | 是 | **是** | 写工具完成时 onStepFinish 已触发回调置 flag；finally 中 bump |
| 用户中途取消，取消前无写工具 | 否 | 否 | flag 未置 |
| **LLM 报错/超时，报错前已有写工具完成** | 是 | **是** | 同上，finally bump |
| LLM 报错，无写工具 | 否 | 否 | flag 未置 |
| **客户端断开（关标签页/断流），断开前已有写工具完成** | 是 | **是** | 回调在 step 完成时已置 flag（早于断开）；catch/finally bump |
| 客户端断开，无写工具 | 否 | 否 | flag 未置 |
| 单个写工具内部多次写后中途抛错（部分已落盘） | 是（部分） | **是** | 该 step 的 onStepFinish 仍触发（tool 带 error），非 readOnly → flag 置 → bump，UI 反映已落盘部分 |
| 直接 REST 写操作（addNode/move/delete/clone/status）成功 | 是 | 是 | 成功后 bump |
| 直接 REST 写操作抛错 | 否（或既有部分写） | 否 | 不 bump；部分写属既有数据一致性问题，单独 logWarn |
| share import 成功 | 是 | 是 | 成功后 bump |
| share import 失败 | 否 | 否 | 不 bump |
| 后端进程重启 | 计数归零（内存） | 前端缓存值>0 时与新 0 不一致 → 触发一次刷新（期望行为） | 见下方「重启」 |
| 切换 userId | 新用户独立计数 | 前端重置基线，首拉不刷新 | hook 依赖 userId，重新建 interval |
| 同 userId 并发轮次（极少，UI 通常禁止） | 各自写入 | 各自结束 bump | 轮询读到的是已提交快照，可接受 |
| 轮询请求本身失败 | — | 不刷新，下周期重试 | hook 内静默 logWarn，不抛 |

**唯一残留窄缝（可接受、自愈）**：写工具在当前 step 内已完成，但 step 被 abort 在「工具返回」与「onStepFinish 触发」之间的极小窗口——此时 flag 未置，本轮不 bump。该窗口极窄，且会在下次写 / 手动刷新 / 重启时自愈。彻底关闭需在 `MapService` 写方法内用 ALS 暂存（复杂度 + AI SDK 跨 streamText 的 ALS 传播不确定），本期不做，文档标注。

### 重启为何不需要 bootId
计数纯内存，重启归零。前端缓存的旧值（如 5）与新值 0 不一致 → 触发刷新（正确：重启后数据可能已变）。唯一不刷新的情形是缓存==0，而缓存==0 只可能发生在「从未写过」或「重启后已重新拉取」（此时地图本就是最新的）——无需额外 bootId。

## 设计要点

- **版本号纯内存，不持久化**：不写入 `map.json`，避免数据格式迁移（`CURRENT_DATA_VERSION`/migrator/schema 映射，见 `docs/数据schema设计/数据格式 兼容升级方案.md`）。
- **批量递增**：不挂在 `writeNode`/`writeMap`（Agent 一轮多次写会导致轮询中途刷半成品）。挂在**逻辑操作完成边界**：聊天轮次结束（finally）+ 直接 REST 成功后 + import 成功后。
- **取消/断流的可靠信号**：`onWriteTool` 回调。`hadWriteTool` 在 agent-flow 第 211 行（onStepFinish，写工具执行后、远早于 done）置 true；新增回调让 chat.ts 在写发生瞬间就置本地 `turnHadWrite` flag，**不依赖 done 事件是否被收到**。finally 据此 bump——覆盖正常/取消/报错/断流四条路径。
- **复用现有刷新链路**：轮询/手动刷新调 `setMapRefreshKey(k=>k+1)`，`KnowledgeMap` 已有 `mapVersion` 变化时 `loadData()` 重拉（`KnowledgeMap.tsx:413-418`）。
- **双模式无差异**：Electron 与网页都用 `HttpTransport` 走 HTTP，无需新 IPC（符合 CLAUDE.md「双模式不可互伤」）。
- **打开的页面 tab 不静默变 stale**：同步/手动刷新除了重拉树，还把所有已打开 page tab 标 `needsRefresh`（横幅提示，不强制重载，保留未保存输入）——复用 `handleMapUpdate` 中 `setTabs(... needsRefresh: true)` 模式（`Layout.tsx:365-373`）。

## 改动清单

### 后端

1. **`packages/backend/src/services/map-service.ts`** — 内存版本号：
   - `private readonly mapRevisions = new Map<string, number>()`
   - `getRevision(userId): number`（默认 0）、`bumpRevision(userId): number`（+1 返回）
   - 纯内存无 IO；注释说明「重启归零，故意不持久化以避免数据格式迁移」。

2. **`packages/backend/src/agents/agent-flow.ts`** — 新增写通知回调（可靠信号）：
   - `AgentFlowInput` 增 `onWriteTool?: () => void`。
   - 第 211 行 `hadWriteTool = true` 处，首次翻转时调 `input.onWriteTool?.()`（guard 只调一次）。
   - 顺便给异常 done（661、1049 行）补 `had_write_tool: hadWriteTool` 字段，保持 SSE/replay 日志一致（chat.ts 主要靠回调，不依赖此）。

3. **`packages/backend/src/routes/chat.ts`** — 轮次批量 bump（覆盖所有终止路径）：
   - `const mapService = (app as FastifyInstance & { mapService: MapService }).mapService;`（同 map.ts 写法）。
   - `let turnHadWrite = false;`，`agentInput.onWriteTool = () => { turnHadWrite = true; }`。
   - try/catch 之后、`reply.raw.end()` 之前：`if (turnHadWrite) mapService.bumpRevision(userId);`（finally 语义，正常/取消/报错/断流都走这里）。
   - **顺带改进**：把 git 提交判断从 `hadWriteTool`（done 字段，异常时缺失）改用 `turnHadWrite`——修复「abort-with-writes 当前漏提交 git 快照」的既有缺口。实现时单独验证不影响 replay 日志。

4. **`packages/backend/src/routes/map.ts`** — 轻量端点 + 直接写后 bump：
   - 新增 `GET /api/map/:userId/revision` → `{ revision: number }`，调 `mapService.getRevision(userId)`。
   - `addNode`/`updateNodeStatus`/`batch-delete`/`move`/`clone` handler **成功后** `mapService.bumpRevision(userId)`（错误走现有 catch 日志规范，不 bump）。

5. **`packages/backend/src/services/share-service.ts`** — import 成功后 `mapService.bumpRevision(userId)`（需拿到 mapService 实例，按现有注入方式）。

### 前端

6. **`packages/frontend/src/services/api.ts`** — `apiGetMapRevision(userId): Promise<number>`，`transport.request("map:readRevision", { _url: '/api/map/${userId}/revision' })`。

7. **`packages/frontend/src/hooks/useMapSyncPoller.ts`**（新文件，<90 行）：
   - 参数：`userId: string`, `onStale: () => void`, `paused: boolean`。
   - mount 立即拉一次 revision 存 ref（**不触发**刷新，建立基线，消除首拉竞争）。
   - `setInterval(3000)` 拉取；与 ref 不一致 → `onStale()` + 更新 ref。
   - `visibilitychange`：hidden 暂停、visible 立即拉一次再恢复。
   - `paused`（同窗口正在流式聊天）为 true 时暂停轮询——避免与 SSE 反应式刷新重复触发地图闪烁；跨窗口不受影响（各自轮询）。
   - 请求失败静默 logWarn，不阻断下一周期。
   - unmount / userId 变化：清理 interval 与监听，重新建基线。

8. **`packages/frontend/src/components/Layout/Layout.tsx`** — 接线：
   - 新增 `refreshMap = (opts?: { markTabs?: boolean }) => { setMapRefreshKey(k=>k+1); if (opts?.markTabs) setTabs(prev => prev.map(t => t.url ? {...t, needsRefresh: true} : t)); }`。
   - 轮询：`useMapSyncPoller(effectiveUserId, () => refreshMap({ markTabs: true }), isStreaming)`。
   - `isStreaming`：从 ChatPanel 提升流式状态（新增 `onStreamingChange?: (b:boolean)=>void` 回调，Layout 存 state 传入）。若接线复杂，降级为不暂停（重复刷新无害，仅可能轻微闪烁）。
   - 手动刷新：`handleManualRefresh = () => refreshMap({ markTabs: true })`，传给 LeftSidebar `onRefreshClick`、KnowledgeMap `onBackgroundRefresh`。

9. **`packages/frontend/src/components/LeftSidebar/LeftSidebar.tsx`** — 顶部组刷新按钮（用户已选「侧边栏顶部组」）：
   - 「说明书」按钮之后插一个 36px 图标按钮，复用现有按钮样式（hover 背景、`title="刷新知识地图"`、刷新 SVG、stroke `#666`）。
   - `LeftSidebarProps` 增 `onRefreshClick: () => void`。

10. **`packages/frontend/src/components/KnowledgeMap/KnowledgeMap.tsx`** — 右键背景菜单：
    - 现有 context menu 是节点级（`ContextMenuState`，`KnowledgeMap.tsx:101/314/1754`）。新增**地图背景**右键：地图容器挂 `onContextMenu`，`event.target` 不是节点（空白/根背景）时 `preventDefault` + 弹小菜单，仅「刷新知识地图」→ `onBackgroundRefresh`。
    - 复用现有菜单渲染样式与定位，视觉一致。
    - `KnowledgeMapProps` 增 `onBackgroundRefresh: () => void`。

11. **移动端一致性**：`MobileBottomNav` 的 MoreActionSheet 加「刷新地图」→ `handleManualRefresh`（移动端无右键，按钮即兜底；若结构不便快速加入，降级仅桌面端，不阻塞）。

## 关键文件

- 后端：`packages/backend/src/services/map-service.ts`、`packages/backend/src/agents/agent-flow.ts`、`packages/backend/src/routes/chat.ts`、`packages/backend/src/routes/map.ts`、`packages/backend/src/services/share-service.ts`
- 前端：`packages/frontend/src/services/api.ts`、`packages/frontend/src/hooks/useMapSyncPoller.ts`(新)、`packages/frontend/src/components/Layout/Layout.tsx`、`packages/frontend/src/components/LeftSidebar/LeftSidebar.tsx`、`packages/frontend/src/components/KnowledgeMap/KnowledgeMap.tsx`、`packages/frontend/src/components/ChatPanel/ChatPanel.tsx`(onStreamingChange)、移动端 MoreActionSheet

## 验证步骤

### 自动化测试（TDD：先写失败测试再实现）

后端 `packages/backend/src/services/map-sync.test.ts`（或 routes 测试）：
1. `bumpRevision` 递增、`getRevision` 默认 0、per-userId 隔离。
2. `GET /api/map/:userId/revision` 返回当前值。
3. `addNode` 路由成功后 revision +1；只读路由不递增；addNode 抛错不递增。
4. **取消边界**：mock `executeAgentFlow`，先 yield 一个非 readOnly 工具的 step（触发 onWriteTool 回调），再模拟 abort/error done → revision +1。
5. **无写取消**：mock 只读 step + abort done → revision 不变。
6. **断流边界**：mock 写 step 后让 `reply.raw.write` 抛错（模拟客户端断开）→ catch 后 revision +1。
7. share import 成功后 +1、失败不变。
8. agent-flow 单测：onWriteTool 在首次非 readOnly 工具时被调一次。

前端：`useMapSyncPoller` 用 fake timer 测「首拉不刷新 / 不一致触发 onStale / hidden 暂停 / paused 暂停 / unmount 清理 / userId 变化重建基线」。

### 手动端到端验证

```bash
npm run build
cd packages/backend && npm test
```

- desktop 模式启动，开两个窗口/标签页同 userId。
- A 窗口聊天让 Agent 建节点 → B 窗口 3 秒内自动出现（轮询生效）。
- A 窗口手动 addNode/move/delete → B 窗口 3 秒内同步。
- **取消边界**：A 窗口发长任务，Agent 写了节点后点停止 → B 窗口 3 秒内出现已持久化的部分节点。
- 点侧边栏刷新按钮 → 地图立即重拉、打开的 tab 出现 needsRefresh 横幅。
- 右键地图空白背景 → 「刷新知识地图」→ 重拉。
- Electron 后端重启 → 前端自动刷新一次。
- 验证移动端 MoreActionSheet「刷新地图」（若已实现）。

### 提交前

- `npm run test:all`（含 real，mixed-cache-test），commit message 标 `[test-all:passed]`。
- ⚠️ 本次含功能改动（轮询同步 + 手动刷新 + 取消/断流 bump + git 提交判断改用 turnHadWrite），提交时提醒用户手动验证跨窗口同步、取消边界、Electron 重启三场景。

## 不做

- 不持久化版本号（不碰数据 schema / migrator）。
- 不引入 WebSocket / SSE 推送（轮询足够）。
- 不加全局键盘快捷键（避免与浏览器/Electron F5/Ctrl+R 整页刷新冲突）。
- 不改反应式 SSE 刷新路径的高亮逻辑。
- 不用 ALS 在写方法内暂存 bump（残留窄缝靠自愈，见边界表）。
