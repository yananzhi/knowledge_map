# S10：checkpoint/resume 实现计划

> 所属：[plan/tmp/2026-07-25-long-task-orchestration-step-breakdown.md](../2026-07-25-long-task-orchestration-step-breakdown.md) 第 S10 步
> 总设计：[plan/长程任务编排-设计文档.md](../../长程任务编排-设计文档.md) §2.4（checkpoint 时机）、§6.3（resume 流程）、§7.3-7.4（中断恢复+spec-hash 缓存）、§11 阶段 6
> 验收（breakdown L83）：模拟中断（kill 进程）→重启→断言续跑 + 已完成 child 不重算
> 依赖：S6（Orchestrator 状态机）、S8（并发池 + withBatchWrite）、S9（dispatch_child + spec-hash 缓存）

## Context（为什么做这一步）

S6-S9 把 Orchestrator 的"正常路径"跑通了：planning→running→reviewing→completed，并发派发，dispatch_child 嵌套。但长程任务跑几分钟，进程崩了/被 kill 了，批次就丢了——当前 `app.ready` 只做数据迁移，不恢复中断批次。scanForResume 在 S5 已实现成纯方法（running/suspended→interrupted + 收集 tasksToResume），但**无人调用**。

S10 要补的：**进程重启后自动发现 interrupted 批次并续跑**。关键是 resume 不重新规划——任务树已持久化，直接接着派 pending/interrupted，已完成 child 靠 S9 的 spec-hash 缓存命中不重算（设计文档 §6.3 行 379）。

## 核心设计决策

### 决策 1：resume 入口——给 runOrchestrator 加 resume 模式（路径 A）
**推荐路径 A**：`runOrchestrator` 加可选参数 `resumeFrom?: { batchId: string }`。有则：
- 跳过 `createInitialBatch`（batch 已存在，不覆盖）
- 跳过 Phase 1 planning（任务树已持久化，不重新规划）
- 直接进 Phase 2 running（dispatchPendingTasks 自然派发 pending + interrupted→running 的节点）
- 然后正常 Phase 3 reviewing + Phase 4 completed

**理由**：路径 B（独立 resumeOrchestrator）会复制 dispatchPendingTasks + reviewing 循环逻辑，违反 DRY。路径 A 用 early return 跳过 planning，主体逻辑（dispatchPendingTasks/reviewing/completed）完全复用，改动最小。scanForResume 已把 interrupted/pending 标好，dispatchPendingTasks 的 `find(t => t.status === "pending")` 会 pick 它们——但 interrupted 节点要重新标 running 才能被 pick，这里需要 scanForResume 把 interrupted 当作可重派（已做：tasksToResume 收集了 interrupted），resume 时把它们标回 pending（或 dispatchPendingTasks 也认 interrupted）。

**细化**：scanForResume 当前把 running/suspended→interrupted 但不→pending。dispatchPendingTasks 只 find pending。两个选择：
- (a) scanForResume 改成 running/suspended→pending（直接可派发）
- (b) resumeOrchestrator 入口把 interrupted→pending 再进 dispatchPendingTasks

选 **(b)**：scanForResume 的语义是"扫描+标中断态"，interrupted 是最终态语义清晰；resume 入口显式把 tasksToResume 里的节点标回 pending，意图明确（"这些要重派"）。attempt+1 在此刻加。

### 决策 2：resume 的 input 构造——从 batch + 用户 config 读
resume 时 `OrchestratorInput` 缺 `llmConfig`（batch 不存）。构造函数 `buildResumeInput(batch, dataDir, config)`：
- `userId`/`dataDir`：从 batch 或调用方
- `userRequest`：`batch.userRequest`（createInitialBatch 存了）
- `parentSessionId`：`batch.parentSessionId`
- `llmConfig`：**读用户 config.json**（`ConfigService.readConfig(userId)` 拿 llm 配置，转 LLMConfig）
- `plannerModelOverride`/`subAgentModelOverride`：undefined（生产走 createModel）
- `concurrency`：`batch.concurrency`（已落盘）
- `abortSignal`/`rawLog`：resume 场景暂不挂（后台 fire-and-forget，无关联请求）

新增 `packages/backend/src/agents/orchestrator/resume.ts`：`buildResumeInput` + `resumeAllBatches(dataDir)` 入口。

