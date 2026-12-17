# 审核子 Agent 实现文档

> 日期：2026-06-15
> 状态：待审核
> 基于：[设计文档](plan/tmp/2026-06-15-review-sub-agent-design.md)

---

## Context

当前动画生成（单文件/多步模式）存在质量问题：JS 错误、CSS 作用域泄漏、零尺寸容器、出题选项重复等。核心原因是主 Agent 生成动画时上下文已长，LLM 注意力分散。审核子 Agent 的核心优势是**清空上下文、用专注的上下文审核并修复**。

本实现分两个阶段交付：Phase 1 实现核心子 Agent + 工具注册 + 系统提示词（最小可行版本），Phase 2 实现配置项 + UI。

---

## Phase 1：核心子 Agent + 工具注册

### 1.1 新建 `review-animation-agent.ts`

**文件**：`packages/backend/src/agents/review-animation-agent.ts`

基于 [explore-html-agent.ts](packages/backend/src/agents/explore-html-agent.ts) 模板，核心区别：
- **3 个工具**：`search_html` + `read_html_range` + `edit_html`（explore-html-agent 只有前两个）
- **磁盘操作**：explore-html-agent 预加载 body 到内存、工具操作内存数据；本 Agent 必须每次从磁盘读取，因为 edit_html 会修改文件，后续 search/read 必须看到最新内容
- **edit_html 修改后写磁盘**：通过 `mapService.addHtmlFile()` 写入
- **使用 streamText**（不是 generateText）：用户要求流式输出；且部分 LLM 代理（如 huolilink）不支持非流式端点

#### 接口定义

```typescript
export type ReviewType = "animation" | "quiz" | "full-page";

export interface ReviewAnimationAgentInput {
  readonly userId: string;
  readonly dataDir: string;
  readonly nodeId: string;
  readonly filename?: string;       // 默认主 HTML 文件
  readonly problem: string;         // 问题描述（来自父 Agent 或用户）
  readonly reviewType: ReviewType;  // 默认 "animation"
  readonly model: LanguageModelV3;
  readonly abortSignal?: AbortSignal;
}

export interface ReviewAnimationAgentResult {
  readonly success: boolean;        // 子 Agent 是否正常执行完
  readonly passed: boolean;         // 审核是否通过（true = 无问题，false = 发现问题）
  readonly report: string;          // 审核报告
  readonly editsApplied: number;    // 成功修改次数
  readonly durationMs: number;
  readonly tokenUsage?: {
    readonly inputTokens?: number;
    readonly outputTokens?: number;
  };
}
```

**`passed` 字段说明**：
- `success=true, passed=true`：审核完成且通过（无需修改）
- `success=true, passed=false`：审核完成但发现问题（可能已修复或无法修复）
- `success=false`：子 Agent 执行失败（如文件不存在、LLM 超时等）

`passed` 的判断逻辑：解析子 Agent 返回的文本报告，如果包含"✅ 审核通过"则 `passed=true`，否则 `passed=false`。具体实现：

```typescript
const reportText = text ?? "";
const passed = reportText.includes("审核通过") && !reportText.includes("审核发现问题");
```

#### maxSteps 映射

```typescript
const REVIEW_TYPE_MAX_STEPS: Record<ReviewType, number> = {
  animation: 10,
  quiz: 10,
  "full-page": 18,
};
```

#### 子 Agent 工具实现

**search_html**：与 explore-html-agent 的逻辑相同，但**每次从磁盘读取**：
```typescript
search_html: aiTool({
  description: "搜索 HTML 中的文本/代码片段，返回匹配行及上下文（含行号）",
  inputSchema: zodSchema(searchHtmlToolSchema),
  execute: async (args) => {
    // 每次 readHtmlBodyFromDisk 读取最新内容
    const bodyContent = await readHtmlBodyFromDisk(htmlPath);
    const result = searchInHtml(bodyContent, args.query, { ... });
    // 格式化返回（同 explore-html-agent）
  },
}),
```

**read_html_range**：同上，每次从磁盘读取：
```typescript
read_html_range: aiTool({
  description: "读取指定行号范围的 HTML 代码（最多200行）",
  inputSchema: zodSchema(readHtmlRangeToolSchema),
  execute: async (args) => {
    const bodyContent = await readHtmlBodyFromDisk(htmlPath);
    const result = readHtmlRange(bodyContent, args.start_line, args.end_line);
    // 格式化返回
  },
}),
```

**edit_html**（核心新增）：子 Agent 内部简化版，node_id 固定（闭包捕获），无 filename 参数：
```typescript
const editHtmlToolSchema = z.object({
  old_string: z.string().describe("需要替换的原始代码片段，必须精确匹配"),
  new_string: z.string().describe("替换后的新代码片段"),
  replace_all: z.boolean().optional().describe("是否替换所有匹配项"),
});

edit_html: aiTool({
  description: "精确替换 HTML 中的代码片段。old_string 必须精确匹配文件中的内容。",
  inputSchema: zodSchema(editHtmlToolSchema),
  execute: async (args: z.infer<typeof editHtmlToolSchema>) => {
    // 1. 从磁盘读取当前 HTML
    const currentHtml = await fse.readFile(htmlPath, "utf-8");
    // 2. 提取 body
    const bodyMatch = currentHtml.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
    const existingBody = bodyMatch ? bodyMatch[1].trim() : currentHtml;
    // 3. 应用编辑
    const editResult = applyEditWithValidation(existingBody, {
      old_string: args.old_string,
      new_string: args.new_string,
      replace_all: args.replace_all,
    });
    if (!editResult.success) {
      // 错误码 8 (NOT_FOUND) 时给出提示
      const hint = editResult.errorCode === 8
        ? "请先用 search_html 确认代码存在，注意缩进和空格必须精确匹配"
        : "";
      return `编辑失败: ${editResult.display}${hint ? "。提示：" + hint : ""}`;
    }
    // 4. 提取标题
    const titleMatch = currentHtml.match(/<title[^>]*>([^<]*)<\/title>/i);
    const title = titleMatch?.[1] ?? nodeId;
    // 5. 重新包装为完整 HTML 文档
    const newFullHtml = buildHtmlDocument(title, editResult.result, nodeId, htmlFileName);
    // 6. 写入磁盘
    await mapService.addHtmlFile(userId, nodeId, htmlFileName, newFullHtml);
    // 7. 递增计数
    editsApplied++;
    return `编辑成功: ${editResult.display}`;
  },
}),
```

