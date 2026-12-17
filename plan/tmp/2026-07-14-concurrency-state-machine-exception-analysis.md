# 并发互斥：状态机异常分析与 E2E 验证、异常退出锁保障、日志埋点

## Context（为什么做）

最近两个提交（`81d2915` 方案B粗粒度并发控制、`8340981` BUG-BB 修复）为知识地图数据引入了 per-user 写锁互斥：chat turn、REST 编辑、git 回退三类操作互斥；前端通过 SSE 收到 `queued`/`lock_timeout`/`done` 等事件。已有「方案B对抗审查报告」覆盖了**逻辑层** bug（BUG-BB 已修、BUG-7/X/EE/V/Y 低危或妥协）。

但该报告**没有系统覆盖三个维度**，正是本任务要补的：
1. **进程级异常退出**：server-main.ts 没有任何 `uncaughtException`/`unhandledRejection` 处理器。任意未捕获异常 → 进程崩溃 → SSE 中断。锁是纯内存（`lockState`/`lockHolders` 都是 `Map`），进程死了锁自然没——但进行中的 turn 无法通知前端，前端靠轮询恢复，而轮询失败时只 retry 不提示后端已死。
2. **网络层中断**：http-transport 的 SSE reader 在流被截断（server 崩、网络中断）时，以"未收到 done"结束并 fallback 调 `onDone()`——**前端会把"流截断"误判为"正常完成"**，不报错、不强制刷新 map。这是真实缺陷。
3. **锁未释放兜底 + 日志埋点**：锁释放靠 `runHolding` 的 `finally`，正常 JS 异常必走 finally。但缺少"置 holding=true 之后所有路径的日志"，出问题时无法从日志定位锁为何没释放。

产出目标：一份状态机异常分析文档 + 复现缺陷的 E2E 测试 + 修复 + 日志埋点。

## 关键架构事实（已核实）

- **锁实现**：`packages/backend/src/services/map-service.ts:118-317`。per-user FIFO 等待队列 + AsyncLocalStorage 可重入。`lockState`/`lockHolders`/`mapRevisions` 均为**纯内存 Map**，进程重启即清空。锁释放靠 `runHolding`（:291-317）的 `finally`——JS 异常必触发。
- **git commit 锁**：`git-state-service.ts:74-81`，链式 Promise 模式（`prev.then(fn).finally(resolve)`），与 MapService FIFO 不同，无显式队列。
- **chat 入口**：`routes/chat.ts:118-345`。整个 turn 包在 `withWriteLockTimed(60s)` 内，fn body 自带 try/catch 兜底发 error+done（BUG-BB 修复）。客户端断连 → `onClientClose` → `streamAbortController.abort()`（:153-155）。
- **REST 编辑**：`routes/map.ts`，move/clone/batch-delete/rename-id 走 `withWriteLock`（无 holderId，BUG-7）+ 乐观 `expected_revision` 校验（409）。
- **server-main.ts**：无 `uncaughtException`/`unhandledRejection`/SIGINT/SIGTERM 处理器（仅 IPC `shutdown`/`disconnect`）。`/api/health` 端点存在（app.ts:88）。
- **前端 http-transport**：`http-transport.ts:54-124`。fetch 抛错 → reject → ChatPanel catch（BUG-3 已修，显示网络错误）。SSE 中途断开 → `reader.read()` done → **fallback `onDone()`**（:118-120），误判正常完成。
- **前端恢复**：`ChatPanel.tsx` `startPollingForAssistantReply`（:480-558），2s 轮询 `apiGetSession`，30 次（~60s）超时。`loadSession` 检测 trailing user message 触发轮询。但轮询的 `catch` 只 retry 不提示 server 不可用。

## 任务一：状态机 + 异常分析文档

### 交付物
新建 `docs/架构/并发互斥状态机与异常分析.md`，内容：

1. **Client 端状态机**（ChatPanel 一个 turn 的状态）：
   - 状态：`IDLE → SENDING(建连) → QUEUED(等锁) → STREAMING(收事件) → DONE/ERROR/TIMEOUT`
   - 迁移触发：fetch resolve / `queued` 事件 / 首个 `chunk` / `done` / `error` / fetch reject / 轮询超时
   - 标注每条迁移对应代码位置（ChatPanel.tsx 行号）

2. **Server 端状态机**（一个 chat turn 在锁内）：
   - 状态：`ACQUIRE_LOCK(可能 QUEUED/TIMEOUT) → PRECOMMIT → AGENT_FLOW → POSTCOMMIT → REPLAY_LOG → RELEASE_LOCK`
   - 迁移触发：锁获取/超时、autoCommit 成功/失败、agent flow done/error、appendUserStep 成功/失败、客户端 close
   - 标注 chat.ts 行号

