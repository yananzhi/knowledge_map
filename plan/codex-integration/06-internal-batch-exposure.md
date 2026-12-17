# 阶段 6：评估是否暴露内置 Batch Skill

## 目标

在前五阶段稳定后，评估是否让 MCP 触发现有内置 Batch Skill，而不是默认实现。

## 约束

现有页面生成 Agent 的输入包含 `model`，内部批次依赖 Knowledge World 的 LLM 配置和长程任务编排。因此 MCP 不能把 `start_batch` 描述成“无需 LLM 的页面生成”。

## 可选方案

| 方案 | 说明 | 建议 |
|---|---|---|
| A | 只暴露内部批次查询/取消 | 风险最低，优先采用 |
| B | 暴露 `start_internal_batch`，明确要求已配置内置 LLM | 可选 |
| C | 让内部编排接受 Codex 外部生成结果 | 需要新任务类型和状态机，另立项目 |

## 端到端验收

只有在用户明确选择“使用软件内置 LLM 批量生成”后，Codex 才调用内部批次入口；未配置内置 LLM 时返回可解释错误，不产生半截批次。

验到：能力边界和失败路径。暂不验 Codex 反向作为模型 Provider。

## 测试

- 无 LLM 配置时 fail-fast。
- 已配置时启动、查询、取消闭环。
- 内部批次和外部 `apply_batch` 数据互不污染。

## 实施结果与决定（2026-11-25）

审计确认现有内置批次入口仍是 `startBatchJob`/`runOrchestrator` 路径：其参数要求 `llmConfig` 和长程任务编排上下文，内部会创建并维护 `tasks/*.json`，并可能继续调用页面生成 Agent。它不是一个可以被 MCP 当作“无内置 LLM 页面写入”的简单 API。

本阶段决定暂不暴露 `start_internal_batch`，也不让外部 Codex 触发内置 Batch Skill。阶段 5 的 `preview_batch` / `apply_batch` 已经覆盖 Codex 自己生成内容的批量落盘，边界更清晰、无需用户的 Knowledge World LLM 配置，也不会污染内部任务状态。未来若有需要，优先单独增加受限的只读查询/取消接口，再评估显式 opt-in 的内部批次启动接口。

验收通过：真实 stdio MCP 集成测试的工具清单严格为八个外部地图/页面/批量工具，不包含 `start_batch`、`query_batch` 或 `cancel_batch`；外部 `apply_batch` 只写节点、页面和 Git 快照，不创建 `tasks/*.json`。阶段 6 不新增代码，避免把内置 LLM 依赖和权限模型提前暴露。
