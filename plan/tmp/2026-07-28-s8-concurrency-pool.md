# S8：并发池（计划已写入 plan/tmp/2026-07-27-s8-concurrency-pool.md，直接执行）

> 所属：[plan/tmp/2026-07-25-long-task-orchestration-step-breakdown.md](../../../work_dir/knowledge_map/plan/tmp/2026-07-25-long-task-orchestration-step-breakdown.md) 第 S8 步
> 总设计：[plan/长程任务编排-设计文档.md](../../../work_dir/knowledge_map/plan/长程任务编排-设计文档.md)
> 验收（breakdown L81）：real 用例并发跑 5 页，断言并发数生效 + 无竞态（map 写靠 WriteLock 兜底）
> 关键决策（breakdown L96）：并发复用 Semaphore，不另起并发原语，子 agent 共享 LLM 总闸防 429

## Context（为什么做这一步）

S6/S7 的 Orchestrator 是**串行派发**（`dispatchPendingTasks` while 循环每次取 1 个 pending → await dispatchSubAgent → 写回），`TaskBatch.concurrency` 字段 schema 有（默认 2）但 `createInitialBatch` 硬编码 1、运行时无人读取。长程任务（如"生成 5 个数学页面"）串行跑太慢，S8 引入可配置并发池 N。

**核心难点不是"并发跑"，而是"并发写 TaskBatch.json 不丢更新"**：
- `TaskBatchService.writeBatch` 是**全量覆写 + 非原子**（service 文件头注释自承"非原子 rename"），无锁无 CAS。
- `dispatchPendingTasks` 段 A（find pending→mark running→writeBatch）和段 C（readBatch→改 task→writeBatch）都是裸 read-modify-write。并发后：(a) 后写覆盖先写丢更新；(b) 段 A 的 find(pending) 在 writeBatch 之前，多个 worker 可命中**同一个** pending → 同 task 重复派发。
- `dispatchSubAgent` 本身无共享可变状态（只读 toolCtx/pendingTask，返回新对象）——竞态全在调用方对 batch 的 RMW。

**map.json/node.json 不用管**：子 agent 内部调 MapService 时已有 per-user WriteLock（`concurrency/write-lock.ts`）兜底，S8 不碰。

**LLM 总闸**：`llm-concurrency.ts` 的全局 Semaphore 默认 max=1（`guard.config.ini max_parallel_llm_calls=1`），子 agent 走 `createModel` 的 fetch 包装链受此闸限制。并发池 N 但 LLM 闸=1 时，LLM 调用仍串行——这是**防 429 的正确行为**（breakdown L96 明确"子 agent 共享总闸防 429"）。并发池的收益是"子 agent 的非 LLM 部分（工具执行/IO/Playwright）并发" + "LLM 调用排队时其它子 agent 能推进工具"。real 用例要观察真 LLM 并发需临时调大闸门。

## 现状（探索确认的事实）

| 设施 | 文件 | 关键事实 |
|---|---|---|
| LLM Semaphore | `services/llm/llm-concurrency.ts` | 自写 FIFO Semaphore，`runExclusive`/`activeCount`/`maxConcurrency`，进程级单例，默认 max=1。`modelOverride`（mock + Orchestrator subAgentModelOverride）**绕过**此闸 |
| MapService WriteLock | `services/concurrency/write-lock.ts` | per-user FIFO + ALS 可重入，`withWriteLock(userId, fn)`。MapService 所有写都包它 |
| TaskBatch.concurrency | `shared/schemas/task-batch.ts:117` | schema 默认 2，`createInitialBatch` 覆盖成 1，运行时**无人读取**（死数据） |
| TaskBatchService | `services/task-batch-service.ts` | **无任何锁**，writeBatch 全量覆写非原子，updateTaskStatus 裸 RMW |
| dispatchPendingTasks | `orchestrator/orchestrator.ts:184-235` | 串行 while 循环；段 A(194-200) mark running、段 C(221-228) 写 result，都是裸 RMW |
| dispatchSubAgent | `orchestrator/orchestrator.ts:35-126` | 纯函数式派发（不碰 batch），并发调用安全 |
| mock-llm | `agents/mock-llm.ts` | `onCallOptions` 只见开始不见结束；mock 不经 semaphore（`activeCount` 对 mock 恒 0）。验证并发需在 doStream 入口插可 await 钩子 |
| orchestrator.test.ts | `orchestrator/orchestrator.test.ts` | 测试 3（L141-166）断言串行顺序，改并发后语义失效需重写 |

