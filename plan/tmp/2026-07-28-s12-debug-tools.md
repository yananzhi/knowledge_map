# S12：Debug 工具（批次可观测性 + 控制能力）

> 所属：[plan/tmp/2026-07-25-long-task-orchestration-step-breakdown.md](./2026-07-25-long-task-orchestration-step-breakdown.md) 第 S12 步
> 总设计：[plan/长程任务编排-设计文档.md](../长程任务编排-设计文档.md) §9.2（Debug 页面批次）+ §9.4（控制能力，设计预留）
> 验收（breakdown L85）：暂停/单步/重放/强制重跑 + `/api/ln/batches` 端点 | 手动验证
> 依赖：S6（Orchestrator 状态机）、S10（resume）、S11（SSE + BatchProgressPanel）
> 实现状态：⏳ 计划定稿，待 ExitPlanMode 后自主执行

## Context（为什么做这一步）

S6-S11 把长程任务编排跑通了，但批次运行时**对开发者不可观测、不可干预**：
- 一个批次跑几分钟，想看「现在跑到哪个子任务了、卡在哪」——只能 SSH 翻 `data/{userId}/traces/{traceId}.jsonl`，Debug 页面（`/debug`）只有进程/turn/锁信息，**没有批次任务树面板**。
- 批次卡在某个失败子任务，想「跳过它继续」或「强制重跑这个 completed 节点」——只能 kill 进程重启等 resume，无法运行中干预。
- 设计文档 §9.2/§9.4 早就预留了这两块，但都标「设计预留」，S12 是兑现它们。

S12 兑现两件事：
1. **可观测性（read-only）**：Debug 页面加批次任务树 Section，列批次 + 任务状态 + trace 链接，复用现有 `/api/traces/:userId/:traceId`。
2. **控制能力（write）**：暂停/单步、强制重跑——运行中可干预 Orchestrator 派发循环。

### 关键约束（研究阶段已确认，含 2 个 Explore agent 交叉验证 + 源码逐行核对）

- **设计文档 §9.2 写 `/api/ln/`，但实际代码已落地的是 `/api/debug/`**（DebugPage 轮询 `/api/debug/*`，debug-routes.ts 有 token guard，app.ts:86 豁免 cookie auth）。S12 沿用现有 `/api/debug/` 命名，不另起 `/api/ln/`。
- **`/api/traces/:userId/:traceId` 端点已存在**（trace-routes.ts，走 cookie auth，返回 `{traceId, records}`，path-guard 校验）。DebugPage 的 TurnsTable 已用它做 trace 链接。S12 批次面板的 trace 查看**复用它**，不新建 trace 端点。trace.jsonl 内容丰富（Explore agent 全量扫描共 27 种 event）：编排层 4 种（orchestrator_start/end、subtask_dispatch/complete）+ planner 3 种（planner_turn_start/end、planner_tool_call）+ 子 agent 3 种（subagent_start/end、tool_call）+ wrapTool 4 种（guard_check/loop_breaker/tool_call_limiter/tool_call_end）+ agent-flow 主 chat 13 种。批次 trace 完整覆盖编排→子 agent→工具调用全链路。
- **TaskBatch 不含 userId**（只有 `traceId` + `parentSessionId`）。批次端点必须带 userId 参数（`/api/debug/batches/:userId`），不能只靠 batchId。
- **debug-routes.ts 顶部注释明确「All routes are GET and never mutate state」**。控制能力是写操作，放 `/api/debug/batch-control/*` 前缀（复用 app.ts:86 的 `/api/debug/` cookie 豁免 + 同一 DEBUG_TOKEN guard），但写在**新文件** `batch-control-routes.ts`（POST 端点，语义上不属于 read-only debug-routes）。
- **OrchestratorInput 全 readonly，无控制字段**（types.ts:19-59，agent 确认）。要支持运行中暂停，需**可变控制对象 `BatchControl`**：runOrchestrator 入口创建，存入进程内 `Map<batchId, BatchControl>` 注册表，同时作为 `pauseController` 透传给 dispatchPendingTasks（agent 方案 A）。
- **dispatchPendingTasks 是 `while(true)` 循环**（orchestrator.ts:216），每次进临界区取一个 pending（line 219-227 withBatchWrite，无 pending 时 line 229 `if (!taken) break`），不 await 单个派发，push inflight（line 287），循环末尾在 while 外 `await Promise.all(inflight)`（line 291）。**暂停注入点 = 循环条件 `while(!isPaused())`**（agent 确认方案 A 最小改动）：不派新的，已 inflight 跑完。Phase 3 retry 循环的 dispatchPendingTasks（line 426）自动受控。
- **强制重跑不能用 `updateTaskStatus`**（agent 发现的坑）：`updateTaskStatus` 的 patch 实现 `patch?.result !== undefined ? {result: patch.result} : {}`——传 undefined 不覆盖，**无法清除旧 result**。必须用 `taskService.withBatchWrite` 手动改：`status:"pending", result:undefined, startedAt:undefined, completedAt:undefined, attempt: task.attempt+1`。
- **暂停→继续的张力**：dispatchPendingTasks break 后函数返回，Orchestrator 走 Phase 3，若 `allTopLevelDone` 为 false（还有 pending 未跑）进 `while(safety<5)` retry 循环（line 420）再调 dispatchPendingTasks——此时若 unpaused 则继续派。但 safety 上限 5，暂停太久撞上限。**务实方案**：S12b 暂停 = 「跑完当前的停」，继续 = 手动 step（每次 step 派一个）。`stepOnce()` 让 isPaused 临时返回 false 一轮再回 true。真暂停-自动继续推后续。

