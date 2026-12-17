# TaskBatch 并发与状态机设计（约束文档）

> 状态：设计约束（B-fix 实施依据）｜ 日期：2026-09-09 ｜ 事故：`batch-68480_ab7lkk.json` torn write（position 3216 拼接缝）
> 范围：`data/{userId}/tasks/{batchId}.json` 的并发写 + Batch/TaskNode 双状态机。
> 互补文档：`并发互斥状态机与异常分析.md` 管 per-user 聊天锁；本文管 per-batch 任务锁。正交，不得混用。

## 0. 不变量（5 条铁律，违反即 bug）

- **I1 同一 batchId 全进程只有一把锁**：不管多少个 `TaskBatchService` 实例，写同一文件排同一队。
  （现状违反：`task-batch-service.ts:47` 锁是实例字段，多实例各一把，见 §4；实施后满足。）
- **I2 临界区只做读-改-写，不做 run**：锁内禁子 agent 执行、禁 LLM 调用、禁跨实例 await 长任务。临界区是毫秒级。
- **I3 转移守卫只在锁内生效**：先重读、再判转移合法、再写。锁外检查一律视为无检查（B2 Phase-3 实证）。
- **I4 读者无锁**：读不拿锁；读者永远看到完整文件靠原子写保证，不靠锁。
- **I5 终态只出不进**：`completed/failed` 写死后，任何路径不得再翻回非终态；离开终态只经显式人工动作（rerun 指定 task）。

## 1. Batch 状态机

```
planning ──dispatch_pending──► running ──allTopLevelDone──► reviewing ──finalize_batch──► completed
   │                              │                              │
   │                              │ abort/异常/cancel            │ abort/异常/cancel
   │                              ▼                              ▼
   │                           failed ◄────────────────────── failed
   │                              ▲
   └──── 规划失败/空规划（抛错） ────┘
running/reviewing ──cancel_batch──► failed（任务全 failed，§4）
failed/completed ── + 任何事件 ──► 保持（I5；cancel 命中终态是幂等成功非拒绝，见下表；
  rerun 例外：只把指定 task 回 pending 并把 batch 翻回 running，见 §5 R1，不算“保持”）
planning ── + finalize_batch ──► 拒绝（防空规划误收尾）
running ── + finalize_batch ──► 允许（早收尾，planner 负责）
interrupted（batch 层）：只经 scanForResume 语义存在——batch 文件 status 字段**永不写 interrupted**（仅 task 层有）；
  resume 入口读到非终态即续跑。cancel 落 failed 不落 interrupted（否则重启自动复活）。
```

| 转移 | 条件（锁内重读后判定） | 代码位置 |
|---|---|---|
| planning→running | dispatch 取到 pending 并 mark（withBatchWrite 内） | orchestrator.ts dispatchPendingTasks |
| *→running（取任务时/重派时） | 同上（taken 无条件翻 batch.status=running；reviewing 内 retry 重派同样翻 running→再回 reviewing，见 orchestrator.ts:570-578，而 576-578 回 reviewing 那次写当前是裸写，见 §4 W13） | 同上 |
| reviewing→running→reviewing（retry 回路） | reviewing 内有 pending → dispatch（翻 running，R2）→ 重审条件成立再翻 reviewing | orchestrator.ts:565-595 |
| running→reviewing | CAS：重读 allTopLevelDone 且 status∈{running,reviewing} | orchestrator.ts Phase 3（B2） |
| reviewing→completed | finalize 守卫：未 abort 且 status∈{running,reviewing} + root 同步终态 | orchestration-tools.ts finalize_batch（B2） |
| reviewing/running→completed（auto-settle，有成功） | Phase 4 收敛：run 结束时顶层全终态 + 未 finalize → 有 completed 则 completed-with-failures（失败清单口径），root 同步 completed，trace 记 auto_settle（R3-V1-R4 终态悬空修复；只进终态，不违反 I5） | orchestrator.ts Phase 4 |
| reviewing/running→failed（auto-settle，全灭） | 同上收敛规则；顶层全 failed（completed==0）→ failed + running 中 root→failed | 同上 |
| *→failed（异常） | catch：batch failed + running 中 root→failed | orchestrator.ts catch |
| *→failed（cancel） | 非终态→failed + 非终态任务全 failed（一次临界区） | background-batch.ts:135-160 cancelBatchJob（B2） |
| completed/failed + cancel | 幂等成功（alreadyTerminal=true，零写入），不是拒绝 | background-batch.ts:137-139 |
| failed/completed→* | 拒绝（finalize/resume/startFrom 全拒；resume 拒绝见 B2-S5b） | 同上三处 |
| failed→pending（仅 task 级） | rerun：仅 completed/failed task 可回 pending，batch.status=running（见 §5 争议点 R1；若批次无运行中 Orchestrator 则 running 悬空、无人重派，见 batch-control-routes.ts:166-174 warning） | batch-control-routes.ts:139-158 rerun |

