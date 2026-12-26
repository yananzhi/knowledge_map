# 审查子Agent（review-animation-agent）设计文档

## 一、概述

审查子Agent（`review-animation-agent.ts`）是一个读写子Agent，负责审核 HTML 页面中的动画/交互/出题问题，并在确认存在问题后修复。

核心原则：**先审核，再决定是否修复。审核通过则不改。**

## 二、审查类型

| 类型 | 说明 | 最大步数 |
|------|------|----------|
| `animation` | 只审动画/交互部分 | 10 |
| `quiz` | 只审出题部分 | 10 |
| `full-page` | 全页审核 | 18 |

## 三、工具

| 工具 | 用途 | 读写 |
|------|------|------|
| `search_html` | 搜索 HTML 中的文本/代码片段 | 只读 |
| `read_html_range` | 按行号区间读取完整代码 | 只读 |
| `edit_html` | 精确替换代码片段 | 读写 |

## 四、已知问题：考试评估通道被破坏

### 4.1 问题描述

审查子Agent 在审核考试页面（`page:quiz`）时，会在 `<body>` 末尾追加 IIFE `<script>` 块，通过 `window.checkAnswers = checkAnswers` 和 `window.evaluateAnswers = evaluateAnswers` **覆盖 `<head>` 中模板生成的全局函数**。

这导致：
- `evaluateAnswers()` 不再调用 `postToHost("evaluate_answers", ...)` 发给 LLM，变成纯本地操作
- 错题无法记入错题本（`quiz-data.json`）
- 掌握度无法更新（`mastery.json` 量化字段）
- 节点状态无法联动（地图颜色不变）
- `checkAnswers()` 也不再区分客观题/主观题

### 4.2 根因

1. **提示词缺失**：审查子Agent 的提示词不知道 `evaluateAnswers()` 是 LLM 评估通道，不知道它必须保留 `postToHost` 调用
2. **代码无守卫**：`edit_html` 工具允许任意修改，包括在 body 末尾追加 `<script>` 覆盖 `<head>` 中的全局函数

### 4.3 证据

版本历史（`packages/backend/data/default/` 的 git 仓库）：

| 提交 | 说明 |
|------|------|
| `993858f` (create_node) | 考试页面创建，`evaluateAnswers()` 正确调用 `postToHost("evaluate_answers")` |
| `8f95523` (review_animation) | 审查后追加了 IIFE，覆盖了 `evaluateAnswers()` 和 `checkAnswers()` |

## 五、修复方案

### 方案A：代码守卫（`edit_html` 工具层面）

在 `edit_html` 的执行逻辑中，修改后检测 body 中是否存在 `<script>` 块定义了核心考试函数：

```typescript
const PROTECTED_FUNCTIONS = [
  "checkAnswers",
  "evaluateAnswers",
  "submitAnswers",
  "getAnswers",
  "postToHost",
];
```

检测逻辑：
1. 编辑成功后，提取新 body 内容
2. 检查 `<script>` 块中是否有 `function checkAnswers` 或 `window.checkAnswers =` 等模式
3. 如果检测到覆盖，**拒绝修改**并返回错误提示
4. 只针对 `page:quiz` 节点生效（V19 起 `page:exercise` 已并入 `page:quiz`；`isQuizNode` 仅识别 `page:quiz`）

**优点**：硬约束，LLM 无法绕过
**缺点**：正则匹配可能误判；如果未来确实需要修改这些函数，需要加白名单

### 方案B：提示词约束（审查子Agent 提示词层面）

在 `buildReviewSystemPrompt()` 中增加禁止项：

```
=== 考试页面绝对禁止项 ===
1. 禁止在 <body> 末尾追加 <script> 块覆盖 <head> 中已有的全局函数
2. evaluateAnswers() 必须保留 postToHost("evaluate_answers", ...) 调用——这是 LLM 评估通道
3. checkAnswers() 必须保留"待AI评估"分支（无 data-answer 的题目标记为 ⏳ 待AI评估）
4. 如需修改考试逻辑，只能修改 <head> 中对应的函数定义，不能在 <body> 中追加新定义
```

**优点**：简单，不改代码逻辑
**缺点**：LLM 可能不遵守（概率低但不为零）

### 方案C：A + B 双保险（推荐）

同时实施方案A和方案B：
- 提示词约束减少误触概率
- 代码守卫兜底，即使 LLM 忽略提示词也无法破坏

## 六、验证结果（2026-06-16）

### 验证方法

通过直接调用 `runReviewAnimationAgent()`，对 `science-mechanics-motion-quiz` 节点执行 `quiz` 类型审查：

1. 先将考试 HTML 恢复到审查前状态（确认 `evaluateAnswers` 包含 `postToHost`）
2. 运行审查子Agent
3. 检查审查后的 HTML 是否仍保留 `postToHost("evaluate_answers")` 和是否有 IIFE 覆盖

### 修复前（无守卫 + 无提示词约束）

| 指标 | 结果 |
|------|------|
| `evaluateAnswers` 包含 `postToHost` | ⚠️ 被 IIFE 覆盖（head 中有但被 body 中的 `window.evaluateAnswers` 覆盖） |
| body 中有 IIFE 覆盖全局函数 | ❌ 是（追加了 `window.checkAnswers`、`window.evaluateAnswers`） |
| 审查修改行数 | +96 行（追加整个 IIFE script 块） |

### 修复后（方案C：A+B 双保险）

| 指标 | 结果 |
|------|------|
| `evaluateAnswers` 包含 `postToHost` | ✅ 保留 |
| body 中有 IIFE 覆盖全局函数 | ✅ 否 |
| 审查修改行数 | -2 行（只修了 Q6 选项 D 的文字） |
| 审查功能正常 | ✅ 发现并修复了一个合理问题（Q6 "位移方向" → "位移大小"） |

### 结论

**方案C（A+B 双保险）验证通过。** 审查子Agent 在有守卫+提示词约束的情况下：
1. 不再追加 IIFE 覆盖核心考试函数
2. 仍能正常发现和修复出题问题
3. LLM 评估通道（`evaluateAnswers → postToHost → 后端评估 → 记错题/更新掌握度`）完好