## 核心设计决策

1. **拆 3 小步**：S12a（可观测性，read-only）/ S12b（控制能力，write）/ S12c（手动验证）。

2. **S12a 端点复用 TaskBatchService**：`/api/debug/batches/:userId` 调 `listBatches` + 逐个 `readBatch`，返回 `[{batchId, status, userRequest, parentSessionId, traceId, rootTaskId, taskCount, updatedAt, tasks: 精简任务树}]`。任务树精简（去 spec 全文/result 全文，留 id/parentId/type/status/label/attempt/childIds/reportSummary=result.report.slice(0,200)），避免响应过大。

3. **S12a trace 查看 100% 复用 `/api/traces/:userId/:traceId`**：批次面板渲染 batch.traceId 链接，点击新窗口打开。

4. **S12b BatchControl 可变对象**（agent 方案 A + 注册表）：
   - `BatchControl = { isPaused: () => boolean; stepOnce: () => void; setPaused: (b:boolean) => void }`——isPaused 内部读 `paused` flag，stepOnce 设 `stepRequested=true` 让 isPaused 临时返回 false 一轮（派发一个后回 true）
   - `createBatchControl(batchId): BatchControl`（注册到进程内 `Map<batchId, BatchControl>` 模块级单例）+ `getBatchControl(batchId)` + `deleteBatchControl(batchId)`
   - runOrchestrator 入口（orchestrator.ts:348 batchId 确定后、350 runSpan 前）`const control = createBatchControl(batchId)`；作为 `pauseController` 透传：dispatchPendingTasks 加 `pauseController` 参数，line 216 `while(true)` → `while(!pauseController.isPaused())`
   - runOrchestrator 加 finally 块（line 514 catch 块后、515 `})` 前）`deleteBatchControl(batchId)` 防泄漏
   - 两处 dispatchPendingTasks 调用（line 391 + 426）传 control

5. **S12b 控制端点放新文件 `batch-control-routes.ts`**，前缀 `/api/debug/batch-control/`（复用 cookie 豁免 + token guard）：
   - `POST /api/debug/batch-control/:userId/:batchId/pause` — `getBatchControl(batchId)?.setPaused(true)`（找不到返回 404 批次未运行）
   - `POST /api/debug/batch-control/:userId/:batchId/resume` — `setPaused(false)`
   - `POST /api/debug/batch-control/:userId/:batchId/step` — `stepOnce()`（暂停状态下派一个）
   - `POST /api/debug/batch-control/:userId/:batchId/rerun/:taskId` — `withBatchWrite` 把 completed 节点改回 pending（清 result/startedAt/completedAt，attempt+1）；下次 dispatchPendingTasks 自然重派。批次已结束时改盘后无运行中 Orchestrator，返回提示「已改盘，批次需重新触发才重派」