## 2. TaskNode 状态机

```
pending ──被pick──► running ──写回成功──► completed
   │                   │──写回失败/异常──► failed
   │                   │──cancel/scan──► failed/interrupted（见下）
   ▼
（planner 改写 spec：仅 planning 期，status 保持 pending）
completed/failed ──rerun──► pending（attempt+1，result 清空）
running/suspended ──scanForResume──► interrupted（仅标记，不重派；resume 入口 interrupted→pending）
pending/running/suspended/interrupted ──cancel──► failed（report 记取消）
```

- task 终态（completed/failed）同样只出不进，rerun 是唯一出口（且 attempt+1 留痕）。
- `suspended` 只在 task 层出现（pause 语义），batch 层无此值（`BatchStatusSchema` 无 suspended，有 `interrupted` 但永不写入——见下）；
  query 计数把它并入 pending（background-batch.ts:99 现状，实施时保留）。
- batch 层 `interrupted`：schema 允许（`task-batch.ts:104-106`），但全库无任何写入点
  （scanForResume 只改 task 层、resume 入口只写 running、startFrom 拒绝 interrupted）——“永不写 interrupted”是现状事实，不是 schema 约束。
- root 占位 task：随 batch 终态同步终态（completed→completed，failed→failed，B2），但永不重派/重跑（resume 跳过 parentId=null，resume.test 锁定）。

## 3. 锁设计

### 3.1 钥匙与存放

- 锁表：`Map<batchId, 互斥体>`，**全进程单例**（模块级 Map 或挂 dataDir 单例 service 上；禁止 `new TaskBatchService` 自带私锁——现状 `task-batch-service.ts:47` 实例字段是事故根因）。
- 粒度 batchId：不同 batch 完全并行；同 batch 写串行。key 不含 userId（batchId 全局唯一：`batch-${traceId片}`）。
  附带现状：`withBatchWrite(userId, batchId, fn)` 的 `userId` 形参当前被丢弃（`task-batch-service.ts:55-57` 直传 batchId 给 `withWriteLock`）——实施时保留签名、key 仍只用 batchId。
- 术语对齐姐妹文档：`holding/queue/holder` 语义同 `并发互斥状态机与异常分析.md` §1/§5；“锁随内存消失（无残留概念）”结论一致，本文不再另造词（互斥体 = WriteLock 的 per-key 状态 + 队列）。
- 不是读写锁，是**写者互斥 + 读者无锁**：读（query/debug/面板）永远不拿锁；原子写（§6）保证读者不撕裂。读写锁多一套复杂度，收益为零——读者无临界区可言（单次读文件是原子的前提是写原子）。

### 3.2 临界区纪律（I2 展开）

