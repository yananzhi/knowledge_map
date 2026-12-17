# Phase C — 派生与读端（T6,T7,T8,T14,T10）| 预估 2.5d

## 目标（独立可验证）

- `GET /api/debug/cache-hit` 返回会话汇总 + agent 树 + turn 明细；
  不带 `sessionId` 返回全会话列表 + 未归属计数；
- 删 `cache-stats/` 可自愈；`ver` 不符可丢弃重建；
- TC-M7-E2E / TC-M7-COMPAT 的**后端部分**绿。

## 前置

Phase A（事实层）+ Phase B（usage 入账 + 口径定稿）。

## T 项拆解

- **T6**：新 `services/cache-stats-service.ts`：整份原子替换写（复用 `atomicRename`）、
  `ver`/`seq` 语义、损坏 `.bak.<stamp>` + 重建、`_no-session` 桶；
  写时机：turn 结束（`chat-send-routes` 收尾点）+ 读端点水位落后懒补。
- **T7**：新 `services/cache-hit-aggregate.ts` 纯函数（session/agent/turn 三个 group-by），
  与 `scripts/cache-hit-report.mjs` 同源（脚本改为 import 或对照测试锁死）。
- **T8**：`routes/debug-routes.ts` 加 `GET /api/debug/cache-hit?userId=&sessionId=`
 （token 守卫同现有 debug 路由）。
- **T14**：不带 `sessionId` → 扫 `cache-stats/` 返回全会话汇总行 + `unattributed_files`。
- **T10**：`cache-hit-report.mjs` 加 `--group-by session|agent|trace`，默认 trace 输出逐字节不变。

## 正交维度（Step 2 展开用）

会话状态（新/老/无会话桶）× 派生层状态（新鲜/落后/损坏/ver 不符/缺失）
× 端点形态（单会话/全量列表）× turn 数（0/1/多）× group-by 维度。

## case 清单

| 编号 | 断言 | 新增文件建议 |
|---|---|---|
| TC-M7-E2E（后端部分）⭐ | replay `m6-trigger-batch` + 1 普通 turn：`cache-stats/<session>.json` 存在；总数=节点之和；`agents[]` ≥4 且父链正确；`turns[]`=2；`hitRate`∈[0,1] 且 `cache_rows>0`；双端点一致 | `src/services/cache-stats-e2e.test.ts`（重用例：**显式跑**，不强制进 manifest） |
| TC-M7-COMPAT（后端部分）⭐ | 旧格式 seed（含坏 JSON 行）：不抛错；旧路由 200 字节一致；legacy 计 `unattributed` 不混汇总；重建跳过 legacy | `src/services/cache-stats-compat.test.ts` |
| TC-M7-5 | 删派生文件自愈；`ver=999` 丢弃重建 | `src/services/cache-stats-service.test.ts` |
| TC-M7-10 | mock 单 turn → 汇总 1 行 + ≥2 节点 | 同 E2E 文件或独立快用例 |
| TC-M7-12 | 无会话 turn 进 `_no-session` 桶 | service 单测 |
| TC-M7-13 | 同会话 2 turn → `prefixStableRate` 非 null；单 turn 为 null | aggregate 单测 |

## Step 6 验证命令（改良版：smoke + 本阶段新增用例）

```bash
node scripts/test.mjs smoke
node --test <本阶段新增的测试文件…>   # 含 E2E 回放文件，显式跑
```

快用例推荐顺手注册进 `scripts/smoke.manifest.json`；E2E 回放文件留在 smoke-slow，
最终门统一覆盖。

## 验收

1. 上表 case 全绿；2. `smoke` 全绿；3. 真机（DEV）调 debug 端点看到真实会话三件套；
   4. 归档 `plan/tmp/milestone-smoke-m7-C.log`（含 E2E 回放输出）。

## 回滚

删 `cache-stats/` 目录 + revert 新增 service/路由（纯派生 + 加法）。
