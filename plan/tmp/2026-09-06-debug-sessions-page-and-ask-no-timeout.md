# Debug 会话页 + ask 永不超时 — 方案（2026-09-06 新立）

> 替代 `2026-09-06-ask-user-timeout-mode.md` §8（那个 user-scoped `active-turns` 接口方案作废）。
> 用户口径：(1) 左边栏加 Debug 按钮，跟踪当前/后台执行的 Session，标出各 Session 执行时间，含最后一次或最后 5 次执行的 Session，执行中的可终止；
> (2) AskTo（`ask_user`）加永不超时的弹窗。另：Debug 页注意安全，不泄露 API key。

## 1. Context

* 现状 Debug 页（`packages/frontend/src/pages/DebugPage.tsx`，路由 `/debug`，`index.tsx:44`）：
  展示运行中 turn 列表、单个 `lastCompleted`、写锁快照，只读，无终止按钮，入口是设置页“关于”三击隐藏手势。
* 现状 kill 能力：单窗 Stop 只能 Q 自己 session（`ChatPanel handleStop`）；跨窗 Q 只能调
  `POST /api/chat/:userId/abort`（`chat-abort-routes.ts:16`），但用户不知道背后哪个 session 在跑。
* 现状 ask 超时：2 分钟硬编码（`shared/src/schemas/ask-user.ts:4`），LLM 无权决定。恢复 `none` 的逃生口就是本页的终止按钮。

## 2. 设计总览（复用为主，新增为辅）

* **不新建 user-scoped 接口**：所有 debug 数据继续走 token 门禁的 `/api/debug/*`（安全 §6），
  终止复用现有 chat abort 接口（session 作用域、无需 token）。
* 后端新增仅 1 处：`TurnRegistry` 最近完成环形缓冲（现只有单槽 `lastCompleted`，`turn-registry.ts:176,311-318`）。
* 前端改动：Debug 页加“最近完成（≤5）”区 + 每行终止按钮；左边栏加 Debug 入口按钮（走现有 token 流程）。

## 3. 改动清单

| # | 文件 | 改动 |
|---|---|---|
| 1 | `packages/backend/src/services/debug/turn-registry.ts` | `recentCompleted: CompletedTurn[]` 环形缓冲，**上限 3（2026-09-06 确认）**；`endTurn` 时 unshift + 截断；新增 `recentCompletedTurns(n=3)`（防御性拷贝）；`lastCompletedTurn()` 保留（返回 `[0]`，兼容 `/api/debug/turns` 老客户端与现有单测语义） |
| 2 | `packages/backend/src/routes/debug-routes.ts:189-206` | `GET /api/debug/turns` 响应加 `recentCompleted: DebugCompletedTurn[]`（只加字段，老前端忽略）。**标题 join 做（已确认）**：给每个 turn 附 `session_title`（只读读会话索引，不写；无标题/读失败回落短 id，不阻断） |
| 3 | `packages/frontend/src/services/api/debug.ts:81-107` | 类型加 `recentCompleted`（+ 可选 `sessionTitle`）；`turns()` 透传 |
| 4 | `packages/frontend/src/pages/DebugPage.tsx` | “最近完成的 Turn（≤3）”区（复用 `CompletedTurnView` 列表渲染）；运行中表格每行加“终止”按钮 → **二次确认（已确认，仿 SharedOverlays confirm 样式）** → `apiAbortChat(userId, sessionId)`（`services/api/chat.ts:283` 已有）→ 刷新列表；轮询间隔保持现状 |
| 5 | `packages/frontend/src/components/LeftSidebar/LeftSidebar.tsx` | 加 Debug 图标按钮（`onDebugClick`，仿 Help 行 `224-234`）。点击逻辑：经 `debugApi.token()` 取 token；null → 提示 dashboard 未启用（复用 DebugPage disabled 文案）；有 → 新标签开 `/debug?token=`（复用 `AboutSection` 三击的打开方式，不自创） |
| 6 | 移动端 | **`MoreActionSheet` 加 Debug 一行（已确认）**；`SharedOverlays` 不动（Debug 是独立整页路由，非 overlay） |
| 7 | `packages/frontend/src/i18n/{zh-CN,en-US,zh-TW}.json` | `sidebar.debug`、`debugPage.terminate/terminateConfirm/recentCompleted/disabledHint` |
| 8 | ask 永不超时（§5） | `timeout_mode: short\|none`，默认 `short` |