允许在锁内：readBatch → 纯内存改状态 → writeBatch；转移条件判定；计数。
禁止在锁内：`runSubAgent`、`streamText/generateText`、任何 LLM HTTP、跨 batch 的第二把锁（防 ABBA 死锁：如需多 batch，固定按 batchId 排序逐个拿，禁止嵌套持有）。
超时：临界区函数必须毫秒级完成；**锁等待设上限 10s**，超限抛 `LockAcquireTimeoutError`
 （沿用 `write-lock.ts:39-50` 现有错误类型，禁止另造 `BatchLockTimeoutError`），转用户可读错误见 §7，禁止无限等。
  实现方式：`withBatchWrite` 内部改调 `withWriteLockTimed(batchId, fn, { timeoutMs: 10000 })`
  ——现状 `withBatchWrite` 调的是无超时的 `withWriteLock`（`task-batch-service.ts:55-57` + `write-lock.ts:96-98`，`timeoutMs: undefined` = 永远等），不改即无上限。
  10s vs 聊天锁 60s：不同域（batch 临界区毫秒级、chat turn 分钟级），不是笔误。

### 3.3 生命周期

```
创建：进程启动懒创建（首次写某 batchId 时建表项；读不建）。
获取：FIFO 排队（`write-lock.ts:86` queue + `:194` push + `:267` shift；沿用 WriteLock 语义；
  同 async 上下文可重入，`write-lock.ts:88` ALS + `:121-123` 检查 + `:253` run 建槽——ALS 跨 await 同链传递，临界区内的 await 不丢槽，重入成立；
  注意 `:253` 是 `run(new Set([userId]))` 整体替换槽位：嵌套拿**不同** batchId 时内层临界区内暂时看不到外层槽（退出内层后恢复），同 batchId 嵌套才短路。
  当前并无“review→finalize 嵌套持锁”路径（Phase 3 锁已放才进 planner turn；finalize 锁在工具内独立拿），重入是预留防呆，不是现状依赖）。
释放：finally 必放（`write-lock.ts:236-283` runHolding：抛错记 `fnThrew` 照放 + promote next；抛错/ abort 照放）。
重启：内存锁消失（无害，无残留概念——与姐妹文档“锁随内存消失”同一结论）；未完成批次靠 scanForResume + 文件状态恢复（running→interrupted→pending），
     终态批次（completed/failed）跳过（B2）。所以锁丢失 ≠ 状态丢失——状态在文件里，不在锁里。
销毁：表项常驻进程生命期（batchId 基数小，无需 LRU；backend 重启即清）。
```

### 3.4 悲观还是乐观

- **主协议是悲观锁**（写前拿锁）：Node 单线程，交错只发生在 await 让出点；`read→await→write` 之间的窗口就是 torn write / lost update 的位置
  （本次事故缝 position 3216 即此），悲观锁把该窗口串行化，成本只是一次 Map 查。
- **乐观成分只保留一处**：锁内 CAS 重读校验（状态已被并发推进则拒绝/转终态，如 finalize 读到 failed 即拒）。这不是“乐观锁”（无版本号、无重试），是悲观锁内的二次确认。
- **不引入版本号字段**：TaskBatch schema 加 `rev` 意味着 migrator + 全量升级测试（见数据格式兼容升级方案），收益抵不过成本。单进程下悲观锁已充分；多进程部署不在路线图（desktop/server 均为单 backend 进程），若未来出现，先做单写者路由，不做分布式锁。
- **重试机制**：锁内**禁止自旋重试**（拿不到/冲突即抛，10s 等待上限是唯一的等）；重试是调用方语义。
  点名区分：`orchestrator.ts:253-254` 的 `STALL_LIMIT=50` 是**派发循环**的防卡死计数（无 ready pending 但有 inflight 时的空转上限），不在任何锁内，与本条不冲突：
  - 瞬时 IO 失败（写盘 EIO/ENOENT）：调用方最多重试 1 次，仍败转用户可读错误；
  - 转移冲突（如 finalize 撞 cancel）：不重试——冲突本身就是答案（告诉 LLM/用户“批次已终态”，由上层决策 rerun 或重开）；
  - 用户可触发的重做统一走 rerun 通道（单 task 回 pending），禁止“失败自动重跑整个 batch”。