**关键设计要点**：
- `editsApplied` 是闭包变量，在 `runReviewAnimationAgent` 函数体内定义，所有工具通过闭包共享
- `mapService`、`userId`、`nodeId`、`htmlPath`、`htmlFileName` 都是闭包捕获，子 Agent 工具无法访问其他节点的文件
- 子 Agent 的 edit_html 返回**纯文本**（不是 ToolResult），与 explore-html-agent 的工具返回风格一致

#### 系统提示词

子 Agent 的系统提示词根据 `reviewType` 动态拼装。**核心设计原则：审核是首要任务，修复是审核发现问题时才做的动作。审核通过则不动代码。**

```typescript
function buildReviewSystemPrompt(reviewType: ReviewType): string {
  let prompt = `你是一个 HTML 动画/交互审核专家。你的首要任务是**审核**指定代码是否存在问题。只有确认存在问题后，才进行修复。

=== 审核优先原则 ===
1. 先审核，再决定是否修复
2. 审核通过（无问题）→ 报告"审核通过"，不做任何修改
3. 审核发现问题 → 先记录问题，再逐一修复
4. 修复后重新审核修改区域，确认修复正确
5. 绝不强行改动没有问题的代码

=== 读写模式 ===
你可以搜索、读取和修改 HTML 内容。

你的工具：
- search_html: 搜索 HTML 中的文本/代码片段（带行号和上下文）
- read_html_range: 按行号区间读取完整代码
- edit_html: 精确替换代码片段（old_string → new_string）

HTML 命名规则（系统生成的 HTML 遵循以下约定）：
- 动画容器：id="anim-{keyword}"（如 id="anim-chopstick"）
- Canvas 元素：id="{keyword}-canvas" 或 id="canvas-{keyword}"
- 页面段落：id="section-{keyword}" 或 id="{keyword}"
- 交互按钮：class="btn-{action}" 或 id="btn-{keyword}"

=== 审核流程 ===
1. 用 search_html 搜索与问题描述相关的代码
2. 用 read_html_range 查看完整上下文，理解代码意图
3. 对照检查清单逐项审核
4. 如果发现问题，记录问题清单
5. 对每个问题用 edit_html 精确修复
6. 修复后用 search_html / read_html_range 验证修改结果

=== 修复规则（仅在有明确 bug 时适用） ===
- CSS 选择器必须以 #anim-xxx 前缀开头（防止样式污染）
- JS 必须用 IIFE 包裹（防止全局变量冲突）
- 数学公式使用 LaTeX 语法（$...$行内，$$...$$行间）
- old_string 必须精确匹配文件中的内容（包括缩进）
- 每次修改尽量小而精确，不要大幅替换`;

  // 根据 reviewType 追加专项检查清单
  if (reviewType === "animation" || reviewType === "full-page") {
    prompt += `

=== 动画审核检查清单 ===
逐一审核以下方面，仅对确认存在的问题记录并修复：
1. **JS 运行时错误**：变量未定义、函数未声明就调用、拼写错误
2. **事件监听器未绑定**：按钮/滑块有 HTML 元素但没有 addEventListener
3. **CSS 作用域泄漏**：<style> 中有裸选择器（不以 #anim-xxx 开头的），会影响页面其他元素
4. **零尺寸容器**：animation-container 的 width/height 为 0 或未设置
5. **requestAnimationFrame**：持续动画是否使用 rAF、是否有 cancelAnimationFrame 清理
6. **交互逻辑**：按钮点击是否有响应、拖拽/滑块是否更新画面、输入是否反馈
7. **Canvas 尺寸**：canvas.width/height 是否与容器匹配（不匹配会模糊或缩放）`;
  }

  if (reviewType === "quiz" || reviewType === "full-page") {
    prompt += `

=== 出题审核检查清单 ===
逐一审核以下方面，仅对确认存在的问题记录并修复：
1. **选项重复**：两个或多个选项文本完全相同
2. **正确答案标记**：data-answer 属性值是否与选项内容/索引一致
3. **题目与知识点匹配**：题目是否围绕当前节点的知识主题
4. **LaTeX 公式**：$...$ 语法是否正确、常见错误如 \\frac{}{} 缺括号
5. **提交按钮**：是否存在且绑定了点击事件
6. **答案检查逻辑**：checkAnswers() 是否正确比较用户选择与 data-answer`;
  }

  prompt += `

=== 输出格式（必须遵守） ===

审核通过（无问题）：
✅ 审核通过
- 检查项：[列出检查过的方面]
- 结论：未发现需要修复的问题

审核发现问题并已修复：
⚠️ 审核发现 N 个问题，已修复 M 个
- 发现的问题：[逐条列出问题及位置]
- 已修复：[逐条列出修复内容 + 修改位置]
- 未修复（原因）：[如有]

审核发现问题但无法修复：
❌ 审核发现 N 个问题，无法自动修复
- 发现的问题：[逐条列出]
- 无法修复原因：[说明]`;

  return prompt;
}
```

**关键改进**：
- **角色定位从"修复专家"改为"审核专家"** — 审核是首要任务，修复是审核发现问题时才做的动作
- **审核优先原则**明确写入 5 条规则 — 先审核→通过不修→有问题才修→修后重验→不强改
- **审核流程**与"修复流程"分离 — 第 1-3 步是审核（只读），第 4 步判断是否有问题，第 5-6 步才是修复（读写）
- **输出格式分三种情况** — 审核通过 / 发现问题已修复 / 发现问题无法修复，主 Agent 可以据此决定后续动作
- **检查清单措辞改为"审核"** — "逐一审核以下方面，仅对确认存在的问题记录并修复"

