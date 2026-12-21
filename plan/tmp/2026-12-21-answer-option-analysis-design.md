# 答案逐项解析与知识点说明 — 设计与执行计划

- 日期：2026-12-21
- 状态：已完成（按 Version 1 → Version 2 → Version 3 迭代并用真实 LLM 实测；最终选择 V3，详见 `data/answer-analysis-versions/final-report.md`）
- 目标：让生成的「知识页面」和「考试/练习题页面」在给出答案时：
  1. 选择题（单选/多选）逐个选项说明为什么对、为什么错；
  2. 说明题目考察的知识点；
  3. 非选择题给出解题思路/关键步骤与考察知识点；
  4. 真实页面美观、正确、桌面端与移动端可读，并通过真实 LLM 生成页面做视觉/人工验证。

## 1. 范围与硬约束

- **知识页面（page:intro、物理精讲等）**：**只修改系统提示词**。不修改共享模板/样式代码、不新增/不依赖共享 CSS 类。带答案的题目由 LLM 输出自包含的答案与解析（内联样式或复用已有 `.example`/`.tip`，可折叠但展开后完整）。
- **考试/练习题页面（page:quiz / page:exercise）**：可修改 `html-templates.ts` 的 JS/CSS 与提示词；LLM 输出结构化解析内容（隐藏 DOM 块），模板在提交后展示并归一化对错状态；向后兼容旧页面（只有 `data-answer` + `data-explanation`）。
- 不改错题本/评估 JSON schema，不改数据版本/ZIP 格式。
- 真实 LLM 配置只通过运行时环境变量或 gitignored 的 `packages/backend/src/test-cases/test-config.json` 注入；**不写入本计划、报告或版本库**。

## 2. 实现设计

### 2.1 提示词规范单源：`packages/backend/src/agents/answer-analysis-spec.ts`

导出三类文本，供提示词引用：

1. `ANSWER_ANALYSIS_REQUIREMENT_LINES`：通用内容要求（正确答案 / 具体知识点 1-3 个 / 选择题逐项解释不得遗漏、多选逐项说明 / 非选择题关键步骤与易错点 / 口语化、1-2 句 / LaTeX 用 `$...$` `$$...$$`）。
2. `QUIZ_ANSWER_ANALYSIS_STRUCTURE_LINES`：题页隐藏解析块结构（`.answer-analysis[data-answer-analysis hidden]`、`.answer-analysis-head`、`.knowledge-point`、`.option-analysis-list`、`option-analysis[data-option]`、`.option-mark`、`.answer-explanation`）。约定：
   - 选择题每个选项一个 `li.option-analysis[data-option]`，个数与选项一致；LLM 只写选项内容与原因，不写 ✓/✗ 文字，由模板按 `data-answer` 自动标记（多选逗号分隔）；
   - 非选择题同样放隐藏块（正确答案/参考要点、知识点、思路）；
   - `data-concepts` 升级为新题页必填；`data-explanation` 保留为整体思路摘要；
   - 题页容器仍保持 `<div class="question" data-q-id="...">` 形式（兼容 `quiz-extract` 正则）。
3. `KNOWLEDGE_PAGE_ANSWER_ANALYSIS_RULES`：知识页静态答案规则（只改提示词，卡片自包含样式；可 `<details>` 折叠或直接可见；选择题逐个写出 `✓ 正确`/`✗ 错误` + 原因；非选择题写出答案、关键步骤、知识点；不依赖新共享 CSS 类；没有带答案题目时不强行加题）。

### 2.2 提示词改动清单

| 文件 | 改动 |
|---|---|
| `skills/quiz/content-spec.ts` | 引用新规范：`data-concepts` 必填；新增隐藏解析块结构与规则；`data-explanation` 保留但更新“提交后对错题均显示解析”；修正重复编号；移除逐字搬运锁依赖 |
| `skills/quiz/difficulty.ts` | `MUST_INCLUDE_RULES` 对齐 data-concepts 必填 + 解析按答案与解析规范 |
| `skills/quiz/definition.test.ts` | 更新 `INSTRUCTIONS_CHARS` 与关键行锁 |
| `sub-agent/page-gen-spec.ts` | `PAGE_GEN_SYSTEM_PROMPT` 增加“页面含带答案题目时按答案与解析规范”的知识页要求；题页仍注入 `content-spec` |
| `skills/html-authoring/variants.ts` | `INTRO_REQUIREMENTS_SECTION` 追加第 6 条“页面内题目的答案与解析（如有）”（只改提示词，不动静态 instructions 的 4084 字符锁） |
| `skills/physics-station/definition.ts` | 将“逐项解释答案”细化为逐项说明对错 + 知识点（引用同一规范文本） |
| `skills/review/methodology.ts` | 审核检查清单新增“答案解析完整性”检查项；更新旧 `data-explanation` 措辞 |
| `quiz-evaluate-prompts.ts` | `analysis` 输出要求：选择题逐项说明 + 知识点；其他题型关键步骤 + 知识点（只改 prompt，不改 schema） |

### 2.3 题页模板改动：`packages/backend/src/agents/html-templates.ts`

