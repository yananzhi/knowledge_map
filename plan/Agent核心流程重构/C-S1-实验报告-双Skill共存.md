# C-S1 实验报告：双 Skill 共存三 run 链（通过）+ C-S4 影响结论

> 日期：2026-09-10 ｜ 对应 `plan/tmp/2026-09-10-guided-skill-design.md` §1 ｜ 方法：做实验（mock 零 token）
> 原型文件 `packages/backend/cs1-dual-skill.experiment.ts`（一次性，已删除，本报告为唯一留存）

## 1. C-S1 结论：三 run 链成立，C2 按 run 链施工

run1（仅 `activate_skill`）→ 激活 learning → run2（学习工具 + 同一 `activate_skill` 实例）→ 激活 batch →
run3（batch 句柄）→ `start_batch`。全绿通过，C2 委托链形状就此定死：**run1→run2→run3 多 run 链**（与 B3b 同构），
不采用 run2 内双 Skill 同载。

## 2. 实验设计

- 真 `createSkillRegistry`（注册 BATCH 真定义 + 探针内 LEARNING 壳）+ 真 `makeActivateSkillTool`（**同一实例跨 run1/run2 复用**，模拟 turn 级实例）+ 真 `buildNextRunSystem` 拼装 + 真 `streamText`（`ai@6`，`stopWhen: stepCountIs`）。
- run1 mock：`activate_skill(learning)` → 收尾文本；run2 mock：`get_learning_plan` → `activate_skill(batch)` → 收尾文本；run3 mock：`start_batch` → 收尾文本。三独立 mock 实例各驱一 run（沿 P0）。
- 断言：激活序列、每 run 工具数、prompt 递增、`### name` 单例、增量/幂等、跨实例已激活语义。

## 3. 实测数据

| 观测 | 结果 |
|---|---|
| 激活序列 | `["learning", "batch"]`，各恰一次 |
| 各 doStream 看到工具数 | run1: 1,1；run2: 2,2,2；run3: 1,1（**三 run 工具集确实不同**） |
| 各 doStream 收到 prompt 消息数 | 首步 2 → 7 → **18**（历史逐 run 携带） |
| 同实例重复激活 learning | `already_active: true`（幂等，不污染） |
| run3 系统 | 含 `### learning` + `### batch`，各恰 1 次 |
| 增量/幂等 | `build(sys2,[L,B]) == sys3`（不丢增量）；同集合重拼 `== sys3`（`prepareStep` 刷新不膨胀） |
| 收尾文本 | run1/run2/run3 均正确 |

## 4. 对 C2 的直接输入（设计约束）

1. `activate_skill` 实例必须是 **turn 级单例**（跨 run 复用）：run2 复用 run1 实例时 batch 激活与 learning 幂等一次即中；若每 run 新建实例，`already_active` 语义丢失，LLM 重复激活 learning 会被当新激活再次委托——C2 接线时实例必须建在 `executeAgentFlow` turn 作用域、随 `yield*` 递归传递。
2. 委托规则泛化：`skillBatchActive: "batch"` 字面量必须泛化为已加载 Skill 集合；下一 run 载入“已激活全集”的工具（run3 = 学习 8 工具 + batch 4 句柄，还是仅 batch 句柄由 C2 定，探针证明两种都装得下）。
3. 写保护按 run 分级（run1 全拦 / learning-run 放 8 工具 / batch-run 放 4 句柄），与委托点同构，沿 R3e 写法扩展。
4. 无限递归 guard：run_n 只混入“本 run 新激活所需”的加载，已加载 Skill 不再委托——探针中 run3 不含 `activate_skill` 即天然终止；若 run3 保留 `activate_skill`（允许三 Skill），则需“无新激活即停”条件。

## 5. C-S4 结论（机械计数，无需原型）：补 shared 零 hash 影响，可先做

- 对齐缺口实锤：后端白名单 10 种含 `prebuild`（`tools/learning-tools.ts:259-270`，`prebuild: ["scope"]`），shared 仅 9 种无 prebuild（`shared/schemas/learning-plan.ts:161-184`），面板 `safeParse` 失败即 400（`routes/learning-plan-routes.ts:108,114`）。
- hash 构成（`test-cases/_runner/run-case.ts:329-368`）：`withGuidedLearningCriteria(BASE)` + `createAgentTools(..., guidedLearning=true)` 的工具 definitions + guard/loopbreaker 常量。shared schema **不参与** hash。
- 推论：
  1. 只补 shared `prebuild` 分支（`scope` 必填 + `slugs` 可选，与工具层对齐）→ hash 不变、58 录制不受影响，**可独立先合入**，不占用 C6 重录窗口。
  2. 真正触发重录的是 C1（学习工具 description/inputSchema 动）与 C3（准则块/`plans_summary` 动）→ 按设计集中到 C6 唯一一次重录；C0-C5 保持双轨（opt-in 默认关，`computeCurrentPromptHash` 不传新参即旧 hash）。
- 58 录制基数见 `基建影响与Todo结论.md`（58 个 + `guided-learning-hash` 字节断言）。

## 6. 探针状态更新

- [x] C-S1 通过（本报告），C2 形状锁定 run 链
- [x] C-S4 通过（计数结论），shared 补分支可先行
- [ ] C-S2（选路集 20 条，真 LLM，≥85%）：C0 定义落地后跑
- [ ] C-S3（prebuild 收敛原型）：C4 开工前跑