#### 主函数

使用 `streamText` 而不是 `generateText`，原因：
1. 用户要求流式输出
2. 部分 LLM 代理（如 huolilink）不支持非流式端点
3. 录制回放机制基于 `doStream()` 拦截，streamText 天然兼容

```typescript
export async function runReviewAnimationAgent(
  input: ReviewAnimationAgentInput,
): Promise<ReviewAnimationAgentResult> {
  const { userId, dataDir, nodeId, filename, problem, reviewType = "animation", model, abortSignal } = input;
  const maxSteps = REVIEW_TYPE_MAX_STEPS[reviewType];
  const nodeDir = path.join(dataDir, userId, "nodes", nodeId);

  // 1. 解析 HTML 文件路径（同 explore-html-agent 的模式）
  let htmlFile = filename;
  if (!htmlFile) {
    const { findPrimaryHtmlFile } = await import("../services/map-service.js");
    const found = await findPrimaryHtmlFile(nodeDir, nodeId);
    if (!found) return { success: false, report: `节点「${nodeId}」没有HTML文件`, editsApplied: 0, durationMs: 0 };
    htmlFile = found;
  }
  const htmlPath = path.join(nodeDir, htmlFile);
  if (!(await fse.pathExists(htmlPath))) {
    return { success: false, report: `HTML文件「${htmlFile}」不存在`, editsApplied: 0, durationMs: 0 };
  }

  // 2. 闭包变量
  const mapService = new MapService(dataDir);
  let editsApplied = 0;

  // 3. 动态构建系统提示词（根据 reviewType 拼装不同检查清单）
  const systemPrompt = buildReviewSystemPrompt(reviewType);

  // 4. 构建磁盘读写工具集（如上定义）
  const tools = { search_html, read_html_range, edit_html };

  const startTime = Date.now();

  try {
    const result = await streamText({
      model,
      system: systemPrompt,
      prompt: `问题描述：${problem}
节点ID：${nodeId}
HTML文件：${htmlFile}
审查类型：${reviewType}（最多${maxSteps}步）

请审核代码是否有问题。如有问题则用 edit_html 修复，无问题则报告"审核通过"。`,
      tools,
      stopWhen: stepCountIs(maxSteps),
      maxOutputTokens: 8192,  // 比只读 Agent 的 4096 更大，因为 edit 操作产生更长输出
      abortSignal,
    });

    // streamText 的 result 需要消费完整流后才能获取最终文本
    const text = await result.text;
    const reportText = text ?? "审核完成（无文本输出）";
    const passed = reportText.includes("审核通过") && !reportText.includes("审核发现问题");

    return {
      success: true,
      passed,
      report: reportText,
      editsApplied,
      durationMs: Date.now() - startTime,
      tokenUsage: result.usage ? {
        inputTokens: result.usage.inputTokens,
        outputTokens: result.usage.outputTokens,
      } : undefined,
    };
  } catch (err) {
    return {
      success: false,
      passed: false,
      report: `子代理执行失败: ${err instanceof Error ? err.message : String(err)}`,
      editsApplied,
      durationMs: Date.now() - startTime,
    };
  }
}
```

**与 generateText 版本的区别**：
- `streamText` 返回的 result 是流式的，需要 `await result.text` 获取最终文本
- `streamText` 的 `usage` 在流消费后才可用
- 流式中间过程（搜索结果、编辑操作）不推送给前端（子 Agent 的中间过程对用户不可见，只返回最终报告）

**导入清单**（相比 generateText 版本的变更）：
- `streamText` 替代 `generateText`（从 `"ai"` 导入）
- 其他导入不变

#### 测试

**策略**：真实 LLM 测试 + 录制回放（与 explore-html-agent 一致，不做 mock 单元测试）。

##### 测试用例目录结构

```
src/test-cases/70-review-animation-btn/
  case.json                        — 测试定义
  fixture/                         — 初始节点数据（含已知 bug 的 HTML）
  recorded-responses.json          — 录制文件（首次运行后生成）

src/test-real/70-review-animation-btn-real.test.ts
```

##### 测试用例 1：`70-review-animation-btn`（按钮事件未绑定）

**case.json**：
```json
{
  "id": "70-review-animation-btn",
  "name": "审核子Agent：按钮事件未绑定",
  "mode": "real",
  "steps": [
    {
      "user_message": "这个动画的按钮点不了，帮我看看",
      "selected_node_id": "physics-refraction"
    }
  ],
  "initial_data": [
    {
      "id": "physics-refraction",
      "label": "光的折射",
      "parent": "physics",
      "html_files": ["physics-refraction.html"],
      "html_fixture": "physics-refraction.html"
    }
  ],
  "expected": {
    "tool_calls": ["review_animation"],
    "review_passed": false,
    "edits_applied": { "min": 1 }
  }
}
```

**fixture/physics-refraction.html** 中的关键 bug：
- 有 `<button id="btn-start">开始</button>` 和 `<button id="btn-reset">重置</button>`
- IIFE 内没有对这两个按钮的 `addEventListener` 绑定
- 预期：子 Agent 审核 → 发现事件未绑定 → edit_html 补上 addEventListener