## 4. 终止语义

* 按 session 终止（`abortByUserSession`，在跑+排队一起 Q，正合“这个会话别跑了”语义）；traceId 级单杀不做（无此需求）。
* 被 Q 的窗经现有收敛回到 idle（自己 SSE 的 error+done / revision 轮询），无需跨窗通知。
* 切会话依然不 abort（现状保持，只在方案文档里写明，不改行为）。

## 5. ask 永不超时（`timeout_mode` 精简版）

> 2026-09-06 确认：默认 `short`；**超时时长与终止语义由 LLM 自己确认**（见本节末“LLM 自主确认”）。

* `shared/src/schemas/ask-user.ts`：新增 `AskUserTimeoutModeSchema = z.enum(["short","none"])`；
  `AskUserArgsSchema`/`AskUserPayloadSchema` 加 `timeout_mode`（optional，default `short`；老录制无字段回落，行为零变化）。
  `short` = 现状 120s；`none` = 不设 timer（abort 监听照常，见 `ask-user-tool.ts:168-176`）。
* `ask-user-tool.ts`：按 mode 设 timer（`none` 跳过 `setTimeout`，`PendingAsk.timer` 改可选）；
  `inputSchema` 加 `timeout_mode` 描述（考题/一道一做用 `none`，快速确认用默认；`none` 会一直等，可在 Debug 页终止）；
  `ASK_USER_PROMPT`（`context-prompts.ts:523-533`）追加 2 句。prompt hash 变 → `guided-learning-hash.test.ts` 更新预期，旧录制按 mixed-cache 重录。
* 前端：`AskUserPayload` 加字段；`parseAskUserArgs` 透传（缺省 `short`）；`AskUserCard` 在 `none` 时示“不限时，等你作答”（i18n）；**不加前端倒计时**。
* `long` 档本次不做（用户口径只要永不超时；以后要加只是多一个常量+映射，不返工）。
* **LLM 自主确认（已确认要求）**：
  - 超时时长由 LLM 传参决定：tool 描述写明 `short`=120 秒、`none`=永不超时及各自适用场景（考题/一道一做用 `none`），由 LLM 按任务自主选择， prompt 只给选择指引、不代选。
  - 超时/终止结果必回流 LLM 由其确认：`timed_out` 经 `toModelOutput` 明确告知“已超时、请选最优继续并向用户说明”（沿用现状文案）；
    用户终止（abort）则 turn 以 `interrupted` 落盘，历史对 LLM 可见，下一 turn 由 LLM 向用户确认收尾（如“Q1 已取消，要重出吗”），不静默吞掉。

## 6. 安全红线（本次硬要求）

1. **门禁不变**：Debug 按钮只是把隐藏手势变成可见入口，不绕过 `DEBUG_TOKEN`；未设置时按钮置灰/hint，不开页。
2. **不新增密钥暴露**：`llm-config` 保持现状脱敏（`apiKeySet` 布尔 + `redactApiKey`，`debug-routes.ts:219-235`），本次不碰；
   `turns` 响应只加时长/状态/标题类字段，禁 apiKey/secret/完整 baseUrl/prompt 全文。
3. **不返回 traceId 给终止流程以外的用途**：终止按 `session_id` 调 chat abort（key 含 userId，跨户天然 miss）；
   展示层沿用现有 trace 链接（已在 token 门禁内），不新增。
4. **`userMessagePreview`（50 字）与题面 preview 都是用户自己的聊天内容**，仅 token 门禁后可见；recent-5 同理。
   虽是用户自己的数据，路由层仍只读自己权限内的会话索引做标题 join，失败静默回落，不抛 500。
5. **跨户隔离**：`/api/debug/*` 是共享 token（预先存在的全局可见性，不扩大）；chat abort 按 `(userId,sessionId)` 寻址，
   他人 sessionId 配自己 userId 只会 miss（`aborted:false`），写单测锁死该行为。
