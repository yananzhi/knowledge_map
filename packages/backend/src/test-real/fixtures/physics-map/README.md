# physics-map fixture —— 「批量建页位置与顺序」E2E 用例的输入与金标

这套 fixture 来自 **真实 dev 事故**（2026-10-04 力学学习计划），不是臆造的样例。
它是 `packages/backend/src/agents/prebuild-map-structure.test.ts`（L1 确定性层）的
输入与期望，也是将来 L2 真机层的同一份金标。

## 事故回顾

用户在聊天里说「我需要你把这个学习计划所有需要的学习页面都建出来…」，触发了批量建页。
批次 `prebuild-mut8qhzg-lr86bv` 跑完后，地图上出现三处错误：

1. **归属错**：整个力学（`plan-parent`）没进「科学」，反而挂在 **数学 → 前置摸底测验页** 下面
   （用户触发建页时正看着那张测验页，母节点就锚在了它身上）。
2. **顺序错**：力学下 10 个概念不按学习计划顺序，而是按并发 2 的**完成竞速序**。
3. **层级错**：同一个知识点的「讲解 / 练习 / 闯关测验」没有父子关系，32 个页面全部平铺成兄弟。

## 文件清单

| 文件 | 作用 |
|---|---|
| `plan.json` | 触发批量前的**计划快照**（`CreatePlanOptions`）：goal_concept=力学、10 个概念、4 个应用、所有 `task.node_id` 为空、`reuse:false`、`resolvePrerequisitesFromGraph:false` |
| `map-before.json` | 触发前的**地图**：6 个学科节点 + 数学下的摸底测验页/错题本。此刻 `plan-parent` 尚不存在 |
| `observed-creation-order.json` | 真实批次的**节点创建顺序**（= 并发完成竞速序）。L1 用它当对抗性输入：按这个乱序建页，结果仍必须等于金标 |
| `expected-tree.json` | **金标**：手工修正后的期望结构（三处错误全部改正） |

## 金标怎么读

`expected-tree.json` 只约束**结构与顺序**，即每个节点的 `children` 数组（前端画树完全按它）：

```
科学 science
└── 物理 physics                        ← ① 新建，挂科学下
    └── 力学 plan-parent
        ├── intro    （机械运动与运动的描述）  ← ② 按计划序
        │   └── exercise
        ├── intro2   （力的概念）
        │   ├── exercise2
        │   └── quiz
        ├── …（intro3..intro10 同理）         ← ③ 讲解页是练习/测验之父
        ├── application  … application4
```

- 带 `_concept` / `_plan_index` 的字段是**给人读的对照信息**，不入断言。
- `label` 同样**不入断言**：页面标题由子 agent 自拟，本来就会有措辞漂移
  （金标里保留真实标题只为便于人工核对）。
- `node_type` 也不入断言：`constraints` 通道断开导致练习页被建成 `page:quiz`，
  这是**另一个独立缺陷**，不属于本用例范围（见分析文档 §4 F2）。
- `unchanged`：摸底测验页 `math-probe-pmut8kzno6e` 本次只从力学父链上摘下来，
  自身位置仍在数学下 —— 它本来就不该是力学的父，但"该不该待在数学下"是另一个问题。

## 怎么用

L1（确定性层，`prebuild-map-structure.test.ts`）：
真实走 `createPlan → startPrebuildBatch（含 resolvePlanParentId）→ prebuild-followup 接线 → MapService`，
只把「执行器」换成桩：按 `observed-creation-order.json` 的乱序逐个建节点，复刻 page-gen 的落盘行为。
因此它**能抓住**：母节点归属、兄弟顺序、讲解页父子关系；
**抓不到**：真实 LLM 是否会按 spec 建页、调度与并发真实时序。后者归 L2 真机层。

```bash
# 在 packages/backend 下
& "$env:LOCALAPPDATA\nvm\v20.19.1\node.exe" --import tsx --test src/agents/prebuild-map-structure.test.ts
```

## 这三个错误当年是怎么修的

| # | 错误 | 修法 |
|---|---|---|
| ① | 力学挂到数学摸底页下 | 新增 `services/plan-discipline.ts`：概念 → 学科静态映射；`resolvePlanParentId` 命中即挂到 `科学/物理`（缺则新建），认不出才回落旧锚点 |
| ② | 概念不按计划序 | 槽位随侧车冻结时记下 `concept_order`；新增 `services/learning-prebuild-placement.ts` 在每个子任务完成事件上按序**位置保持归并**（非本批次节点不挪位） |
| ③ | 讲解/练习/测验平铺 | 槽位记 `parent_node_id`（同概念 exercise/quiz → 该概念讲解页）；落位器用 `moveNode` 搬运，讲解页缺失时回落母节点、事后由收尾 sweep 补收 |

设计与取舍见 [plan/tmp/2026-10-04-批量建页位置与顺序-方案对比.md](../../../../../../plan/tmp/2026-10-04-批量建页位置与顺序-方案对比.md) §10；
事实边界（F1–F9）见 [docs/架构/批量建页的位置与顺序-父子任务信息通道深度分析.md](../../../../../../docs/架构/批量建页的位置与顺序-父子任务信息通道深度分析.md)。

## 不要动金标来"让它过"

这个用例的价值就在于金标是**事故当天用户认可的期望结构**。
测试红了要改的是代码，不是 `expected-tree.json`。
若确有证据表明金标本身写错了，先在 PR/回复里说清依据再改。
