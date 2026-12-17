# 后端 Debug 调试页面设计

## Context（为什么做）

**痛点**：用户发出一条消息后，前端只能看到"AI回复中"或"排队中"两个粗粒度状态。后台到底执行到哪一步——是在等 LLM 返回、在第几轮工具调用、某个工具跑了多久——完全没有可见性。trace 日志是事后才看的（要先拿到 traceId），运行中没有"当前在干啥"的实时快照。这导致长任务/卡死场景难以定位（参考 CLAUDE.md「Agent 编辑大 HTML 无响应」教训：症状在表面，根因要靠原始数据挖）。

**目标**：在 3001 端口开一个独立调试页面（路由 `/debug`），轮询拉取 backend 的运行时快照，把进程信息、消息处理实时进度、写锁/队列状态、数据版本/迁移状态可视化。定位问题时打开这个页面就能立刻看到"哪个 turn 卡在哪一步"。

**已确认的决策**（来自用户）：
- 复用 3001 端口，不另开进程
- 前端轮询 GET 快照接口（1–2s 一次，对人眼足够实时）
- 简单口令 token 防护（`.env` 配 `DEBUG_TOKEN`，请求带 `?token=` 或 header）
- 四个信息维度全做：进程基础信息 / 消息处理实时进度 / 写锁队列状态 / 数据版本与迁移状态

---

## 现有可复用基础设施（不要重复造）

