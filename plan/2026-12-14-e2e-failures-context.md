# E2E 失败上下文记录（2026-12-14）

本记录保留本轮 E2E 的两项失败，供后续定位和修复。当前只记录观察事实；根因均未确认，暂不修复。

## 执行概况

- E2E 汇总：58 通过、2 失败、4 跳过；总耗时约 4988.8 秒（83 分钟）。
- pre-commit 已通过，7 个阶段全绿，耗时约 1885.6 秒。
- 跨知识地图迁移相关 E2E 均通过。
- E2E 后端日志：`data/logs/e2e-backend.run-20261214.log`。
- 两项失败均在重试时再次失败。

## 失败一：聊天模型档位切换用例找不到 Muse 模型选项

- 用例：`packages/frontend/e2e/model-seat-switch.spec.ts`，E1/E5 组合用例。
- 失败位置：第 87 行，点击 `getByTestId('model-seat-model-muse-spark-1.3-contributor')`。
- Playwright 结果：测试超时 600000ms；持续等待该 test id，未找到元素。
- 页面快照中模型选择菜单已展开，且可见 `meta/muse-spark-1.3-contributor` 模型按钮；其展示 test id 与用例预期的 `model-seat-model-muse-spark-1.3-contributor` 不一致。
- 测试在发起 LLM 请求之前失败，因此 E1 后续的持久化、生效、notice 及 E5 删除配置回退行为均未被本次运行覆盖。
- 原始 Playwright 上下文：`packages/frontend/test-results/model-seat-switch-聊天框切换模型--3576a-→持久化→生效→notice；E5-删配置→回退-黄条/error-context.md`。
- 根因状态：未确认。快照提示模型菜单项标识与断言目标可能不一致，但需结合当前组件生成规则、配置数据和重试日志验证。

## 失败二：Skill 冲突审核框未出现

- 用例：`packages/frontend/e2e/skill-system-review.spec.ts`，E2E-5B“撞车保存→审核警告框→坚持保存成功”。
- 失败位置：第 192 行，等待 `getByTestId('skill-review-box')` 可见。
- Playwright 结果：等待 180000ms 后元素仍不存在；重试也失败。
- 页面快照显示“新建 Skill”编辑器仍打开，内容已填写；“审核中...”按钮处于禁用状态。快照是在等待超时后取得，仅能说明超时截面上的 UI 状态。
- 测试未到达冲突确认及坚持保存步骤。本次不能据此判断审核请求是否发出、是否返回、或为何审核框未渲染。
- 原始 Playwright 上下文：`packages/frontend/test-results/skill-system-review-开关与审核端到端-E2E-5B：撞车保存-→-审核警告框-→-坚持保存成功-retry1/error-context.md`。
- 根因状态：未确认。后续可关联检查浏览器网络请求、后端审核日志及审核组件状态流；这些仅是排查方向，不是已确认原因。

## 后续处理

修复前应先用上述用例和原始上下文复现并确定根因，再补充或调整回归断言。该记录不代表已完成根因分析，也不包含代码修复。