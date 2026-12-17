# 摸底卷改造：聊天问答 → 选择题测验页（含“我不会”）

## Context
- 会话 `s_20260830_164325_817_0002` 复现：`decompose → create_plan(单概念 fallback) → probe(2题, 聊天内)`，判定 `线段/角的认识` 待补后仍 `create_node 三角形的奥秘` 直接学三角形，未先补前置。
- 用户诉求分两步：① 前置探测改成**摸底测验卷**（选择题、含“我不会”、提交后评估）；② 前置缺口时**先学前置**（需实验提示词/流程，本文先记录）。
- 当前 `learning-probe.ts`出题：`choice|judge|short_answer`，`choice 3-4 options`，无“我不会”，LLM 产出后由 Agent 在聊天里手写题目，用户用文本回答 `1选C,2对`。

## 目标（问题①）
- 探测形式从**聊天内文字问答**改为**选择题测验页**：一次出卷 3-6 题、只含选择题、每题 4 选项且最后一项固定为 **“我不会 / 还没学过”**。
- 提交后走现有测验评估链路（`checkAnswers + evaluateAnswers → evaluate_quiz_answers → profile/mastery 写入`）与探针判定链路（`assess_probe_answers` 对“我不会”作 `learning+自述未学`）打通，或复用其一。

## 正交场景设计
| 维度 | 场景 | 期望 |
|------|------|------|
| 题型约束 | LLM 产出 `judge/short_answer` | 拒绝或自动过滤，仅保留 `choice` |
| 选项约束 | `options` 缺“我不会” 或 选项≠4 | 自动补齐为 4 项，末项“我不会” |
| 题量 | 前置=2（线段/角） | 各 1-2 题，整卷 3-6 题；前置=5 时截断 6 题 |
| 画像分流 | 已 `mastered` / `weak` 的前置 | 不出题，`known: pass/gap`，不重复考 |
| 空卷 | LLM 返回 `[]` 或概念不在请求集 | `isFallback=true`，Agent 回退聊天提问 |
| “我不会”判定 | 用户选“我不会” | `signal=learning, note=自述未学` |
| 测验页生成 | 探针问卷 `questions → quiz HTML` | 含 `data-q-id/data-answer/data-concepts`，按钮 `checkAnswers/evaluateAnswers`，持久化 `localStorage` 已有 |
| 回写 | 评估后 `profile probe evidence` 与 `learning-plan prerequisites status=done` | 仅 `mastered` 置 `done`，其余保持待补 |

## 实现清单
1. `learning-probe.ts`：prompt 只索 `choice`、要求 4 options 末项“我不会（还没学过）”，`RawQuestionsSchema` 收紧校验 + 后处理补“我不会”。
2. `learning-tools.ts` `probe_concept_mastery`：后处理保证每题 `options[3]=我不会`，工具 `description` 更新为“选择题摸底卷”。
3. `quiz HTML helper`：新增 `buildProbeQuizHtml(questions, planId?)` → 产 HTML 片段（含 `data-answer`；“我不会”永不设为正确答案）。
4. `context-prompts.ts` `GUIDED_LEARNING_CRITERIA_PROMPT`：步骤3 改为“调用 `probe_concept_mastery` 自动出卷，用返回的题目调 `create_node` 建 `page:quiz` 摸底卷，把链接发给用户一次作答”。
5. 可选：`probe_concept_mastery` 内部自动 `create_node`（确定性建卷，不依赖 LLM 二次调用），与 4 二选一；先做 1-2 保证题库合规，4 保证链路可走通。

## 问题②记录（待实验）
- 现象：探针判定 `weak/learning` 后，Agent 仍 `advance(start)` 并 `create_node 三角形`，`learning-plan.json` 的 `concepts` 未把前置排前面。
- 假设：`learning-planner` 的 `prerequisites` 与 `concepts` 未联动；`create_learning_plan` 未按探针缺口重排；prompt 对“先补前置”约束弱。
- 实验方向：
  - A：`create_learning_plan` 前根据 `assess_probe gap` 重排 `concepts`，缺口概念提至队头，并补 `tasks intro/exercise/quiz`。
  - B：探针缺口>阈值时新建 `plan-前置补习` 而非在原 plan 硬塞。
  - C：强化 `GUIDED_LEARNING_CRITERIA_PROMPT` 步骤5-6 的“缺口必须先补”指令 + `list/get_learning_plan` 复核。
- 记录位置：`plan/tmp/2026-08-30-prereq-gap-experiment.md`（下一步创建）。

## 验证步骤
- `npm run build -w @knowledge-world/shared && npm run build -w @knowledge-world/backend && npm run build -w @knowledge-world/frontend`
- `node scripts/test.mjs smoke`（含 `learning-tools` / `learning-probe` 用例）。
- 手动：`guided_learning=true` 下发“我要学三角形”，断言 `probe` 返回 3-6 题均为 `choice` 且末项“我不会”，`create_node` 建出 `page:quiz` 摸底卷可 `checkAnswers`。
