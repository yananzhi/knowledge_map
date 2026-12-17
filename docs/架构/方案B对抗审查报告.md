# 方案 B 并发控制——对抗审查报告

> 审查者：Claude（严格对抗视角）
> 审查对象：commit `81d2915` 方案B粗粒度并发控制
> 日期：2026-07-13
> 方法：逐行审查锁实现 + 锁顺序/死锁分析 + 写对抗测试验证每个怀疑点

## 结论

发现 **1 个严重 bug（已修复）**、**2 个真但低危的 bug（记录未修）**、**3 个已知限制（设计妥协）**，其余怀疑点经测试/分析证伪。

## 已修复（本次审查）

### 🔴 BUG-BB（严重，已修复）：chat turn preCommit 抛错致 SSE 永久挂起

**根因**：chat.ts 的 fn 内，`try/catch` 只包了 `executeAgentFlow`。preCommit（`autoCommitIfAvailable`，agent flow 之前）、postCommit、`appendUserStep` 都在 catch 之外。这些抛错时，fn 抛错 → `withWriteLockTimed` finally 释放锁 → outer catch 命中 `lockAcquired=true` 分支 → **fall through 不写 error/done**。

**最严重形态**：preCommit 抛错（git 可用但 autoCommit 失败，如 git index.lock 冲突）发生在 agent flow 之前，**agent flow 没机会发 done 事件** → SSE 流一个事件都没有 → 客户端永久挂起，一直显示「正在回复」。

**验证测试**：`chat-adv2-precommit-throw.test.ts`（monkey-patch `autoCommitIfAvailable` 抛错，断言有终止事件）。修复前 `got: []`（无任何事件），修复后绿。

**修复**：把 fn 整个 body（preCommit → agent flow → postCommit → appendUserStep）包进一个 try/catch，catch 时：
- 若 agent flow 未发 done（`traceId === undefined`）→ 发 error+done。
- 若 agent flow 已发 done（post-flow 步骤失败）→ 只 log 服务端，不发 late error（避免 done 后再发 error 混淆客户端）。

## 真但低危的 bug（记录，未修）

### 🟡 BUG-7：REST 编辑不传 holderId，getLockHolder 返回 null

**根因**：`mapService.moveNode/cloneSubtree/batchPermanentDelete` 内部 `withWriteLock` 不传 `holderId`（既有行为，本次未改）。chat turn 传了 holderId（sessionId），但 REST 编辑没传。

**影响**：REST move/clone/delete 持锁期间，`getLockHolder` 返回 null。若此时 chat turn 排队，`onWait` 收到 holder=null，前端显示「其他操作正在进行」（无具体 session 标识）。**纯 UI 降级，非数据 bug**。REST 编辑通常 <100ms，影响极小。

**建议修复**：给 moveNode/cloneSubtree/batchPermanentDelete 加可选 holderId 参数，route 层传入（如 `"rest-edit"`）。

### 🟡 BUG-X：replay-routes 跑 agent flow 未包 writeLock

**根因**：`replay-routes.ts` 也调 `executeAgentFlow` 改数据，但**没有像 chat.ts 那样包 `withWriteLockTimed`**。replay 的 agent 工具 writeNode 各自拿锁（非 reentrant，因为无外层 turn 锁），多次 writeNode 之间有并发窗口。

**影响**：replay 期间的读改写事务不原子，可被 chat turn / REST 编辑插入。**但 replay 默认关闭**（`ENABLE_REPLAY_API=true` 才注册），生产不暴露。

**建议修复**：replay-routes 也用 `withWriteLockTimed` 包 turn（与 chat.ts 一致）。

## 已知限制（设计妥协，记录）

### ⚪ BUG-V：长 turn 饿死其他 turn

60s 等待超时是「队列放弃」而非「抢占」。若 turn A 跑 LLM 超 60s，turn B 排队 60s 超时发 lock_timeout，重试又 60s 超时——A 一直跑则 B 永远拿不到锁。V1 不实现取消按钮（plan 已记），靠 agent turn 步数上限 + LLM 超时兜底。

### ⚪ BUG-EE：onQueued 后 onChunk 不清 status

前端 `onQueued` 设 status="排队中…"，之后 `onChunk` 到来不清 status（现有设计：status 一直显示到 done）。排队结束后收到回复内容时，状态字仍显示「排队中」直到 turn 结束。**轻微 UX 误导，不阻塞**。建议：onQueued 后首个 onChunk 把 status 改成「AI回复中」。

### ⚪ BUG-Y：git 操作慢放大 writeLock 持有时间

chat turn 持锁期间做 preCommit/postCommit（autoCommit 拿 commitLock）。若 git commit 慢（大 repo），writeLock 持有时间被放大，饿死等锁者。方案 B 固有代价，V1 接受。

## 证伪的怀疑点（经分析/测试确认非 bug）

| 怀疑 | 结论 |
|---|---|
| 链式 Promise 超时放弃致后继挂起 | 已用 FIFO 队列规避（放弃者只 reject 自己） |
| 超时 timer 在 holder shift 后触发 | reject 已 settle 的 promise 是 no-op，无害 |
| fast path TOCTOU（检查 holding 到设 true） | 同步执行无 await，无窗口 |
| slow path promote next 时 holding 状态 | promote 时不清零 holding，直到 queue 空，正确 |
| lockState get ?? new 的引用 race | 同步代码不让出事件循环，无 race |
| 锁顺序死锁（write↔commit） | 唯一嵌套方向是 write→commit，无反向嵌套（share import 的 commitLock 是串行非嵌套） |
| 子 agent / tool-queue 脱离 ALS 致 reentrant 失效死锁 | tool-queue 用 await 串行，ALS 传播，reentrant 命中 |
| onWait 抛错致 waiter 未入队 | onWait 在 push 前，抛错则 waiter 未入队无泄漏，调用者 outer catch 处理 |
| revertToCommit 被其他调用者无 mapService 调用 | 仅 history-routes 调用，已传 mapService |
| checkRevision TOCTOU（锁外校验） | moveNode 内部 readNode 在锁内读最新，checkRevision 只是早期拒绝，无数据危害 |
| 乐观校验对 move 无效 | moveNode 内部 readNode 已保证正确性，checkRevision 冗余但无害 |

## 验证测试清单（新增）

- `chat-adv1-fn-throw.test.ts`：appendUserStep（post-flow）抛错时仍有 done、无 late error
- `chat-adv2-precommit-throw.test.ts`：preCommit（pre-flow）抛错时有终止事件（BUG-BB 回归守护）

## 审查者建议

1. **BUG-BB 已修复**，建议合入。
2. **BUG-7 / BUG-X** 建议后续小迭代修（低危，不阻塞）。
3. **BUG-EE** 建议前端小修（onQueued 后首个 onChunk 清 status）。
4. **BUG-V / BUG-Y** 属 V1 设计妥协，文档记录即可，等真实痛点再投入。