**real test 文件**：
```typescript
// src/test-real/70-review-animation-btn-real.test.ts
import { describe, it, expect } from "vitest";
import { runRealCase, SkipCaseError } from "./_helpers.js";

describe("review-animation-btn", () => {
  it("detects unbound button event and fixes it", async () => {
    try {
      const result = await runRealCase("70-review-animation-btn", {
        introGenerationMode: "single-file",
      });

      // 断言：主 Agent 调用了 review_animation 工具
      const reviewCalls = result.toolCalls.filter(tc => tc.toolName === "review_animation");
      expect(reviewCalls.length).toBeGreaterThanOrEqual(1);

      // 断言：审核未通过（发现问题）
      expect(result.reviewPassed).toBe(false);

      // 断言：子 Agent 执行了至少一次 edit_html
      expect(result.editsApplied).toBeGreaterThanOrEqual(1);
    } catch (err) {
      if (err instanceof SkipCaseError) return;
      throw err;
    }
  });
});
```

##### 测试用例 2：`71-review-animation-css-scope`（CSS 选择器未加前缀）

**bug**：`<style>` 中有裸选择器 `.btn { background: blue; }` 而非 `#anim-refraction .btn { ... }`

**预期**：子 Agent 审核 → 发现 CSS 作用域泄漏 → edit_html 加上 `#anim-refraction` 前缀
**断言**：`reviewPassed === false`, `editsApplied >= 1`

##### 测试用例 3：`72-review-quiz-duplicate`（出题选项重复）

**bug**：两个选项的文本完全相同（如选项 A 和选项 C 都是"入射角大于折射角"）

**预期**：主 Agent 调用 `review_animation(review_type="quiz")` → 子 Agent 审核出题 → 发现重复选项 → edit_html 修改
**断言**：`reviewPassed === false`, `editsApplied >= 1`

##### 测试用例 4：`73-review-no-issue`（审核通过，无需修改）

**HTML 没有已知 bug**，代码完整正确

**预期**：子 Agent 审核后确认没问题，返回"✅ 审核通过"，不做任何修改
**断言**：`reviewPassed === true`, `editsApplied === 0`

> 这是关键的负面测试——验证子 Agent 不会强行改动没有问题的代码。

##### 录制步骤

创建测试用例后，立即运行录制：
```bash
cd packages/backend && npm run test:real:record
```
后续运行即可 0 token 回放：
```bash
cd packages/backend && npm run test:real
```

##### modelOverride 支持

为了录制回放能捕获子 Agent 的 LLM 调用，需要在 `createAgentTools` 中新增 `reviewModelOverride` 参数（类似 `introModelOverride` 和 `quizEvalModelOverride`）：

**文件**：`packages/backend/src/agents/tools.ts`

```typescript
export function createAgentTools(
  userId: string,
  dataDir: string,
  introGenerationMode?: "simple" | "single-file",
  llmConfig?: Record<string, unknown>,
  introModelOverride?: unknown,
  quizEvalModelOverride?: unknown,
  rawLog?: { ... },
  abortSignal?: AbortSignal,
  reviewAnimationMode?: "off" | "auto" | "always",
  reviewModelOverride?: unknown,  // 新增
)
```

在 `review_animation` 工具的 execute 中，优先使用 `reviewModelOverride`：
```typescript
const model = (reviewModelOverride ?? createModel(effectiveLlmConfig)) as LanguageModelV3;
```

**文件**：`packages/backend/src/agents/agent-flow.ts`

在 `AgentFlowInput` 中新增：
```typescript
reviewModelOverride?: LanguageModelV3;  // 新增
```

在调用 `createAgentTools` 时传入：
```typescript
const rawTools = createAgentTools(userId, dataDir, input.introGenerationMode, llmConfig,
  input.introModelOverride, input.quizEvalModelOverride,
  effectiveSessionId ? { ... } : undefined,
  input.abortSignal,
  reviewAnimationMode,
  input.reviewModelOverride,  // 新增
);
```

**文件**：`packages/backend/src/services/chat-service.ts` → `run-case.ts`

录制时，将 recording model 同时作为 `reviewModelOverride` 传入：
```typescript
generator = executeAgentFlow({
  ...
  modelOverride: stepModel.recorder.model,
  introModelOverride: stepModel.recorder.model,
  quizEvalModelOverride: stepModel.recorder.model,
  reviewModelOverride: stepModel.recorder.model,  // 新增
  onStepResult: ({ roundIndex, toolResults }) => {
    stepModel.recorder.addToolResults(roundIndex, toolResults);
  },
});
```

这样子 Agent 的 LLM 调用也会被录制，回放时能完整复现。

---

### 1.2 注册 `review_animation` 工具

**文件**：`packages/backend/src/agents/tools.ts`

#### 新增 Schema（在 `exploreHtmlInputSchema` 附近，约 line 1118 之后）

```typescript
const reviewAnimationInputSchema = jsonSchema({
  type: "object" as const,
  properties: {
    node_id: { type: "string" as const, description: "要审核的节点ID" },
    problem: { type: "string" as const, description: "问题描述，如'筷子折射动画不显示'、'练习题提交按钮没反应'" },
    filename: { type: "string" as const, description: "HTML 文件名（默认主HTML）" },
    review_type: { type: "string" as const, enum: ["animation", "quiz", "full-page"], description: "审查类型（默认 animation）" },
  },
  required: ["node_id", "problem"],
  additionalProperties: false,
});

const reviewAnimationArgsSchema = z.object({
  node_id: z.string(),
  problem: z.string(),
  filename: z.string().optional(),
  review_type: z.enum(["animation", "quiz", "full-page"]).optional(),
});
```

#### 新增 import（文件顶部）

```typescript
import { runReviewAnimationAgent, type ReviewType } from "./review-animation-agent.js";
```

#### 工具定义（在 `explore_html` 工具之后，约 line 2661 之后）

```typescript
// ========================================================================
// 14. review_animation — 读写子代理审核+修复动画/交互问题
// ========================================================================
review_animation: {
  description: `派一个读写子代理审查并修复节点 HTML 中的动画/交互问题。子代理拥有搜索、读取和修改 HTML 的能力，多轮操作（独立上下文，不占主代理上下文），完成后返回修复报告。

