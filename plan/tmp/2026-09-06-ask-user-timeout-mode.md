# ask_user 超时可控 — 方案（2026-09-06）

> 状态：方案待确认，未开工。前置阅读：`plan/tmp/2026-09-05-ask-user-tool.md`（原正交设计）。
> 用户原话：一道一做弹 Q1，没点就自己关了；考题类提问明显不需要超时；问 AskTo 有没有不超时，或 LLM 自己决定是否超时。

## 1. Context（为什么改）

* 现状：`ask_user` 超时 2 分钟硬编码（`packages/shared/src/schemas/ask-user.ts:4` `ASK_USER_TIMEOUT_MS`），LLM 入参无超时字段，LLM 决定不了。
  生产装配 `packages/backend/src/agents/tools/index.ts:96` 为 `makeAskUserTools(ctx)`，`opts.timeoutMs` 只给测试用。
* 超时链路（后端驱动，前端无 timer）：
  `ask-user-tool.ts:177-182` `setTimeout` 到点删 `pendingAskMap` + `resolve({timed_out:true})`
  → `215-221` 成功返回 + `toModelOutput:240-246` 指示 LLM 自动选最优
  → SSE `tool_call_end` → `ChatPanel.tsx:1049-1051` 清 `pendingAsk` 收卡；`handleAskSubmit:437-442` 发现后端无挂起也清卡。
  `AskUserCard.tsx` 全文件无 `setTimeout`，故意不设前端倒计时。
* 考题场景冲突：做题思考 >2 分钟正常；超时后 LLM“自动选最优继续”等于替用户答了，Q1 作答机会丢失。
  `required` 只管“能否点跳过”，管不了超时；`quiz-tools.ts` 只有评估/抽题，提问本身走 `ask_user`，无独立通道。
* 超时当初为什么存在（删不得，只能加选项）：`execute` 是内存 Promise 挂起，同 turn 续跑，
  `pendingAskMap` 纯内存不落盘；无超时会永久持有 `ToolExecutionQueue` 槽位（`wrapTool.ts:54,181`
  串行 `enqueue`，`ask-user-review.test.ts:57` 专门防泄漏）、永久占 SSE 连接、
  且整个 turn 拿着 per-user 写锁（`chat-send-routes.ts:186-196`“一旦拿到锁就 runs to completion with no execution timeout”），
  加上 backend 重启/手机休眠/代理掐长连接，挂起的 ask 永远醒不来。

## 2. 方案对比（推荐 A）

| 方案 | 形状 | 优点 | 缺点 |
|---|---|---|---|
| **A（推荐）：`timeout_mode` 三档枚举** | `short \| long \| none`，默认 `short` | LLM 易理解（比毫秒数靠谱）；校验简单；prompt 一句话讲清；`none` 语义显式 | `long` 具体分钟数要定一个数 |
| B：`timeout_ms` 数字 | LLM 传毫秒，可选 cap | 灵活 | LLM 数字幻觉（传 999999999/负数/0 歧义）；每档都要解释分钟换算；校验+cap+文档都更啰嗦 |
| C：单独立 quiz 提问工具 | `ask_quiz_question` 常驻卡 | 与确认类彻底隔离 | 重复整套卡片/路由/payload/测试；LLM 要在两个相似工具间选，更易选错 |

推荐 A：考题/一道一做用 `long` 或 `none`，快速确认/风险操作保持默认 `short`。

* `short` = 现状 120s（不动）。
* `long` = 建议 30min（`1_800_000`，常量新增）。备选 15min，待确认（§7 Q1）。
* `none` = 不设 `setTimeout`，永不 `timed_out`；abort/Stop/切会话/后端重启仍可结束等待（见 §4）。

## 3. 改动清单（只列文件，不改代码）

