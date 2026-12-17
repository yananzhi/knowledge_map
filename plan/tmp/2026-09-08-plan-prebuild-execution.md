# 学习计划 × 长程任务融合：完整执行计划（可移交）

> 日期：2026-09-08。状态：分析完成、用例就绪、实现未开始。
> 移交说明：本文件 + 文末「已落地文件」足够让另一个 Agent 冷启动接手。
> 需求总览见 [docs/核心交互设计/长程任务与引导式学习融合分析.md](../../docs/核心交互设计/长程任务与引导式学习融合分析.md)（§4 确认设计 + §5 问答表，共 12 项已定）。

## 1. 一句话目标

用户在聊天框确认学习计划并选择「全量预构建」后，系统起一个长程 Batch，一页一任务建完讲解页 + 练习/测验页（前置诊断卷除外），逐页回填 `node_id`，失败不阻塞且失败清单自动追加聊天消息。

## 2. 已确认需求（问答结论，不再讨论）

| # | 结论 |
|---|---|
| 1 | 触发入口：聊天框内确认；计划讨论收尾 LLM 主动问「全量 / 只建第一页」；**默认全量**；面板按钮不做 |
| 2 | 范围：讲解页 + 练习/测验进 Batch；**前置诊断卷（probe quiz）除外**，仍懒出 |
| 3 | 拆解粒度：**一页一任务**（一 concept 的 intro/exercise/quiz 各独立 TaskNode） |
| 4 | 计划冻结：确认后冻结骨架，快照即 Batch 拆解输入；推进中改计划 → 取消/重规划（用长程 pause/rerun） |
| 5 | 面板：预构建期间条目占位「生成中」 |
| 6 | 并发/成本：复用长程并发配置；无 token/时间上限 |
| 7 | 废弃：真删除节点 + detach `node_id`，下次推进重建 |
| 8 | 失败：计划继续；Batch 完成后失败清单**自动追加聊天消息**，用户说「修复 X 页」在聊天框修 |
| 9 | quiz 通道：**无需新子 agent 类型**（已核实源码，见 §4） |

## 3. 端到端用例（TDD 红线，实现必须向测试对齐）

- `packages/backend/src/test-cases/85-learn-plan-prebuild/case.json`：`mode: real` + `guidedLearning: true`，seed `math` 节点；step1「我想学直角三角形」→ step2「计划没问题，全部页面都提前建好吧，我先从第一个学起」。
- `packages/backend/src/test-real/85-learn-plan-prebuild-real.test.ts`：断言 A1（计划 + `prebuild` 字段）/ A2（一页一任务 + 诊断卷除外）/ A2b（全量 completeness：计划出现的任务类型 Batch 全覆盖，任务数 ≥ 计划任务总数）/ A3（完成必回填 + 有 HTML）/ A4（失败自动上报聊天）。
- 实现契约 C1–C6 见该测试头注释。**选题理由**：直角三角形概念少（≈10 个 page-gen），force-real 单次约 150–250k tokens。

运行：

```bash
cd packages/backend
TEST_REAL_MODE=only-cached node --import tsx --test src/test-real/85-learn-plan-prebuild-real.test.ts  # 基线：SKIP（已验证接线正常）
npm run test:real:record -- <无单文件过滤，用上面直调方式 + TEST_REAL_MODE=force-real-and-record>
```

注意：`scripts/run-tests.ts` 无单文件过滤，单跑用 `node --import tsx --test <文件>` 直调。

## 4. 已核实的源码事实（执行时不用重查）

1. `page-gen` 子 agent 的 `create_node` 支持 `node_type: "page:intro/page:quiz"`（`packages/backend/src/agents/sub-agent/page-gen-spec.ts:54`）；`quiz-guard` 保护 `page:quiz/page:exercise`（`packages/backend/src/agents/sub-agent/quiz-guard.ts:38`）。
2. 缺口：`SubTaskSpec.inputs` 只有 `nodeId/parentId/htmlFilename/constraints`（`packages/shared/src/schemas/task-batch.ts:62-76`），无 `node_type`——planner 经 `constraints` 透传，实施时补（可扩展 inputs 或约束写入 planner prompt）。
3. `run-case.ts` 把 `batch_mode` 硬编码 `false`（`packages/backend/src/test-cases/_runner/run-case.ts:424`）——学习预构建触发必须独立于该开关。
4. Batch 子 agent 调用不进 runCase 录制体系，每次真调：**真 e2e 只在实现变更后重跑**，日常 `only-cached`。
5. 长程核心：`packages/backend/src/agents/orchestrator/orchestrator.ts`（dispatch 61–157，派发循环 227–356，review 471–526）；planner turn：`planner-turn.ts`；任务服务：`packages/backend/src/services/task-batch-service.ts`；schema：`packages/shared/src/schemas/task-batch.ts`。
6. 学习侧：`packages/backend/src/agents/tools/learning-tools.ts`（8 工具；默认单概念三任务 intro/exercise/quiz 见 719–726；回填 hint 见 47–48）；状态机：`packages/backend/src/services/learning-plan-service.ts`（advance 299–383，computeNext 674–719）；schema：`packages/shared/src/schemas/learning-plan.ts`；面板：`packages/frontend/src/components/LearningPlanPanel/LearningPlanPanel.tsx`（gotoLink 205–221，handleAdvance 154–177）。
7. 长程 E2E 参考：`scripts/long-task-e2e/README.md`；行星用例：`packages/backend/src/test-real/41-long-task-batch-page-gen-real.test.ts`。

