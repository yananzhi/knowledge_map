# 基建影响与 Todo 结论（计数实测 + 分析定案）

> 日期：2026-09-08 ｜ 对应调研计划 Spike-3/Spike-6

## 1. 录制回放影响（实测计数）

- `recorded-responses.json` 共 **58 个**；`guided-learning-hash.test.ts` 99 行字节一致断言；`run-case.ts:421` runner 默认 `guidedLearning=true`（与产品默认 false 相反，历史包袱）；`run-case.ts:424` 每次把 `batch_mode:false` 写死进测试 config；5 个测试文件引用 batch 开关。
- 结论：Skill 化（prompt 结构一动）必然触发**唯一一次集中重录**（`test:real:record` 全量）+ hash 测试重基线。安排在 Phase 5 收缩期一次做完，之前各 Phase 保持双轨（旧开关与新 Skill 共存）避免反复重录。CI 在重录窗口内切 `only-cached` 保护。

## 2. TodoWrite 必要性（定案：不引入）

- 现状 `TaskNode + write_subtask_spec` 已覆盖分解（planner-turn 实测：LLM 填 taskId/type/description/acceptanceCriteria/dependsOn，代码只做护栏）。
- 设计文档 §0.3 定调“LLM 不当长程循环主体”——通用 Todo 工具会把循环主体责任推回 LLM，与定调冲突。
- 定案：todo 清单只作为 **Batch SKILL.md 内的一段分解写作约定**，不新增工具、不新增状态、不新增测试面。Spike-3 关闭。