6. **URL token 卫生**：沿用现状（`?token=` + sessionStorage，不记 localStorage），新入口不自创传 token 方式。
7. **安全用例必写**：无 token 调 debug 接口 403；kill 跨户 miss；`llm-config` 响应无 `api_key` 全文字段；
   `turns` 新增字段无密钥类 key（白名单断言）。

## 7. TDD 用例（初拟）

* TurnRegistry：`endTurn` 进环形缓冲；超 5 截断保最新；`lastCompletedTurn()` 仍为最新（兼容）；防御性拷贝（改返回不污染内部）。
* debug-routes：`turns` 含 `recentCompleted`（mock registry/真单例二选一，仿现有 debug 测试）；无 token 403（已有则复用）。
* DebugPage：recent-3 渲染；空态；终止按钮二次确认后调 `apiAbortChat` 并刷新；无 sessionId 的 turn 行不渲染终止按钮。
* ask（沿用超时方案用例集，减去 `long`）：缺省 `short`；`none` 不超时仍可答、可 abort；payload 回带 mode；prompt 含指引；
  LLM 自主确认用例：`none` 超时结果文本含“永不超时/一直等待”语义、`timed_out:true` 文本要求 LLM 说明选择、`interrupted` 落盘后历史可查。
* 安全（§6.7）。

## 8. 验证

```
npm run build -w @knowledge-world/shared && npm run build -w @knowledge-world/backend && npm run build -w @knowledge-world/frontend
node scripts/test.mjs smoke
```
* 手工：起后端 → 开两窗同一用户先后发长任务 → 左边栏 Debug → 看到 running/queued + elapsed → 终止其中一个 →
  对应窗回 idle，另一窗继续；ask `none` 卡片隔次日仍在（或按短等待+pending 查询验证无 timer 即可，不真等）。
* 不碰打包文件，不触发 packaged-e2e。real-LLM：ask `none` 加一个 `test-real` 用例（Agent 行为变更按规范必须），`test:real:record` 录制。

## 10. 实施记录（2026-09-06 已落地，未提交）

* 流程：dev-with-tdd-review（基线绿 → 失败测试 → 实现 → 隔离 review → smoke）。
* 失败测试红态：shared 6、backend 8、frontend 13；实现后全绿。
* 全量：shared 219、backend mock 2276、frontend 907（+2 skip 既有），`node scripts/test.mjs smoke` PASS（97s）。
* prompt hash：`sha256:da7b…0094e`（工具集形状变化，注释已登记）。
* 隔离 review 修了：W1 debug-routes.ts 编码污染（已从 git 恢复重做，diff 48+/1-）、W2 路由透传断言、W3 白名单纳 lastCompleted、W4 mock 端到端锁定 timeout_mode、W5 join 失败 logWarn、W6 open-debug 单测、S1 单拷贝、S3 终止中禁用其他终止钮、S4 分钟数与常量同源、S6 弹窗拦截报 failed、S7 删会话清 turn+ask（新测 `chat-session-delete-cleanup.test.ts`）。
* 已知缺口：真实 LLM 通道环境性不可用（RegionError），`ask-user-quiz-no-timeout-real` 只走了 only-cached skip 路径；通道恢复后跑 `test:real:record` 补录制。一次误跑全量 record 污染了 52 个录制文件，已全部 `git checkout` 回滚 + 删除空录制（`git status` 已确认干净）。
* 未提交：等用户手动验证后再按提交流程走（commit→rebase→smoke→amend→push）。

## 9. 待你确认（2026-09-06 已全部答复归档）

1. recent 留几个？→ **3** ✅
2. session 标题 join 做吗？→ **做** ✅（“教案”见下）
3. 终止按钮要二次确认吗？→ **要** ✅
4. 移动端入口放 More 菜单可以吗？→ **可以（Modal 样式的 More 菜单）** ✅
5. ask 默认 short，考题由 LLM 选 `none`，超时/终止语义 LLM 自己确认 → ✅（§5 末已展开）
