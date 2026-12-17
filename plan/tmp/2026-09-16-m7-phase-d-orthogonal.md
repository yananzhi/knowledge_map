# 2026-09-16-m7-phase-d-orthogonal.md — M7 Phase D（用户与 UI）正交设计

## 0. 前置输入（Step 1 实测）

- 鉴权：全局 `preHandler`（app.ts:77）——auth 配置时所有 `/api/*`（除 `/api/auth/*`、`/api/debug/*` 等）
  要 cookie，否则 401。T13 挂 `/api/chat/...` 下自动继承用户鉴权，**路由内不写鉴权代码**；
  TC-M7-11 的 401 用 auth-routes.test.ts 同款 guard harness 测。
- 前端 api 层：`services/api/chat.ts` 经 `transport.request("chat:xxx", {_url})`（双模式自动兼容）；
  debug 侧 `debugApi` 同理。T13 加 `apiGetSessionCacheStats`；T9 Debug Section 加
  `debugApi.cacheHit`。
- ChatPanel 集成点：状态栏左 `{status}`（1657 行）放会话 pill；assistant 气泡内
  `MessageContent` 后（1520 行）放 footer；`completeCurrentMessage("done")`（404 行）
  是 done 后刷新钩子。`transport.ts onDone` 与后端 `listSessions` **零触碰**（验收 4 靠
  `git status` 自证）。
- i18n：`src/i18n/{zh-CN,en-US,zh-TW}.json` 的 `chat` 节加 4 个键（三语同步，英语可后补但同 PR 内补齐）。

## 1. 数据态 × 触发时机矩阵

| # | 数据态 | 触发 | 状态栏 | footer | Debug Section |
|---|---|---|---|---|---|
| D1 | 有数会话（hitRate 非 null） | 打开会话 GET 一次 | pill 累计三数，可点展四桶 | 末条 assistant 气泡挂末轮三数 | 三件套全渲染 |
| D2 | 同 D1 | 每次 done 后 GET 一次 | 数字与端点一致 | 同上（取 turns[] 末轮） | 1.5s 轮询自动跟上 |
| D3 | 无缓存字段会话（hitRate null） | 打开/done | **整行不渲染**（T15 原文） | 显示 `—`（COMPAT：不渲染或—，footer 选—不断行） | `—` + 样本量 0 |
| D4 | 老会话（无派生文件，404） | 打开 | 不渲染（404→null，同 D3） | `—` | n/a（见 T9 3.3） |
| D5 | 请求失败（500/断网） | 任何 | 静默（不渲染，不弹错） | 保持旧值/无 | 保持旧值，Header error 位已有 |

## 2. 方案（带决策）

### T13 用户态端点（后端）

- 新文件 `routes/cache-stats-routes.ts`，`GET /api/chat/:userId/sessions/:sessionId/cache-stats`。
- 鉴权：零代码（全局 guard 继承）。`isValidUserId` 非法 → 400（沿用 debug 路由同文案）。
- 404 规则：`ChatService.readIndex` 会话表无此 id **且**无派生文件 → 404（新空会话常见）；
  `_no-session` 桶豁免（恒 200，可能零行）。
- 返回体：**与 T8 全同构，不裁剪**（D 决策：裁剪省不了多少字节，反增两套 shape 的一致性负担；
  parity 测试直接 deepEqual）。
- 路由注册：查 app.ts 注册表，加一行（仿 chat-session-routes）。

### T15 SessionStatsBar + footer（前端）

- 新 `utils/cache-stats-format.ts`（纯函数，三处共用）：
  - `formatCompact(n)`：<1000 原样；≥1000 → `x.xK`；≥1M → `x.xM`（ trailing `.0` 保留，
    与后端无关，前端展示层）。
  - `formatHitRate(r: number|null)`：null → `—`；`r===1` → `100%`；其余
    `floor(r*1000)/10 + "%"`（截断非四舍五入：999/1000 → `99.9%`，0.99999 → `99.9%`，
    永不凑整出 100%；TC-M7-9 锁定）。