使用场景：
- 用户报告某个动画显示异常、不工作、交互有问题
- 用户说"修复XX动画"、"动画有bug"、"按钮点不了"
- 生成页面后主动审查动画质量
- 出题后检查选项是否重复、答案是否正确

参数说明：
- node_id：节点ID
- problem：问题描述，尽量具体（如"筷子折射动画的光源不移动"比"动画有问题"更有效）
- review_type：animation（动画修复，10步）/ quiz（测验修复，10步）/ full-page（全页审查，18步）
- filename：HTML 文件名（默认主HTML）`,
  inputSchema: reviewAnimationInputSchema,
  mapDirty: true,   // 修改 HTML，需要刷新上下文
  silent: false,    // 显示 SSE 事件，让用户看到审核进度
  execute: async (rawArgs: Record<string, unknown>): Promise<ToolResult> => {
    const parsed = reviewAnimationArgsSchema.safeParse(rawArgs);
    if (!parsed.success) {
      return { success: false, result: "error", display: `参数校验失败: ${parsed.error.issues.map(i => `${i.path.join(".")}: ${i.message}`).join("; ")}` };
    }
    const args = parsed.data;

    // Validate node_id
    if (!isValidNodeId(args.node_id)) {
      return { success: false, result: "error", display: "节点ID格式错误" };
    }

    // Validate filename for path traversal
    if (args.filename && !isValidHtmlFilename(args.filename)) {
      return { success: false, result: "error", display: "filename 参数不合法" };
    }

    // Need LLM config for sub-agent
    if (!llmConfig || !llmConfig.api_key) {
      return { success: false, result: "error", display: "review_animation 需要 LLM 配置才能运行子代理" };
    }

    try {
      const effectiveLlmConfig = {
        protocol: (llmConfig.protocol ?? "openai") as "openai" | "anthropic",
        provider: (llmConfig.provider ?? "") as string,
        model: (llmConfig.model ?? "") as string,
        api_key: (llmConfig.api_key ?? "") as string,
        base_url: (llmConfig.base_url ?? "") as string,
        max_tokens: llmConfig.max_tokens as number | undefined,
      };
      const model = (reviewModelOverride ?? createModel(effectiveLlmConfig)) as LanguageModelV3;

      const result = await runReviewAnimationAgent({
        userId,
        dataDir,
        nodeId: args.node_id,
        filename: args.filename,
        problem: args.problem,
        reviewType: (args.review_type ?? "animation") as ReviewType,
        model,
        abortSignal,
      });

      if (!result.success) {
        return { success: false, result: "error", display: result.report };
      }

      return {
        success: true,
        result: "success",
        display: result.passed
          ? `✅ 审核通过，无需修改（${result.durationMs}ms）`
          : `⚠️ 审核发现问题${result.editsApplied > 0 ? `，已修复${result.editsApplied}处` : ""}（${result.durationMs}ms）`,
        detail: result.report,
        data: {
          passed: result.passed,
          edits_applied: result.editsApplied,
          duration_ms: result.durationMs,
          token_usage: result.tokenUsage,
        },
        updated_nodes: result.editsApplied > 0 ? [args.node_id] : undefined,
      };
    } catch (err) {
      return { success: false, result: "error", display: `review_animation 失败: ${err instanceof Error ? err.message : String(err)}` };
    }
  },
  toModelOutput: async ({ output }: { output: ToolResult }) => {
    if (!output.success) {
      return { type: "text" as const, value: `审核失败: ${output.display}` };
    }
    // 区分审核通过和发现问题
    const passed = output.data?.passed as boolean | undefined;
    if (passed) {
      return { type: "text" as const, value: output.detail ?? "✅ 审核通过" };
    }
    return { type: "text" as const, value: output.detail ?? output.display ?? "⚠️ 审核发现问题" };
  },
},
```

**关键细节**：
- `mapDirty: true`：因为 edit_html 可能修改 HTML，需要刷新上下文
- `silent: false`：与 explore_html 的 `silent: true` 不同，审核结果应让用户看到
- `updated_nodes`：只有在 `editsApplied > 0` 时才包含节点 ID，避免误触 Playwright 验证
- `toModelOutput`：区分审核通过和发现问题，让主 Agent 知道结果
- `reviewModelOverride`：优先使用外部注入的模型（录制回放时用 recording model）

---

### 1.3 系统提示词增加审核指引

**文件**：`packages/backend/src/agents/context.ts`

#### 修改 1：在 `SINGLE_FILE_INTRO_PROMPT` 末尾（约 line 432）追加

在 "### 更新已有介绍页" 部分之后追加：

```
### 动画/交互审核与修复

当用户报告页面中某个动画或交互有问题时（如"动画不显示"、"按钮点不了"、"题目选项重复"），使用 review_animation 工具派遣读写子代理审核并修复：

- review_animation(node_id="xxx", problem="描述问题") — 子代理先审核，发现问题则修复，无问题则报告通过
- review_type 参数：animation（动画审核，默认）/ quiz（测验审核）/ full-page（全页审核）

推荐用法：
- 用户说"XX动画有bug" → review_animation(node_id="xxx", problem="XX动画...", review_type="animation")
- 用户说"练习题提交不了" → review_animation(node_id="xxx", problem="练习题提交...", review_type="quiz")
- 生成页面后主动审核 → review_animation(node_id="xxx", problem="检查所有动画和交互", review_type="animation")
- 子代理审核通过时返回"✅ 审核通过"，发现问题时返回修复报告
```

#### 修改 2：在 `BASE_SYSTEM_PROMPT` 中 review_animation 的简短说明

在 `BASE_SYSTEM_PROMPT` 的工具列表部分（约 line 192，`explore_html` 描述之后）追加：

```
### review_animation — 派遣读写子代理审核并修复动画/交互问题
当用户报告页面中的动画、交互或测验有问题时使用。子代理先审核代码是否存在问题，发现问题则修复，无问题则报告"审核通过"。中间结果不占主代理上下文，只返回最终审核报告。
- animation：审核动画（10步）
- quiz：审核测验/练习（10步）
- full-page：全页审核（18步）
```