- 共享 CSS 增加 `.answer-analysis`、`.answer-analysis-head`、`.knowledge-point`、`.option-analysis-list`、`.option-analysis`（`.option-correct` / `.option-wrong`）、`.option-mark`、`.answer-explanation`，包含移动端窄屏间距/换行规则；保留 `.correct-answer-box` / `.explanation-box` 作为旧页面兜底。
- `checkAnswers()`：
  - 页面加载时主动给所有 `[data-answer-analysis]` 加 `hidden`（即使模型漏写 `hidden` 也不提前泄露）；
  - 提交后**所有题**：有 `data-answer` 的答对/答错题都展示答案解析；
  - 有静态 `[data-answer-analysis]`：移除 `hidden` 展示；按 `data-answer` 给 `.option-analysis[data-option]` 归一化 `.option-correct`/`.option-wrong` 并写入 `.option-mark` 文字 `✓ 正确` / `✗ 错误`（标记与答案键一致，不依赖模型写对错）；
  - 旧页面无静态块：使用 `data-answer` + `data-concepts` + `data-explanation` 生成 `.correct-answer-box` / `.explanation-box` 兜底（答对也显示）；
  - 无 `data-answer` 的题保持 `pending`（⏳ 待AI评估）；若存在静态解析块则同时展示参考解析（不标对错）；
  - 末尾调用 `renderMath(document.body)`。
- `clearQuizState()`：移除动态 `.correct-answer-box` / `.explanation-box`，重新给静态 `[data-answer-analysis]` 加 `hidden`，其余状态/按钮恢复逻辑不变。
- `quiz-extract.ts` 不需改结构，但加测试确保隐藏块不影响题目/选项/答案/知识点/解析提取（必要时再微调）。

## 3. TDD 测试计划（先写失败测试）

1. `html-templates-quiz-state.test.ts` 扩展 Fake DOM：
   - 提交前解析块隐藏；提交后答对/答错/多选均展示并归一化标记；
   - 填空题展示静态块；开放题 pending + 参考解析；
   - 旧页面兜底（答对也显示 + data-concepts）；
   - `clearQuizState()` 重新隐藏/移除；
   - 展示后触发 `renderMath`。
2. 新增 `answer-analysis-prompts.test.ts`（或扩展对应测试）：`content-spec`、`page-gen-spec`、`html-authoring` variants、`physics-station`、`review/methodology`、`quiz-evaluate-prompts` 均含逐项解析 + 知识点要求；同步更新 `definition.test.ts` 锁常量/关键行。
3. `quiz-extract.test.ts`：隐藏 `.answer-analysis` 块不影响提取。
4. `html-utils.test.ts` 保留既有断言并通过（新 CSS 类可加存在性断言）。

## 4. 真实 LLM 迭代实验协议（Version 1 → 2 → 3）

每版都执行同一套最小用例矩阵，记录改动、产物、截图与结论：

| 用例 | 入口 | 场景 | 验证重点 |
|---|---|---|---|
| K1 | 知识页（html-authoring / page:intro） | “介绍一下小数乘法，并配 1 道带答案的选择题例题” | 知识页静态答案卡片：每选项对错 + 知识点 + 自包含样式 |
| Q1 | 题页（quiz Skill 聊天链路） | “出 5 道中等难度的小数乘法练习题，包含单选、多选、填空、计算” | 隐藏块结构、逐项解析、知识点、提交后对错题均显示、公式渲染、旧页面兜底 |
| L1 | 旧题页回归 | 现有旧格式题页（仅 `data-answer`/`data-explanation`） | 兜底卡片正常、无 JS 错误 |

- 真实配置运行时注入（环境变量）：`LLM_BASE_URL=https://opencode.ai/zen/go/v1`、`LLM_MODEL=deepseek-v4.1-flash`、`LLM_PROTOCOL=openai`、`LLM_API_KEY=<运行时传入>`；不落地到受版本控制文件。
- 产物目录（项目根 `/data/` 已被 gitignore）：`data/answer-analysis-versions/v1/`、`v2/`、`v3/`，每版包含：
  - `generation/`：真实生成的数据目录与原始 HTML；
  - `screenshots/`：桌面 1280px、手机 375px 的提交前/提交后/展开截图；
  - `report.md`：本版改动说明、合规检查表、失败模式与结论。
- 截图使用工程内 `vendor/ms-playwright` 的真实 Chromium；检查页面无 console error / pageerror、LaTeX 渲染为 KaTeX、移动端无横向溢出。
- **版本迭代规则**：
  - Version 1：基线实现（提示词规范 + 模板展示/归一化/兜底/清理）。
  - Version 2：根据 V1 真实页面失败模式，针对性调整提示词结构/示例与模板归一化/样式。
  - Version 3：根据 V2 残留问题做最终打磨（提示词约束、兼容性、视觉细节）。
  - 每版结束记录真实观察；最终保留综合表现最佳版本（若 V2/V3 变差则回退到最佳版本并在报告说明）。
- 评分维度：选项解析完整率、知识点标注率、与 `data-answer` 一致性、提交前不泄露、公式渲染、桌面/移动可读性、旧页面兼容、无 JS 错误。

## 5. 交付与验证

1. 相关单元/行为测试全绿；
2. 按依赖顺序编译 `shared → backend → frontend`；
3. 根目录执行 `CODEBUDDY_SAFE_DELETE_ENABLED=0 node scripts/test.mjs smoke`（完整日志重定向保存，不截断）；
4. 真实用例 sidecar/prompt hash 如受影响，先人工确认 diff，再按规范处理；
5. 最终报告：V1/V2/V3 改动与对比、每版真实产物/截图路径、最终选择与遗留风险。
