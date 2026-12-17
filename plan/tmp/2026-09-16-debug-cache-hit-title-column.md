# 2026-09-16-debug-cache-hit-title-column.md — Debug 页会话缓存命中率加「会话标题」列

## 0. 背景（一句话）

用户反馈：DevOps（Debug）页「会话缓存命中率」Section 第一列只有 Session ID，无法对照是哪个会话。
需求：在 session 列旁加一列会话标题（title），无标题显示 `—`。

## 1. 现状锚点（已实测，未改代码）

- 后端列表端点：`GET /api/debug/cache-hit?userId=...`（`packages/backend/src/routes/debug-routes.ts`
  T8/T14 处理器）→ 调 `listSessionSummaries(dataDir, userId)`（`services/cache-stats-service.ts`），
  行结构 `{session_id, requests, cacheRead, input, hitRate, cache_rows, updated_at}`，**无 title**。
- 标题数据源：`ChatService.readIndex(userId).sessions[]`（`SessionMeta.title?`，`packages/shared/src/schemas/chat.ts:99-108`，
  optional，无标题会话/老会话缺失）。
- 前端：`debugApi.cacheHit` 类型 `DebugCacheHitListResponse`（`services/api/debug.ts`）；
  表格组件 `CacheHitView`（`pages/DebugPage.tsx`，非导出本地函数），表头
  `session/requests/cacheRead/input/hitRate/cache_rows`。
- 约束：`cache-stats-service.ts` 头部有 import 规则——只碰 trace/aggregate/atomicRename/logger，
  **不得 import ChatService**（防循环依赖）。标题 join 必须发生在路由层或前端，二选一。

## 2. 方案（决策：路由层 join，前端只加列）

- 后端（`routes/debug-routes.ts`，列表分支）：`listSessionSummaries` 返回后，用
  `new ChatService(dataDir).readIndex(userId)` 建 `id→title` 映射（仅非空 title 入表），
  行展开为 `{...s, title: map.get(id) ?? null}`。index 读取失败 → logWarn 后全 null（fail-open，
  不 500）。`_no-session` 桶恒 null。
  - 不动 `listSessionSummaries` 签名/返回（service 规则不变，单会话 T8/T13 形态不变，
    TC-M7-11 parity 不受影响）。
- 前端（`services/api/debug.ts` + `pages/DebugPage.tsx`）：类型加 `title: string | null`；
  `CacheHitView` 表头 `session` 后加 `title` 列，单元格 `s.title ?? "—"`。
- i18n：Debug 页硬编码中文表头（既有风格），`title` 直接写「标题」，不加 i18n 键。
- 不做：单会话端点（T8/T13）不加 title（Debug 页列表是唯一诉求，保持形态稳定）；
  不做标题搜索/排序。

## 3. 用例清单

| 编号 | 断言 | 文件 |
|---|---|---|
| TITLE-1 | 列表：index 有标题的会话行 `title` 等于标题；无标题会话/`_no-session` 行 `title` 为 null | `backend/src/routes/cache-hit-routes.test.ts` 追加（seed 时 `createSession(USER, {title})`；createSession 签名 `(userId, opts?: {nodeId?, title?})`，见 chat-service.ts:137） |
| TITLE-2 | 旧快照兼容：只有派生文件、index 无此会话 → 200 且 `title: null`（不 404，列表无 404 规则） | 同上文件 |
| TITLE-3 | 前端：含 title 行渲染标题；null 渲染 `—` | `CacheHitView` 加 `export` + 新 `pages/DebugPage.cache-hit.test.tsx`（mock 数据直 render，不经过 poll；沿 DebugPage.test.tsx 的 vitest + testing-library 模式） |

## 4. 验证（改良版：smoke + 显式）

```bash
npm run build -w @knowledge-world/backend
node --import tsx --test src/routes/cache-hit-routes.test.ts          # 显式（含 TITLE-1/2）
cd packages/frontend && npx vitest run src/pages/DebugPage.cache-hit.test.tsx src/pages/DebugPage.test.tsx
node scripts/test.mjs smoke
```

DEV 真机：重启后端 → `GET /api/debug/cache-hit?userId=default&token=test123` 看 title 列 →
Debug 页目视截图。

## 5. 回滚 / 冲突提示

- 回滚：路由层删 join（3 行级），前端删一列 + 类型一字段；service 层零改动。
- 与另一 session 的潜在冲突（其在改代码，先打招呼再动手）：
  - `routes/debug-routes.ts`（import 区 + cache-hit 处理器尾部）；
  - `services/api/debug.ts`（`DebugCacheHitListResponse` 接口）；
  - `pages/DebugPage.tsx`（`CacheHitView` 函数）；
  - `routes/cache-hit-routes.test.ts`（追加用例）。
  动手前 `git pull --rebase` 确认以上文件无他人未 push 改动；若有，先合再改。
- 工作量：~0.5h（含 smoke）。