---

### 1.4 SSE 进度事件

**文件**：`packages/backend/src/agents/agent-flow.ts`

在 `tool-result` 处理部分（约 line 384，现有 `plan_intro_page` 和 `edit_html` 的 step_progress 之后）追加：

```typescript
if (part.toolName === "review_animation") {
  const passed = toolOutput?.data?.passed as boolean | undefined;
  yield {
    type: "step_progress",
    stage: !toolOutput?.success ? "review_failed" : (passed ? "review_passed" : "review_fixed"),
    message: !toolOutput?.success
      ? `审核失败${toolOutput?.display ? `: ${toolOutput.display}` : ""}`
      : passed
        ? "✅ 审核通过，无需修改"
        : `⚠️ 审核发现问题${toolOutput?.data?.edits_applied ? `，已修复${toolOutput.data.edits_applied}处` : ""}`,
  } as SSEEvent;
}
```

> 注意：当前前端 `dispatchSSEEvent()` 忽略 `step_progress` 事件。此事件为后续 UI 展示预留，Phase 1 不需要前端改动。

---

### 1.5 LoopBreaker 考量

**无需修改 loop-breaker.ts**。原因：

1. **父 Agent 层面**：`review_animation` 是父 Agent 的一个工具调用。LoopBreaker 的 `maxIdenticalCalls: 2` 已限制相同参数重复调用。`maxConsecutiveSameTool: 30` 也足够。
2. **子 Agent 层面**：子 Agent 的 `stepCountIs(maxSteps)` 限制了总步数（最多 18 步），不存在无限循环风险。
3. **review → edit → review 循环**：如果父 Agent 调用 `review_animation` 后发现问题没修好，再次调用 `review_animation`，LoopBreaker 的 `maxIdenticalCalls: 2` 允许最多 2 次相同参数的调用，第 3 次被拦截。这是合理的——如果修了 2 次还没修好，应该让用户介入。

---

### Phase 1 验证

1. **编译**：`npm run build` 全量编译通过
2. **真实 LLM 测试**：`cd packages/backend && npm run test:real:record` — 4 个测试用例全部通过并录制
3. **回放验证**：`cd packages/backend && npm run test:real` — 录制回放通过（0 token 消耗）
4. **手动端到端**：在聊天中说"修复这个动画" → 主 Agent 调用 review_animation → 子 Agent 修复 → 前端看到修复报告
5. **回归测试**：`cd packages/backend && npm run test:all` 全量通过

---

## Phase 2：配置项 + UI

### 2.1 Config Schema 变更 + 数据迁移

#### 2.1.1 更新 ContentGenConfigSchema

**文件**：`packages/shared/src/schemas/config.ts`

```typescript
export const ContentGenConfigSchema = z.object({
  intro_generation_mode: z.enum(["simple", "single-file"]).default("simple"),
  review_animation_mode: z.enum(["off", "auto", "always"]).default("auto"),
});
```

三种模式：
- `"off"`：review_animation 工具不注册（父 LLM 看不到）
- `"auto"`（默认）：工具注册，LLM 自行判断何时使用
- `"always"`：每次生成介绍页后自动审核

#### 2.1.2 递增数据版本

**文件**：`packages/shared/src/schemas/map.ts`

```typescript
export const CURRENT_DATA_VERSION = 4;  // 原来是 3
```

同步更新 `SUPPORTED_DATA_VERSIONS` 数组，加入 `4`。

#### 2.1.3 V3 → V4 迁移器

**文件**：`packages/backend/src/services/data-migrators.ts`

```typescript
async function migrateV3ToV4(userId: string, dataDir: string): Promise<void> {
  const userDir = path.join(dataDir, userId);

  // 迁移 config.json：为 content_gen 添加 review_animation_mode
  const configPath = path.join(userDir, "config.json");
  if (await fse.pathExists(configPath)) {
    try {
      const configData = await fse.readJson(configPath);
      if (configData.content_gen && !("review_animation_mode" in configData.content_gen)) {
        configData.content_gen.review_animation_mode = "auto";
      } else if (!configData.content_gen) {
        configData.content_gen = { intro_generation_mode: "simple", review_animation_mode: "auto" };
      }
      await fse.writeJson(configPath, configData, { spaces: 2 });
    } catch (err) {
      logWarn("data-migrators: failed to migrate config.json V3→V4", {
        userId,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // 更新 map.json 版本号
  const mapPath = path.join(userDir, "map.json");
  if (await fse.pathExists(mapPath)) {
    try {
      const mapData = await fse.readJson(mapPath);
      mapData._version = 4;
      await fse.writeJson(mapPath, mapData, { spaces: 2 });
    } catch (err) {
      logWarn("data-migrators: failed to update map.json version V3→V4", {
        userId,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
```

注册到 migrators 表：
```typescript
const migrators: Record<number, Migrator> = {
  1: migrateV1ToV2,
  2: migrateV2ToV3,
  3: migrateV3ToV4,  // 新增
};
```

#### 2.1.4 迁移测试

**文件**：`packages/backend/src/services/data-migrators.test.ts`

新增测试用例：
- V3 config.json（有 content_gen 但无 review_animation_mode）→ 迁移后包含 `review_animation_mode: "auto"`
- V3 config.json（无 content_gen）→ 迁移后包含完整 `content_gen: { intro_generation_mode: "simple", review_animation_mode: "auto" }`
- map.json 的 `_version` 更新为 4

---

### 2.2 后端配置解析

#### 2.2.1 解析 review_animation_mode

**文件**：`packages/backend/src/routes/chat.ts`

在 `resolveIntroGenerationMode()` 附近新增：