- 新 `components/ChatPanel/SessionStatsBar.tsx`（desktop/mobile 共用，props `{view}`）：
  `缓存 {formatCompact(input)} · 命中 {formatHitRate} · {turns.length} 轮`，点击展开第二行四桶
  （requests/cacheRead/uncachedInput/output；`cacheWrite` 显示 0 + title 注"未采集"）。
  `view==null || view.hitRate==null` → 返回 null（整行不渲染）。
- `components/ChatPanel/TurnStatsFooter.tsx`（小组件，props `{turn}`）：`本轮 {input} · 命中 {rate}`，
  turn==null → 不渲染；rate null → `—`。
- ChatPanel 接线（最小侵入）：
  - state：`cacheView`（view|null）+ `statsOpen` 由 Bar 自持。
  - 打开会话 effect（已有 activeSessionId effect，在其后追加）：`apiGetSessionCacheStats` → set，
    失败/404 → null（静默）。
  - `completeCurrentMessage` reason==="done" 后：同上再 GET 一次（best-effort，
    不阻塞 map 刷新；直接在函数尾 `void refresh()`，依赖数组加 refresh 回调）。
  - footer 挂载规则：**仅末条 assistant 气泡**（`isLastMsg && !isUser`）挂 turns[] 末轮。
    历史气泡不挂——turns[] 与历史消息无可靠 linkage，不伪造（D 决策，写进注释）。
- i18n 键（chat 节）：`cacheStats`（"缓存"）、`cacheHit`（"命中"）、`cacheTurns`（"轮"）、
  `cacheThisTurn`（"本轮"）。三语文件同步。

### T9 Debug Section（前端）

- `debugApi.cacheHit(token, userId)` + `cacheHitSession(token, userId, sessionId)`（debug.ts）。
- DebugPage 新 Section「会话缓存命中率」：poll 列表（`.catch(()=>null)`，失败 Section 显示 Empty
  不炸整页）；每行 session_id + 三数 + hitRate；点击行展开 agent 树 + turn 明细（复用
  SessionStatsBar 的 format 函数，**Debug 页不另写格式化**）。
- §2.4 三纪律：null → `—`；不凑 100%（同一 formatHitRate）；样本量 `cache_rows` 每行展示。
- 未归属行：`unattributed_files>0` 时 Section 尾注一行"未归属文件 N（老 trace）"（T11 的展示位，
  Phase D 先行落地，E 只做脚本测试+回归）。

## 3. case 清单（断言 + 文件）

| 编号 | 断言 | 文件 |
|---|---|---|
| TC-M7-11 | guard harness：无 cookie 401；非法 user 400；未知会话 404；正常 200 且与 debug 端点 totals/hitRate/agents/turns deepEqual | `backend/src/routes/cache-stats-routes.test.ts`（新） |
| TC-M7-9 | format：999/1000→`99.9%`；1→`100%`；null→`—`；1000→`1.0K`；14208→`14.2K`；999→`999` | `frontend/src/utils/cache-stats-format.test.ts`（新） |
| TC-M7-E2E（UI） | mock view（与 Phase C E2E 同数字）→ Bar 显示累计三数；footer 显示末轮；点击展开四桶 | `frontend/src/components/ChatPanel/SessionStatsBar.test.tsx`（新） |
| TC-M7-COMPAT（显示） | view=null → Bar 不渲染；turn rate null → footer `—`；不崩 | 同上文件第二 describe |
| T13-404 | 新空会话（index 有但无派生）→ 404；`_no-session` → 200 | 并入 TC-M7-11 文件 |
| 目视 | DEV desktop + mobile 各一次（截图贴 log） | 人工 |

## 4. 验收/回滚/工作量

- 验收：上表全绿 + smoke 全绿 + 双端目视截图 + `git status` 确认 transport.ts/listSessions
  相关文件零改动 + `milestone-smoke-m7-D.log`。
- 回滚：删两组件 + 一节 Section + 一路由文件 + api 函数（全加法）；i18n 键残留无害。
- 工作量：后端路由+测试 ~0.5d；前端组件+接线+测试 ~1d；目视+归档 ~0.5d。
