# B3a 正交场景设计：batch Skill 定义 + run1 接线 + 全链路 mock + 选路集

> 日期：2026-09-08 ｜ 范围：B3a（不碰 agent-flow、不改默认工具集、录制零影响）
> 新增：`agents/skills/batch/definition.ts`（BATCH_SKILL）；修改：`tools/index.ts`（+opt-in 末尾可选参）

## 设计决策（冻结）

1. `createAgentTools` 加第 13 个**末尾可选**参数 `skillBatch?: SkillBatchWiring`（缺省关闭；12 参旧调用零影响，录制 hash 不变）。
   `SkillBatchWiring = { registry?: SkillRegistry（外注，便于测试）；batchJobDeps: BatchJobToolDeps }`。
   开启时：registry 注册 BATCH_SKILL（外注则复用外注表）+ 工具集混入 `activate_skill`。start/query/cancel **不在 run1 出现**（run2 才加载，B3b）。
2. BATCH_SKILL 内容（instructions 必含，后续 B3b/选路断言锚点）：何时用（批量≥3页/明确批量措辞）、怎么分解（一页一 TaskNode、dependsOn 拓扑）、acceptance 写法（可验证、无跳转链接）、协作（start_batch 立返→query_batch 轮询→失败清单）、todo 约定（纯文本 checklist 写进 spec.description，不新增工具）。
3. 全链路 mock（P0 形状，真件）：真 registry + 真 `createAgentTools(skillBatch on)` run1（mock 调 activate_skill）→ onActivated 记录 → run2 真 `makeBatchJobTools` + `buildNextRunSystem` + run1 历史 → start_batch 落盘 → query 到 completed。Job 引擎用 mock 跑 explore 单任务（沿用 B1 helpers）。
4. 选路集 20 条（真 LLM，阈值 ≥17/20）：闲聊×4、单事实×4、单题/单页×4（应**不激活**，模糊带）、系统学习×4（→learning 方向：本集只含 batch manifest？不——选路需要双 manifest；B3a 注册 learning 空壳 manifest（仅描述、无工具迁移）供选路二选一，工具仍 8 个不迁）。
   判定：batch 意图 6 条（含“系统学X并建好页”这种组合）、learning 意图 4 条、其余 10 条不激活。Hit 记分。
   说明：learning 空壳 manifest 是选路 measurement harness 的一部分，不接线、无工具，B3b/引导式迁移时替换为真 Skill。

## 正交维度

| # | 维度 | 取值 | 说明 |
|---|---|---|---|
| D1 | 接线开关 | 缺省关（工具集不变/hash不变）/ 开（+activate_skill 仅 1 个） | 门控轴 |
| D2 | 定义内容 | manifest 名/描述非空 / instructions 含 5 锚点关键词 | 内容轴 |
| D3 | 全链路 | run1激活→run2 start→query completed / 未知skill run1 即 error（不进 run2） | 链路轴 |
| D4 | 选路 | batch6 / learning4 / 不激活10，≥17/20 | 真LLM轴（非 smoke 常驻，独立脚本 + 结果归档） |
| D5 | 旧契约 | 12 参调用形状不变（tools.test 既有） | 回归轴（smoke 覆盖） |
