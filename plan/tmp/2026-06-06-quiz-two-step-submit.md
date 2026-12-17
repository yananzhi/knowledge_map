# 考试页面两步提交：提交答案 + 评估答案

## Context

当前考试页面只有一个"提交并评估"按钮，点击后直接把答案发给 LLM 评估（包括判对错、更新掌握度、记录错题本）。用户没有即时反馈，需要等 LLM 5-10 秒才知道结果。

目标：改为渐进式两步流程——先本地秒出对错和分数，再可选地让 LLM 深度评估。

## 用户确认的设计

渐进式两步按钮：
1. **提交答案** — 点击后本地核对 `data-answer` 属性，即时显示每题对错 + 得分
2. **评估答案** — 提交后才出现，点击后发 LLM 深度评估（掌握度、错题本、逐题解析）

## `data-answer` 格式规范

| 题型 | 格式 | 示例 | 比较规则 |
|---|---|---|---|
| 单选 radio | 单值 | `data-answer="B"` | 精确匹配选中 radio 的 value |
| 多选 checkbox | 逗号分隔，字母序 | `data-answer="A,C"` | 用户选中值排序后逐项比较，集合和顺序都要一致 |
| 填空 text | 精确字符串，`|` 分隔多个可接受答案 | `data-answer="5/6\|5_6"` | 忽略大小写 + 去前后空格，匹配任一替代 |
| 计算/问答 textarea | **不加** data-answer | N/A | 本地标记"待 AI 评估" |

特殊情况：
- 无 `data-answer` 属性的题目一律标记 pending
- `data-answer=""` 视为"无答案键"（pending），不是"空字符串是正确的"
- 纯空白填空视为未答（错）

## 改动清单

### 1. 后端 — `buildHtmlDocument()` (tools.ts)

**新增 CSS**（在 `<style>` 块内）：

```css
.question.correct { background: #e8f5e9; border-left: 4px solid #4caf50; padding: 8px 12px; margin: 8px 0; border-radius: 4px; }
.question.wrong { background: #fce4ec; border-left: 4px solid #e91e63; padding: 8px 12px; margin: 8px 0; border-radius: 4px; }
.question.pending { background: #fff8e1; border-left: 4px solid #ff9800; padding: 8px 12px; margin: 8px 0; border-radius: 4px; }
.question .result-icon { font-weight: bold; margin-left: 8px; }
.question.correct .result-icon { color: #4caf50; }
.question.wrong .result-icon { color: #e91e63; }
.question.pending .result-icon { color: #ff9800; }
.quiz-result { background: #f5f5f5; border: 2px solid #4a90d9; padding: 16px; margin: 16px 0; border-radius: 8px; text-align: center; }
.quiz-result .score { font-size: 32px; font-weight: bold; color: #4a90d9; }
.quiz-result .detail { font-size: 14px; color: #666; margin-top: 4px; }
.evaluate-btn { display: inline-block; padding: 8px 24px; background: #ff9800; color: #fff; border: none; border-radius: 4px; cursor: pointer; font-size: 14px; margin-top: 12px; }
.evaluate-btn:hover { background: #f57c00; }
.evaluate-btn:disabled { background: #ccc; cursor: not-allowed; }
```

**新增 JS**（在 `<script>` 块内，`getAnswers()` 之后）：

- `checkAnswers()` — 调用 `getAnswers()`，逐题对比 `data-answer`，加 CSS class + 图标，显示分数摘要框，隐藏提交按钮，显示评估按钮
- `checkSingleAnswer(userAnswer, answerAttr, questionEl)` — 纯比较逻辑（radio/checkbox/text）
- `evaluateAnswers()` — 禁用按钮 + 文字变为"评估中..."，调用 `postToHost("evaluate_answers", { answers, nodeId, htmlFile })`

**保留**：原 `submitAnswers()` 函数不删（向后兼容旧页面）

### 2. 后端 — 系统提示词 (context.ts)

在"考试/练习页面内容规范"中修改：