## 拆分（4 小步，每步独立单测可过）

### S8a：TaskBatchService 加 per-batch 写锁

**目标**：解决 TaskBatch.json 裸 RMW 竞态，为 S8b 并发派发铺路。纯单测可验证。

**方案**：给 `TaskBatchService` 加一个 per-batchId 的写锁（复用 `WriteLock` 的 per-key FIFO 思路，但粒度是 batchId 不是 userId——同一 batch 的所有写串行，不同 batch 并行）。封装 `withBatchWrite<T>(userId, batchId, fn)`：read+modify+write 整个收进临界区。

**改动**：
- `services/task-batch-service.ts`：
  - 新增私有 `writeLock = new WriteLock()`（import 自 `concurrency/write-lock.js`）
  - 新增 `withBatchWrite<T>(userId, batchId, fn)`：`this.writeLock.withWriteLock(batchId, fn)`（用 batchId 作锁 key，不同 batch 不互斥）
  - `updateTaskStatus` 改调 `withBatchWrite`（read→modify→write 整体进临界区）
  - `writeBatch` 保持无锁（调用方负责：临界区内 read→modify→writeBatch 才安全；单独 writeBatch 仍是全量覆写，由调用方保证传入的 batch 是基于最新 read 改的）
  - `scanForResume` 的 writeBatch 包进 `withBatchWrite`（resume 时也防并发）
- 关键：`dispatchPendingTasks`（S8b 改）必须把"readBatch + 改 task + writeBatch"整体收进 `withBatchWrite`，不能只靠 service 内部锁——因为段 A 的 find(pending) 跨在 read 和 write 之间。

**单测**（`task-batch-service.test.ts` 新增）：
- T1：N 个并发 `updateTaskStatus` 改不同 task → 全部生效不丢（final batch 含 N 个改动）
- T2：N 个并发 `updateTaskWrite` 改**同一** task 不同字段 → 串行化无丢失（maxInFlight===1 或最终状态一致）
- T3：`withBatchWrite` 内 read→modify→write 原子可见（仿 `map-service.test.ts:490-528` 的 `Promise.all` + maxInFlight 断言范式）

### S8b：Orchestrator 并发池（Semaphore + 写临界区）

**目标**：`dispatchPendingTasks` 改并发，子 agent 并发跑但 TaskBatch 写串行化。

**方案**：
- `OrchestratorInput` 加 `concurrency?: number`（默认走 `TaskBatch.concurrency` 或 fallback 2）
- `createInitialBatch` 的 `concurrency` 从 input 取（不再硬编码 1）
- `dispatchPendingTasks` 重写为"串行取 + 并发派 + 串行写"：
  ```
  semaphore = new Semaphore(batch.concurrency)
  inflight: Promise<void>[] = []
  loop:
    // 临界区 1：取 pending + mark running（串行，防重复 pick）
    const taken = await withBatchWrite(userId, batchId, async () => {
      const b = await readBatch()
      const pending = find pending in b
      if (!pending) return null
      b.tasks[pending.id] = { ...pending, status:"running", startedAt:now }
      b.status = "running"
      await writeBatch(b)
      return pending
    })
    if (!taken) break
    // 并发派发：不 await，存入 inflight
    const p = (async () => {
      let result
      try { result = await semaphore.runExclusive(() => dispatchSubAgent(taken, ctx)) }
      catch (err) { result = { status:"failed", report:..., ... } }
      // 临界区 2：写回 result（串行，防丢更新）
      await withBatchWrite(userId, batchId, async () => {
        const b = await readBatch()
        b.tasks[taken.id] = { ...b.tasks[taken.id], status: result.status==="failed"?"failed":"completed", result, completedAt:now }
        await writeBatch(b)
      })
    })()
    inflight.push(p)
  await Promise.all(inflight)
  ```
  - **关键**：循环串行取 pending（临界区内 find+mark running 防重复 pick），dispatch 不 await 立即取下一个（inflight 数组），写回各自进 withBatchWrite 串行。`Promise.all(inflight)` 等全部完成。
