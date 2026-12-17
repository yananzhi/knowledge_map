# 85 预构建 Loop 计划（2026-09-08）

目标：学习计划确认后，长程 Batch 全量预构建讲解页 + 练习/测验（诊断卷除外），回填 node_id，失败自动上报聊天。

## 契约（测试先行，见 85-learn-plan-prebuild-real.test.ts 头注释 C1–C6）
- C1: plan.prebuild = { batch_id, scope, status }
- C2: 一页一任务，inputs.nodeId + htmlFilename，类型经 constraints.node_type 透传
- C3: 诊断卷不进 Batch
- C4: 完成必回填 node_id + 节点有 HTML
- C5: 失败不阻塞 + 失败清单自动追加聊天消息
- C6: 计划里出现的任务类型 Batch 全覆盖；Batch 任务数 >= 计划任务总数

## 切片（每片：mock 测试红→绿→实现）
- S1: plan schema + service：prebuild 字段读写（shared learning-plan.ts + learning-plan-service.ts）
- S2: plan→SubTaskSpec 纯函数：一页一任务展开，诊断卷除外，node_type 经 constraints 透传
- S3: 聊天触发：确认 + 全量选择 → 起 Batch（学习工具 + orchestrator 接线，不依赖 batch_mode 开关）
- S4: 回填 + 上报：subtask_end 回填 node_id；Batch 完成拼失败清单追加聊天
- S5: 面板占位「生成中」（LearningPlanPanel）

## Loop（用户授权真机跑）
1. 每片 mock 测试绿后，跑 `node scripts/test.mjs smoke` 无回归
2. S1–S5 全绿 → 跑 85 真 e2e（force-real-and-record）：先预期红→实现后变绿
3. 真 e2e 不过 → 看 trace 定根因（不猜），修后重跑；只在实现变更后重跑真 e2e（子 agent 调用不进录制，每次真调）
4. 全绿 → amend + push 前 smoke（按提交规范来，功能改动提醒用户手动验证）

## 进度
- [x] 用例 85（case.json + real test，A1/A2/A2b/A3/A4）
- [ ] S1 schema + service
- [ ] S2 翻译函数
- [ ] S3 聊天触发
- [ ] S4 回填 + 上报
- [ ] S5 面板占位
- [ ] 真 e2e 首跑（红）→ 实现 → 真 e2e（绿）
