# 修复任务提示词：`task-batch-concurrency` 的 Windows EPERM rename flake

> 用途：把本文整段粘给一个**全新 session**（它没有上文），单独修掉这个既有 flaky 测试。
> 来源：M2（定序锁）交付期间观测 + 项目内 2026-09-11 同款定案。

---

## 任务

仓库：`D:\work_dir\knowledge_map`（`dev` 分支）。修掉既有 flaky 测试
`packages/backend/src/services/task-batch-concurrency.test.ts`，**修生产重试窗口，不放宽测试断言**。

M2（定序锁）交付时全量后端跑测 3 次：前两次各有 1 个红，恒为同一测试；第三次全绿。
经判定为**既有环境性 flaky**（与该轮改动零耦合），当时未修，现在由你单独修。

## 现象（精确）

- 失败测试：`packages/backend/src/services/task-batch-concurrency.test.ts`
  → `多实例交错写：文件永远可 parse + attempt 计数不丢`
- 红在 `task-batch-concurrency.test.ts:111` 的 `assert.equal(writerError, null, ...)`，`writerError` 原文：

  ```
  EPERM: operation not permitted, rename
    '<dataDir>/u1/tasks/batch-conc.json.tmp' -> '<dataDir>/u1/tasks/batch-conc.json'
  ```

- 栈：

  | 帧 | 位置 |
  |---|---|
  | `fs.promises.rename` | `node:internal/fs/promises` |
  | `renameAtomic` | `packages/backend/src/services/task-batch-service.ts:76` |
  | `TaskBatchService.writeBatch` | 同文件 `:165` |
  | 测试写者临界区 | `task-batch-concurrency.test.ts:97` |
  | `WriteLock.runHolding` | `services/concurrency/write-lock.ts:253` |
  | 测试 `service.withBatchWrite` → `Promise.all` 四写者 | `task-batch-concurrency.test.ts:92` / `:104` |

## 什么情况下容易 flaky（重点）

1. **只在"全量并发跑"时出现**：`node scripts/test.mjs backend`（等价 `npm test`）**不带 `--test-concurrency`**，
   node `--test` 按 CPU 并行度并发跑几百个测试文件进程 → 机器 I/O + CPU 饥饿。单独跑该文件恒绿。
2. **项目历史同款**：`plan/tmp/2026-09-09-validation-loop-log.md` §「终轮 smoke 并行负载 flake」（2026-09-11）
   记录标准 smoke（`backend:manifest`，`--test-concurrency 2`）**连挂 3 次**，同一 `EPERM rename`；
   当时定案"Windows 并行负载下 EPERM/时序 flake 是机器状态函数"，纪律是"单轮红先重跑（FLAKE），
   不要为 flake 修守卫测试"——**本次的任务正是在保住守卫测试的前提下，把生产侧的重试窗口修到够宽**。
3. **单文件跑恒绿**：M2 期间该文件单跑 5/5 绿（其中 2 次还是在把 `loader.ts` 回退到 HEAD 的状态下）。
4. **测试自身把竞争窗口开到最大**：4 个 writer × 50 ops = 200 次全量覆写同一 batch（`TASK_COUNT=20`），
   同时一个 prober **每 5ms 裸读**目标文件（`fse.readFile` + `JSON.parse`）—— 这就是"并发读者"。
5. **机理**：Windows 上 `rename` → `MoveFileExW(MOVEFILE_REPLACE_EXISTING)`，若**目标文件此刻被读者持有句柄**
   （测试里的 prober；生产对应 debug 面板轮询、杀软扫描、编辑器、导出）会返回
   `ERROR_ACCESS_DENIED`(EPERM) / `ERROR_SHARING_VIOLATION`(EBUSY)。
   当前 `renameAtomic` 只重试 **5 次 × 固定 10ms ≈ 50ms 窗口**；高负载下读者的句柄存活时间与调度延迟都会拉长，
   50ms 预算被吃光 → 抛错 → 红。**这是"重试窗口对负载不鲁棒"，不是锁失效**（写者都持同一把 per-batchId 写锁）。

## 先做根因区分（不许跳步）

本测试有两个可能的 flake 面，**必须先用证据确定红的是哪一个再动手**：

- **面 A（本次实际观测）**：writer 侧 `rename` EPERM（即上文的 `writerError`）。
- **面 B（尚未观测到，但同样可能）**：prober 侧 `fse.readFile` 自身在高负载下抛 EPERM/ENOENT
  → 被计入 `tornReads` → `test:113` 的 `tornReads === 0` 假阳性。

做法：临时在测试里分别打点 writerError 与 prober 异常（保留 `code` / `syscall` / 耗时），
在放大负载下复现，确认红面后再改（面 A 修生产重试；面 B 需另行论证，不得直接把 prober 断言放宽）。

## 现场事实（已核对，别猜）

- `renameAtomic`（`task-batch-service.ts:72-86`）：只重试 `EPERM` / `EBUSY` / `EACCES`，
  **5 次 × 固定 10ms**，用**裸 `rename`**。