- 复用 `Semaphore`（从 `llm-concurrency.ts` import `Semaphore` 类——它已导出，Orchestrator 内 `new Semaphore(N)` 作为派发池，与全局 LLM 闸是两个独立实例）。

**改动**：
- `orchestrator/types.ts`：`OrchestratorInput` 加 `concurrency?: number`
- `orchestrator/orchestrator.ts`：
  - `createInitialBatch`：concurrency 从 input 取
  - `dispatchPendingTasks`：重写为"串行取 + 并发派 + 串行写"（如上）
  - import `Semaphore` from `../../services/llm/llm-concurrency.js`
- `orchestrator.test.ts`：测试 3（串行顺序断言）改写——concurrency=1 时仍串行（保留语义），新增 concurrency=N 测试在 S8c

**单测**：
- T4：concurrency=1 时行为等价串行（2 子任务都完成）——保留旧测试 3 的语义但用 concurrency=1 显式断言
- T5：concurrency=2 + 2 子任务 → 都 completed（不验证并发峰值，那是 S8c）

### S8c：mock 并发验证（onBeforeStream 钩子 + 峰值/无重复/无丢失断言）

**目标**：用 mock 精确验证并发池逻辑正确（并发数生效 + 无重复派发 + 无丢更新）。

**方案**：给 `mock-llm.ts` 加 `onBeforeStream?: () => Promise<void>` 钩子——在 doStream 入口 `await onBeforeStream()`（在 onCallOptions 之后、getCurrentResponse 之前）。测试侧用一个 gate promise：doStream 进来时 `inFlight++` + `await gate`（阻塞），测试控制放行后 `inFlight--`。这样能精确制造"N 个 doStream 同时卡在 gate"的并发态。

**改动**：
- `agents/mock-llm.ts`：`MockLLMResponse` 加 `onBeforeStream?: () => Promise<void>`；doStream 入口 `if (response.onBeforeStream) await response.onBeforeStream()`（response 级别，所有调用都过 gate，在 onCallOptions 之后）

**单测**（新文件 `orchestrator-concurrency.test.ts`）：
- T6：**并发峰值**：concurrency=3 + 5 子任务，mock onBeforeStream 记录 `inFlight++`/`await gate`/`inFlight--`，断言 `maxInFlight === 3`（不超过池大小）
- T7：**无重复派发**：concurrency=3 + 5 子任务，每个子任务 mock 返回唯一报告，断言 5 个 task 各被派发**恰好 1 次**（batch.tasks 里 5 个 task 都 completed，无残留 running/duplicate）
- T8：**无丢更新**：concurrency=3 + 5 子任务各返回不同 report，断言 final batch.tasks 含全部 5 个 result.report（写回没互相覆盖）
- T9：**写临界区串行**：concurrency=3，withBatchWrite 内插桩断言 maxWriteInFlight===1（写串行）

### S8d（optional）：real 用例——并发跑 5 页

**目标**：breakdown 验收要求。但依赖 real LLM + 调全局闸，复杂度高易 flaky。**标 optional**，先做 S8a-c，real 推到后续（像 S7 的 real 回归一样）。

若做：
- 新建 `test-real/` 用例：调 `runOrchestrator`（配 real LLM），planner 规划 5 个 page-gen 子任务
- 测试前 `resetLlmLimiterForTesting()` + 临时把 `max_parallel_llm_calls` 调到 5（改 ini 或 monkey-patch guardConfig）
- 断言：5 页都生成（`assertHasHtmlInTree`）+ 无竞态（5 个节点都在 map.json 里）