### 决策 3：遍历所有用户——参考 upgradeAllUsers 模式
`resumeAllBatches(dataDir)` 照 `upgradeAllUsers`（data-migrators.ts:741）模式：
```ts
const entries = await fse.readdir(dataDir, { withFileTypes: true });
for (const entry of entries) {
  if (!entry.isDirectory()) continue;
  const tasksDir = path.join(dataDir, entry.name, "tasks");
  if (!(await fse.pathExists(tasksDir))) continue;  // 无 tasks 跳过
  await resumeUserBatches(entry.name, dataDir);
}
```
判定用户目录用 `tasks/` 存在（resume 关心 tasks）。与 upgradeAllUsers 用 map.json 判定不冲突——两者各取所需。

### 决策 4：fire-and-forget，不阻塞 app.ready
`resumeAllBatches` 跑很久（分钟级）。app.ready 不能 await 它，否则 server 启动卡死、前端连不上、Electron 父进程健康检查失败级联重启。

**设计**：app.ready hook 触发 `void resumeAllBatches(dataDir)`（fire-and-forget），不 await。错误在 resumeAllBatches 内部 try/catch + logError，不冒泡。批次级 try/catch（单批次失败不影响其他）。

**防重复 resume**：scanForResume 的 withBatchWrite 临界区 + interrupted 标记保证幂等——即使 app 重启多次，已标 interrupted 的不会被再标 running，completed 的跳过。resume 入口把 interrupted→pending→running 也是在 withBatchWrite 临界区内，防并发。

### 决策 5：孤儿 child 清理——S10 不做，推 S12
S9 plan 标记"父重跑可能产生孤儿 child（不阻塞 allTopLevelDone，S10 再清理）"。但 S10 验收只要求"已完成 child 不重算"（spec-hash 缓存已保证），不要求清理孤儿。孤儿 child 留在树里不阻塞完成判定。**S10 不做清理，标 known limitation 推 S12（Debug 工具有强制重跑/清理场景）**。

### 决策 6：测试策略——mock 模拟中断态，不真 kill 进程
mock 单测不能真 kill。改用"造 interrupted batch + 调 resume"验证：
- **T1 scanForResume 仍绿**：S5 已有测试，确认 S10 改动不破坏
- **T2 resume 重跑 interrupted→completed**：造 batch 含 interrupted 节点（mock 中断态），调 runOrchestrator({resumeFrom:{batchId}})，断言 interrupted→running→completed
- **T3 app.ready hook 接入**：mock scanForResume 返回，断言 resumeAllBatches 被调 + fire-and-forget（app.ready 不阻塞）
- **T4 spec-hash 缓存复用（child 不重算）**：造 batch 含已完成 child + 父 interrupted，resume 重跑父，父再调 dispatch_child 同 spec，断言 child LLM 不被调（mock child model doStream 计数=0），父命中缓存报告
- **T5 resume 幂等**：对同一 interrupted batch 调两次 resume，第二次 tasksToResume 为空（已 running 或 completed）

**child 不重算验证**：mock child model 用 createMockModel + 包裹计数 doStream 调用次数。或更简单——child model 设成"若被调就抛错"，测试若命中缓存则不抛（缓存命中不调 child）。

## 拆分（3 小步）

### S10a：runOrchestrator resume 模式 + resume 入口

**目标**：runOrchestrator 能从已存在 batch resume（跳过 planning），独立单测可验证。

**改动**：
- `packages/backend/src/agents/orchestrator/types.ts`：`OrchestratorInput` 加 `readonly resumeFrom?: { readonly batchId: string }`
- `packages/backend/src/agents/orchestrator/orchestrator.ts`：runOrchestrator 入口分支
  - 有 `resumeFrom`：跳过 createInitialBatch + Phase 1 planning；把 tasksToResume（scanForResume 已标 interrupted）的节点 attempt+1 + 标 pending；直接进 Phase 2 dispatchPendingTasks
  - 无 `resumeFrom`：原流程不变
  - batchId 取 `resumeFrom.batchId ?? 新生成`