## 4. 写者收敛清单（多实例私锁 → 统一入口）

| # | 写者 | 现状 | 实施要求 |
|---|---|---|---|
| W1 | planner 写 spec（write_subtask_spec，plan 拆解 + review 重规划） | 裸写，无锁 | 收进锁 + 终态拒绝（completed/failed 不写；reviewing 允许重规划） |
| W2 | 派发取/写回（dispatchPendingTasks） | 已有 withBatchWrite（实例锁） | 换全局锁；taken 翻 running 保持 |
| W3 | Phase 3 进 reviewing | B2 CAS（实例锁） | 换全局锁，条件不变 |
| W4 | finalize | B2 withBatchWrite（实例锁）+ 守卫 | 换全局锁，守卫不变 |
| W5 | catch 标 failed | 裸读写 | 收进锁 |
| W6 | cancel | withBatchWrite（实例锁） | 换全局锁，语义不变 |
| W7 | rerun（batch-control） | withBatchWrite（实例锁） | 换全局锁；§5 R1 争议先按现状（见下） |
| W8 | resume 中断标记/重派 | withBatchWrite（实例锁） | 换全局锁 |
| W9 | 嵌套 child 建/回填（dispatch-child） | withBatchWrite（实例锁，读在锁外 OK；建 `dispatch-child-tool.ts:187` + 回填 `:274`，读 `:74/:159` 锁外） | 换全局锁 |
| W10 | prebuild 首写（learning-prebuild-service） | 裸写（首写即 status=running，不经 planning，`:350`） | 收进锁（防与 runner 首读交错；planning→running 转移不适用于此路径） |
| W11 | request_review 写回 | 裸写 | 收进锁 |
| W12 | startFrom/createBatchRecord（B1） | 裸写（新建文件，无竞争但统一） | 收进锁（顺手，防 batchId 碰撞复用） |
| W13 | retry 重审回 reviewing（orchestrator.ts:576-578 裸 `writeBatch`，锁外） | 裸写，无锁 | 收进锁（与 W3 同条件：allTopLevelDone + reviewing/running 才翻） |

收敛方式二选一（实施时定，推荐 a）：a) `TaskBatchService` 构造改为按 dataDir 单例（`getTaskBatchService(dataDir)`，锁表挂单例上）；b) 锁表模块级全局 `Map<batchId, WriteLock>`，service 方法内取用。a 更贴现有形状。
（`queryBatchJob` 只读盘不拿锁，不在表内——I4 读者无锁。）

## 5. 已知争议点（本次不定，实施不碰）

- **R1**：rerun 把 `batch.status` 翻回 `running`（batch-control-routes.ts:156）——与 I5 字面冲突。现状是“终态 batch + 单 task 重跑”的实用妥协（不翻 running 则派发器不认）。本次**保留现状**，只要求它发生在锁内；I5 的“离开终态”特指经 rerun 的显式人工动作，不算违反。下轮重构再议“reopened”显式态。
- **R2**：dispatch taken 无条件写 `running`（会覆盖 reviewing→running，B2-S4e 已容忍）。同理保留，只要求锁内。

## 6. 原子写与读策略

- `writeBatch` 改 tmp+rename（复用 chat-service `writeSessionFileAtomic` 模式：同目录写 `.tmp` → rename 覆盖）。
  固定 tmp 名（`${finalPath}.tmp`）要求锁串行是前置条件：无锁并发下两写者互踩同一 `.tmp`，原子性不成立——故 §4 收敛先行、原子写随后。
- 残留 `.tmp` 清理责任人 = **下一次写**（覆盖即清理，无独立 GC、无启动清扫；崩溃后无后续写则残留永存，但无害）：
  读者永远看不到它——读路径只打开 `${batchId}.json`，`listBatches` 只收 `*.json`（`task-batch-service.ts:93-95`，`xxx.json.tmp` 不以 `.json` 结尾）。
