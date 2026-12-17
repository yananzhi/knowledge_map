# Plan: Fix Quiz Evaluation — Extract Questions Instead of Truncating HTML

## Context

`quiz-evaluate.ts` 的 `buildQuizEvaluateInput()` 用 `quizHtml.slice(0, 8000)` 截断 HTML 发给评估 LLM。但实际 HTML 文件（如太极八卦 19,108 字符、小数除法 19,331 字符）的 `<body>` 从第 ~14,500 字符才开始，所有题目都在截断点之后。LLM 只收到 CSS/JS 样板代码，完全看不到任何题目，导致评分完全错误。

用户方向：用大语言模型通用的 tool 方法解决——加一个 `extract_quiz_questions` 工具让 agent LLM 自己搜索出题目结构，同时内部也用提取逻辑替换硬截断。

## 改动清单

### 1. 新建 `quiz-extract.ts` — 题目提取纯函数

**文件**: `packages/backend/src/agents/quiz-extract.ts`

核心类型和函数：
- `ExtractedQuestion` 接口：`question_ref`, `question_type`(radio/checkbox/text/textarea), `question_text`, `answer_key`, `concepts[]`, `explanation`, `options[]`, `placeholder`
- `extractQuizQuestions(html: string): ExtractedQuestion[]` — 纯函数，用正则从 HTML 提取题目
  - 先提取 `<body>` 内容（复用已有 pattern `/<body[^>]*>([\s\S]*?)<\/body>/i`）
  - 找所有 `<div class="question" ...>` 开标签，提取 data-q-id/data-answer/data-concepts/data-explanation
  - 按题间边界切片取 inner content，提取 `<h3>` 题目文本、`<label>` 选项文本
  - 按 input type 判断题型
  - 保留 LaTeX（`$...$`）原样
- `formatQuizSummary(questions: ExtractedQuestion[]): string` — 格式化为精简文本供 LLM 读取
  - 输出格式：`Q1 [radio, answer=B, concepts=..., explanation="..."]` + 题目 + 选项
  - 10 题约 2000-3000 字符，远在 token 预算内
- 空结果 fallback：返回 body-only 文本（~4500 字符），仍优于硬截断

### 2. 修改 `quiz-evaluate.ts` — 用提取替换截断

**文件**: `packages/backend/src/agents/quiz-evaluate.ts`

- `buildQuizEvaluateInput()` 第 103 行：`quizHtml.slice(0, 8000)` → `formatQuizSummary(extractQuizQuestions(quizHtml))`
- `QUIZ_EVALUATE_PROMPT` 模板：`考试 HTML: {quiz_html}` → `考试题目摘要: {quiz_html}`，加注释说明这是结构化摘要
- 添加 `logWarn` 记录提取结果数量 vs fallback

### 3. 新建 `extract_quiz_questions` agent tool

**文件**: `packages/backend/src/agents/tools.ts`

在 `evaluate_quiz_answers` 之后添加新 tool：
- 参数：`node_id`, `html_file`
- 执行：读取 HTML → `extractQuizQuestions()` → 返回 `data.questions` + `display`（格式化摘要）
- 不加入 `SILENT_TOOLS`（用户问题目结构时应可见）
- 不加入 `MAP_DIRTY_TOOLS`（只读操作）

### 4. 更新 system prompt

**文件**: `packages/backend/src/agents/context.ts`

在 `evaluate_quiz_answers` 描述后添加 `extract_quiz_questions` 工具说明：
- 用途：了解测验题目结构（不评估答案）
- 场景：用户问"这测验有什么题？"、评估前先了解题目

### 5. 新建测试

**文件**: `packages/backend/src/agents/quiz-extract.test.ts`

- 标准 radio + text 混合测验 → 验证所有字段正确提取
- checkbox 多选题
- 无 data-answer 的 AI 评分题
- 无 `<body>` 标签的 HTML fragment
- 空/无效 HTML → 返回空数组
- `formatQuizSummary()` 输出长度 < 5000 字符
- 格式化输出包含所有必要字段

**更新现有测试**: `html-utils.test.ts` 或 `quiz-evaluate.test.ts` 中添加测试验证 prompt 中包含题目内容而非 CSS/JS

## 关键文件

| 文件 | 动作 |
|---|---|
| `packages/backend/src/agents/quiz-extract.ts` | 新建 |
| `packages/backend/src/agents/quiz-extract.test.ts` | 新建 |
| `packages/backend/src/agents/quiz-evaluate.ts` | 修改（替换截断 + 更新 prompt） |
| `packages/backend/src/agents/tools.ts` | 修改（加 tool） |
| `packages/backend/src/agents/context.ts` | 修改（加 system prompt 描述） |

## 验证步骤

1. `cd packages/backend && npm test` — 所有 mock 测试通过
2. 用太极八卦 HTML 手动验证 `extractQuizQuestions()` 提取出 10 题全部数据
3. `npm run build` — 编译通过
4. `npm run test:all` — 全量通过