```typescript
async function resolveReviewAnimationMode(userId: string): Promise<"off" | "auto" | "always"> {
  try {
    const userConfig = await configService.readConfig(userId);
    return userConfig.content_gen?.review_animation_mode ?? "auto";
  } catch {
    return "auto";
  }
}
```

在 chat 路由中调用并传入 `AgentFlowInput`。

#### 2.2.2 扩展 AgentFlowInput

**文件**：`packages/backend/src/agents/agent-flow.ts`

```typescript
export interface AgentFlowInput {
  // ...existing fields...
  reviewAnimationMode?: "off" | "auto" | "always";  // 新增
}
```

#### 2.2.3 条件注册工具

**文件**：`packages/backend/src/agents/tools.ts`

修改 `createAgentTools` 签名，新增 `reviewAnimationMode` 参数：

```typescript
export function createAgentTools(
  userId: string,
  dataDir: string,
  introGenerationMode?: "simple" | "single-file",
  llmConfig?: Record<string, unknown>,
  introModelOverride?: unknown,
  quizEvalModelOverride?: unknown,
  rawLog?: { ... },
  abortSignal?: AbortSignal,
  reviewAnimationMode?: "off" | "auto" | "always",  // 新增
)
```

在 tools 记录中，`review_animation` 工具只在 `reviewAnimationMode !== "off"` 时注册：

```typescript
// 在 tools 对象构建完成后、return 之前
const finalTools: Record<string, AgentToolDef> = { ...tools };

// 条件注册 review_animation
if (reviewAnimationMode !== "off") {
  finalTools.review_animation = { ... }; // 如 1.2 定义
}

return finalTools;
```

> 或者更简洁：在 tools 对象内始终定义 review_animation，但在 `reviewAnimationMode === "off"` 时从对象中删除。选择哪种方式取决于代码风格偏好。

#### 2.2.4 "always" 模式的自动触发

**文件**：`packages/backend/src/agents/context.ts`

在 `buildSystemPrompt` 中，当 `reviewAnimationMode === "always"` 且 `introGenerationMode === "single-file"` 时，在 `SINGLE_FILE_INTRO_PROMPT` 的审核指引后追加强制指令：

```typescript
if (reviewAnimationMode === "always" && introGenerationMode === "single-file") {
  prompt += `

⚠️ **自动审核模式已启用**：每次 create_node 生成介绍页或 edit_html 修改动画代码后，你**必须**调用 review_animation(node_id="xxx", problem="检查所有动画和交互是否正常工作", review_type="animation") 进行自动审核。这是强制步骤，不能跳过。`;
}
```

> 这利用 LLM 的指令遵循能力，而非命令式的后处理钩子。与现有的"plan → create_node → edit_html"流程（通过系统提示词引导）一致。

修改 `buildSystemPrompt` 签名：

```typescript
export function buildSystemPrompt(
  context: AgentContext,
  introGenerationMode?: "simple" | "single-file",
  reviewAnimationMode?: "off" | "auto" | "always",  // 新增
): string
```

---

### 2.3 前端 SettingsPanel 变更

**文件**：`packages/frontend/src/components/SettingsPanel/SettingsPanel.tsx`

#### 2.3.1 新增状态

```typescript
const [reviewMode, setReviewMode] = useState<"off" | "auto" | "always">("auto");
```

#### 2.3.2 加载配置

在 `loadConfig()` 中追加：

```typescript
setReviewMode(config.content_gen?.review_animation_mode ?? "auto");
```

#### 2.3.3 更新处理器

```typescript
const handleSetReviewMode = async (mode: "off" | "auto" | "always") => {
  try {
    await apiUpdateContentGen("default", {
      intro_generation_mode: introMode,
      review_animation_mode: mode,
    });
    setReviewMode(mode);
  } catch (err) {
    setSaveMsg(`设置失败: ${err instanceof Error ? err.message : String(err)}`);
    setTimeout(() => setSaveMsg(""), 3000);
  }
};
```

#### 2.3.4 UI 渲染

在 intro_generation_mode 按钮组之后，新增审核模式按钮组。参照现有的 `handleSetIntroMode` 按钮样式：

```tsx
{/* 动画审核 */}
<div style={{ marginTop: 16 }}>
  <div style={{ fontSize: 14, fontWeight: 500, marginBottom: 8 }}>动画审核</div>
  <div style={{ display: "flex", gap: 8 }}>
    <button
      onClick={() => handleSetReviewMode("off")}
      style={{
        padding: "6px 16px",
        border: reviewMode === "off" ? "2px solid #4a90d9" : "1px solid #ddd",
        background: reviewMode === "off" ? "#e8f0fe" : "#f5f5f5",
        borderRadius: 6,
        cursor: "pointer",
      }}
    >关闭</button>
    <button
      onClick={() => handleSetReviewMode("auto")}
      style={{ /* similar, active when reviewMode === "auto" */ }}
    >智能</button>
    <button
      onClick={() => handleSetReviewMode("always")}
      style={{ /* similar, active when reviewMode === "always" */ }}
    >始终</button>
  </div>
  <div style={{ fontSize: 12, color: "#666", marginTop: 4 }}>
    {reviewMode === "off" && "不自动审核，生成更快"}
    {reviewMode === "auto" && "复杂动画自动审核（推荐）"}
    {reviewMode === "always" && "每次生成动画后都审核"}
  </div>
</div>
```

#### 2.3.5 API 类型更新

**文件**：`packages/frontend/src/services/api.ts`

更新 `apiUpdateContentGen` 的参数类型以包含 `review_animation_mode`：

```typescript
export async function apiUpdateContentGen(
  userId: string,
  contentGen: {
    intro_generation_mode: "simple" | "single-file";
    review_animation_mode?: "off" | "auto" | "always";  // 新增
  },
  transport: Transport = defaultTransport(),
): Promise<void>
```

> 后端路由 `PUT /api/config/:userId/content-gen` 已使用 `ContentGenConfigSchema` 验证，Schema 更新后自动支持新字段，无需修改路由代码。

---