| # | 文件 | 改动 |
|---|---|---|
| 1 | `packages/shared/src/schemas/ask-user.ts` | 新增 `AskUserTimeoutModeSchema` + `ASK_USER_LONG_TIMEOUT_MS`；`AskUserArgsSchema` / `AskUserPayloadSchema` 加 `timeout_mode`（optional + default `short`，老数据/老录制无字段自动回落 `short`，行为零变化） |
| 2 | `packages/backend/src/agents/tools/ask-user-tool.ts` | 新增纯函数 `resolveTimeoutMs(mode)`（可单测）；`execute` 按 mode 设 timer，`none` 不设 timer 但**保留 abort 监听**；`PendingAsk.timer` 改可选，`_clearPendingAsks`/`resolveAskResponse`/`rejectPendingAsksForSession` 判空清理；`inputSchema` 加 `timeout_mode` 描述（何时用 long/none + 代价）；`description` 加一句超时档说明；`toModelOutput` 不变（`none` 永不进 `timed_out` 分支） |
| 3 | `packages/backend/src/agents/context-prompts.ts:523-533` | `ASK_USER_PROMPT` 尾部追加 2~3 句：默认 short；出题/练习/需思考用 long/none；none 会一直等用户。**注意：动 BASE prompt 会变 hash**（§5） |
| 4 | `packages/frontend/src/services/api/chat.ts:228-237` | `AskUserPayload` 加 `timeout_mode`（与 shared 对齐） |
| 5 | `packages/frontend/src/components/ChatPanel/ChatPanel.tsx:111-133,1028` | `parseAskUserArgs` 透传 `timeout_mode`（缺字段默认 `short`，兼容旧 SSE 事件）；其余接线不动 |
| 6 | `packages/frontend/src/components/AskUserCard/AskUserCard.tsx` | 按 mode 显示提示（`none` 示“不限时，等你作答”、`long` 示“长期有效”），新增 i18n keys；**不加前端倒计时**（保持后端单一真相源） |
| 7 | `packages/frontend/src/i18n/{zh-CN,en-US,zh-TW}.json` | `chat.askUser.noTimeoutHint / longTimeoutHint` 三语 |
| 8 | 路由 `chat-ask-routes.ts` | 大概率零改动（`GET pending-ask` 把 payload 展开返回，mode 自动带出）；可选把 404 文案“or timed out”在 `none` 下的误导修一下（兼容起见可不修） |
| 9 | 测试（§6） | shared schema / tool / routes / 前端卡片 + prompt hash 更新 + real-LLM 新用例 |

transport/双模式：`ask-response`/`pending-ask` 都走 `transport.request` + HttpTransport `_url` 透传（desktop/server 同路，无新增 IPC），本次零 transport 改动，双模式同测 smoke 即可。

## 4. 关键语义与兜底（v1 接受，v2 再议）

1. **写锁**：turn 全程拿 per-user 写锁（`chat-send-routes.ts:192-196`）。`long`/`none` 会延长占锁，阻塞该用户后续对话/编辑（拿锁方 60s 后 `lock_timeout` 排队提示）。
   v1 接受（考题本就是用户在线等，Stop 可逃生）；v2 如需“等回答时释放锁”另立方案（涉及 turn 状态机 surgery，本次不做）。
2. **逃生通道不变**：`none` 只是不设 timer，abort（Stop/切编辑模式）、`rejectPendingAsksForSession`、后端重启丢内存（卡片经 `loadSession:664-672` 查无挂起则不重建）都照常结束等待，不会比现状更难取消。
3. **SSE 长连接**：`long`/`none` 让 SSE 开更久，代理/浏览器闲置掐线风险上升；现有 `startPollingForAssistantReply` + `GET pending-ask` 重建卡片是现成兜底。
   实现阶段需验证是否需要心跳保活（列入验证项，不预设）。
4. **输入框**：`ChatPanel.tsx:1522 disabled={streaming \|\| pendingAsk!==null}` 保持禁用（防并行 turn 撞写锁），`none` 下 Stop 按钮必须可见可达（桌面/移动两套 Layout 分支都要验，见项目规范双套 UI）。
5. **数据版本**：新增可选字段带默认，属兼容扩展（`chat.ts:58-60` 已有 `tool_results` 先例：chat session 不在 `CURRENT_DATA_VERSION` 体系内），**不递增版本、不写 migrator**，在本文档登记即可。`AskUserAnswer.timed_out` 不动。

## 5. 连带影响（必须面对）

* **prompt hash 失效**：`ASK_USER_PROMPT` 一动，`guided-learning-hash.test.ts` 预期 hash 变，
  `test-cases/*/recorded-responses.json` 旧录制按 `mixed-cache-test` 视为无效走真实 LLM 重录。
  实现时更新 hash 预期，重录走正常流程，不批量手动改录制。
* **旧录制回放**：无 `timeout_mode` 的旧 tool input 经 zod default 回落 `short`，行为与录制时一致，可安全回放。

## 6. TDD 用例（维度覆盖，不设固定数；初拟）

* shared：`timeout_mode` 缺省→`short`；`long`/`none` 合法；非法值拒；`AskUserPayload` 同步。
* tool：`resolveTimeoutMs` 三档映射；`short` 超时复用现有（短超时注入）；`long` 映射长超时（用映射单测+短注入行为测，不真等 30min）；
  `none` 在 fake timer 推进/短等待后仍 pending（`pendingAskCount()===1`，`getPendingAskForSession` 可查）；
  `none` 下 `resolveAskResponse` 正常唤醒成功；`none` 下 abort 照常 reject 清 map；payload 回携带 mode。