- 原 item 4"答案收集"→ 改为"答案键标注 + 答案收集与提交流程"
- 新增 `data-answer` 属性说明和格式规范
- 按钮从 `submitAnswers(getAnswers())` → `checkAnswers()`（提交答案）+ `evaluateAnswers()`（评估答案）
- 更新 CSS 类列表：新增 `.evaluate-btn`

### 3. 前端 — PageViewer.tsx

在 postMessage handler 中新增：

```tsx
if (action === "evaluate_answers" && onSubmitAnswers) {
  onSubmitAnswers(payload);
}
```

payload 格式与 `submit_answers` 完全一致（`{ answers, nodeId, htmlFile }`），复用同一个回调。

保留 `submit_answers` handler（向后兼容）。

### 4. 前端 — Layout.tsx

**无需修改**。`handleSubmitAnswers` 构造的聊天消息格式不变，`evaluate_answers` 和 `submit_answers` 走同一个回调。

## TDD 用例（先写失败测试）

### Test 1: 答案比较纯函数

**新文件**: `packages/backend/src/agents/quiz-answer-compare.ts`
**新测试**: `packages/backend/src/agents/quiz-answer-compare.test.ts`

导出 `compareAnswer(userAnswer, answerAttr, questionType): boolean`

测试用例：
- radio 正确/错误
- checkbox 全对/部分对/错选/数量不匹配
- text 精确匹配/忽略大小写/去空格/管道分隔替代/空白未答
- 无 data-answer → pending

### Test 2: buildHtmlDocument 包含新 CSS/JS

**文件**: `packages/backend/src/agents/html-utils.test.ts`（已有，追加 describe）

- 输出包含 `checkAnswers` 函数
- 输出包含 `evaluateAnswers` 函数
- 输出包含 `.question.correct` / `.question.wrong` / `.question.pending` CSS
- 输出包含 `.evaluate-btn` CSS
- 输出包含 `.quiz-result` CSS

### Test 3: 系统提示词包含 data-answer

**文件**: `packages/backend/src/agents/context.test.ts`（已有，追加 describe）

- BASE_SYSTEM_PROMPT 包含 `data-answer`
- 包含 `checkAnswers()`
- 包含 `evaluateAnswers()`
- 不再包含 `submitAnswers(getAnswers())`

### Test 4: PageViewer 处理 evaluate_answers

**新文件**: `packages/frontend/src/components/PageViewer/PageViewer.test.tsx`

- 收到 `evaluate_answers` action 时调用 `onSubmitAnswers`
- 收到 `submit_answers` action 时仍调用（向后兼容）
- 不受信来源忽略
- 未知 action 忽略

### Test 5: 集成测试用例

**新目录**: `packages/backend/src/test-cases/70-quiz-two-step/`

- `case.json`：quiz HTML 含 `data-answer` 属性，按钮用 `checkAnswers()` / `evaluateAnswers()`
- `70-quiz-two-step.test.ts`：验证 `evaluate_quiz_answers` 工具调用成功 + quiz-evaluation.json 写入

## 向后兼容

- 旧 quiz 页面（无 `data-answer`）：`checkAnswers()` 标记所有题为 pending，0/0 分，评估按钮仍可用
- 旧 `submit_answers` postMessage：PageViewer 继续处理
- 旧 `submitAnswers()` JS 函数：保留不删

## 实现顺序

1. 写 quiz-answer-compare.ts + 测试 → 测试失败 ✗
2. 实现 compareAnswer → 测试通过 ✓
3. 写 html-utils.test.ts 新断言 → 失败 ✗
4. 改 buildHtmlDocument 加 CSS/JS → 通过 ✓
5. 写 context.test.ts 新断言 → 失败 ✗
6. 改 context.ts 系统提示词 → 通过 ✓
7. 写 PageViewer.test.tsx → 失败 ✗
8. 改 PageViewer.tsx → 通过 ✓
9. 建 70-quiz-two-step 集成用例 → 通过 ✓
10. 全量编译 + 全量测试

## 验证

```bash
# 编译
npm run build

# 后端全量测试
cd packages/backend && npm run test:all

# 前端测试
cd packages/frontend && npm test
```
