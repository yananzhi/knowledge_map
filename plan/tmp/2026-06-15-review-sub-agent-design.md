# 审核子 Agent 设计文档

> 日期：2026-06-15
> 状态：设计阶段，待评审

---

## 1. 问题陈述

当前动画生成（单文件/多步模式）存在质量问题：

1. **动画逻辑错误**：生成的动画可能有 JS 错误、CSS 作用域泄漏、零尺寸容器等问题（Playwright 验证已能检测，但只是报告、不自动修复）
2. **内容错误**：出题时两个选项相同、题目与知识点不匹配
3. **视觉/交互问题**：动画不够直观、交互逻辑不合理

**核心矛盾**：主 Agent 在生成动画时上下文已经很长（之前的搜索、创建节点、多轮编辑），LLM 注意力分散，生成质量下降。子 Agent 的核心优势是**清空上下文、用专注的上下文审核**。

---

## 2. 现有架构基础

### 2.1 已有的子 Agent 模式：`explore-html-agent`

这是本项目唯一已有的子 Agent，设计成熟，可作为审核子 Agent 的参考模板：

| 特性 | explore-html-agent | 审核子 Agent（设计目标） |
|------|-------------------|------------------------|
| **调用方式** | `explore_html` 工具内部调用 `runExploreHtmlAgent()` | `review_animation` 工具内部调用 `runReviewAgent()` |
| **LLM API** | `generateText`（非流式，结果不需要实时推送） | `generateText` 或 `streamText`（取决于是否需要流式反馈） |
| **工具集** | 只读：`search_html` + `read_html_range` | 读写：`search_html` + `read_html_range` + `edit_html` |
| **上下文** | 预加载 HTML body，工具操作内存数据 | 预加载 HTML body + 审核要求，工具可修改文件 |
| **步数限制** | quick=3, medium=6, very thorough=10 | 需要更多步数（审核+修改），约 10-15 步 |
| **返回值** | 文本报告（行号+关键标识符） | 审核结果 + 修改摘要（是否通过、改了什么） |
| **node_id** | 固定，不可由子 Agent 更改 | 固定，不可由子 Agent 更改 |
| **AbortSignal** | 从父 Agent 传入 | 从父 Agent 传入 |

### 2.2 已有的验证机制：Playwright HTML 验证

在 `agent-flow.ts` 的后处理阶段，Playwright 检测：
- JS 错误（`pageerror` 事件）
- 零尺寸动画容器
- CSS 作用域泄漏（裸选择器）
- 未渲染的 LaTeX

**局限**：这是**被动的**——只报告问题，不修复。而且只能检测技术性错误，无法判断内容正确性（如两个选项相同）。

### 2.3 已有的 LLM 内部调用

5 个工具内部已有 LLM 调用：
- `plan_intro_page` → `generateText()` 规划页面
- `explore_html` → `generateText()` 子 Agent 探索
- `evaluate_quiz_answers` → `streamText()` 评估答案
- `guardCreateNode` Tier 2 → `streamText()` 检查领域相关性
- 各种辅助生成（标题、引导词等）

审核子 Agent 的模式与 `explore_html` 最相似，但增加了**写能力**。

---

## 3. 触发策略：三个决策点

### 3.1 决策点 A：是否做成配置项？

**选项 A1：用户配置项**（设置面板可见）

在 `content_gen` 中新增 `animation_review` 字段：

```typescript
// packages/shared/src/schemas/config.ts
export const ContentGenConfigSchema = z.object({
  intro_generation_mode: z.enum(["simple", "single-file"]).default("simple"),
  animation_review: z.enum(["off", "auto", "always"]).default("auto"),
});
```

| 值 | 含义 | 适用场景 |
|---|---|---|
| `"off"` | 不自动审核 | 用户觉得慢，愿意接受质量风险 |
| `"auto"` | LLM 自行判断是否需要审核（默认） | 平衡速度与质量 |
| `"always"` | 每次生成动画后都审核 | 质量优先 |

**UI 变更**：SettingsPanel 的"内容生成设置"区域新增三个按钮。

### 3.2 决策点 B：LLM 自行决定是否审核？

**当 `animation_review === "auto"` 时**：