3. **异常 Case 矩阵**（核心）。对每个 Case 给：触发条件、Client 预期表现、Server 实际处理、是否缺陷。重点覆盖：
   - **C1 网络不通（fetch 阶段）**：DNS/TCP 失败 → fetch reject → ChatPanel catch → 显示网络错误。✅ 已处理（BUG-3）。
   - **C2 网络中断（SSE 流中途）**：流被截断 → http-transport fallback `onDone()` → **误判正常完成**。🔴 缺陷。
   - **C3 server 进程崩溃（turn 进行中）**：SSE 断 + 后续轮询失败 → 前端只 retry 不提示。🔴 缺陷（无健康探测 + 轮询无上限后端死活判断）。
   - **C4 客户端断连**：`req.raw close` → abort → agent flow AbortError → fn catch → error+done。✅ 已处理。
   - **C5 锁等待超时（60s）**：`LockAcquireTimeoutError` → error+done(lock_timeout)。✅ 已处理。
   - **C6 preCommit/postCommit/appendUserStep 抛错**：fn 内 catch 兜底。✅ 已处理（BUG-BB）。
   - **C7 agent flow 内部漏 catch 的 rejection**：若穿透 fn catch → 走 outer catch `lockAcquired=true` 分支 fall through → **不发终止事件**（注释 :335-340 已承认这是潜在 bug）。🟡 边界缺陷。
   - **C8 锁持有期间 fn 死循环/await 永不 settle**：锁永不释放（BUG-V 同源）。⚪ V1 妥协。
   - **C9 server 未捕获异常崩溃**：无 handler → 进程死。🔴 缺陷（无 graceful + 无前端探测）。

### 代码逻辑对齐
文档中逐 Case 对照 chat.ts / http-transport.ts / ChatPanel.tsx 的实际处理路径，引用行号。

## 任务一：缺陷 E2E 复现 + 修复（TDD）

复用现有测试范式（`chat-adv2-precommit-throw.test.ts`、`chat-lock-cc3.test.ts`）：真实 Fastify + mock OpenAI server + `app.inject` 消费 SSE + monkey-patch 注入故障。

### 测试 1：C2 SSE 流截断误判（前端，复现 BUG）
- 文件：`packages/frontend/src/services/http-transport-stream-truncation.test.ts`（参考已有 `transport.cross-func-m2-stream-abort.test.ts` 范式）
- 用 mock fetch 返回一个 ReadableStream，写到一半 `controller.close()`（模拟 server 崩/网络断，**不发 done**）
- 断言：当前代码会调 `onDone()` fallback → **缺陷**。修复后应调 `onError("stream truncated")`
- 修复：`http-transport.ts:118-120` 改为——流结束时若未收到 done 且非 abort，调 `onError` 而非 `onDone`。ChatPanel 的 `onError` 已会 `completeCurrentMessage("error")` 强制刷新 map。

### 测试 2：C9 server 未捕获异常（后端，复现）
- 文件：`packages/backend/src/routes/chat-uncaught-throw.test.ts`
- monkey-patch `executeAgentFlow` 的 async generator 在某个事件后抛出一个**非 catch 路径覆盖的、模拟穿透**的异常（实际用 monkey-patch 让 fn 内某 await reject），断言：
  - 仍发 error+done（修复后）
  - 锁已释放（用 `mapService.getLockHolder(userId) === null` + 再发一个 turn 能立刻拿到锁验证）
- 覆盖 C7：确保 outer catch 的 `lockAcquired=true` fall-through 也补发终止事件。

### 测试 3：C3 前端轮询遇 server 死（前端）
- 文件：`packages/frontend/src/components/ChatPanel/ChatPanel.poll-dead-backend.test.tsx`（参考 `ChatPanel.test.tsx`）
- mock `apiGetSession` 持续 reject，断言：30 次后**显示明确的后端不可用提示**（而非静默 retry）。修复后断言有用户可见错误。

### 修复清单（对应测试）
- `http-transport.ts:118-120`：流截断 fallback 改 `onError`（修 C2）
- `chat.ts:325-340` outer catch：`lockAcquired=true` 分支也兜底发 error+done（修 C7），并在该处加日志
- `server-main.ts`：新增 `process.on("uncaughtException")` + `process.on("unhandledRejection")` → `logError` 记录全栈后调 `gracefulShutdown()`（复用现有 :126，`app.close()` 优雅退出，让父进程/Electron 重启，不裸 `process.exit`）。修 C9 服务端侧——防进程静默卡死，确保崩溃前留痕、连接被优雅关闭（已批准）
- `ChatPanel.tsx` 轮询 `catch`：连续失败达阈值时显示后端不可用（修 C3 前端侧）

## 任务二：异常退出锁保障

### 前端状态恢复
- C2/C3/C9 修复后，前端在"流截断/server 崩"时走 `onError` → `completeCurrentMessage("error")` → 强制 `onMapUpdate()` 刷新 map（ChatPanel.tsx:399-403 已保证）。文档确认此路径。
- 新增轮询连续失败提示（见测试 3），让用户知道后端不可用、可手动重试。

### 后端锁释放保障
- **纯内存锁，进程崩溃锁自动消失**——不存在"锁残留"。但需保证**进程不崩溃**也是锁释放的前提：C9 的 `uncaughtException` handler 修复后，单次异常不杀进程（log + 继续），锁的 finally 仍能跑。
- 加固 `withWriteLockTimed` 的健壮性：在 `runHolding` 入口/出口加日志（见下），使锁生命周期全程可追溯。
- 文档明确说明：锁可靠性边界 = "进程存活 + JS 异常被 finally 捕获"；超出此边界（SIGKILL/OOM/断电）锁会随进程消失但数据可能半写——git snapshot（preCommit）是兜底恢复手段。