* routes：`GET pending-ask` 返回含 `timeout_mode`；POST 行为不变。
* 前端：`parseAskUserArgs` 缺字段默认 `short`；卡片按 mode 渲染提示；i18n 三语 key 存在。
* prompt：`ASK_USER_PROMPT` 含 `timeout_mode` 指引。
* real-LLM（Agent 行为变更按规范必须）：`src/test-real/` 新增 quiz 风格用例（LLM 对做题应选 `long`/`none`），harness 自动应答，`test:real:record` 录制。

## 8. 新增：执行中会话对话框（Q 掉背后 Session）

> 动因：单窗只能 Q 自己的 session（`handleStop` 读 `streamingSessionIdRef/activeSessionIdRef`）；
> 网页多开时用户不知道哪个窗在跑，切会话又不 abort（`handleSessionSelect` 只 `cancelPolling+loadSession`），
> 背后 turn 占着写锁，前台窗只看到“排队中”/长期无响应，无处下手。`none`/`long` 让等待更长，此对话框是其配套逃生口。

### 为什么不复用 debug dashboard

`/api/debug/turns`（`debug-routes.ts:189`）要 `DEBUG_TOKEN`（默认关闭）且暴露 pid/路径 sees 全进程——
给普通用户用的 Q 杀通道信任等级不对。新建用户作用域、无 token 的 chat 系接口，与现有 chat 路由一致（无鉴权）。

### 后端：`GET /api/chat/:userId/active-turns`（新，`chat-session-routes.ts` 旁或新建 `chat-turns-routes.ts`）

* 数据源：`activeTurnRegistry.snapshot()`（`active-turn-registry.ts:164`，含 userId/sessionId/traceId/running/startedAt）
  按 userId 过滤 → DTO `[{session_id, status: queued|running, started_at, elapsed_sec, trace_id?,
  has_pending_ask, ask_question_preview?}]`。**必须剥掉 `controller`**（AbortController 不可序列化）。
* `has_pending_ask`/`ask_question_preview`：对每个活跃 session 调现有 `getPendingAskForSession`（内存扫，量小可接受），
  preview 取 question 前 60 字符——用户靠“Q1 题面”认出是哪个窗在挂起。
* 按 `started_at` 倒序。日志走 `req.log`（路由层规范）。
* Q 动作**复用现有** `POST /api/chat/:userId/abort {session_id}`（`chat-abort-routes.ts:16`），不新增 abort 接口。
* 单测：空列表；register 后出现并按 userId 隔离；pendingAsk 标志；abort 后消失（status→idle）。

### 前端：`RunningSessionsDialog`（新组件，走 `SharedOverlays`）

* 挂载位：`SharedOverlays.tsx`（与 Settings/History 同级）→ 桌面+移动自动两端可用。
* 入口：桌面 `LeftSidebar` 加图标按钮（`onRunningClick`）；移动 `MoreActionSheet` 加一行。
  state `runningOpen/setRunningOpen` 进 `useLayoutState.ts`，仿 `historyOpen`。
* 行为：打开时 + 每 2~3s 轮询 `apiListSessions` + 新 `apiGetActiveTurns`，按 sessionId join 出标题；
  每行：标题、状态徽（执行中/排队中）、已跑时长、挂起题面 preview（如有）、“停止”按钮 → `apiAbortChat` → 刷新列表；
  空态“当前没有执行中的会话”。被 Q 的窗经现有收敛（自己的 SSE error+done / revision 轮询）回到 idle，无需跨窗通知。
* i18n 三语 key；双端布局由 SharedOverlays 的 `isMobile` 分支处理（底部 sheet vs 居中弹窗，仿现有 confirm dialog）。
* 测试：列表渲染/join 标题/空态/停止按钮调 abort；不碰打包文件，不触发 packaged-e2e。

### 与 §3 的关系

本节与 `timeout_mode` 正交、可独立上线；但 `none` 落地前建议先有此对话框（否则无限等无全局逃生口）。
工作量约半天，后端 1 接口 + 前端 1 对话框。

## 9. 待你确认

前 4 个是 `timeout_mode` 的（同前），后 2 个是本对话框的：

1. `long` 定多少？建议 **30min**（备选 15min）。
2. 默认保持 `short`(2min) 不变，对吧？
3. `none` 是否开放给所有场景，还是只允许 quiz/练习（prompt 里约束，代码不硬拦）？建议：代码不拦、prompt 约束。
4. Q1 这种“一道一做”默认用 `long` 还是 `none`？建议：**做题用 `long`，`none` 留给明确要等的场景**（`long` 仍有兜底，不会永久占锁；`none` 只有用户明确不走、且接受一直等才用）。
5. 对话框入口放哪里？建议：桌面 `LeftSidebar` 加图标 + 移动 `More` 菜单加一行（仿 History）。
6. 顺序：先上对话框再上 `none`，还是两个一起？建议一起（`none` 无全局逃生口不建议单上）。