在系统提示词中增加策略指导：
- 生成动画后，如果动画较复杂（>1 个 animation-container、涉及 Canvas/SVG、含交互逻辑），建议调用 `review_animation` 审核
- 简单的 CSS 动画可以跳过审核
- 如果用户在聊天中提到动画有问题，必须调用 `review_animation`

LLM 通过阅读 `plan_intro_page` 的结果（动画列表）或 `edit_html` 的返回信息判断复杂度。

### 3.3 决策点 C：注册为 Tool（面向用户主动调用）

无论配置如何，`review_animation` 都注册为工具。适用场景：
- 用户在聊天中说"这个动画有问题/不动了/看不懂"
- 用户发现出题有错误（如两个选项相同）
- 用户要求优化动画

**这三种策略不互斥，而是叠加的**：
- 配置项控制"自动触发"行为
- LLM 判断在 "auto" 模式下起作用
- 工具注册保证用户随时可以手动触发

---

## 4. 子 Agent 设计

### 4.1 接口定义

```typescript
// packages/backend/src/agents/review-animation-agent.ts

export interface ReviewAnimationAgentInput {
  readonly userId: string;
  readonly dataDir: string;
  readonly nodeId: string;
  readonly filename?: string;         // 默认主 HTML 文件
  readonly reviewScope: "animation" | "quiz" | "full-page";
  readonly reviewPrompt: string;      // 审核要求（来自父 Agent 或用户）
  readonly model: LanguageModelV3;
  readonly abortSignal?: AbortSignal;
}

export interface ReviewAnimationAgentResult {
  readonly success: boolean;
  readonly report: string;            // 审核报告
  readonly fixed: boolean;            // 是否执行了修改
  readonly fixSummary: string;        // 修改摘要（改了什么）
  readonly updatedNodes: string[];    // 被修改的节点 ID
  readonly durationMs: number;
  readonly tokenUsage?: {
    readonly inputTokens?: number;
    readonly outputTokens?: number;
  };
}
```

### 4.2 核心设计问题：代码定位是谁的责任？

**这是最关键的架构决策。** 有三个方案：

#### 方案 R1：父 Agent 定位，子 Agent 只审核+修改

```
父 Agent: search_html("anim-light-source") → 找到 line 45-89
父 Agent: 调用 review_animation({
  nodeId: "xxx",
  reviewPrompt: "审核 anim-light-source 动画（line 45-89），检查交互逻辑",
  preloadedContext: "anim-light-source 位于 line 45-89，是光源动画..."
})
子 Agent: 在清爽上下文中审核 → 如有问题则 edit_html 修改
```

**优点**：
- 子 Agent 上下文最精简（不用搜索定位）
- 父 Agent 搜索时已消耗 token，子 Agent 不重复
- 子 Agent 系统提示词更简单

**缺点**：
- 父 Agent 定位不准确时，子 Agent 可能审核错误区域
- 父 Agent 传递行号可能在编辑后失效

#### 方案 R2：子 Agent 自行定位+审核+修改

```
父 Agent: 调用 review_animation({
  nodeId: "xxx",
  reviewPrompt: "审核光源动画的交互逻辑是否正确",
})
子 Agent: search_html("anim-light-source") → 定位 → 审核 → edit_html 修改
```

**优点**：
- 子 Agent 有完整控制权，定位+修改一体
- 不依赖父 Agent 的定位准确性
- 更符合"清空上下文、专注审核"的初衷

**缺点**：
- 子 Agent 需要更多步数（搜索+审核+修改）
- 搜索定位消耗 token

#### 方案 R3：混合方案（推荐）

```
父 Agent: 提供线索（anim_id、问题描述），但不提供精确行号
子 Agent: 用线索快速定位（search 1-2 步），然后审核+修改
```

**设计**：
- `reviewPrompt` 包含 anim_id / section_id / 问题描述
- 子 Agent 的系统提示词包含 HTML 命名规则（同 explore-html-agent），能高效定位
- 子 Agent 先定位（1-2 步搜索），再审核，再修改
- 定位步数远少于父 Agent（因为子 Agent 有专注的上下文和明确的命名规则）

**推荐理由**：
- 子 Agent 定位效率高（有命名规则 + 专注上下文）
- 父 Agent 不需要精确定位（省 token）
- 修改后行号变化不影响子 Agent（子 Agent 基于实时内容操作）

