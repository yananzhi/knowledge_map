# 应用层中止通道：保证「前端发 abort → 后端任务必定停止」

日期：2026-08-12
状态：设计中（特性开发，走 dev-with-tdd-review 流程）

## Context：为什么做这个特性

现状「停止生成」按钮完全依赖一条物理链路：前端 `fetch.abort()` → 浏览器/Electron 拆 TCP 连接 → 后端 `req.raw.on("close")` → `streamAbortController.abort()` → agent-flow 见 signal 退出。

这条链路的失效点（已排查确认）：
1. `HttpTransport.stream`（http-transport.ts:87）abort 只 break 读循环，**不调 `reader.cancel()`**——连接可能没真正拆，后端永远收不到 `close`。
2. 后端只靠 `req.raw.on("close")`（chat-send-routes.ts:64）判断连——HTTP/2 / 反代 / Electron 下列不可靠。
3. 排队（等写锁）中的 turn 不响应 abort（等锁拿到后 pre-aborted 才退出，最坏等当前 holder 完成）。

**目标（特性，非 bug）**：新增应用层显式中止通道 `POST /api/chat/:userId/abort`，前端点停止时 fire-and-forget 发显式 abort；后端按 (userId, sessionId) 找到活跃 turn，直接 `AbortController.abort()`——独立于连接存活，代理/HTTP2/关页面场景全部穿透。

用户决策：
- abort 按 sessionId 匹配（debug 页面同时可拿 traceId，API 双键支持，UI 先不加按钮）。
- abort 请求到达时连接已断 → 仍然执行 abort。
- 正在执行的本地工具跑完再停（工具边界原子，不撕裂文件）；LLM 通话与轮次边界立即停。

## 现状链路（改动前）

```
handleStop (ChatPanel.tsx:339) ─► controller.abort()        前端
      │
      ▼
HttpTransport.stream 读循环 break（http-transport.ts:87）     前端（只停读，不拆连接）
      │
      ▼
（希望）TCP 拆连 ──► req.raw.on("close") ─► abort()          后端（不可靠）
      │
      ▼
streamAbortController.signal ─► agent-flow / streamText      后端（LLM 通话中立即停 ✓）
```

## 目标链路（改动后）

```
handleStop (ChatPanel.tsx:339)
  ├─► fire-and-forget: POST /api/chat/:userId/abort {session_id}    ← 新增，独立于连接
  └─► controller.abort()（维持）＋ transport abort 时 reader.cancel()  ← 兜底第一层
        │
        ▼
后端 activeTurnRegistry（(userId,sessionId)→AbortController）
  ├─► 命中 in-flight turn ─► controller.abort() ─► agent-flow 退出（错误路径 flush error+done）
  ├─► 命中排队中 turn ─► 从锁队列出队 + AbortError ─► SSE error+done
  └─► 未命中 ─► 200 {aborted:false}（幂等 no-op）
```

## 正交维度

| 维度 | 取值 | 说明 |
|---|---|---|
| **D1 通道来源** | ① 显式 abort 请求（新）② TCP close 兜底（现有）③ 两者同时 | ①与②相互独立、互不依赖；②不可靠是特性动机 |
| **D2 目标匹配键** | ① (userId, sessionId) ② traceId（debug）③ 无命中 | 前端只有 sessionId；debug 页面有 traceId |
| **D3 turn 生命周期阶段** | ① waiting_llm（LLM 通话中）② executing_tool（工具执行中）③ queued（写锁排队）④ post_processing（agent 已 done）⑤ 已结束 | ①立即停 ②跑完再停 ③立即出队（特性增强）④无法停——倾向无操作 ⑤幂等 no-op |
| **D4 重复/竞态** | ① 重复 abort ② abort 与自然结束竞态 ③ abort 后立刻新消息 | abort 的 controller 是 per-turn 对象，新 turn 新 controller，天然隔离 |
| **D5 信号已断** | ① 连接正常 ② 连接已断（关页面） | ②中崩 abort 仍执行；SSE 写失败被吞掉 |
| **D6 前端通道** | ① abortRef 非空 ② abortRef 为 null（轮询恢复期）③ transport 读循环中途 abort | ②仍发显式 abort（后台可能还在跑）③必调 reader.cancel() |
| **D7 注册表生命周期** | ① 排队阶段注册 ② lock 后注册 ③ traceId 后补 ④ 结束注销 | 排队中 abort 需要①；entry 必须双键可查、结束即删 |

## 高风险组合场景（须有测试）

1. **G1 竞态：abort 到达时 turn 已自然结束** → registry 已删 → 200 {aborted:false}；新 turn（同 session）不受影响（新 controller）。
2. **G2 同 session 两个活跃 entry**（一个在跑、一个排队）→ abortBySession 命中全部 → 两个 controller 都 abort。
3. **G3 排队中 abort** → 锁队列出队、timer/listener 清理、SSE 立即 error+done（errorType=aborted），不等 60s。
4. **G4 双通道同时**（close + 显式 abort）→ `AbortController.abort()` 幂等，SSE 只终止一次。
5. **G5 abort 后立刻新消息** → 新 turn 的 entry 重新注册，不受旧 abort 影响。
6. **G6 参数非法**：缺 session_id / 空串 → 400 + req.log.warn。
7. **G7 连接已断时 abort** → 后端仍 abort controller；`reply.raw.write` 抛 EPIPE 被吞，turn 正常退出路径照走（error+done 写失败无害）。

## 维度 → 测试映射（Step 3）