### Phase 2 验证

1. **编译**：`npm run build` 全量编译通过
2. **迁移测试**：V3→V4 迁移正确
3. **配置测试**：`apiUpdateContentGen` 更新 review_animation_mode 成功
4. **UI 测试**：SettingsPanel 三按钮切换正常，移动端/桌面端都正确
5. **"off" 模式**：review_animation 工具不可见
6. **"always" 模式**：生成介绍页后自动触发审核
7. **全量测试**：`cd packages/backend && npm run test:all` 通过

---

## 关键文件清单

| 操作 | 文件路径 |
|------|---------|
| **新建** | `packages/backend/src/agents/review-animation-agent.ts` |
| **新建** | `packages/backend/src/test-cases/70-review-animation-btn/case.json` + fixture |
| **新建** | `packages/backend/src/test-cases/71-review-animation-css-scope/case.json` + fixture |
| **新建** | `packages/backend/src/test-cases/72-review-quiz-duplicate/case.json` + fixture |
| **新建** | `packages/backend/src/test-cases/73-review-no-issue/case.json` + fixture |
| **新建** | `packages/backend/src/test-real/70-review-animation-btn-real.test.ts` |
| **新建** | `packages/backend/src/test-real/71-review-animation-css-scope-real.test.ts` |
| **新建** | `packages/backend/src/test-real/72-review-quiz-duplicate-real.test.ts` |
| **新建** | `packages/backend/src/test-real/73-review-no-issue-real.test.ts` |
| **修改** | `packages/backend/src/agents/tools.ts` — 注册工具 + schema + import + reviewModelOverride 参数 |
| **修改** | `packages/backend/src/agents/context.ts` — 系统提示词 + buildSystemPrompt 签名 |
| **修改** | `packages/backend/src/agents/agent-flow.ts` — SSE 事件 + AgentFlowInput + reviewModelOverride |
| **修改** | `packages/backend/src/services/chat-service.ts` → `run-case.ts` — reviewModelOverride 传入录制 |
| **修改** | `packages/shared/src/schemas/config.ts` — ContentGenConfigSchema 新字段 |
| **修改** | `packages/shared/src/schemas/map.ts` — CURRENT_DATA_VERSION 3→4 |
| **修改** | `packages/backend/src/services/data-migrators.ts` — V3→V4 迁移器 |
| **修改** | `packages/backend/src/services/data-migrators.test.ts` — 迁移测试 |
| **修改** | `packages/backend/src/routes/chat.ts` — resolveReviewAnimationMode |
| **修改** | `packages/frontend/src/components/SettingsPanel/SettingsPanel.tsx` — 审核模式 UI |
| **修改** | `packages/frontend/src/services/api.ts` — apiUpdateContentGen 类型 |

## 复用的现有函数/模块

| 函数/模块 | 来源文件 | 用途 |
|-----------|---------|------|
| `searchInHtml()` | [html-search.ts](packages/backend/src/agents/html-search.ts) | 子 Agent 的 search_html 工具 |
| `readHtmlRange()` | [html-search.ts](packages/backend/src/agents/html-search.ts) | 子 Agent 的 read_html_range 工具 |
| `readHtmlBodyFromDisk()` | [html-io.ts](packages/backend/src/agents/html-io.ts) | 从磁盘读取 HTML body |
| `applyEditWithValidation()` | [file-edit.ts](packages/backend/src/agents/file-edit.ts) | 子 Agent 的 edit_html 核心逻辑 |
| `buildHtmlDocument()` | [tools.ts](packages/backend/src/agents/tools.ts) | 编辑后重新包装完整 HTML 文档 |
| `MapService.addHtmlFile()` | [map-service.ts](packages/backend/src/services/map-service.ts) | 写入编辑后的 HTML |
| `findPrimaryHtmlFile()` | [map-service.ts](packages/backend/src/services/map-service.ts) | 解析默认 HTML 文件名 |
| `isValidNodeId()` | [path-guard.ts](packages/backend/src/agents/path-guard.ts) | 节点 ID 格式校验 |
| `isValidHtmlFilename()` | [path-guard.ts](packages/backend/src/agents/path-guard.ts) | 文件名路径遍历防护 |
| `createModel()` | [llm.ts](packages/backend/src/services/llm.ts) | 创建 LLM 模型实例 |

## 实施顺序

```
Phase 1（可并行起步）：
  1.1 review-animation-agent.ts ←—— 无依赖，最先开始
  1.3 context.ts 提示词       ←—— 无依赖，可与 1.1 并行
  1.2 tools.ts 注册工具       ←—— 依赖 1.1
  1.4 agent-flow.ts SSE       ←—— 依赖 1.2
  1.5 LoopBreaker             ←—— 无代码改动，分析确认即可

Phase 2（依赖 Phase 1）：
  2.1 config schema + 迁移    ←—— 依赖 Phase 1 设计定稿
  2.2 后端配置解析            ←—— 依赖 2.1 + 1.2
  2.3 前端 UI                 ←—— 依赖 2.1
```

## 风险与缓解

| 风险 | 缓解措施 |
|------|---------|
| 子 Agent edit_html 写入与父 Agent 并发冲突 | 子 Agent 在 ToolExecutionQueue 的串行队列中执行，父 Agent 不会在子 Agent 运行期间做其他工具调用 |
| 子 Agent 修改质量不可信 | 修改后的 HTML 仍走 Playwright 后验证；用户可在聊天中继续反馈 |
| 审核→修复→再审核无限循环 | LoopBreaker 的 maxIdenticalCalls=2 限制相同参数最多 2 次；stepCountIs 限制子 Agent 总步数 |
| 大 HTML 文件子 Agent token 消耗高 | 默认 "auto" 模式减少触发；子 Agent 只搜索局部而非全文 |
| maxOutputTokens 不够 | 设为 8192（比只读 Agent 的 4096 更大），足够 edit 工具输出 |