### 4.3 子 Agent 工具集

| 工具 | 类型 | 说明 |
|------|------|------|
| `search_html` | 只读 | 搜索定位代码 |
| `read_html_range` | 只读 | 读取行范围 |
| `edit_html` | 读写 | 修改代码（固定 node_id，不可更改） |

与 explore-html-agent 的关键区别：**增加了 `edit_html`**。

`edit_html` 在子 Agent 中的实现需要特别注意：
1. **node_id 固定**：子 Agent 不能修改其他节点
2. **文件系统实时操作**：不像 explore-html-agent 预加载到内存，修改必须写磁盘
3. **原子性**：每次 edit_html 后，后续 search/read 读到的是修改后的内容

### 4.4 子 Agent 系统提示词

```
你是一个 HTML 动画和内容审核专家。你的任务是：审核指定节点的 HTML 页面，
检查动画逻辑、交互正确性、内容准确性，并直接修复发现的问题。

=== 审核策略 ===
1. 先定位目标代码（用 search_html + read_html_range）
2. 逐项检查审核要求中列出的问题
3. 如果发现问题，用 edit_html 修复
4. 修复后重新读取修改区域，确认修复正确

=== 审核清单 ===
动画审核：
- JS 运行时错误（变量未定义、事件监听器未绑定）
- CSS 作用域泄漏（动画内样式影响全局）
- 交互逻辑正确性（按钮点击、拖拽、输入反馈）
- 视觉效果（元素不可见、零尺寸容器、溢出）
- 动画流畅性（requestAnimationFrame 使用、过渡效果）

出题审核：
- 选项不重复
- 正确答案与 data-answer 一致
- 题目与知识点匹配
- LaTeX 公式正确渲染

=== 代码规范 ===
修改动画时必须遵守：
- CSS 选择器必须以 #anim-xxx 前缀限定作用域
- JS 必须用 IIFE 包裹，不污染全局
- 修改变量/函数名时，确保所有引用同步更新
- 修改后确认 HTML 结构完整（标签闭合）

=== 输出格式 ===
审核完成：
- 审核结果：通过/未通过
- 发现的问题：[列表]
- 已修复的问题：[列表 + 修改摘要]
- 未修复的问题：[列表 + 原因]

无需修改：
- 审核结果：通过
- 确认检查的项：[列表]
```

### 4.5 步数与 Token 预算

| 审核范围 | 定位步数 | 审核步数 | 修改步数 | 总计 |
|----------|---------|---------|---------|------|
| 单个动画 | 1-2 | 2-3 | 1-3 | 4-8 |
| 出题检查 | 1-2 | 2-3 | 1-2 | 4-7 |
| 整页审核 | 3-5 | 4-8 | 2-5 | 9-18 |

**建议 maxSteps**：
- `animation` / `quiz`：10
- `full-page`：18

**Token 预算**：
- `maxOutputTokens: 4096`（推理模型安全下限）
- 输入 token 约 2000-4000（系统提示词 + HTML 片段 + 工具调用历史）

---

## 5. 工具注册：`review_animation`

### 5.1 工具定义

```typescript
// 在 tools.ts 中注册
review_animation: {
  description: `审核指定节点的 HTML 页面动画/交互/内容正确性，并自动修复问题。

使用场景：
- 动画生成后检查逻辑是否正确
- 用户反馈动画有问题时审核并修复
- 出题后检查选项是否重复、答案是否正确

审核在独立的子 Agent 中执行，上下文清爽专注，能发现主 Agent 生成时遗漏的问题。

参数：
- node_id: 要审核的节点 ID
- review_scope: 审核范围 — "animation"（动画逻辑）、"quiz"（出题内容）、"full-page"（整页）
- review_prompt: 具体的审核要求或问题描述
- filename: 可选，默认审核主 HTML 文件`,
  inputSchema: jsonSchema(reviewAnimationSchema),
  execute: async (args) => {
    // 1. 解析参数
    // 2. 获取 LLM 配置（可用专门的审核模型，或回退到主模型）
    // 3. 调用 runReviewAnimationAgent()
    // 4. 返回 ToolResult
  },
  toModelOutput: async ({ output }) => {
    // 只返回审核报告和修改摘要，不返回 ToolResult JSON 信封
    return {
      type: "text",
      value: output.success
        ? `✅ 审核完成：${output.report}\n${output.fixed ? `修复内容：${output.fixSummary}` : '无需修改'}`
        : `❌ 审核失败：${output.report}`,
    };
  },
  mapDirty: true,  // 可能修改 HTML
}
```

