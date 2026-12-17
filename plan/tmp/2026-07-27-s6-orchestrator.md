# S6：Orchestrator 状态机 + 串行派发

> 所属：plan/tmp/2026-07-25-long-task-orchestration-step-breakdown.md 的第 6 步
> 总设计：plan/长程任务编排-设计文档.md §2-3

## Context

S0-S5 完成了子 agent 框架（runner + 注册表 + explore/review spec）+ TaskBatch 持久化层。
S6 把它们串起来：Orchestrator 是确定性 backbone，驱动状态机 planning→running→reviewing→completed，
在决策点（Plan/Review）唤醒父 LLM（独立 planner turn，直接调 streamText，不复用 chatStream），
父 LLM 用 6 个编排工具（read_task_batch/write_subtask_spec/dispatch_pending/read_subtask_result/request_review/finalize_batch）写规格/读报告，
Orchestrator 串行派发 pending 子任务给 runSubAgent，收集结果写回 TaskBatch。

S6 边界：串行派发（无并发池，S8）、不 resume（S10）、不嵌套 dispatch_child（S9）、进度 SSE 留 S11。
S6 用现有 explore/review spec 验证编排（page-gen 是 S7）。

## 设计决策（已确认）

1. **planner turn 直接调 streamText**：不复用 chatStream/executeAgentFlow（强耦合主 chat SSE + session 历史 + title/guidance）。参考 runner.ts 模式——隔离上下文 streamText + stepCountIs + 编排工具集。
2. **编排工具走独立 makeOrchestrationTools(ctx)**：planner turn 单独构建工具集，不混入 createAgentTools（普通 agent turn 零改动）。
3. **Orchestrator 不从 chat route 启动**：被编排工具（dispatch_pending）触发。planner turn 由 Orchestrator 在决策点唤醒。chat route 只发进度 SSE（S11）。
4. **model 获取复用**：configService.getEffectiveLLMConfig(userId) + createModel(llmConfig)，子 agent 薄壳拿 LanguageModelV3。
5. **trace**：Orchestrator 用 rootSpan(batchTraceId, rootTaskId)，planner turn 用 childSpan，子 agent 已有现成模式（runner.ts:216-218）。
6. **串行派发** = `for (const task of pendingTasks) { await runSubAgent(input); }`，无并发池。
7. **进度 SSE 留 S11**：S6 验证用 trace + real 用例断言。

## 改动清单

| 文件 | 改动 |
|---|---|
| `agents/orchestrator/types.ts`（新） | OrchestratorInput/Result/PlanResult/ReviewDecision 类型；OrchestrationToolContext（含 batchId/taskService/model/llmConfigMeta/...） |
| `agents/orchestrator/orchestration-tools.ts`（新） | makeOrchestrationTools(ctx)：6 工具（read_task_batch/write_subtask_spec/dispatch_pending/read_subtask_result/request_review/finalize_batch），走 AgentToolDef 模式 |
| `agents/orchestrator/planner-turn.ts`（新） | runPlannerTurn：直接 streamText（参考 runner.ts），隔离上下文，编排工具集，childSpan trace，不进 session 历史 |
| `agents/orchestrator/orchestrator.ts`（新） | Orchestrator：状态机（planning→running→reviewing→completed）+ 串行派发（for task: await runSubAgent）+ checkpoint（每次状态变更写 TaskBatch）+ 唤醒 planner turn（Plan/Review 决策点） |
| `agents/orchestrator/orchestrator.test.ts`（新） | 单测：mock LLM，验证状态机转换 + 串行派发 + 编排工具调用 + checkpoint 落盘 |

**不改**：agent-flow.ts、chat-send-routes.ts、createAgentTools、html-tools.ts、runner.ts、sub-agent/*（零回归）。

## 状态机

```
planning → running → reviewing → completed
              ↑          │         │
              │  re-plan  │  retry  │
              └──────────┘         │
              ↑                     │
              └─────── resume ─────┘（S10，不在 S6）
```

- **planning**：Orchestrator 开 planner turn（Plan 决策点），父 LLM 用 write_subtask_spec 写顶层子任务规格到 TaskBatch
- **running**：dispatch_pending 触发，Orchestrator 串行派发 pending 子任务给 runSubAgent，结果写回 TaskBatch
- **reviewing**：所有顶层子任务 completed，开 planner turn（Review 决策点），父 LLM 读报告决定 accept/retry/replan/delegate
- **completed**：finalize_batch 触发，Batch→completed

## 关键文件
- runner.ts 模板：planner-turn.ts 照搬 streamText + childSpan + runSpan 模式
- task-batch-service.ts：Orchestrator 用它读写 TaskBatch
- tools/html-tools.ts:631-639：model 获取模式（getEffectiveLLMConfig + createModel）
- trace.ts + trace-span-als.ts：rootSpan/childSpan/runSpan/appendTraceLog
- AgentToolDef：packages/backend/src/agents/tools/types.ts:21（编排工具走这个类型）

## 验证

```bash
cd packages/backend
node --import tsx --test src/agents/orchestrator/orchestrator.test.ts
npm run build -w @knowledge-world/backend 2>&1 | tail -3
node scripts/test.mjs smoke
```

real 用例（S6c）：新增 test-real 规划 3 页→串行生成→审核→finalize，断言任务树 + 报告不含 HTML。

完成定义：单测全绿 + tsc + smoke 全绿 → commit → S6c real 用例（可选，看进度）