- **新增 `packages/backend/src/agents/orchestrator/resume.ts`**：
  - `buildResumeInput(batch, dataDir, llmConfig): OrchestratorInput`——从 batch + config 构造
  - `resumeUserBatches(userId, dataDir): Promise<void>`——调 scanForResume + 逐批 runOrchestrator({resumeFrom})
  - `resumeAllBatches(dataDir): Promise<void>`——遍历用户目录调 resumeUserBatches，单批 try/catch
- `packages/backend/src/agents/orchestrator/orchestrator.test.ts` 或新增 `resume.test.ts`：T2/T5 单测

### S10b：app.ready hook 接入

**目标**：进程重启自动 resume。

**改动**：
- `packages/backend/src/server-main.ts`：app.ready hook 加 `void resumeAllBatches(config.dataDir)`（在 upgradeAllUsers 之后，fire-and-forget）
- `packages/backend/src/index.ts`：同上（双模式不可互伤，两端都改）
- 新增 `packages/backend/src/agents/orchestrator/resume-hook.test.ts`：T3 单测（mock resumeAllBatches 断言被调 + 不阻塞）

### S10c：spec-hash 缓存复用端到端单测

**目标**：验证 resume 时已完成 child 不重算（S9 spec-hash 缓存在 resume 场景生效）。

**改动**：
- 新增 `packages/backend/src/agents/orchestrator/resume-cache-e2e.test.ts`：T4 端到端
  - 造 batch：父 page-gen interrupted + child animation-gen completed（有 result）
  - resume 父：runOrchestrator({resumeFrom:{batchId}})
  - 父 mock：调 dispatch_child 同 childSpec
  - 断言：child model doStream 不被调（缓存命中），父拿到缓存 report

## 改动清单

| 文件 | 改动 | 步 |
|---|---|---|
| `packages/backend/src/agents/orchestrator/types.ts` | OrchestratorInput 加 resumeFrom? | S10a |
| `packages/backend/src/agents/orchestrator/orchestrator.ts` | runOrchestrator resume 分支 | S10a |
| `packages/backend/src/agents/orchestrator/resume.ts`（新） | buildResumeInput + resumeUserBatches + resumeAllBatches | S10a |
| `packages/backend/src/agents/orchestrator/resume.test.ts`（新） | T2/T5 单测 | S10a |
| `packages/backend/src/server-main.ts` | app.ready 加 void resumeAllBatches | S10b |
| `packages/backend/src/index.ts` | app.ready 加 void resumeAllBatches | S10b |
| `packages/backend/src/agents/orchestrator/resume-hook.test.ts`（新） | T3 单测 | S10b |
| `packages/backend/src/agents/orchestrator/resume-cache-e2e.test.ts`（新） | T4 端到端 | S10c |

**不改**：task-batch-service.ts（scanForResume 已就绪）、dispatch-child-tool.ts（spec-hash 缓存已就绪）、runner.ts、write-lock.ts。

## 已知限制（推后续）

1. **孤儿 child 清理**推 S12（Debug 工具）——不阻塞 allTopLevelDone，S10 不做
2. **resume 状态报告 SSE**推 S11——S10 只 log，前端无法感知"正在恢复"
3. **suspended 状态**未实现（S9 决定）——resume 把 running→interrupted→pending，suspended 同路径
4. **resume 无 abortSignal/rawLog**——fire-and-forget 后台跑，无关联请求上下文
5. **llmConfig 从 config.json 读**——若用户改了 LLM 配置，resume 用新配置（planner/子 agent 行为可能变）；接受

## 验证

```bash
cd packages/backend
# S10a
node --import tsx --test src/agents/orchestrator/resume.test.ts
# S10b
node --import tsx --test src/agents/orchestrator/resume-hook.test.ts
# S10c
node --import tsx --test src/agents/orchestrator/resume-cache-e2e.test.ts
# 全量编译
npm run build -w @knowledge-world/shared && npm run build -w @knowledge-world/backend
# smoke
node scripts/test.mjs smoke
```

### 完成定义
- S10a/b/c 单测全绿 + tsc 通过 + smoke 全绿
- 每步 commit（`[测试:smoke:passed]`）→ rebase origin/dev → push
- 不做 real 用例（mock 已覆盖核心：interrupted 重跑 + 缓存复用 + hook 接入），real kill 进程测试推手动验证

### 执行顺序
S10a → commit → S10b → commit → S10c → commit。每步独立可验证。