### 5.2 Zod Schema

```typescript
const reviewAnimationSchema = z.object({
  node_id: z.string().describe("要审核的节点 ID"),
  review_scope: z.enum(["animation", "quiz", "full-page"]).describe("审核范围"),
  review_prompt: z.string().describe("审核要求或问题描述"),
  filename: z.string().optional().describe("HTML 文件名，默认主 HTML"),
});
```

### 5.3 Guard 规则

- `review_animation` 不需要额外的 Guard 规则（它只是读+改 HTML，与 `edit_html` 等价）
- 但 LoopBreaker 应该考虑：如果连续调用 `review_animation` >2 次（审核修复→再审核→再修复），应打断（说明修复方向有问题）

---

## 6. 速度影响分析

### 6.1 当前多步模式时间开销

| 步骤 | LLM 调用 | 预估时间 |
|------|---------|---------|
| `plan_intro_page` | 1 次 generateText | 5-15s |
| `create_node` (骨架) | 1 次 streamText | 10-30s |
| `edit_html` × N | N 次 streamText | 每个 10-25s |
| **当前总计** | | **25-70s + N×(10-25s)** |

### 6.2 加入审核后的额外开销

| 审核场景 | 额外 LLM 调用 | 额外时间 |
|----------|--------------|---------|
| 单个动画审核（通过） | 1 次 generateText (4-8步) | 10-20s |
| 单个动画审核+修复 | 1 次 generateText (6-10步) | 15-35s |
| 整页审核（3 个动画） | 1 次 generateText (9-18步) | 25-50s |
| 整页审核+修复 | 1 次 generateText (15-18步) | 40-60s |

### 6.3 缓解措施

1. **默认 "auto" 模式**：LLM 只对复杂动画触发审核，简单动画跳过
2. **并行审核**：如果页面上有多个动画，可以每个动画各起一个子 Agent 并行审核（但需要 worktree 隔离防文件冲突）
   - ⚠️ 当前不建议并行，因为多个子 Agent 同时 edit_html 同一文件会冲突
   - 建议：审核按动画 ID 顺序执行，或者只审核最复杂的一个
3. **增量审核**：子 Agent 只审核最近修改的区域（通过 `edit_html` 返回的 updated_nodes 信息判断）
4. **快速审核模式**：`review_scope: "animation"` 只审核 JS 错误和视觉问题，不做内容正确性检查

---

## 7. UI 设计

### 7.1 设置面板变更

在 SettingsPanel 的"内容生成设置"区域新增：

```
┌─────────────────────────────────────────────────┐
│ 内容生成设置                                       │
│                                                   │
│ 介绍页生成模式：                                    │
│ [单步生成]  [多步生成]                               │
│                                                   │
│ 动画审核：           ← 新增                         │
│ [关闭]  [智能]  [始终]                               │
│  · 关闭：不自动审核，生成更快                         │
│  · 智能：复杂动画自动审核（推荐）                      │
│  · 始终：每次生成动画后都审核                         │
└─────────────────────────────────────────────────┘
```

### 7.2 审核过程反馈

子 Agent 审核时，前端应显示进度：

```
SSE 事件流：
tool_call_start: { tool: "review_animation", args: { review_scope: "animation" } }
step_progress: { type: "review_started", scope: "animation", nodeId: "xxx" }
step_progress: { type: "review_progress", message: "审核动画 anim-light-source..." }
tool_call_end: { tool: "review_animation", result: { success: true, fixed: true } }
```

用户在聊天面板看到：
```
🔧 正在审核动画...
✅ 审核完成：发现 1 个问题，已修复
  - 修复：anim-light-source 按钮点击事件未绑定（已修复）
```

### 7.3 用户主动触发审核