6. **token guard 复用**：batch-control-routes 内部重复 debug-routes 的 token 逻辑（同模式，~10 行），不改 debug-routes 现有代码与测试。

7. **S12c 手动验证**：跑一个真实 batch，Debug 页面看批次树 + 暂停/step/重跑。不写 e2e/real（breakdown 明确手动）。

## 改动清单

### S12a：批次可观测性（read-only）

| 文件 | 改动 |
|---|---|
| `packages/backend/src/routes/debug-routes.ts` | 新增 `GET /api/debug/batches/:userId`：authorized() + isValidUserId + `new TaskBatchService(config.dataDir)` listBatches + 逐个 readBatch + 精简任务树（去 spec/result 全文，留 reportSummary=result.report.slice(0,200)）+ 返回 `{batches: [...]}`。try/catch 单批次读失败 logWarn 跳过不阻断 |
| `packages/backend/src/routes/debug-routes.test.ts` | 新增 batches 端点测试：无 token 403 / 有 token 返回空 batches（无文件）/ 有 token 返回批次任务树（造一个 batch 文件，用 TaskBatchService.writeBatch 写 fixture）|
| `packages/frontend/src/services/api/debug.ts` | 新增 `DebugBatchSummary` + `DebugBatchTaskNode` interface + `debugApi.batches(token, userId)` |
| `packages/frontend/src/pages/DebugPage.tsx` | 新增 `BatchesSection`（poll batches 端点，加进 poll 的 Promise.all）+ `BatchTreeTable`（渲染任务树：id/parentId/type/status 着色/label/attempt/reportSummary + traceId 链接 `/api/traces/:userId/:traceId`）。插入在「运行中的 Turn」Section 后 |

### S12b：控制能力（write）

| 文件 | 改动 |
|---|---|
| `packages/backend/src/agents/orchestrator/batch-control.ts`（新） | `BatchControl` interface（isPaused/setPaused/stepOnce）+ 模块级 `Map<batchId, BatchControl>` + `createBatchControl(batchId)`/`getBatchControl(batchId)`/`deleteBatchControl(batchId)`。stepOnce 实现：设 stepRequested=true，isPaused 在 stepRequested 时返回 false 一次并清 stepRequested |
| `packages/backend/src/agents/orchestrator/types.ts` | `dispatchPendingTasks` 不在 types，无需改。OrchestratorInput **不加字段**——control 在 runOrchestrator 内部创建透传，不进 input |
| `packages/backend/src/agents/orchestrator/orchestrator.ts` | (1) line 348 后 `const control = createBatchControl(batchId)`；(2) dispatchPendingTasks 签名加 `pauseController: BatchControl` 参数，line 216 `while(true)` → `while(!pauseController.isPaused())`；(3) 两处调用（line 391+426）传 control；(4) line 514 后加 finally `deleteBatchControl(batchId)` |
| `packages/backend/src/agents/orchestrator/orchestrator.test.ts` | 新增控制单测：paused 时不派发（断言无 subtask_start）/ stepOnce 派一个就停 / rerun 后 completed→pending 重派（需造 batch + withBatchWrite 改盘 + 再调 dispatchPendingTasks 验证 pick）|
| `packages/backend/src/routes/batch-control-routes.ts`（新） | token guard（复用 debug-routes 模式，重复 ~10 行）+ isValidUserId/isValidBatchId 校验 + 4 个 POST 端点。pause/resume/step 查 getBatchControl 设 flag（找不到 404）；rerun 用 TaskBatchService.withBatchWrite 改盘 |
| `packages/backend/src/routes/batch-control-routes.test.ts`（新） | token guard + 各端点测试（pause 设 flag / rerun 改盘 verify batch 文件 / 找不到运行中批次 404）|
| `packages/backend/src/app.ts` | line 117 debugRoutes 后 `await app.register(batchControlRoutes)` |
| `packages/frontend/src/services/api/debug.ts` | 新增 `debugApi.pauseBatch/resumeBatch/stepBatch/rerunTask`（POST 封装，token 进 query）|
| `packages/frontend/src/pages/DebugPage.tsx` | BatchTreeTable 每行加「暂停/单步/重跑」按钮（仅 running 状态批次显示），调对应端点，点击后触发 poll 刷新 |

