/**
 * answer-analysis-spec.ts — 答案逐项解析与知识点说明的提示词规范唯一真相源。
 *
 * 只被提示词引用（quiz Skill / page-gen / html-authoring / physics-station /
 * review / quiz-evaluate），不依赖运行时模板或共享 CSS 类：
 *  · 题页（page:quiz / page:exercise）使用隐藏 DOM 解析块，框架提交后自动展示并
 *    按 data-answer 归一化选项对错标记；
 *  · 知识页（page:intro 等）只在提示词里要求 LLM 生成自包含的解析内容，不新增/不依赖
 *    共享 CSS 类。
 */

/** 带答案题目的通用解析要求（题页与知识页共用语义）。 */
export const ANSWER_ANALYSIS_REQUIREMENT_LINES: readonly string[] = [
  '### 答案解析通用要求（带答案的题目必须遵守）',
  '1. **说明考察知识点**：每题明确写出考察的知识点（1-3 个具体概念，如「小数点位置」「同分母分数加法」），不能只写「数学」「计算」这类空泛词。',
  '2. **选择题按选项原顺序逐项说明**：单选题、多选题必须按题目选项的原顺序（A、B、C、D）逐个选项说明为什么对、为什么错，不能只解释正确选项或只给一句总结；多选题要对每个正确项和错误项逐一说明。',
  '3. **非选择题说明思路**：填空、计算、解答题必须写出正确答案、解题关键步骤/思路和易错点，不能只给最终答案。',
  '4. **语言与公式**：面向学生口语化、简洁，每个选项或步骤用 1-2 句话讲清；数学公式用 $...$（行内）或 $$...$$（行间）。',
  '5. **答案一致**：解析里的对错判断必须与题目答案严格一致，不能答案写 B 却把 A 标为正确。',
];

/** 题页（page:quiz / page:exercise）隐藏解析块结构（供 content-spec 引用）。 */
export const QUIZ_ANSWER_ANALYSIS_STRUCTURE_LINES: readonly string[] = [
  '   **完整解析块（隐藏 DOM，新题页必做）**：在每道 `<div class="question">` 内、表单控件之后放一段提交前隐藏的解析块，框架会在点击「提交答案」后自动展示并标注对错：',
  '   ```html',
  '   <div class="answer-analysis" data-answer-analysis hidden>',
  '     <div class="answer-analysis-head">答案解析</div>',
  '     <div class="knowledge-point">考察知识点：小数点位置，小数乘法</div>',
  '     <ul class="option-analysis-list">',
  '       <li class="option-analysis" data-option="A">A. 0.6。两个因数共有两位小数，积也应有两位小数，而 0.6 只有一位小数。</li>',
  '       <li class="option-analysis" data-option="B">B. 0.06。$3 \\times 2 = 6$，再点上两位小数得 0.06。</li>',
  '     </ul>',
  '     <div class="answer-explanation">解题思路：先按整数相乘，再数两个因数一共有几位小数，就从积的右边起数出几位点上小数点。</div>',
  '   </div>',
  '   ```',
  '   - **选择题**：按选项原顺序（A、B、C、D）每个选项一个 `<li class="option-analysis" data-option="选项值">`（`data-option` 的个数和取值必须与选项 `value` 一一对应）。选项文本**只写选项内容与原因**，**严禁**写「—— 正确」「—— 错误」「正确。」「错误。」等任何对错判断前缀（会与框架自动加的标记重复）；**不要**自己写 ✓/✗ 对错标记，对错标记由框架按 `data-answer` 自动加 `option-correct`/`option-wrong`。',
  '   - **非选择题**（填空、计算、问答）：同样放隐藏解析块（无需 `option-analysis-list`），写正确答案/参考要点、`knowledge-point` 考察知识点和 `answer-explanation` 解题思路（含关键步骤与易错点）。',
  '   - **知识点**：隐藏块里的 `.knowledge-point` 与题目容器的 `data-concepts` 都要写（1-3 个具体知识点，逗号分隔）。',
  '   - **兜底摘要**：`data-explanation` 保留为 1-3 句整体思路摘要；旧页面没有隐藏解析块时，框架会用 `data-answer` + `data-concepts` + `data-explanation` 兜底展示。',
];

/**
 * 始终可见的工具描述提示（create_node / update_node 共用）：
 * 主 Agent 可能不激活 html-authoring Skill 就直接建知识页，规则不能只藏在 Skill 里。
 * 工具 description 不进 header_hash，但会进 toolsHash 金标（改动后需重 bake canary/order）。
 */
export const PAGE_ANSWER_ANALYSIS_TOOL_HINT =
  "**带答案题目解析（传入的 html 含带答案题目时必做）**：若页面里有带答案的题目（例题、试一试、小测等），必须写完整解析：选择题按选项原顺序（A、B、C、D）逐项说明每个选项为什么对、为什么错并写出考察知识点，每个选项单独成行（禁止用全角空格把多个选项挤在同一行）；非选择题写出答案、关键步骤/思路、易错点与考察知识点；解析用内联样式或页面已有样式自包含呈现（可用 <details> 折叠，展开后完整），不要只给答案或一句总结。 ";

/** 知识页（只改提示词）的带答案题目解析规则：自包含，不依赖共享 CSS 类。 */
export const KNOWLEDGE_PAGE_ANSWER_ANALYSIS_RULES = `- **适用对象**：页面里自己配的带答案的题目（例题、试一试、小测等），在给出答案时必须同时写清解析，不能只给一个答案；页面里没有带答案的题目时不要强行加题。
- **选择题**：按题目选项原顺序（A、B、C、D）逐个选项说明为什么对、为什么错，不要把正确项提前；用「✓ 正确」「✗ 错误」标明，同时写出题目考察的知识点（1-3 个具体概念）。
- **选项排版**：每个选项单独成行（独立段落或列表项），禁止用全角空格或连续空格把多个选项挤在同一行，确保手机窄屏也能逐行看清。
- **非选择题（填空/计算/解答）**：写出正确答案、解题关键步骤/思路和易错点，并写出考察知识点。
- **样式自包含**：只用内联 style 或页面已有元素样式组成清晰的解析卡片，卡片正文与页面正文保持相近字号并留出内边距；可以用 <details><summary>查看答案与解析</summary>...</details> 折叠，展开后内容必须完整。**不依赖**框架新增的共享 CSS 类，也不要使用题页专用的隐藏解析块契约。
- **公式**：仍用 $...$ / $$...$$，解析中的判断必须与题目给的正确答案一致。`;