- **为什么不需要“rename 中间过程”的恢复机制**：rename 在同一卷内是文件系统级原子操作（POSIX `rename(2)` 原子替换；
  Windows 经 libuv `MoveFileEx + MOVEFILE_REPLACE_EXISTING` 同卷原子覆盖——实现时代码注释必须写明这两句出处）。
  崩溃窗口分析只有两种结局，不存在第三种：
  - rename 前崩溃：最终文件是**旧完整版**，残留 `.tmp` 无害（下次写覆盖；读者永远看不到它）；
  - rename 中/后崩溃：最终文件是**新完整版**（旧完整版已不可能）。
  读者在任何时刻看到的都是完整版本——torn read 在物理上不可能，这就是 I4（读者无锁）成立的根基。
  前提：`.tmp` 必须与最终文件**同目录同卷**（禁止写系统 tmp 目录再跨卷搬——跨卷 rename 退化为拷贝+删除，非原子）。
- 写前 `TaskBatchSchema.parse` 不变；写后不回读验证（rename 原子已充分，回读是多余 IO）。
- 读失败（parse 错/IO 错）：抛带 batchId 的结构化错误，**禁止吞错返回空**；调用方按 §7 转译。损坏文件保留现场（不自动删），恢复策略另立项（C 方案）。

## 7. 错误转译表（用户永远看不到 JSON 原文）

| 内部错误 | 用户文案 | 动作 |
|---|---|---|
| batch 文件 parse 失败 | “批次数据损坏，已终止该批次。请说‘重跑 X’或取消后重来。” | 标 failed + 失败清单口径 |
| 锁等待超时 | “批次正忙（另一任务在写），请稍后重试。” | 不标失败，原样保持（内错 `LockAcquireTimeoutError`，`write-lock.ts:39-50`） |
| 转移拒绝（终态/非 planning） | “批次已是终态（completed/failed），不能再收尾；需改动请重跑指定任务。” | 给 LLM 的 error 结果，不是 throw |
| batch 不存在 | “找不到该批次（可能已被清理），请重新发起。” | 同上 |

## 8. 测试约束（实施门）

- 并发：双实例（两个 `new TaskBatchService`）× 50 次交错写同一 batch → 文件 100% 可 parse + 计数不丢（ lost update 检测：N 个 task 各自 +1，终值必须 =N）。
  写法：`data-test-*` 独立目录（`removeDirWithRetry` 前后清，`_test-utils.ts:17`）+ 同目录同 batchId 双 service 实例 + `withBatchWrite` 包住的 read-modify-write；
  sub-agent/LLM 一律 `createMockModel` 门控（`mock-llm.ts`），禁真实 LLM。
  这是修后绿门（实施后跑）：修前跑必红（实例锁互斥不住 + `fse.writeJson` 非原子），红是预期，不得当 flake 修。
- 状态机：§1/§2 每条拒绝边至少 1 用例（含 failed→completed、planning→finalize、终态 resume/startFrom、终态 cancel 幂等成功）。
- 回归：现有 orchestrator/resume/batch-control/b1/b2 用例全绿；R1/R2 现状用例不得改断言方向。
- flake 标准：并发测试跑 3 遍，有 1 红即不合格（不接受“偶发”）。

## 9. 实施清单（B-fix 任务拆解，不在本文件展开）

1. 锁表单例化（4a/4b 二选一）+ WriteLock 复用（FIFO/重入/finally 沿用，不另造轮子）。
2. W1/W5/W10/W11/W12/W13 收进锁（含转移守卫）；W2/W3/W4/W6/W7/W8/W9 换全局锁（语义不动）。
3. `writeBatch` tmp+rename；10s 等待上限 + `LockAcquireTimeoutError`（`withBatchWrite` 内改调 `withWriteLockTimed`，见 §3.2）。
4. §7 转译（orchestrator catch + 工具 error 文案，禁 JSON 原文漏出）。
5. §8 测试先行（红→绿），smoke 全绿，提交。