### S12c：手动验证

无代码改动。手动流程：
1. 后端 `.env` 设 `DEBUG_TOKEN=xxx`；用户 config `content_gen.batch_mode: true`
2. 启动后端+前端，chat 发「生成 2 个数学页面」触发批次
3. 浏览器开 `/debug?token=xxx` 看批次树实时更新
4. 点「暂停」→ 批次不再派新任务，当前跑完
5. 点「单步」→ 派一个 pending
6. 批次完成后点某 completed 节点「重跑」→ 该节点回 pending 重派

## 验证

```bash
# S12a 后端
cd packages/backend
node --import tsx --test src/routes/debug-routes.test.ts

# S12b 控制能力
node --import tsx --test src/agents/orchestrator/orchestrator.test.ts
node --import tsx --test src/routes/batch-control-routes.test.ts

# 编译（shared 本步不动，backend+frontend）
npm run build -w @knowledge-world/backend && npm run build -w @knowledge-world/frontend

# 提交前全量
node scripts/test.mjs smoke

# S12c 手动（见上）
```

## 已知限制（推后续）

1. **真暂停-自动继续**：S12b 暂停后只能 step 前进，不自动 resume（dispatchPendingTasks 已 break）。自动 resume 需重构成「dispatchPendingTasks spin-wait unpause」或外部重新触发 runOrchestrator(resumeFrom)，推 S13+。
2. **重放（replay）**：§9.4「从 TaskBatch+trace 重放」需按 trace 重放 LLM 调用序列，复杂，推后续。
3. **dry-run Plan**：§9.4「只跑父 LLM 规划不派发」需 OrchestratorInput 加 `dryRunPlan?`，价值低，推后续。
4. **raw-log 关联（已确认可行但推后续）**：raw-log 文件名按 sessionId 存（`{sessionId}[-title].log`，无 traceId），但**每条 record 内容含 traceId 字段**（`LlmRawLogRecord.traceId`，llm-raw-log-service.ts:63-69）。聚合方法：TaskBatch 有 parentSessionId → 用 `{parentSessionId}*.log` 前缀匹配候选文件 → 解析过滤 traceId。但 planner turn 当前**不写 raw-log**（types.ts:35 注释撒谎，planner-turn.ts 无 appendLog 调用，CallType 枚举也无 PLANNER_TURN）。S12 不做 raw-log（需先给 planner turn 加 raw-log + 新 callType），推后续。
5. **subtask_status 步骤级进度**：S11 已定义类型但 orchestrator 不发，Debug 也只到任务级。推后续。

## 风险与缓解

1. **BatchControl 注册表泄漏**：runOrchestrator 异常退出未 delete。缓解：try/finally 保证删除；Map 进程级，重启清空。
2. **控制端点 race**：pause 设 flag 时 dispatchPendingTasks 可能正取下一个。缓解：boolean 原子读写，最坏多派一个（下次循环 break），可接受。
3. **stepOnce 与并发池**：单步时 inflight 可能已有多个（并发池 N>1）。语义：stepOnce 放行一轮 while（取一个 pending + push inflight），然后暂停——但 inflight 里的并发任务会继续跑到完成。可接受（单步 = 「不再派新的，等当前的」）。
4. **强制重跑已结束批次**：control 已被 delete，改盘后无运行中 Orchestrator 重派。缓解：rerun 端点改盘后检查批次 running 状态，已结束返回提示「批次已结束，重跑需重新触发」（推后续自动 resume）。
5. **batches 响应大**：批次多任务多。缓解：任务树精简去全文。
