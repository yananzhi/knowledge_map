# P1 实验报告：Async Job 剥离（通过，带 2 个必修项）

> 日期：2026-09-08 ｜ 对应总体方案v1 §5-P1 ｜ 方法：做实验（真实 `runOrchestrator` + 全 mock 模型，零 token）
> 原型文件 `p1-background-job` / `p1b` / `p1c` / `p1d`（一次性，已删除，本报告为唯一留存）

## 结论

**Job 化成立，但挖出 1 个真正的竞态 + 1 个设计缺口，Phase 3 必须修：**

1. ✅ fire-and-forget：`runOrchestrator` 不 await 直接返回，调用方 2~3ms 即恢复，此时 Job 仍被门控阻塞未完成——SSE/主循环不再被长程执行卡住，`agent-flow.ts` 早返分支可以删。
2. ✅ 运行中可查：门控期间 `TaskBatchService.readBatch` 读到 `status=running`，`tasks` 含已写 spec——`query_batch` 工具直接读盘即真相源，无需内存句柄。
3. ✅ 重启可读：丢弃一切内存、新 `TaskBatchService` 实例读盘，`status=completed` 一致——Agent 死了 Job 状态不死，`resumeFrom` 续跑语义已有（S10）。
4. ⚠️ abort/cancel 与 finalize 存在落盘竞态（5 次复测 3 次复现）：内存结果恒为 `failed`，落盘 3/5 为 `completed`。
5. ⚠️ `batchId` 调用方事先拿不到：`createInitialBatch` 在 `runOrchestrator` 内部，实验里只能靠 `listBatches` 事后发现——`start_batch` 要立返 JobID，必须把建批次上提到同步前置步骤。

## 竞态根因（已定位，非猜测）

- abort 信号到达时，若 review turn 的 mock/LLM 流已执行完 `finalize_batch` 的 tool execute（落盘 `completed`），随后的 step 才观察到 aborted 而抛错，catch 又写一次 `failed`——**last-writer-wins，内存与落盘必然分歧**。
- 30ms 轮询抓到 flake 运行的落盘直接出现 `completed|root:running`（catch 的 root-failed 标记没留下），证实 finalize 写后发先至。
- 真实 LLM 下窗口更小但非零；Phase 3 的 `cancel_batch` 恰好高频命中这个窗口（用户在 finalize 瞬间点取消）。

## Phase 3 必修清单（由本实验直接导出）

1. `finalize_batch` execute 内加终态守卫：abort 已 signaled 或 batch 已 `failed` → 拒绝完成（compare-and-swap，不写 `completed`）。
2. 状态机加非法转移禁令：`failed → completed` 禁止（`failed` 只能经显式 rerun/resume 离开）。
3. `cancel_batch` 语义：幂等，返回落盘当前真相；终态后取消返回 already-terminal，不报错。
4. 建批次上提：`start_batch` 同步落盘 planning 行并返 `batchId`，再起后台跑 `runOrchestrator(resumeFrom?)` 或重构入口。
5. 附带小项：成功批次的 `root` 任务至今停在 `running`（实测 `root:running, task-1:completed`）——进度统计要么终态化 root，要么统计时排除 root。

## 实测数据摘要

- fire 返回耗时 2~3ms；门控期落盘 `running`；放行后 `completed`；新实例重读一致。
- abort 内存恒 `failed`；落盘 5 次中 2 次 `failed`、3 次 `completed`；早 abort（100ms）同样 flake。
