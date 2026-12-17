# M8 现场确认结论（2026-09-17，S-N1 开工前）

> 对应总 plan §14（6 条）+ M8 §10（10 条）。逐条查实源码，结论写死，后续 T 项按此执行。
> 基线：`861b593`（plan_2 文档合入）；`node --version` 实测 **v22.23.2**（plan 要求 v20.19.1，
> 本机暂无 nvm 切换——S-N1 纯后端单测不受 Node 大版本影响，smoke 前若切到 v20 则重跑）。

## 总 plan §14

| # | 待确认 | 结论 |
|---|---|---|
| 1 | S-N2 选项 A vs B（`role:"user"` 断言数） | **S-N1 不涉及，推迟到 S-N2 T10**。S-N1 只 append assistant，不动 `agent-flow.ts:447-453` |
| 2 | `SkillBatchWiring.prebuildRunner` 进装配表 | M9 范畴，S-N1 不碰 `tools/index.ts`。仅记录：`agent-flow.ts:674-676` 有 prebuildRunner 透传，S-N1 接线不经过它 |
| 3 | test harness 是否同步装配表化 | S-N1 不碰装配；`run-case.ts:333-380` 与生产装配分叉风险记给 M9。本切片复用 `background-batch.test.ts` 的 `TEST_DIR` / `MOCK_LLM_CONFIG` / `setupNode` / `plannerMock` / `removeDirWithRetry`（已确认存在 `:21/:23/:35/:45`） |
| 4 | `data/{userId}/skills/` 是否自动创建 | M10 范畴，S-N1 不碰。记录：`file-source.ts:243-252` 有 `createMissingRootWarnFilter`（用户根常态缺席） |
| 5 | 用户 Skill 是否污染选路基线 | M10/M12 范畴，S-N1 不碰 |
| 6 | resume 通用批次回推接线点 | **已查实**：`resume.ts:133-158` 循环内 `:145` `await runOrchestrator(input)` 之后加 `reportBatchTerminal`；`scanForResume`（`task-batch-service.ts:227`）`status completed/failed → return null`，**终态批次不进循环，不会二次报告**；prebuild 收敛在 `:188` `reconcilePrebuildBatches`，与通用批次按有无 `.prebuild.json` sidecar 互斥，无双报 |

## M8 §10（S-N1 相关子集）

| # | 待确认 | 结论 |
|---|---|---|
| 1 | §2.3.4 选项 A/B | 推迟到 S-N2 T10（见上表 #1） |
| 2 | `ChatSendRouteContext` 是否含 `mapService` | **已查实（设计已定）**：含。S-N2 才用，S-N1 不用。`routes/chat.ts` S-N1 零改动 |
| 3 | `executeAgentFlow` 最小入参 | S-N2 范畴，S-N1 不构造 turn |
| 4 | `resolveEffectiveLlmConfig` 位置 | S-N2 T11b 范畴，S-N1 不用 LLM |
| 5 | abort 注册 | S-N2 范畴 |
| 6 | `.gitignore` 是否覆盖 `tasks/` | **已查实**：`git check-ignore` 命中 `.gitignore:18 packages/backend/data/*`。`terminal-reported.json` 落在 `tasks/` 下，随之忽略，无需加规则 |
| 7 | `TaskBatch` / `TaskNode` 字段名（`labelOf` 可落地） | **已查实**：`shared/schemas/task-batch.ts:62-75` `SubTaskSpec.description: string` 必存在；`TaskNode.spec` 必存在（`:91`）；`TaskBatch.parentSessionId: string`（`:115`）、`rootTaskId`（`:118`）、`status`（`:116`，含 `completed/failed/interrupted`）；`TaskNode.result.report`（`:37-39`）。`labelOf = spec.description 截断 20 字 || taskId` 可落地 |
| 8 | 唤醒 turn 是否需 `onWriteTool` / `bumpRevision` | S-N2 范畴 |
| 9–10 | S-N1b 挂点（`batch_start` / review 返回点） | S-N1b 范畴，S-N1 不动 `orchestrator.ts` |

## S-N1 形状复核（改前比对 §15-①）

- `background-batch.ts:92` 仍是 `.then(undefined, …)`——**成功分支为空，与设计一致**，T4 补成功分支。
- `CANCEL_TASK_REPORT = "用户取消（cancel_batch），未执行"`（`:149`）——纯取消判据用此前缀匹配，与 `prebuild-followup.ts:94-99` 同源。
- `ChatService.appendMessage(userId, sessionId, {role, content, ts})`（`chat-service.ts:218`）——S-N1 回推走同一落点；`readSession` 断言消息（`:167`）。
- `prebuild-followup.ts:100` 全成功静默、`：117` append——prebuild 走 `prebuild-runner` 直调 `runOrchestrator`（不经 `startBatchJob`），与 S-N1 通道物理隔离，无双报。
- marker 用 `atomic-rename.ts:57 atomicRename`（跨平台原子发布 + EPERM 重试预算 1500ms）。

## 决策重申（用户 2026-09-17 批准）

- D1–D19 已批准，按总 plan §12 执行；其中 M8 相关：D1 先回推后唤醒、D2 三条件唤醒、D3 marker 幂等、D4 纯取消不推。
- M11-D2（方案乙）**暂缓**：等 M11-D1 做完再定，不阻塞 M8/M9/M10/M11-D1。本 session 不做任何 D2 落子。
