# Phase E — 收尾（T11；T12 可选 backlog）| 预估 0.5d

## 目标（独立可验证）

- 报表脚本向后兼容；索引可重建；M7 实施记录归档，达到 §11 出口标准。

## 前置

Phase D（全部功能已落地）。

## T 项拆解

- **T11**：会话视图"未归属文件 N"展示；`scripts/rebuild-trace-index.mjs`（Phase A 已写则补测试）；
  设计文档末尾补"实施记录"段（结论 + 命令 + 数字）。
- **T12（backlog，可单独排期）**：覆盖缺口提示（未计入 usage 的调用计数），字段已留 `usage_recorded`。

## case 清单

| 编号 | 断言 |
|---|---|
| T10 回归 | `cache-hit-report.mjs` 不带参数输出与改动前逐字节一致（比对归档输出） |
| T11 | 删 `_index.jsonl` → 重建脚本产出映射一致 |
| 最终门（本阶段执行） | `smoke` + `smoke-slow` + `pre-commit` 全绿；重跑 TC-M7-E2E 与 TC-M7-COMPAT 全量 |

## Step 6 验证命令（本阶段 = 最终门，直接全量）

```bash
node scripts/test.mjs smoke
node scripts/test.mjs smoke-slow
node scripts/test.mjs pre-commit
node --test <E2E 与 COMPAT 测试文件…>   # 最终全量确认
```

## 验收（= §11 出口标准对账）

1. Debug 真实会话三件套 + n/a 与 0 区分正确；
2. 端点结果与 `cache-hit-report.mjs --group-by session` 逐字段一致；
3. 删 `cache-stats/` 自愈；4. 旧 trace 可读且标未归属；
5. 全量绿 + `plan/tmp` 实施记录；6. 零提示词/工具/数据版本改动；
7. 聊天框状态栏 + footer 可见，老会话 `—`；`done`/`listSessions` 零变化。

## 归档

`plan/tmp/milestone-smoke-m7-E.log`（全量输出 + E2E/COMPAT 重跑输出）。