## 5. 实施切片（每片：先写 mock 测试看红 → 实现 → 看绿 → smoke 无回归）

- **S1 schema + service**：`learning-plan.ts` 加 `prebuild?: { batch_id, scope: "full"|"first", status }`（及版本升级按数据兼容方案走 migrator）；`learning-plan-service.ts` 加读写/状态更新方法；单测覆盖。
- **S2 plan→SubTaskSpec 纯函数**（新建 `packages/backend/src/services/learning-prebuild-service.ts` 或同名模块）：输入 plan 快照 → 输出 `SubTaskSpec[]`；一 concept 一 task_type 一任务；跳过 probe 诊断；`constraints.node_type` 写入；`depends_on` 按概念拓扑转 `dependsOn`。纯函数单测（多 mock 用例：3 概念 × 3 任务 / 含应用 / 空骨架）。
- **S3 聊天触发**：新学习工具（如 `prebuild_learning_plan_pages`，含 scope 参数）或确认意图识别 → 调 S2 → `runOrchestrator` 起 Batch → 写回 `plan.prebuild`。不依赖 `batch_mode` 开关。mock case.json 用例覆盖「选全量起 Batch / 选首linked页只起一任务」。
- **S4 回填 + 上报**：`subtask_end`（或 Batch 轮询）把完成的 `nodeId` 回填计划对应条目；Batch 完成后若有失败任务，向该用户 session 追加失败清单消息。mock 单测 + 路由/服务单测。
- **S5 面板占位**：`LearningPlanPanel` 无 `node_id` 但属预构建中的条目显示「生成中」；`gotoLink` 逻辑不变。前端组件测试。

## 6. Loop 规程（用户原话：写完先跑自己的用例，不过自己分析原因）

1. S1–S5 每片绿后跑 `node scripts/test.mjs smoke`（项目根，~50s）；有代码改动提交前跑 `pre-commit`（~90s）。
2. 全部切片绿 → 跑 85 真 e2e（force-real-and-record）：预期先红（C1 缺失即红，无需等 Batch 跑完）→ 实现补齐 → 变绿（全程约 10 个 page-gen，轮询上限 25 分钟，见测试内 `POLL_TIMEOUT_MS`）。
3. 真 e2e 不过 → **看 trace 定根因**：`data-test/85-learn-plan-prebuild/{userId}/traces/` + `[llm-fetch]` 日志 + `tasks/{batchId}.json`，按「故障精确位置 → 对照实验 → 症状 vs 根因」三步走（教训见 CLAUDE.md「Bug 诊断原则」），禁止猜测式修改。
4. 编译命令（shared 先行）：`npm run build -w @knowledge-world/shared && npm run build -w @knowledge-world/backend && npm run build -w @knowledge-world/frontend`。
5. 提交按规范：commit →（stash 隔离无关改动）→ rebase origin → 有变动才 smoke → amend 补 `[测试:...]` 标签 → pop → push；功能改动提醒用户手动验证。

## 7. 已落地文件（本会话产物）

- [docs/核心交互设计/长程任务与引导式学习融合分析.md](../../docs/核心交互设计/长程任务与引导式学习融合分析.md)（中间稿已转确认设计，§4 + §5）
- `packages/backend/src/test-cases/85-learn-plan-prebuild/case.json`（新建）
- `packages/backend/src/test-real/85-learn-plan-prebuild-real.test.ts`（新建，契约 C1–C6）
- `plan/tmp/2026-09-08-plan-prebuild-loop.md`（旧 Loop 草稿，已被本文件取代）
- Workflow 后台分析存档：`C:\Users\HONOR\.claude\projects\d--work-dir-knowledge-map\3dbf9af5-1cf3-4aa2-903a-08327d774261\subagents\workflows\wf_71121497-d96\result-28781c.md`（长程）/ `result-bc58a6.md`（引导式）
