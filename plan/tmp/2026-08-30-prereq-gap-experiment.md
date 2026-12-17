# 前置缺口后“先学前置”实验记录（问题②）

## 现象（三角形会话 s_20260830_164325_817_0002 复现）
- `decompose(学习三角形)` 首次成功产出 8 概念含 `线段/角的认识` 2 前置；但 `create_learning_plan` 仅以 `goal: "学习三角形"` 单概念 fallback 落盘（`prerequisites: []`, `concepts: [三角形]`）。
- `probe_concept_mastery([线段,角的认识])` 出 2 题，`assess_probe_answers` 判定 `gap=[线段,角的认识]`（0 mastered），画像已更新。
- 仍执行 `advance(start) → create_node 三角形的奥秘`，`learning-plan.json` 未把缺口排前面，也未为缺口建前置学习任务。

## 假设
- H1：`create_learning_plan` 未消费 `decompose` 骨架（Agent 把骨架漏传/仅传 goal），导致前置信息丢失。
- H2：即使骨架完整，`缺口前置→学习序列` 的调度未定义：`concepts` 是否应把 `is_prerequisite=true` 的缺口提至队头？`tasks` 是否应为缺口补 `intro/exercise/quiz`？
- H3：Prompt 约束弱（“有缺口必须明确告诉用户…用户同意→start”）未强调“必须先补再学目标”，LLM 选择“直接把缺口放进三角形里一起学”。

## 实验设计
| 实验 | 改动 | 观测 |
|------|------|------|
| A | `create_learning_plan` 前根据 `assess gap` 重排 `concepts`：缺口概念提队头，补三任务；`computeNext` 拓扑序验证缺口先学 | `learning-plan.json` concepts 顺序、next 指向缺口 |
| B | 缺口>3 且全部未学 → 建议新建 `plan-前置补习` 而非硬塞原 plan | Agent 是否分流出新 plan |
| C | 强化 `GUIDED_LEARNING_CRITERIA_PROMPT` 步骤5：必先 `list/get` 核验 plan 缺口，再 `advance(start)` 后首个 `create_node` 必须为缺口概念 | LLM 轨迹是否先补前置 |
| D | 在 `learning-probe` 摸底卷评估后（如选“我不会”）→ 自动在 `assess` 中把 `learning+自述未学` 的缺口写入 `concepts` 调度（与 H1 解耦） | 评估后 plan 自动重排 |

## 判定标准
- 摸底卷中 2 前置均答“我不会”后，`get_learning_plan` 的 `next.phase=concept` 指向缺口概念（线段/角），而非三角形。
- UI 上先出现前置的 `page:intro` 而非直接三角形介绍页。

## 记录位置
- 本文件为实验待办；实现后更新 `docs/profile/03-Agent设计.md` 与 `GUIDED_LEARNING_CRITERIA_PROMPT`。

## 关联
- 问题①已修复：摸底卷改为选择题且必含“我不会”，产 `buildProbeQuizHtml` 供建卷（见 `2026-08-30-modi-pretest-quiz.md`）。
