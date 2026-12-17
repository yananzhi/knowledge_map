# B3b 正交场景设计：agent-flow 双 run 手术

> 日期：2026-09-08 ｜ 范围：B3b（`executeAgentFlow` 内双 run；路由层不动，B4 才翻转）
> 改动：`agent-flow.ts`（+input两字段 + run1接线 + 持久化后委托点 + run2工具/系统/防重append）

## 设计决策（冻结）

1. `AgentFlowInput` 加：`skillBatch?: boolean | SkillBatchFlowOverrides`（run1 接线；`true`=生产，对象=测试注 planner/sub mock，
   沿用 introModelOverride 等 *ModelOverride 惯例）；内部 `skillBatchActive?: "batch"`（run2 标记，外部勿传）。
2. run1 工具 = `createAgentTools(..., skillBatch: on ? {batchJobDeps, onSkillActivated: record} : undefined)`；
   run2 工具 = base + `makeBatchJobTools(batchDeps)`（batchDeps 复用同字段构造，parentSessionId=effectiveSessionId）。
3. run2 系统 = `buildSystemPrompt(...)` 后 `buildNextRunSystem(system, [BATCH_SKILL])`；
   `prepareStep` 的 mapDirty 刷新分支同样条件追加（否则 run2 中途掉 section）。
4. 委托点：run1 持久化 assistant 消息后、title 之前。若 `skillBatch && !skillBatchActive && activated含batch && !abort` →
   `yield* executeAgentFlow({...input, skillBatch: false, skillBatchActive: "batch"})` 后 return（title/guidance/done 只由 run2 发）。
5. 防重复 append：用户消息持久化以 `!input.skillBatchActive` 为条件（run2 跳过；run2 历史经 session 读到 run1 消息 = P0 历史携带）。
6. 无限递归不可能：run2 的 `skillBatch=false` 使委托条件恒假；run2 无 activate_skill 工具。
7. `batchMode=true` 优先（早返分支不动，skillBatch 被忽略；双轨 fallback 期语义）。
8. 路由层（chat-send）不动：生产默认关，录制 hash 零影响；B4 才接路由 + 翻转 + 重录。

## 正交维度

| # | 维度 | 取值 | 说明 |
|---|---|---|---|
| D1 | 无激活 | 单assistant消息 + 单done（与关一致） | 零扰动轴 |
| D2 | 激活委托 | 双assistant消息 + SSE含activate/start + 单done | 委托轴 |
| D3 | 消息形状 | session user消息恰1条；run2读到run1内容 | 历史轴 |
| D4 | run2执行 | start成功 + 后台poll到completed | 执行轴 |
| D5 | 终止性 | abort不委托；run2不递归（done计数） | 安全轴 |
| D6 | 旧分支 | batchMode+skillBatch→旧编排分支 | 互斥轴 |
| D7 | 真机 | real-LLM e2e一例 + 录制（test-real） | extra phase #4 |