| 用例 | 维度 | 场景 | 位置 |
|---|---|---|---|
| R1 注册/注销生命周期、结束即删 | D7③④ | 单元 | backend active-turn-registry.test.ts |
| R2 abortByUserSession 命中 | D2①③ | 单元 | 同上 |
| R3 无命中幂等 false | D2③ | 单元 | 同上 |
| R4 同 session 多 entry 全 abort（G2） | D2① D4 | 单元 | 同上 |
| R5 abortByTraceId 命中/未命中 | D2② | 单元 | 同上 |
| R6 markTraceId 后按 traceId 可查 | D7③ D2② | 单元 | 同上 |
| W1 排队中 signal abort → 立即 reject AbortError、队列无残留（G3） | D3③ | 单测 | backend write-lock.test.ts |
| W2 获取锁后 signal abort 不影响 fn、listener 清理 | D3① | 单测 | 同上 |
| W3 signal 与 timeout 并存，先到先生效、无泄漏 | D3③ D4 | 单测 | 同上 |
| W4 abort 后 holder 释放不 promote 已出队项 | D3③ | 单测 | 同上 |
| RT1 路由：命中返回 200 {aborted:true} | D1① | 路由测试 | chat-abort-routes.test.ts |
| RT2 未命中 200 {aborted:false}（G1 前半） | D2③ | 同上 | 同上 |
| RT3 缺 session_id → 400 + warn 日志（G6） | D6 | 同上 | 同上 |
| RT4 真实 SSE 链路：挂起 turn → abort → SSE 收到 error+done、锁释放（G7 正常连接版） | D1① D3① | 集成 | 同上 |
| RT5 连接已断后 abort 仍生效（G7） | D5② | 集成 | 同上 |
| RT6 真实链路排队中 abort → 立即 error+done（G3 集成） | D3③ | 集成 | 同上 |
| RT7 abort 后立刻发新消息 → 新 turn 正常跑（G5） | D4 | 集成 | 同上 |
| T1 abort 时 reader.cancel 被调用 | D6③ | 前端 | http-transport-stream-abort.test.ts |
| T2 read() 抛 AbortError 不逃逸 | D6③ | 前端 | 同上 |
| T3 正常完成不调 cancel | D6③ | 前端 | 同上 |
| F1 handleStop 发 apiAbortChat（fire-and-forget） | D1① D6① | 前端 | ChatPanel 测试 |
| F2 abortRef=null 时仍发 abort（轮询恢复期） | D6② | 前端 | 同上 |
| 回归 | — | C5 双路径 / C12 cancel 后新消息 / M2 abort 等价 | 现有测试不动 |

## 实现边界决策

1. **ActiveTurnRegistry**（新文件 `services/debug/active-turn-registry.ts`，与 turnRegistry 并列）：内存 Map，双索引（byUserSession、byTraceId），不落盘。Entry：`{ id, userId, sessionId?, traceId?, controller, startedAt }`。API：`register({userId, sessionId, controller}) → entry`、`entry.attachTraceId(traceId)`、`entry.dispose()`、`abortByUserSession(userId, sessionId) → {count}`、`abortByTraceId(traceId) → {count}`。若同 session 多个活跃 turn（跑+排队），bySession 存数组。
2. **注册时机**：chat-send-routes handler 内、streamAbortController 创建后立即注册（排队阶段也可 abort）；agent-flow `start` 生命周期事件里 `attachTraceId(traceId)`；handler 返回路径统一 `dispose()`（含异常分支）。
3. **write-lock.ts**：`withWriteLockTimed` 增加可选 `opts.signal`（默认 undefined，**向后兼容**，其他调用方不受影响）。Waiter 增加 `onAbort` listener：abort → 出队 + 清 timer + `rejectWait(AbortError)`。获取锁后清理 listener。AbortError 由 chat 路由 catch 区分：发 SSE `errorType:"aborted"` + done。
4. **abort 路由**：`POST /api/chat/:userId/abort`，body `{ session_id?: string }`。校验 → registry.abortByUserSession → `{ aborted: count > 0 }`。用 `req.log` 记 warn/info。与 chat 路由一致无鉴权（保持一致；debug token 已存在但 chat-* 均未用）。
5. **前端**：`apiAbortChat(userId, sessionId)`（transport.request POST）。`handleStop` 在清理 UI 同时 `void apiAbortChat(...).catch(() => {})`，sessionId 取 `streamingSessionIdRef.current ?? activeSessionIdRef.current`（null 则不调）。
6. **http-transport.ts**：stream 内注册 `signal.addEventListener("abort", ...)` → `reader.cancel().catch(()=>{})`（once）；`reader.read()` 包 try/catch：AbortError/已 abort → break；其他错误 rethrow。abort 已发生时返回路径的 onError fallback 守卫（现有 `!doneReceived && !signal?.aborted` 已处理）。
7. **不改**：agent-flow 退出语义（已有 abort part 处理 + raw-log finish_reason=abort + 写锁 finally 释放 + revision bump）；title 生成（fire-and-forget，非关键路径）；前端 SSE 事件解析（dispatchSSEEvent 不动）。

## 不做的（明确排除）

- Debug 页面 abort 按钮 UI（API 已支持 traceId，UI 后续再说）。
- 工具级中断（用户决策：跑完再停）。
- abort 的持久化/审计（trace 日志已有 finish_reason=abort，够用）。
- 现有 TCP close 兜底不删除（双保险原则）。

## 验证计划

- 后端：`node scripts/test.mjs backend`
- 前端：`node scripts/test.mjs frontend`
- 全量：`node scripts/test.mjs smoke` → 存档 `plan/tmp/milestone-smoke-<n>.log`
- 隔离子 agent TDD Code Review（Step 5）：6 高险类别逐一 TDD 确认。