| 已有 | 路径 | 复用方式 |
|---|---|---|
| `BUILD_INFO`（commit/version/buildTime） | [build-info.ts](packages/backend/src/build-info.ts) + `/api/commit-id` | 调试页进程信息直接读 |
| `MapService.lockHolders` + `lockState` + `getLockHolder()` | [map-service.ts:130-137](packages/backend/src/services/map-service.ts#L130-L137)、[map-service.ts:364](packages/backend/src/services/map-service.ts#L364) | 锁快照数据源已存在，**只需加一个 `snapshotLocks()` 遍历两个 Map** |
| `MapService.mapRevisions` + `getRevision()` | [map-service.ts:150-180](packages/backend/src/services/map-service.ts#L150-L180) | revision 已有 |
| `MapService._detectedDataVersion` / `_migrationFailed` + getter | [map-service.ts:138-167](packages/backend/src/services/map-service.ts#L138-L167) | 数据版本/迁移状态已有 getter |
| trace 体系 `appendTraceLog`/`readTraceLog` + `/api/traces/:userId/:traceId` | [trace.ts](packages/backend/src/agents/trace.ts)、[trace-routes.ts](packages/backend/src/routes/trace-routes.ts) | 事后深挖单 turn 时复用，调试页只放 traceId 链接 |
| `/api/health` | [app.ts:88](packages/backend/src/app.ts#L88) | 已存在，调试页用它判活 |
| `app.decorate("mapService", sharedMapService)` 单例 | [app.ts:52-53](packages/backend/src/app.ts#L52-L53) | 调试路由从这里拿 MapService 单例 |
| 前端 `apiGetBuildInfo` | [api.ts:80](packages/frontend/src/services/api.ts#L80) | 复用模式 |

---

## 新增的唯一核心缺口：Turn Registry

现有代码里 **没有**一个"运行中 turn 的实时快照"数据结构。agent-flow 里每个 turn 的进度信息（userMessage 前 50 字、startedAt、roundIndex、当前 phase、最近一次 tool 名+duration）都散落在 `executeAgentFlow` 的局部变量里（[agent-flow.ts:167](packages/backend/src/agents/agent-flow.ts#L167) roundIndex、[agent-flow.ts:170](packages/backend/src/agents/agent-flow.ts#L170) stepStartTime、[agent-flow.ts:391](packages/backend/src/agents/agent-flow.ts#L391) 的 `part.type`），turn 结束就销毁。

**方案**：新建一个进程级单例 `TurnRegistry`，用回调方式从 agent-flow / chat 路由采集状态，**不改 agent-flow 的控制流**。

### 新文件 `packages/backend/src/services/debug/turn-registry.ts`

```ts
export interface TurnSnapshot {
  traceId: string;          // 与 trace 日志关联
  userId: string;
  sessionId: string | null;
  userMessagePreview: string;   // 前 50 字
  startedAt: number;            // 拿到写锁的那一刻（=turn 真正开始）
  phase: "queued" | "waiting_llm" | "executing_tool" | "post_processing" | "done" | "error";
  roundIndex: number;           // 同一消息内第几轮（0-based）
  currentToolName: string | null;
  lastToolDurationMs: number | null;
  lockAcquiredAt: number | null;
}
```

- 进程级单例（module-level `let registry`），与 `MapService.lockState` 一样是内存态、重启即清空（语义一致）。
- **采集点（全部是回调，不改控制流）**：
  1. `chat.ts` 在 `withWriteLockTimed` 拿到锁、`lockAcquired=true` 后立即 `registry.startTurn({...})`，把 traceId/userMessage/sessionId 记上；在 `finally`/`done`/`error` 路径调 `registry.endTurn(traceId)`。
  2. `agent-flow.ts` 在 `for await (const part of result.fullStream)` 循环里按 `part.type` 调 `registry.updateTurn(traceId, {...})`：
     - `tool-call` → `phase="executing_tool", currentToolName=part.toolName`
     - `tool-result` → 记 `lastToolDurationMs`（part.output.duration_ms 已存在，见 [agent-flow.ts:471](packages/backend/src/agents/agent-flow.ts#L471)），phase 回 `waiting_llm`
     - `text-delta` → `phase="waiting_llm"`（流式文本说明在等/收 LLM）
     - `finish-step` → `roundIndex++`（已有逻辑，[agent-flow.ts:359](packages/backend/src/agents/agent-flow.ts#L359)），phase 回 `waiting_llm`
  3. `chat.ts` 的 `onWait` 回调（已有，[chat.ts:302](packages/backend/src/routes/chat.ts#L302)）→ 在队列里时 phase 是 `queued`（startTurn 前的状态）。
- `agent-flow.ts` 需要把 traceId 传进循环（已有局部 `traceId`，[agent-flow.ts:102](packages/backend/src/agents/agent-flow.ts#L102)），并通过 `AgentFlowInput` 新增一个可选 `onTurnPhase?: (phase, patch) => void` 回调注入。**这是唯一需要动 agent-flow 签名的地方，且是纯加法（可选回调，不传则无副作用）。**
- 多 turn 并发：traceId 天然唯一（`generateTraceId`），registry 内部按 traceId 索引，多个并发 turn 互不干扰。

---

## 新增路由 `packages/backend/src/routes/debug-routes.ts`

复用 fastify 注册模式（[app.ts](packages/backend/src/app.ts)），注册在 auth guard 之外但 token guard 之内。

| 方法 | 路径 | 返回 |
|---|---|---|
| GET | `/api/debug/process` | pid、平台(process.platform)、cwd、dataDir、日志目录、BUILD_INFO、startedAt、uptimeSec |
| GET | `/api/debug/locks` | 调 `mapService.snapshotLocks()` → 所有 userId 的 `{ holding, holderSessionId, acquiredAt, holdSec, queueLength }[]` |
| GET | `/api/debug/turns` | `turnRegistry.snapshot()` → 所有运行中 turn 的 `TurnSnapshot[]` |
| GET | `/api/debug/data-version` | `mapService.detectedDataVersion`、`migrationFailed`、`CURRENT_DATA_VERSION`（来自 `@knowledge-world/shared`）、`CURRENT_FORMAT_VERSION`（来自 `share-migrators.ts`） |
| GET | `/api/debug/llm-config?userId=` | 脱敏的当前有效 LLM 配置（protocol/provider/model/base_url 前缀/api_key 是否设置/max_tokens，**绝不返回完整 key**），复用 `configService.getEffectiveLLMConfig` + 已有 `redactApiKey`（[logger.ts](packages/backend/src/services/logger.ts)） |

四个路由共用一个 `preHandler` 校验 token：读 `process.env.DEBUG_TOKEN`，若未设置则**拒绝访问**（默认关，显式开）；请求需带 `?token=` 或 `x-debug-token` header 匹配。校验失败 `reply.code(403)`。

`/api/debug/*` 要从 auth guard（[app.ts:70-86](packages/backend/src/app.ts#L70-L86)）的 cookie 校验里**豁免**——因为调试页可能未登录。在 preHandler 里加 `if (req.url.startsWith("/api/debug/")) return;` 跳过 cookie 校验，token guard 自己兜底。

---

## MapService 新增方法（纯读，不改锁逻辑）

在 [map-service.ts](packages/backend/src/services/map-service.ts) 加一个公开方法，遍历已有的两个内存 Map：

```ts
snapshotLocks(): Array<{
  userId: string; holding: boolean;
  holderSessionId: string | null; acquiredAt: number | null;
  queueLength: number;
}>  // 读 lockState + lockHolders，不持锁不阻塞
```

不改任何写锁/队列行为，只暴露只读快照。

---

## 前端调试页面 `packages/frontend/src/pages/DebugPage.tsx`

- 新增路由 `/debug`（在 App 路由表注册）。页面不进移动端/桌面端布局，**独立全屏**（不走 Layout.tsx 的 isMobile 分支），自带最小样式。
- 用 `setInterval` 每 1500ms 并行拉 5 个接口，渲染四个区段：
  1. **进程基础信息**：commit（短）、version、buildTime、平台、pid、cwd、dataDir、日志目录、启动时间、存活时长（每 tick 重算 `uptime`）
  2. **运行中 Turn**：表格列 = traceId(短，可点跳 `/api/traces/...` 新开)、userMessage 前 50 字、phase（彩色徽章：queued灰/waiting_llm蓝/executing_tool橙/post_processing紫/done绿/error红）、roundIndex、currentToolName、lastToolDurationMs、已运行时长。**这一段直击"看不到后台进度"的痛点。**
  3. **写锁/队列**：表格列 = userId、是否持有、holderSessionId(短)、持有时长、队列长度。
  4. **数据版本/迁移/LLM**：data_version、detected、migrationFailed、format_version、当前 LLM protocol/model/base_url 脱敏/max_tokens。
- token 通过 URL `?token=xxx` 传入并存进 sessionStorage，后续请求带上 header。页面顶部提示"DEBUG 模式，token 来自 URL"。
- 错误（403/网络）时显示"token 无效或后端未开 DEBUG_TOKEN"，不崩溃。

---

## 关键文件清单

**新增**：
- `packages/backend/src/services/debug/turn-registry.ts` — TurnRegistry 单例 + snapshot
- `packages/backend/src/routes/debug-routes.ts` — 5 个只读 + token guard
- `packages/frontend/src/pages/DebugPage.tsx` — 调试页面

**修改（纯加法）**：
- `packages/backend/src/app.ts` — 注册 debugRoutes；auth preHandler 豁免 `/api/debug/*`
- `packages/backend/src/services/map-service.ts` — 加 `snapshotLocks()` 只读方法
- `packages/backend/src/agents/agent-flow.ts` — `AgentFlowInput` 加可选 `onTurnPhase` 回调；在 fullStream 循环里按 part.type 调用（不改控制流）
- `packages/backend/src/routes/chat.ts` — 拿到锁后 `startTurn`、终态 `endTurn`；`onWait` 时记 queued
- `packages/frontend/src/App.tsx`（或路由入口）— 注册 `/debug` 路由
- `packages/frontend/src/services/api.ts` — 加 5 个 `apiDebug*` 函数
- 文档：`docs/调试/后端调试页面设计.md`（最终设计存档）

**双模式影响评估**：debug-routes 注册在共享层 `app.ts`，desktop（Electron fork）和 server（index.ts）两种模式都会挂上——符合「双模式不可互伤」，因为这是纯只读新增路由，不碰任何共享业务逻辑。agent-flow 的 `onTurnPhase` 是可选回调，不传时无副作用，不影响测试。

---

## 验证步骤

1. **编译**：`npm run build`（shared→backend→frontend 全量）
2. **单测**（TDD，先写失败用例再实现）：
   - `turn-registry.test.ts`：startTurn→updateTurn(phase)→snapshot 能看到→endTurn 后 snapshot 为空
   - `map-service.snapshotLocks` 测试：构造 holding + queue 状态，断言快照字段
   - `debug-routes.test.ts`：无 token 403、错 token 403、对 token 200、`/api/debug/*` 不被 cookie auth 拦截
3. **smoke**：`node scripts/test.mjs smoke`
4. **手动端到端**（核心）：
   - `.env` 设 `DEBUG_TOKEN=test123`，启动 backend
   - 浏览器开 `http://localhost:3001/debug?token=test123`
   - 在另一个 tab 发一条会触发工具调用的长消息（如"帮我创建一个分数节点"）
   - 切回调试页，观察「运行中 Turn」区段 phase 从 waiting_llm→executing_tool（edit_html/plan_intro_page）→post_processing 流转，roundIndex 递增，lastToolDurationMs 有值
   - 发第二条消息制造排队（或手动触发一个长 turn），观察锁队列 queueLength>0、queued phase
   - turn 结束后该行从表格消失
5. **双模式**：Electron 模式下 backend 是 fork 子进程，确认 `/debug` 页面能通过 `loadFile` 之外的 HTTP 访问到（Electron renderer 走 `localhost:3001`，已有先例）。
