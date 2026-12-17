# 取消链路日志观测指南（[abort] / [abort-debug]）

日期：2026-08-12
状态：与 `2026-08-12-chat-abort-application-channel.md` 配套的调试文档（评审通过后可升级到 docs/how_to_debug.md）

## 用途

用户点「停止生成」后后台任务没有停。按本指南的日志时间线回放一次取消，
定位断在哪一跳。**诊断前提：一次取消 = 前端 2~3 条 `[abort-debug]` + 后端
若干条 `[abort]`，全部能通过 sessionId / traceId 关联。**

## 日志位置

| 端 | 位置 |
|---|---|
| 前端（浏览器） | DevTools Console（`[abort-debug]` 前缀，console.warn） |
| 前端（Electron） | DevTools 同上 |
| 后端 | `项目根/data/logs/backend.log`（结构化 JSON，`[abort]` 在 msg 里） |
| 后端 agent 内部 | trace 日志（`stream_aborted` / `finish_reason=abort`），`data/{userId}/traces/` |

grep 方式：后端 `Select-String -Pattern "\[abort\]" backend.log`；前端过滤 console 的 `[abort-debug]`。

## 完整链路日志清单（按时间序）

### 前端（console.warn，[abort-debug]）

| 序 | 日志 | 关键字段 | 含义 |
|---|---|---|---|
| F1 | `handleStop clicked` | sessionId, hadAbortRef, abortRefAborted | 用户按下停止按钮；hadAbortRef=false = 轮询恢复期（abortRef 已 null） |
| F2 | `apiAbortChat HIT/MISS` | sessionId, aborted | 应用层 abort 请求的**后端响应**：HIT=后端找到并 abort 了 turn；MISS=后端说没有活跃 turn |
| F3 | `apiAbortChat failed` | sessionId, error | abort 请求本身失败（网络/404）——注意 404 也可能发生在旧版本后端（路由不存在） |
| F4 | `transport: abort signal fired during stream` | url, doneReceived | fetch 的 AbortSignal 触发，读循环准备退出 |
| F5 | `transport: reader.cancel()`（或 failed） | url | 拆 TCP 连接（让后端 req.raw close 生效） |
| F6 | `transport: reader.read() rejected due to abort` | url | read() 被 abort 中断（正常路径，静默） |

### 后端（backend.log，[abort]）

| 序 | 日志 | 关键字段 | 含义 |
|---|---|---|---|
| B1 | `[abort] registry register` | entryId, userId, sessionId, signalAlreadyAborted | chat 请求进入时注册活跃 turn（**在等写锁之前**） |
| B2 | `[abort] registry attachTraceId` | entryId, sessionId, traceId | agent-flow start 事件到达，turn 可被 traceId 命中 |
| B3 | `[abort] registry abortByUserSession hit/miss` | userId, sessionId, count, traceIds | abort 请求命中/未命中（miss = turn 已结束或从未注册） |
| B4 | `[abort] registry abortByTraceId hit/miss` | traceId | debug 页面按 traceId abort |
| B5 | `[abort] registry dispose` | entryId, sessionId, traceId, signalAborted | turn 结束清理（signalAborted=true = 是被 abort 掉的） |
| B6 | `[abort] chat: client connection closed` | userId, sessionId | req.raw close 兜底触发（TCP 拆连通道） |
| B7 | `chat: turn aborted while queued` | userId, sessionId | 排队（等写锁）中被 abort，立即 error+done |
| B8 | `map-service: withWriteLockTimed — wait aborted by signal` | userId, queueLenAfter | 锁队列中出队 |
| B9 | trace: `stream_aborted` → `done finish_reason=abort` | traceId | **agent 真正退出**（abort 生效的最终证据） |

### 判读矩阵

| 症状 | 看到 | 结论 |
|---|---|---|
| 前端按钮没反应 | 无 F1 | 前端问题：按钮没绑 handleStop / streaming 状态错 |
| 按钮点了，后端还在跑 | 有 F1、无 F2/F4 | apiAbortChat 或 fetch abort 没发出——查 apiAbortChat 网络层 |
| abort 请求发了但后端不响应 | F2 显示 MISS、无 B3 hit | 后端 registry 无此 session 的 turn：可能 turn 已结束，或 B1 没出现（注册失败） |
| B3 hit 但无 B9 | 有 B3、无 stream_aborted | **abort 到了 controller 但 agent 没退出**——agent 卡在工具执行/子代理内部（设计上工具跑完才停），或 LLM provider 不响应 abort |
| 有 B9 但任务还在写数据 | stream_aborted 后仍有 stream_part | agent 已退出但 post-processing（git commit/replay log）仍在跑——属正常收尾，几十 ms 级 |
| 有 F4/F5 但无 B6/B3 | 无 B6、无 B3 | 前端拆了连接但后端没检测到——close 通道失效（HTTP2/代理），**正说明为什么需要应用层 abort 通道** |
| 一切都有但没停 | F2 HIT + B3 hit + B9 | 已停（观测到的「没停」可能是 map 刷新延迟或新 turn 排队） |

## 一次完整取消的日志样例（正常路径）

```
[frontend] [abort-debug] handleStop clicked {sessionId: "s_...", hadAbortRef: true}
[frontend] [abort-debug] transport: abort signal fired during stream {...}
[frontend] [abort-debug] transport: reader.cancel() ...   (拆 TCP)
[backend]  [abort] registry abortByUserSession hit {userId, sessionId, count: 1, traceIds: ["t_..."]}
[backend]  [abort] chat: client connection closed {userId, sessionId}   (兜底也触发，幂等)
[backend]  trace: stream_aborted {traceId: "t_..."}
[backend]  trace: done finish_reason=abort {traceId: "t_..."}
[frontend] [abort-debug] apiAbortChat HIT {sessionId, aborted: true}
[backend]  [abort] registry dispose {sessionId, traceId, signalAborted: true}
```

## 排查顺序建议

1. 先看 F1（按钮触发了吗）
2. 看 B9（agent 到底退没退）——退了的场景转去查「半成品/刷新」类问题
3. 没退 → 二分：F2/B3（应用层通道）与 F4/F5/B6（连接通道），谁缺查谁
4. 两个通道都 hit 但 B9 没有 → agent 深度问题（工具执行中 / 子代理 / LLM provider 不响应 abort）→ 查 trace 的 stream_part 看卡在哪个工具

## 已知边界（观测时的预期行为）

- 工具执行中的 abort：**设计上工具跑完才停**（避免撕裂文件）。所以 B3 hit 后如果当前在 edit_html 大文件，B9 会延迟到工具完成。
- 排队（等写锁）中 abort：B7/B8 立即出现，不等 holder。
- 关页面场景：F1~F6 可能一条都没有（页面已死），只有 B6（close）或 B3（显式 abort 若已发出）。此时靠 B3/B6 判断后端停没停。
