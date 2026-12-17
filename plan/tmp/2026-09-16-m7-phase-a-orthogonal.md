# M7 Phase A 正交设计：事实与归属（T0–T3）

> 日期 2026-09-16。母设计：`docs/全面skill化/4. 基础设施详细设计/M7-*.md` + `M7/phase-A.md`。
> 本阶段只动事实层与归属层，不碰 usage 采集、不碰聚合、不碰 UI。

## 0. T0 根因（已定位，待 TDD 红测试确认）

- 接线存在：`orchestrator.ts:285`（`buildToolCtx` 造 `rootSpan`）→ `:208` 透传；
  `orchestration-tools.ts:390-404`（review 路径）；`dispatch-child-tool.ts:226-227`
  （从 ALS 取当前 span）。
- 断点：`agent-flow.ts` 全文件**零 `runSpan`/`rootSpan`**——主 turn 从不在 span 上下文里跑，
  `dispatch_child` 时 `currentSpan()` 必为 undefined → `childTrace` undefined → 孤儿。
  与实测一致：22/22 子 trace 文件 `depth=0`、0 行 `parent_span_id`。
- 修法：主 turn（run1）在 `runSpan(rootSpan(traceId), …)` 里跑。一处改，两处好：
  主行自带 span 字段 + dispatch_child 的 ALS 读取成功。
  （`runner.test.ts:142` 已有"传入 parentTraceCtx 即带嵌套字段"用例，机制本身是对的。）

## 1. 正交维度

| # | 维度 | 取值 |
|---|---|---|
| D1 | agent 种类 | main / sub |
| D2 | header 状态 | 新文件（懒写） / 已有 header（幂等） / legacy 无 header |
| D3 | 并发 | 单 append / 并发 append（双 header 互斥） |
| D4 | 索引状态 | 命中 / 缺失（回落 legacy） / 损坏（回落 + 不 500） |
| D5 | session 有无 | 有 session / 无 session（`_no-session` 雏形，只落字段不聚合） |
| D6 | turn 归属字段 | `session_id` 用 `effectiveSessionId`（修 `stream_start` 入参 bug） |

D2×D3 是高风险组合（header 幂等）；D4 缺失/损坏是异常路径；D5 无 session 是空值；
D2 legacy 是向后兼容。

## 2. case 选取（维度覆盖，不数数）

| 编号 | 覆盖维度 | 断言 |
|---|---|---|
| T0-RED（先红） | D1=sub 链路 | mock 批量派发一次 → 子 trace 行含 `parent_span_id` 且 `depth===父+1`（修前应红） |
| TC-M7-1 | D2 新/已有 × D3 单/并发 | 同一 agent 连续 append 只有首行 header；并发 append 不产生两条 header |
| TC-M7-2 | D1 main+2sub × D5 有 | 写入序列 → `agents[]` 的 `parent_agent_id` 正确、`root_session_id` 一致 |
| TC-M7-6 | D2 legacy × D4 缺失 | 只有旧文件时路由 200 回落 |
| TC-M7-8 | D4 缺失/损坏 | 删索引可重建一致；损坏回落不 500 |
| T3-字段 | D5 有/无 × D6 | mock 普通 turn → `step_finish` 行带 `session_id`（= effectiveSessionId）；`stream_start` 同 |

高风险加边界：并发 header（D2×D3）、索引损坏（D4）、无 session（D5）各已有非法/边界 case；
空文件/空行（legacy 空 trace）由 `readTraceLog` 现有行为覆盖，不新增。

## 3. 实现清单（Step 4）

1. `agent-flow.ts`：run1 包 `runSpan(rootSpan(traceId))`（T0）；`stream_start` 改
   `effectiveSessionId`；`step_finish` 补 4 字段（T3，经 ALS/参数注入）。
2. `trace.ts`：agent 文件写入器 + header 懒写 + `turn_trace_id` 透传；`appendTraceLog`
   签名不变（T1）。
3. `_index.jsonl` 追加 + `readTraceLog` 双路 + `scripts/rebuild-trace-index.mjs`（T2）。

## 4. 验证（Step 6，改良版）

`node scripts/test.mjs smoke` + `node --test <本阶段新增文件>` 显式跑。
快用例顺手进 `smoke.manifest.json`。归档 `plan/tmp/milestone-smoke-m7-A.log`。
