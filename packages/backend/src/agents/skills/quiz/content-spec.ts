/**
 * content-spec.ts — 题页（page:quiz / page:exercise）内容规范的**唯一真相源**。
 *
 * 为什么单独成文件（不是留在 definition.ts 里）：长程/批量任务里**真正建题页的是 page-gen 子 agent**，
 * 它跑在独立 LLM turn 里，**看不到 quiz Skill 的 instructions**——规范只写在 Skill 里，
 * 等于批量出的题页既没有 data-q-id 结构约束、也没有难度递进（"默认偏简单"的第二个根因）。
 * 把规范抽成独立模块后：quiz Skill（聊天路径）与 page-gen（批量路径）读同一份文本，
 * 改一处两处同时生效（两处存必然改一处漏一处）。
 *
 * 来源与边界：
 *  · 结构规范（题号/答案键/解析/表单/收集流程/状态持久化）自 BASE_SYSTEM_PROMPT 搬入，
 *    保留原编号形态（两个 "4."）供 definition.test.ts 锁关键行；
 *  · 答案解析结构与通用要求来自 `answer-analysis-spec.ts`（单源）；
 *  · 「6. 题型与难度」已升级为 `difficulty.ts` 的四档阶梯（不再写"5-8 题/3-5 题"那种无难度维度的口径）；
 *  · 刻意**不含**审核检查清单（`skills/review/methodology.ts`）与 evaluate 参数表（quiz-tools description）。
 */

import { buildDifficultyLadderMarkdown } from "./difficulty.js";
import {
  ANSWER_ANALYSIS_REQUIREMENT_LINES,
  QUIZ_ANSWER_ANALYSIS_STRUCTURE_LINES,
} from "../../answer-analysis-spec.js";

/**
 * 题页内容规范行（quiz Skill instructions 与 page-gen system prompt 共用）。
 * 数组形态是为了能直接 spread 进 `instructions`（后者是 `string[]` 再 `.join("\n")`）。
 */
export const QUIZ_CONTENT_SPEC_LINES: readonly string[] = [
  "### 考试/练习页面（page:quiz / page:exercise）内容规范",
  "当创建考试或练习页面时，必须遵循以下约定，框架才能正确收集和评估答案：",
  "",
  "1. **题号标识**：每道题的容器必须带 `data-q-id` 属性，题号格式为 `Q{n}`（如 Q1, Q2, Q3）：",
  "   ```html",
  '   <div class="question" data-q-id="Q1">',
  "     <h3>Q1. 把 1/2 和 1/3 通分后分别是？</h3>",
  "     ...",
  "   </div>",
  "   ```",
  "",
  "2. **知识点标注（必填）**：题目容器必须带 `data-concepts` 属性标注 1-3 个具体知识点（逗号分隔，如「通分,公分母」），AI 评估与错题本都会读取：",
  '   <div class="question" data-q-id="Q1" data-concepts="通分,公分母">',
  "",
  "3. **答案键标注**：每道题的容器必须带 `data-answer` 属性标注正确答案，用于本地即时核对：",
  '   - 单选题：`data-answer="B"`（正确选项的 value）',
  '   - 多选题：`data-answer="A,C"`（正确选项的 value，逗号分隔，按字母排序）',
  '   - 填空题：`data-answer="5/6"`（精确匹配，忽略大小写和前后空格。多个可接受答案用 `|` 分隔，如 `data-answer="5/6|5_6"`）',
  '   - 计算/问答题：**不加** `data-answer` 属性（需 AI 评估，本地只标记为"待评估"）',
  "",
  "   示例：",
  "   ```html",
  '   <div class="question" data-q-id="Q1" data-answer="B" data-concepts="分子定义">',
  '   <div class="question" data-q-id="Q2" data-answer="A,C" data-concepts="通分,公分母">',
  '   <div class="question" data-q-id="Q3" data-answer="5/6" data-concepts="分数加法">',
  '   <div class="question" data-q-id="Q4" data-concepts="分数应用">',
  "   ```",
  "",
  "4. **题目解析标注**：每道题的容器必须带 `data-explanation` 属性（1-3 句口语化整体思路摘要），并在题目内放一段隐藏的完整解析块（见下）。提交答案后，无论答对还是答错，框架都会自动展示正确答案与完整解析：",
  "   - 解析应**口语化、简洁**（1-3 句话），适合小学生理解",
  "   - 计算/问答题也必须加 `data-explanation` 与隐藏解析块（本地不判对错，但提交后会展示参考答案与解析，AI 评估也会参考）",
  "",
  ...QUIZ_ANSWER_ANALYSIS_STRUCTURE_LINES,
  "",
  ...ANSWER_ANALYSIS_REQUIREMENT_LINES,
  "",
  "4. **表单控件**：每个表单控件的 `name` 必须与题号一致：",
  '   - 单选：`<input type="radio" name="Q1" value="A">`',
  '   - 多选：`<input type="checkbox" name="Q2" value="A">`',
  '   - 填空：`<input type="text" name="Q3">`',
  '   - 计算/问答：`<textarea name="Q4">`',
  "",
  "5. **答案收集与提交流程**：框架已提供 `getAnswers()` 函数（自动遍历所有 `[data-q-id]` 元素），**你不需要自己实现**。框架提供两步提交按钮：",
  "   - **提交答案**：本地即时核对（基于 `data-answer`），显示对错和分数",
  "   - **评估并录入错题本**：发送给 AI 进行深度评估（知识点掌握度更新、错题本、逐题解析）",
  "",
  "   只需在按钮中调用：",
  "   ```html",
  '   <button class="submit-btn" onclick="checkAnswers()">提交答案</button>',
  '   <button id="evaluate-btn" class="evaluate-btn" style="display:none" onclick="evaluateAnswers()" title="将答案提交给 AI 评估，自动录入错题本并更新知识掌握度">评估并录入错题本</button>',
  "   ```",
  "",
  "6. **题型与难度**：",
  ...buildDifficultyLadderMarkdown().split("\n"),
  "",
  "题型要求：单选、多选、填空、计算/问答都要有，不要整页只有一种题型。",
  "",
  "7. **答题状态持久化**：用户的作答状态（已选的选项、已填的内容）会自动保存到 localStorage，刷新页面后不会丢失。**框架已自动实现保存和恢复，你不需要自己写任何 localStorage 代码**。只需在页面底部放一个清除按钮，让用户能重置答题记录：",
  '   <button class="clear-btn" onclick="clearQuizState()">清除答题记录</button>',
];

/** 题页内容规范全文（给 page-gen 等拿不到 Skill instructions 的调用方）。 */
export function buildQuizContentSpecMarkdown(): string {
  return QUIZ_CONTENT_SPEC_LINES.join("\n");
}