# Phase A — 事实与归属（T0,T1,T2,T3）| 预估 2d

## 目标（独立可验证）

- 新 turn 的 trace 落到 `traces/agents/<agentId>.jsonl`（header 行 + 归属字段行）；
- 旧 `traces/{traceId}.jsonl` 只读保留，`GET /api/traces/:userId/:traceId` 响应**逐字节不变**；
- 子 agent 不再是孤儿（`parent_span_id` 落盘覆盖率从 0/22 开始涨）。

## 前置

无（M7 第一个阶段）。基线：M0–M6 已合入，`smoke` 全绿。

## T 项拆解

- **T0（P0，先行）**：`sub-agent/runner.ts` 入口对 `ctx.parentTraceCtx` 加显式断言/日志，
  用 mock 批量派发定位丢失路径（候选 `orchestrator.ts:208` / `dispatch-child-tool.ts:244` /
  `orchestration-tools.ts:404`），修在该路径。TDD 红测试先行：
  "批量派发 → 子 trace 行含 `parent_span_id` + `depth === 父+1`"（现在应红）。
- **T1**：`agents/trace.ts` 改写为 agent 文件写入器：`resolveAgentId()`（主=`effectiveSessionId`，
  子=稳定 task id，兜底 `ag_{traceId}`）+ header 懒写（文件不存在才写 + 进程内 Set 双保险）；
  `appendTraceLog` 签名不变，内部把 `traceId` 当 `turn_trace_id`。
- **T2**：`traces/_index.jsonl` 追加（turn 开始/结束写一行）+ `readTraceLog` 索引优先/legacy 回落
  + `scripts/rebuild-trace-index.mjs`（扫 header 重建）。
- **T3**：`step_finish`（`agent-flow.ts:859-865`）与 `stream_start`（`:1064-1076`）补
  `session_id`（改用 `effectiveSessionId`）、`agent_id`、`turn`、`turn_trace_id`，
  由 ALS/参数统一注入。

## 正交维度（Step 2 展开用）

agent 种类（main/sub）× 并发 append（单/并发 header 幂等）× header 有无（新/legacy）
× 索引状态（命中/缺失/损坏）× session 有无（含 `_no-session` 雏形）。

## case 清单

| 编号 | 断言 | 新增文件建议 |
|---|---|---|
| TC-M7-1 | header 懒写 + 并发幂等 | `src/agents/trace-agent-file.test.ts` |
| TC-M7-2 | 主 + 2 子写入 → `parent_agent_id`/`root_session_id` 正确 | 同上 |
| TC-M7-6 | 仅 legacy 时路由 200 回落 | `src/routes/trace-routes.test.ts`（扩） |
| TC-M7-8 | 索引删除可重建；损坏回落不 500 | 同上或独立 |
| T0 红测试 | 子 trace 行含 `parent_span_id` | `src/agents/sub-agent/runner.test.ts`（扩） |

## Step 6 验证命令（改良版：smoke + 本阶段新增用例）

```bash
node scripts/test.mjs smoke
node --test <本阶段新增的测试文件…>   # 显式跑，不论是否进 manifest
```

快用例推荐顺手注册进 `scripts/smoke.manifest.json`（下次 smoke 自动覆盖）。

## 验收

1. 上表 case 全绿；2. `smoke` 全绿；3. mock 跑一次普通 turn，
   主流程行全进 `traces/agents/`（guidance 类 turn 外调用按 M1 非目标允留自带
   traceId 的 legacy 文件，但 legacy 文件里不得有带 `turn_trace_id` 的新路由行；
   `turn_timing` 已路由进主 agent 文件）；4. 归档 `plan/tmp/milestone-smoke-m7-A.log`。

## 回滚

`trace.ts` 单文件 revert + 删 `traces/agents/`（新目录）+ 删 `_index.jsonl` 即回。