### 关键日志埋点（任务二硬要求）

**规则**：在所有将 lock 状态置为 `holding=true` 之后的执行路径加日志。具体：

`map-service.ts` 改动：
1. `runHolding`（:291）入口 `state.holding = true` 后 → `logInfo("map-service: write lock acquired", { userId, holderId, queueLen })`
2. `runHolding` finally 释放前 → `logInfo("map-service: write lock releasing", { userId, holderId, nextQueued: !!next })`
3. `withWriteLockTimed` 慢路径入队 → `logInfo("map-service: write lock queued", { userId, holderId: opts.holderId, queueLen, timeoutMs })`（已有 onWait 通知前端，加服务端 log）
4. 超时 reject → 已有 `logWarn`（:266），补充 `queueLenAfter`
5. `lockHolders.set`（:299）/`delete`（:304）已有隐式状态，加显式 log
6. **fn 抛错时锁仍释放的路径**：在 `runHolding` finally 中，若 `fn` 抛错，logWarn `"write lock fn errored but lock released"` + err。这是"锁为何没释放"排查的关键日志。

`chat.ts` 改动：
- outer catch `lockAcquired=true` fall-through 分支（:335-340）加 `logError` 标注"fn threw past its own catch — investigating"。
- fn 内 catch（:270-297）已有 `req.log.error`，补充 `lockReleased: true` 字段。

`git-state-service.ts`：`withCommitLock`（:74-81）的 `finally(resolve)` 前，若 fn 抛错，加 logWarn。

## 验证步骤

1. **编译**：`npm run build`（根目录，shared→backend→frontend）
2. **新测试**：
   - `cd packages/backend && npm test -- --test-name-pattern="stream truncation|uncaught|poll.*dead"`（后端两测试）
   - `cd packages/frontend && npx vitest run http-transport-stream-truncation ChatPanel.poll-dead-backend`（前端两测试，先确认 vitest 范式）
3. **回归**：`node scripts/test.mjs smoke`（~90s，覆盖现有 cc1-cc4/adv1/adv2 不破）
4. **TDD 顺序**：每个缺陷先写测试确认失败 → 改代码 → 测试转绿 → 去 `BUG:` 前缀
5. **手动验证 C9**：启动 server，对一个 turn 注入未捕获异常（临时改 agent-flow 抛错），确认进程不崩 + 日志记录 + 前端收到 error 事件
6. **文档自检**：`docs/架构/并发互斥状态机与异常分析.md` 中每个 Case 的"实际处理"行号与改后代码一致

## 顺手修（已批准）

### BUG-7：REST 编辑传 holderId
`map-service.ts` 的 `moveNode`（:728）、`cloneSubtree`（:791）、`batchPermanentDelete`（:1565）内部 `withWriteLock` 不传 holderId，导致持锁期间 `getLockHolder` 返回 null，chat 排队时前端显示「其他操作正在进行」无具体标识。
- 给这三个方法的 `withWriteLock` 调用传 holderId。最小改法：给方法加可选 `holderId` 参数，route 层（`map.ts` move/clone/batch-delete/rename-id）传入 `"rest-edit"`。
- 测试：扩展 `cross-func-cc2-lock-primitive.test.ts` 或加一个断言——REST move 持锁期间 `getLockHolder` 非 null。

## 不做的事（明确边界）
- 不改锁的内存模型（不引入持久化锁/租约——超出 V1，且内存模型下崩溃锁必消失，反而更安全）
- 不实现取消按钮（BUG-V，plan 已记为 V2）
- 不修 BUG-X（replay 无锁，默认关闭）
- 不动数据 schema（无 CURRENT_DATA_VERSION bump）

## 关键文件清单
| 文件 | 改动 |
|---|---|
| `docs/架构/并发互斥状态机与异常分析.md` | 新建，状态机 + 异常矩阵 |
| `packages/backend/src/services/map-service.ts` | runHolding 入口/出口/出错日志（:291-317）|
| `packages/backend/src/routes/chat.ts` | outer catch 兜底 + 日志（:325-340）|
| `packages/backend/src/services/git-state-service.ts` | withCommitLock 出错日志（:74-81）|
| `packages/backend/src/server-main.ts` | uncaughtException/unhandledRejection handler |
| `packages/frontend/src/services/http-transport.ts` | 流截断 fallback 改 onError（:118-120）|
| `packages/frontend/src/components/ChatPanel/ChatPanel.tsx` | 轮询连续失败提示后端不可用 |
| `packages/backend/src/routes/chat-uncaught-throw.test.ts` | 新建，C9/C7 回归 |
| `packages/frontend/src/services/http-transport-stream-truncation.test.ts` | 新建，C2 复现 |
| `packages/frontend/src/components/ChatPanel/ChatPanel.poll-dead-backend.test.tsx` | 新建，C3 复现 |