## 改动清单

| 文件 | 改动 | 步 |
|---|---|---|
| `packages/backend/src/services/task-batch-service.ts` | 加 `withBatchWrite` + `updateTaskStatus`/`scanForResume` 进临界区 | S8a |
| `packages/backend/src/services/task-batch-service.test.ts` | T1-T3 并发写不丢更新 | S8a |
| `packages/backend/src/agents/orchestrator/types.ts` | `OrchestratorInput.concurrency?` | S8b |
| `packages/backend/src/agents/orchestrator/orchestrator.ts` | `createInitialBatch` 取 input.concurrency + `dispatchPendingTasks` 重写并发池 | S8b |
| `packages/backend/src/agents/orchestrator/orchestrator.test.ts` | 测试 3 改 concurrency=1 + T4/T5 | S8b |
| `packages/backend/src/agents/mock-llm.ts` | `onBeforeStream` 钩子 | S8c |
| `packages/backend/src/agents/orchestrator/orchestrator-concurrency.test.ts`（新） | T6-T9 并发验证 | S8c |
| `packages/backend/src/test-real/*`（optional） | real 并发 5 页 | S8d |

**不改**：`llm-concurrency.ts`（复用 Semaphore 类，不改全局闸逻辑）、`write-lock.ts`（复用 WriteLock 类）、`shared/schemas/task-batch.ts`（concurrency 字段已就位）、MapService（map 写锁已兜底）。

## 关键决策

1. **写竞态在 Orchestrator 层解，不只靠 service 锁**：`withBatchWrite` 提供 read-modify-write 临界区，但 `dispatchPendingTasks` 必须把"find pending + mark running + writeBatch"整体收进临界区——否则 find(pending) 跨在 read/write 之间仍会重复 pick。service 的 `updateTaskStatus` 进锁只是兜底，主防御在 Orchestrator 调用模式。
2. **取 pending 串行 + dispatch 并发 + 写回串行**：循环串行取 pending（每次 1 个，临界区内 mark running 防重复），dispatch 不 await 立即取下一个（inflight 数组），写回各自进 withBatchWrite 串行。`Promise.all(inflight)` 等全部完成。
3. **派发池用独立 Semaphore 实例**（`new Semaphore(batch.concurrency)`），与全局 LLM 闸（`getLlmLimiter()`）是两个实例。派发池限"同时跑的子 agent 数"，LLM 闸限"同时进行的 LLM HTTP 请求数"——后者防 429，前者控制并发度。两者叠加：N 个子 agent 并发推进工具/IO，但 LLM 调用共享总闸排队。
4. **mock 验证用 onBeforeStream gate**：mock 不经 LLM 闸（`activeCount` 恒 0），需在 doStream 入口插可 await 钩子精确制造并发态。这是验证"派发池 N 生效"的唯一可靠方式。
5. **real 用例标 optional**：依赖 real LLM + 调全局闸 + 易 flaky，mock 单测已覆盖核心逻辑（峰值/无重复/无丢失）。real 推后续，不阻塞 S8 完成。
6. **测试 3 串行顺序断言改 concurrency=1**：并发下顺序不保证，但 concurrency=1 时仍是串行——保留语义、显式断言 concurrency=1。

## 验证

```bash
cd packages/backend
# S8a
node --import tsx --test src/services/task-batch-service.test.ts
# S8b
node --import tsx --test src/agents/orchestrator/orchestrator.test.ts
# S8c
node --import tsx --test src/agents/orchestrator/orchestrator-concurrency.test.ts
# 全量
npm run build -w @knowledge-world/backend 2>&1 | tail -5
node scripts/test.mjs smoke
```

### 完成定义
- S8a/b/c 单测全绿 + tsc 通过 + smoke 全绿
- 每步 commit（`[测试:smoke:passed]`）→ rebase origin/dev → push
- S8d real 标 optional，不阻塞

### 执行顺序
S8a → commit → S8b → commit → S8c → commit →（S8d optional）。每步独立可验证，不保证端到端完整可用直到 S8c 完成。
