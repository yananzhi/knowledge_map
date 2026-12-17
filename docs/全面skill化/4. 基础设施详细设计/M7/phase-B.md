# Phase B — 采集与口径（T4,T5）| 预估 2d

## 目标（独立可验证）

- 子 agent + planner/review 的 usage 进入各自 agent 文件（`step_finish` 同构行），
  会话总计不再系统性低估；
- 口径定稿：`input_total` 是否含 `cacheRead` 实测结论写进设计文档 §10 与 UI 文案。

## 前置

Phase A（agent 文件 + 归属字段已存在，否则 usage 无处可落）。

## T 项拆解

- **T4**：`sub-agent/runner.ts` 在 step 收尾写 `step_finish`（复用 `extractCacheUsage` +
  `hashAssembly`），落**自己**的 agent 文件；`orchestrator/planner-turn.ts` 同理；
  planner/sub 的 usage 会让会话总计变大是**修对了**，同步更新对标数字说明。
- **T5（含现场确认）**：对 `usage_cache_source`（`v2-flat`/`v3-nested`）分别实测
  `input_total` 是否含 `cacheRead`：含 → 增设 `uncached_input` 并切互斥分母（对齐 DSH，
  带版本标记）；不含 → 公式不变，文档 + UI 写死"已确认互斥 + 日期/模型"。
  **T15 的 `uncached` 显示以本阶段结论为准，之前只许上三数（D13）。**

## 正交维度（Step 2 展开用）

调用类型（主/planner/sub）× 口径 source（v2-flat/v3-nested/缺席）
× 账单状态（有/无/零命中）× 字段缺失（单桶缺席行是否跳过）。

## case 清单

| 编号 | 断言 | 新增文件建议 |
|---|---|---|
| TC-M7-7 | 子 agent `step_finish` 进节点汇总与总计；`usage_recorded: true` | `src/agents/sub-agent/usage-capture.test.ts` |
| TC-M7-3 | 同批 `step_finish` 新旧读路径结果逐字段相等 | `src/services/cache-hit-aggregate.test.ts`（雏形，随 T7 补全；本阶段先锁口径函数） |
| TC-M7-4 | 无账单 → `hitRate === null`；零命中 → `0`（分开两条） | 同上 |
| T5 实测 | 各 source 下 `input_total` 含/不含 `cacheRead` 的实测数据 + 结论 | 写进设计文档 §10（文档即证据） |

## Step 6 验证命令（改良版：smoke + 本阶段新增用例）

```bash
node scripts/test.mjs smoke
node --test <本阶段新增的测试文件…>   # 显式跑，不论是否进 manifest
```

快用例推荐顺手注册进 `scripts/smoke.manifest.json`。

## 验收

1. 上表 case 全绿；2. `smoke` 全绿；3. mock 跑一次批量，子 agent 节点
   `usage_recorded: true` 且 `requests > 0`；4. §10 有 T5 实测结论；
   5. 归档 `plan/tmp/milestone-smoke-m7-B.log`。

## 回滚

新增写点皆加法，revert 对应文件即可；口径切换带版本标记可回 as-reported。