- **房内既有同模式（更宽）**：`profile-service.ts:146 atomicWrite` 与 `learning-plan-service.ts:145 atomicWrite`
  都是 `maxAttempts = 5` + **线性退避 `20ms × attempt`（≈200ms 窗口）**。
  task-batch 的重试窗口只有它们的 1/4 —— 这是最可疑的具体差异。
- **硬约束**（`task-batch-service.ts:148-155` 注释，`docs/架构/TaskBatch并发与状态机设计.md` §8）：
  **禁用 `fse.move`** —— 它 `overwrite` 时先 remove 再 rename，存在文件消失窗口（并发读 ENOENT / 崩溃丢数据）；
  必须保留裸 `rename` 单系统调用。抽公共 util 时也不得改成 `fse.move`。
- **无效方向提醒**：把 tmp 名改成"每写唯一"（`${final}.${pid}.${seq}.tmp`）**不解决本失败** ——
  失败在"覆盖被读者占用的**目标**"，不在 tmp 冲突。别往这个方向改。

## 修复要求

1. **修生产重试窗口，不放宽测试**。测试三个断言（`writerError === null`、`tornReads === 0`、
   attempt 总数不丢）**一字不许动**；不许改 prober 的 5ms 轮询间隔、不许 skip / 外层重试包壳、
   不许调并发参数来"治好"。
2. **先度量再定参数**：临时加计数（第几次重试成功、EPERM 最长持续多久），在放大负载下采集分布，
   据此选退避曲线与总时间预算。建议：线性/指数退避 + 抖动，总预算 1–2s；仍失败要**大声抛**
   （不许无限等；注意 `BATCH_WRITE_LOCK_TIMEOUT_MS = 10_000` 是写锁上限，另一层，别混）。
3. **收敛重复实现**（建议非必须）：`renameAtomic` + 两个 `atomicWrite` 是同一模式的 3 份拷贝，
   可抽 `atomicRename(tmp, final, { maxWaitMs })`（放 `services/concurrency/` 或 services 下的 util）三处复用；
   抽了就必须跑全量编译 + 全量 mock 回归。
4. **TDD：先稳定复现再改**。复现配方（任选/组合）：
   - 放大：并发跑 8–10 份该文件（每份 PID 不同 → 各自 data-test 目录，压力在 FS/CPU）：
     `for i in $(seq 1 10); do node --import tsx --test src/services/task-batch-concurrency.test.ts & done; wait`
   - 全量：`node scripts/test.mjs backend`（不带并发参数）连跑。
   - 诊断用（**只本地、不提交**）：临时把 `renameAtomic` 尝试次数降到 1，证明测试确实在测这条路径。
5. 若判定"无法在合理时间内稳定复现"，也必须交付：一个可重复的**高负载复现脚本** + 采集到的重试分布
   + 据此加宽的预算并说明理由 —— 不接受"改了没证据"。

## 验收（硬性）

- `node --import tsx --test src/services/task-batch-concurrency.test.ts` **连跑 ≥10 次全绿**。
- 8–10 份并发放大下 **≥3 轮全绿**。
- `node scripts/test.mjs backend`（全量 mock）**连跑 ≥2–3 次全绿**（同时确认没冒出新 flake）。
- `node scripts/test.mjs smoke` 全绿；若抽了共享 util，还要跑全量编译（shared + backend + frontend）。
- 环境：**Node v20.19.1**（本机 nvm：`C:\Users\HONOR\AppData\Local\nvm\v20.19.1`；
  PATH 里默认的 `node` 是 v22，别用）。测试命令都在 `packages/backend/` 下执行。

## 提交（仓库强制流程）

`commit` → `git fetch && git rebase origin/dev`（先记 `before`/`after` 比较）→ **有变动**才
`node scripts/test.mjs smoke` 全绿 → `git commit --amend` 补 `[测试:smoke:passed]` → `git push origin dev`。
有代码改动时 smoke 不绿不许 push；工作树里有不属于本次提交的改动先 `git stash push` 隔离、push 前 `pop`。

## 参考

- M2 交付归档（含本 flake 现场与判定）：`plan/tmp/2026-09-15-m2-lock.md` §5.1
- 同款 flake 历史定案：`plan/tmp/2026-09-09-validation-loop-log.md` §「终轮 smoke 并行负载 flake」（2026-09-11）
- 约束文档：`docs/架构/TaskBatch并发与状态机设计.md` §8
- 代码：`packages/backend/src/services/task-batch-concurrency.test.ts`、`services/task-batch-service.ts`

## 交付报告

在 `plan/tmp/` 追加一节或新建 `plan/tmp/{YYYY-MM-DD}-task-batch-flake-fix.md`，写清：
① 红的是面 A 还是面 B（证据）；② 实测重试分布（第几次成功、EPERM 最长持续）；③ 最终预算与理由；
④ 验收命令与结果（含连跑次数）；⑤ 是否抽了公共 util、影响哪些调用点。
