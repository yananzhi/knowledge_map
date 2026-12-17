# Phase D — 用户与 UI（T13,T15,T9）| 预估 2d

## 目标（独立可验证）

- 聊天框顶部状态栏（会话累计三数，可点开展示四桶）+ assistant footer（本轮三数）双端可见；
- Debug 页 Section（汇总 + agent 树 + turn 明细）可见；
- 老会话显示 `—`；`done`/transport/`listSessions` 契约零变化；
- TC-M7-E2E / TC-M7-COMPAT 的 **UI 部分**绿。

## 前置

Phase C（读端点可用）+ Phase B 的 T5 口径结论（`uncached` 上线与否以它为准）。

## T 项拆解

- **T13**：`GET /api/chat/:userId/sessions/:sessionId/cache-stats`（挂用户鉴权，
  非 debug token；建议新建 `cache-stats-routes.ts` 挂两套路由，共用 T7 纯函数；
  返回体与 T8 同构，agent 树可裁剪）。
- **T15**：新 `SessionStatsBar.tsx`（desktop/mobile 共用组件，一处改两端生效）+
  assistant footer 行；数据流：会话打开 GET 一次 + 每次 `done` 后 GET 一次
  （取 `turns[]` 末轮）；`hitRate === null` 整行不渲染；格式化复用 TC-M7-9 同一函数
  （紧凑 K/M、不凑 100%）；`uncached` 位预留，T5 结论允许后才填。
- **T9**：`DebugPage.tsx` 新 Section + §2.4 三条展示纪律（n/a、不凑 100%、样本量 `cache_rows`）。

## 正交维度（Step 2 展开用）

数据态（有数/n-a/老会话）× 端口（desktop/mobile）× 触发时机（打开会话/done 后刷新）
× 鉴权（用户态 401/400/404；debug token 不变）× 数字边界（999/1000 不凑整）。

## case 清单

| 编号 | 断言 | 新增文件建议 |
|---|---|---|
| TC-M7-E2E（UI 部分）⭐ | E2E 会话在状态栏/footer 显示累计与末轮数字，与端点值一致 | 前端单测（mock 端点响应） |
| TC-M7-COMPAT（显示部分）⭐ | 老会话：状态栏不渲染（或 `—`）；不崩 | 前端单测 |
| TC-M7-9 | `999/1000` 不显示 `100%`；n/a 显示 `—` | `SessionStatsBar.test.tsx` |
| TC-M7-11 | 用户态端点：无鉴权 401 / 非法 userId 400 / 无会话 404 / 正常与 debug 端点一致 | `src/routes/cache-stats-routes.test.ts` |
| 目视 | DEV 下 desktop + mobile 各看一次（共用组件但布局不同） | 人工，截图贴里程碑 log |

## Step 6 验证命令（改良版：smoke + 本阶段新增用例）

```bash
node scripts/test.mjs smoke
node --test <后端新增测试文件…>   # 显式跑
# 前端新增单测随 smoke 的 frontend 圈跑，另显式跑一次对应文件
```

快用例推荐顺手注册进 `scripts/smoke.manifest.json`（backend + frontend 区）。

## 验收

1. 上表 case 全绿；2. `smoke` 全绿；3. 双端手工目视通过（截图归档）；
   4. `git diff` 确认 `transport.ts onDone` 与 `listSessions` 响应结构零变化；
   5. 归档 `plan/tmp/milestone-smoke-m7-D.log`。

## 回滚

两处 UI 皆加法（删组件 + 删 Section 即回）；T13 删路由。