用户在聊天中说"这个动画有问题"时，主 Agent 应：
1. 调用 `search_html` 找到相关动画的 anim_id
2. 调用 `review_animation` 审核+修复

这不需要 UI 变更，聊天交互即可。

---

## 8. 实现计划

### Phase 1：最小可行版本（约 2 天）

1. **创建 `review-animation-agent.ts`**：基于 `explore-html-agent.ts` 模板
   - 只读工具（search + read）+ edit_html
   - 固定 node_id
   - 系统提示词（动画审核清单）
   - `generateText` + `stepCountIs(10)`

2. **注册 `review_animation` 工具**：在 `tools.ts` 中
   - `review_scope: "animation" | "quiz" | "full-page"`
   - `toModelOutput` 自定义序列化

3. **在系统提示词中增加审核策略**：`context.ts`
   - 在 `SINGLE_FILE_INTRO_PROMPT` 中增加审核指引
   - "auto" 模式下的判断标准

4. **后处理集成**：`agent-flow.ts`
   - 将 Playwright 验证发现的问题自动传入 `review_animation`（如果配置为 "always"）

### Phase 2：配置项 + UI（约 1 天）

1. **Config schema 变更**：`packages/shared/src/schemas/config.ts`
   - 新增 `animation_review` 字段
   - 编写 migrator（默认 "auto"）

2. **API 变更**：config 路由已支持 `content_gen`，无需新增路由

3. **前端 SettingsPanel**：新增三个审核模式按钮

### Phase 3：增强（后续迭代）

1. **并行审核**：为每个 anim_id 启动独立子 Agent（需要 worktree 隔离或临时文件策略）
2. **审核模型独立配置**：允许用户指定用于审核的 LLM（可以用更小/更快的模型）
3. **审核结果持久化**：在 node 目录记录 `_review.json`
4. **渐进式审核**：只审核最近 edit_html 修改的区域

---

## 9. 风险与开放问题

### 9.1 子 Agent edit_html 的文件冲突

子 Agent 的 `edit_html` 直接操作磁盘文件。如果主 Agent 在子 Agent 运行期间也调用了 `edit_html`，会产生冲突。

**当前方案**：子 Agent 由主 Agent 通过工具调用触发，在 `ToolExecutionQueue` 的串行队列中执行，主 Agent 不会在子 Agent 运行期间做其他工具调用。**安全**。

**未来风险**：如果引入并行子 Agent，需要隔离机制。

### 9.2 子 Agent 修改质量的信任度

子 Agent 审核并修改后，谁来保证修改是正确的？

**方案**：
- 子 Agent 修改后应 `search_html` / `read_html_range` 验证修改结果
- 修改后的 HTML 仍然走 Playwright 后验证（agent-flow 已有）
- 用户可以在聊天中继续反馈问题

### 9.3 审核子 Agent 的审核子 Agent？

无限递归审核没有意义。LoopBreaker 已防止连续调用同一工具 >2 次。`review_animation` 的 LoopBreaker 规则应特殊处理：
- 允许最多 1 次连续 review_animation（首次审核+修复后再审核一次确认）
- 第 3 次连续调用则打断

### 9.4 审核模型选择

审核不一定需要与生成相同的模型。可以用：
- 同一模型（最简单，默认）
- 更小/更快的模型（如 DeepSeek-Flash vs DeepSeek-Pro）
- 专门的代码审核模型

**建议**：Phase 1 用同一模型，Phase 3 开放配置。

---

## 10. 决策总结

| 决策点 | 建议 | 理由 |
|--------|------|------|
| 触发方式 | 配置项 "off/auto/always" + LLM 自判断 + 工具注册 | 三层叠加，覆盖所有场景 |
| 代码定位 | 方案 R3 混合：父 Agent 传 anim_id/问题，子 Agent 自行搜索定位 | 子 Agent 定位效率高，不依赖父 Agent 精确行号 |
| 子 Agent 工具 | search + read + edit（固定 node_id） | 与 explore-html-agent 一致模式 |
| 默认配置 | `"auto"` | 平衡速度与质量 |
| maxSteps | animation/quiz: 10, full-page: 18 | 足够审核+修改，不会太慢 |
| 并行审核 | Phase 1 不做 | 文件冲突风险，顺序执行更安全 |
