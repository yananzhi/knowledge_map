# Phase C Step-2 正交设计（T6 派生 + T7 分组 + T8/T14 端点 + T10 脚本）

## 1. 正交维度 → case 落点

| 维度 | 取值 | case |
|---|---|---|
| 会话状态 | 新会话 / 老数据（legacy）/ 无会话桶 | E2E（新）、COMPAT（老）、TC-M7-12（_no-session） |
| 派生层状态 | 新鲜 / 落后（事实新增行）/ 损坏（坏 JSON→.bak 重建）/ ver 不符（999→丢弃）/ 缺失（删文件→自愈） | TC-M7-5（四态全覆盖） |
| 端点形态 | 单会话（T8）/ 全量列表（T14） | E2E（单）、T14（列表 + unattributed_files） |
| turn 数 | 0（空会话）/ 1（prefixStable null）/ 多（prefixStable 非 null） | TC-M7-13（1 vs 2） |
| group-by | session/agent/turn（三分组）× trace 默认 | T10（默认逐字节同 trace；其余显式） |
| 守卫 | 无 token→403 / 非法 userId→400 | T8 路由单测 |
| 失败 훌 | turn-end 派生写失败 → turn 照常 done | chat-send 钩子 fail-soft（单测：mock 派生抛错不断流） |

## 2. T6 service（`services/cache-stats-service.ts`）

- `CACHE_STATS_VER = 1`；布局 `{dataDir}/{userId}/cache-stats/{sessionId}.json`（§2.3 原样）。
- `rebuildSessionStats(dataDir, userId, sessionId)`：`listAgentFiles` → `readAgentFile`
  → header 定归属（`session_id` 缺席 → `_no-session` 候选；legacy 文件跳过，D4）
  → `groupStepFinishRows`（T7）→ `atomicRename` 整份发布。
- `readSessionStats`：缺失/ver 不符/坏 JSON（→`.bak.<stamp>`）/水位落后 → 重建后返回。
  水位检查 = 快扫（文件数 + 总行数 Hoffman：只读行数不 parse）vs `seq`；不等即落后。
- `listSessionSummaries`：headers 首行扫出全部 session_id ∪ 已有派生文件（缺失的懒建）；
  `unattributed_files` = `traces/*.jsonl` 直属文件数（legacy，天然无 header）。
- 写时机：`chat-send-routes` turn 收尾（replayLog 后，`activeSessionId` 非空才写，
  try/catch fail-soft，`req.log.warn` 留痕）；后台 batch 行经读端点懒补（水位语义覆盖）。
- gitignore：`GITIGNORE_CONTENT` 加 `cache-stats/`（加法；137-138 行自动同步旧目录）；
  根 `.gitignore` 已覆盖 `packages/backend/data/*`（§10-7 关闭）。

## 3. T7 分组（aggregate 模块扩展，不动 `summarizeStepFinishRows`）

- `groupStepFinishRows(rows)` → `{ byAgent: Map<agentId, {rows, header?}>, byTurn: Map<key, rows> }`
  + 每组复用 `summarizeStepFinishRows` + `output` 求和（`usage_output` 有限数）。
- turn 代表 prefix = 组内首个非空 `assembly_prefix_hash`；turn 排序按 `turn ?? ∞`；
  `prefix_hit[0] = null`，其余与前一 turn 代表值比。
- TC-M7-13：同会话 2 turn 同 system → 代表值相等 → rate 非 null；单 turn → null。

## 4. T8/T14（`debug-routes.ts` 加法）

- `GET /api/debug/cache-hit?userId=&sessionId=`：无 token→403（`authorized` 复用），
  `isValidUserId`→400；有 sessionId → `readSessionStats` 全视图；无 → `{sessions[], unattributed_files}`。
- 响应体即 §2.3 文件内容（单会话）；列表行 `session_id/requests/cacheRead/input/hitRate/cache_rows/updated_at`。

## 5. T10（脚本加法，默认逐字节不变）

- `--group-by session|agent|trace`（默认 trace）：name 取 basename（现状）/ header agent_id /
  header session_id（legacy 无 header → `unattributed` 组）。
- 锁定测试：默认输出 === `--group-by trace` 输出（逐字节）；另备 agents/ 小夹具测 session 分组。

## 6. E2E / COMPAT 后端拆分（与 D 的边界）

- 后端（本阶段）：派生文件存在、总数=节点和、agents≥4 父链对、turns=2、hitRate/cache_rows、
  debug 端点结构；**用户态端点一致性留 Phase D**（端点本身是 D 的）。
- E2E 不走 `runRealCase`（回放只覆盖 run1/run2，后台 planner/sub 仍要真 LLM）；
  走 `executeAgentFlow` 直驱 + 三 mock（main/planner/sub，usage 显式），planner 派 3 个 explore 子任务。
- COMPAT：手写 legacy seed（step_finish 行 + 一行坏 JSON）；旧路由 200 字节一致；
  列表 `unattributed_files ≥ 1`；`rebuildSessionStats` 跳过 legacy 不抛错。

## 7. 红线重申

`done`/transport/`listSessions` 不动；`hitRate` 公式不动；`CURRENT_DATA_VERSION` 不动；
gitignore 改加法；派生层永不阻塞读（全路径 fail-soft + 重建）。
