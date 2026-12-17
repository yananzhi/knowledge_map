# Orthogonal Design：ask_user 挂起卡片在 SSE 丢失后不得丢失（poll-keepalive）

日期：2026-09-16 ｜ 背景：Dev 死锁复盘（turn parked 在 `ask_user/timeout_mode=none` + 占写锁，
第二条消息 60s `lock_timeout`；第一观感"锁没释放"，实为"卡片丢了、无处应答"叠加"新消息撞锁"）。

 already-constructed：`ChatPanel.ask-remount.test.tsx` T1（R1 remount 存活，绿）、T2（R2 轮询耗尽丢卡，红）。

## 修复目标（一句话）

后端仍有挂起 ask 时，前端任何"放弃等待"路径都不得丢卡片；后端口无 ask 时保持现有放弃行为。
`none` 档语义 = 一直等用户作答，前端轮询必须与之匹配。

## 正交维度

### D1 触发路径（4 档，互不归并）
| 路径 | 现状 | 期望 |
|---|---|---|
| R1 in-app remount（desktop↔mobile/HMR，`_remountCache` 命中） | 卡片经 cache 恢复（T1 绿） | 不变（回归锁） |
| R2 remount/重连后 SSE 已丢 → `startPollingForAssistantReply` 30 次耗尽 | `completeCurrentMessage("timeout")` 清卡（T2 红） | 有挂起 ask → 重置 attempts 继续等；无 ask → 照旧放弃 |
| R3 整页 F5 → `loadSession` 恢复（turn running + GET pending-ask 重建） | 已重建（待 T6 锁定） | 不变（回归锁） |
| R4 活跃流 SSE `onError`（后端 turn 仍在跑） | `completeCurrentMessage("error")` 立即清卡 | 有挂起 ask → 转入轮询（不 complete）；无 ask/查询失败 → 照旧 error |

### D2 决策时刻的后端真相（2 档）
- P-ask：`GET pending-ask` 返回 ask（none/short 均可；required 与否不影响等待语义）。
- P-none：返回 `{ask:null}`（short 已超时续跑、已在他端应答、abort/删会话、后端重启）→ 所有路径保持现有放弃行为。
- 查询本身失败（网络断）：视为 P-none（fail-safe：本来就连不上后端；现有 give-up 语义不变）。

### D3 轮询观测序列（3 档，与 D2 正交）
- O-done：某次轮询看到 assistant 落盘 → `completeCurrentMessage("done")` 清卡（现有）。
- O-parked：始终无 assistant + P-ask → 永不放弃（attempts 重置）。
- O-gone：始终无 assistant + P-none → 放弃（现有 timeout/error）。
- 顺序保证：每次 poll 先看 assistant（O-done 优先），仅在"将放弃"的决策点查 pending-ask，
  无竞态（单链 setTimeout，无并发 poll）。

### D4 挂起态提交（parked-submit，1 档 + 2 子态）
- 背景：`handleAskSubmit` 成功后靠 `tool_call_end` 清卡；SSE 已死时该事件永不到 → 卡片卡"提交中"。
- 区分信号：新增 `sseAliveRef`（send 置 true；onDone/onError/fetch-throw 置 false；新实例初始 false）。
  - sseAlive=true（正常流）：不动（等 tool_call_end）。
  - sseAlive=false（parked）：200 成功 → 清卡 + `startPollingForAssistantReply(sid)` 等收尾；
    404（已超时/重复）→ 照旧清卡（现有）。
- 不用 `streaming` 做区分：R2/R4 挂起态 streaming 仍为 true（Stop 可见、输入禁用——这正好是想要的）。

### D5 挂起态放弃（abort，1 档）
- 挂起轮询中点 Stop：`apiAbortChat` → 后端 abort  turn → ask 被 reject → 下次 give-up 决策点
  查到 P-none → 放弃。无残留轮询（`cancelPolling` 现有；R4 延迟启动需防"stop 后复活"，见 D6-race-2）。

### D6 时序/竞态（高风险，必覆盖）
- race-1：give-up 决策点恰好 assistant 已落盘 → O-done 优先，pending-ask 查询根本不发生。
- race-2：R4 的 `GET pending-ask` 在 flight 中用户点了 Stop/切了会话 → resolve 后必须复核
  `streamingSessionIdRef`/`controller.aborted`，否则会复活已取消的轮询。
- race-3：short 档在轮询期间后端超时续跑 → ask 变 P-none，turn 继续跑完 → O-done 收尾（不丢东西，
  只是用户错过答题——超时语义本就如此）。
- idem-1：重复 `tool_call_start(ask_user)`（重发事件）→ `setPendingAsk` 幂等覆盖，无双卡。
- empty-1：`GET pending-ask` 返回 ask 但字段非法 → `parseAskUserArgs` 风格校验，非法则视为 P-none。
  （复用既有解析？pending-ask 直接来自后端 payload，理论上合法；防御性：缺 question 则 P-none。）

## 用例清单（映射到维度，每例一条独立路径）
- T1 [R1] remount 恢复卡片（已存在，绿，回归）。
- T2 [R2×P-ask×O-parked] 耗尽后保留卡片（已存在，红→绿）。
- T3 [R2×P-none×O-gone] 无 ask 照旧放弃+清卡（回归，始终绿）。
- T4 [R2×P-ask→O-done] keepalive 后 assistant 出现 → done+清卡（红→绿）。
- T5 [R4×P-ask] onError 转轮询、卡片保留（红→绿）。
- T6 [R3] F5 fresh-mount 重建卡片（回归，始终绿）。
- T7 [D4×parked] 提交成功 → 清卡+轮询等收尾（红→绿）。
- T8 [D5] 挂起轮询中 Stop → abort+清卡+无复活轮询（新行为，绿）。
- T9 [race-2] R4 查询在 flight 中 Stop → 不启动轮询（绿）。
- T10 [D2-失败] pending-ask 查询失败 → 视为 P-none 照旧放弃（绿）。

## 实现要点（约束，不发散）
- 只改 `ChatPanel.tsx`（+ 测试文件）：poll give-up 决策点、`onError`、`handleAskSubmit`、
  新增 `sseAliveRef`。不动后端、不动 `completeCurrentMessage` 签名、不动渲染条件
  （挂起态 streaming 保持 true，Stop/禁用输入语义自动正确）。
- i18n：不新增文案（状态文案复用 `chat.reconnecting` 级别或保持现状），避免三语言 key 同步。
- 日志：keepalive 重置时 `console.warn("[ChatPanel] poll: backend ask still pending, keep waiting")`，
  与现有 `[map-debug]`/`[abort-debug]` 前缀风格一致。
