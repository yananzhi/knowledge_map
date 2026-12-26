# 设计：知识节点 HTML 页面生成与查看

> **文档状态：✅ 已实现**（2026-06 重写，对齐当前代码架构）
> 原始文档基于 `generate_page` 单一工具设计，已过时。当前架构采用 "Page=Node" 扁平模型 + 多工具协作。
> 本文档重写以反映真实代码。
>
> **V19 状态更新（2026-12-25 核对，数据版本 V19 / 2026-12-24）**：`page:exercise` 已从当前 `NodeTypeSchema` 删除，练习页与测验页统一为 `page:quiz`；V18→V19 migrator 会把旧 `node.json`（含归档目录）中的 `page:exercise` 改写为 `page:quiz`。当前节点类型还包含用户笔记 `page:note`。下文已同步当前枚举、类型表与示例，V19 之前的历史设计语境仍保留在文档中。

## Context

用户在聊天框输入「帮忙介绍一下 分数」时，期望：
1. AI 自动创建知识节点（`page:intro` 类型）+ 生成含真实内容的 HTML 页面（HTML 即节点本身的内容）
2. 知识图谱中点击有页面的节点图标，或聊天工具结果卡片的「查看详情」链接，都能打开 PageViewer
3. PageViewer 占据地图显示区（替换知识图谱），带返回键回到地图

## 架构概述：Page=Node 扁平模型

**核心设计**：页面就是节点本身，不存在独立的 `PageRef` 嵌入结构。每个知识节点通过 `node_type` 标识类型，通过 `html_files` 数组持有 HTML 文件名列表。

```
KnowledgeNode
├── node_type: "knowledge" | "page:intro" | "page:quiz" | "page:note" | ...
├── html_files: ["fraction.html"]   ← HTML 文件名列表（存在 nodes/{nodeId}/ 目录下）
└── ...（其他字段：id, label, parent, children, status, level 等）
```

## 1. 数据结构设计

### 1.1 节点类型体系（NodeTypeSchema）

**文件**: [map.ts](../../packages/shared/src/schemas/map.ts)

```typescript
// V19 当前枚举（packages/shared/src/schemas/map.ts）
export const NodeTypeSchema = z.enum([
  "knowledge",        // 组织/概念节点（文件夹、主题）
  "page:intro",       // 知识介绍页
  "page:review",      // 复习/总结页
  "page:quiz",        // 测验/练习页（V19 起合并原 page:exercise）
  "page:wrongbook",   // 错题本节点（系统自动创建，不允许 LLM 创建）
  "page:reference",   // 参考/速查页
  "page:other",       // 其他未分类页面
  "page:note",        // 用户笔记（由笔记 API 创建，不走通用页面生成）
]);
```

**V19 历史说明**：V18 及以前练习页使用 `page:exercise`；V19 将其删除并统一为 `page:quiz`。旧数据由 V18→V19 迁移器自动改写，旧版本 schema 快照（`NodeTypeV18Schema` 等）继续保留以解析历史数据，见 [map.ts](../../packages/shared/src/schemas/map.ts) 与 [upgrade-node-type-v19.ts](../../packages/backend/src/services/migration/upgrade-node-type-v19.ts)。节点 ID 不随类型迁移改写（例如历史 ID 仍可含 `exercise` 字样）。

| 类型 | 用途 | 示例 |
|------|------|------|
| `knowledge` | 组织/概念节点 | "数学"、"分数" |
| `page:intro` | 知识介绍页 | "分数知识介绍" |
| `page:review` | 复习/总结页 | "分数章节总结" |
| `page:quiz` | 测验/练习页（V19 起原 `page:exercise` 并入） | "分数单元测试"、"分数加减练习" |
| `page:wrongbook` | 错题本 | "分数错题集"（系统管理） |
| `page:reference` | 参考/速查页 | "分数公式速查" |
| `page:other` | 其他 | 自定义内容 |
| `page:note` | 用户笔记 | "分数复习笔记" |

**与旧文档的差异**：旧文档设计 `PageRef` 嵌入式数据结构 + `type` 枚举（`intro/exam/demo/game/solution`），已被 `NodeTypeSchema` 的 `page:xxx` 命名体系替代。

### 1.2 html_files 字段

每个节点通过 `html_files: string[]` 持有 HTML 文件名。文件物理存放在 `data/{userId}/nodes/{nodeId}/` 目录下。

### 1.3 ToolResult.data 返回 link

**文件**: [tools.ts](../../packages/backend/src/agents/tools.ts)

`create_node` 工具写入 HTML 后返回 `data`：

```typescript
data: {
  html_file: "fraction.html",
  link: "/api/pages/{userId}/{nodeId}/{filename}"
}
```

### 1.4 ToolCallResult link 字段

**文件**: [chat.ts](../../packages/shared/src/schemas/chat.ts)

```typescript
interface ToolCallResult {
  // ... 现有字段
  link?: string;   // 页面查看 URL
}
```

## 2. HTML 文件内容结构

### 2.1 buildHtmlDocument 模板

**文件**: [tools.ts](../../packages/backend/src/agents/tools.ts) — `buildHtmlDocument()`

生成的 HTML 为完整文档，内联 CSS + postMessage 通信桥 + LaTeX 渲染支持，适合 iframe 渲染。

```html
<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>{title}</title>
  <!-- KaTeX + MathJax 动态渲染支持 -->
  <link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/katex.min.css">
  <script defer src="https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/katex.min.js"></script>
  <script defer src="https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/contrib/auto-render.min.js"
    onload="renderMathInElement(...)"></script>
  <script>window.MathJax = { ... };</script>
  <script async src="https://cdn.jsdelivr.net/npm/mathjax@3/es5/tex-mml-chtml.js"></script>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; ... }
    h1 { color: #4a90d9; ... }
    .example { background: #f0f8ff; border-left: 4px solid #4a90d9; ... }
    .tip { background: #fff8e1; border-left: 4px solid #ff9800; ... }
    .real-world { background: #e8f5e9; border-left: 4px solid #4caf50; ... }
    .counter-intuitive { background: #fce4ec; border-left: 4px solid #e91e63; ... }
    .prerequisites { background: #f3e5f5; border-left: 4px solid #9c27b0; ... }
    .animation-container { background: #fafafa; border: 2px dashed #bdbdbd; ... }
    .back-btn { ... }
    .submit-btn { ... }
    .evaluate-btn { ... }
    .question.correct/.wrong/.pending { ... }
    .correct-answer-box { ... }
    .explanation-box { ... }
    /* ... 更多预定义样式 */
  </style>
  <script>
    // 父子页面通信桥
    function postToHost(action, payload) {
      try { window.parent.postMessage({ action, payload, timestamp: Date.now() }, "*"); }
      catch (e) { console.warn("[page] postMessage failed:", e); }
    }
    function goBack() { postToHost("navigate_back", {}); }
    function submitAnswers(answers) { postToHost("submit_answers", { answers, nodeId: "{NODE_ID}", htmlFile: "{HTML_FILE}" }); }
    function getAnswers() { /* 收集所有 data-q-id 题目答案 */ }
    function checkAnswers() { /* 客户端答题评估 */ }
    // goFullscreen(containerId) — 全屏支持
    // renderMath(element?) — LaTeX 重新渲染（动态 DOM 操作后调用）
    // MutationObserver — 自动检测新插入的 $...$ 内容并重新渲染
  </script>
</head>
<body>{content}</body>
</html>
```

**与旧文档的关键差异**：
1. **`HOST_ORIGIN` 注入方式**：旧文档设计 `{HOST_ORIGIN}` 占位符由后端环境变量替换，实际实现使用 `window.location.origin`（无需后端配置）
2. **LaTeX 支持**：新增 KaTeX + MathJax 自动渲染 + MutationObserver 动态重新渲染
3. **答题评估流程**：新增 `checkAnswers()` / `evaluateAnswers()` / `getAnswers()` 完整答题评估链
4. **动画容器样式**：新增 `.animation-container` / `.real-world` / `.counter-intuitive` / `.prerequisites` 等专用样式类
5. **全屏支持**：新增 `goFullscreen()` 函数

## 3. 介绍页生成模式

当前支持两种模式，通过配置 `introGenerationMode` 控制：

### 3.1 单步生成模式（simple）

**提示词**: `SIMPLE_INTRO_PROMPT`（[context.ts](../../packages/backend/src/agents/context.ts)）

流程：
```
用户: "帮忙介绍一下 分数"
  → LLM 调用 create_node(html="<完整HTML含动画>", ...)
  → 一次完成，无需后续 edit_html
```

规则：
- 所有内容（包括动画）一次性生成在一个 HTML 中
- 动画必须直接内联（CSS @keyframes / SVG / 内联 JavaScript）
- **禁止**使用空 `<div class="animation-container"></div>` 占位符

### 3.2 单文件生成模式（single-file）— 当前已启用

**提示词**: `SINGLE_FILE_INTRO_PROMPT`（[context.ts](../../packages/backend/src/agents/context.ts)）

流程（**三步必须在同一回复中完成**）：
```
用户: "帮忙介绍一下 分数"
  → Step 1: plan_intro_page(node_id, knowledge_desc)  — 规划页面结构和动画需求
  → Step 2: create_node(html="<文字+动画占位div>", ...) — 生成骨架
  → Step 3: edit_html(node_id, old_string="占位div", new_string="完整动画代码") ×N — 逐个填充动画
```

`plan_intro_page` 工具内部调用 LLM 生成规划文本，解析出可视化需求列表（`visualizations`），返回给主 Agent 作为后续步骤的指引。

动画代码规则：
- 每个动画放在 `<div class="animation-container" id="anim-xxx">` 内
- CSS 选择器必须以 `#anim-xxx` 前缀开头（防污染）
- JS 必须用 IIFE 包裹（防全局变量冲突）
- 数学公式写入 DOM 元素，KaTeX 自动渲染；MutationObserver 处理动态插入的公式
- **禁止**在动画外定义全局变量/样式，**禁止**使用 iframe 嵌入动画

**已废弃的工具**：`generate_viz` 和 `create_intro_page` 已移除（多步模式已废弃）。

### 3.3 动画审核与修复

`review_animation` 工具可派遣读写子代理审核并修复页面问题：
- `review_animation(node_id, problem, review_type)` — review_type: `"animation"` / `"quiz"` / `"full-page"`
- 配置 `reviewAnimationMode`: `"off"` / `"auto"` / `"always"` 控制 Agent 是否自动审核

## 4. 后端设计

### 4.1 页面服务路由

**文件**: [pages.ts](../../packages/backend/src/routes/pages.ts)

```
GET /api/pages/:userId/:nodeId/:fileName       — 主 HTML 文件
GET /api/pages/:userId/:nodeId/viz/:fileName   — viz 子目录 HTML（遗留，多步模式旧节点使用）
```

安全措施：
- `isValidUserId()` / `isValidNodeId()` 格式校验
- `validateSafePath()` 防路径穿越
- 文件名正则校验
- 404/400/403/500 错误处理

### 4.2 注册路由

**文件**: [index.ts](../../packages/backend/src/index.ts)

```typescript
import { pageRoutes } from "./routes/pages.js";
await app.register(pageRoutes);
```

### 4.3 create_node 工具

**文件**: [tools.ts](../../packages/backend/src/agents/tools.ts)

核心创建逻辑：
1. 校验 `node_id` 格式 + `parent_id` 存在性 + 节点非重复
2. 拒绝系统管理节点类型（`page:wrongbook`）
3. 调用 `mapService.addNode()` 创建节点，`html_files` 根据 `html` 参数是否提供自动设置
4. 若有 `html` 参数 → `buildHtmlDocument()` 构建完整 HTML → `mapService.addHtmlFile()` 写入 → 返回 `link`
5. 单文件模式下检测动画占位符数量，返回提示要求 LLM 继续调用 `edit_html`

### 4.4 edit_html 工具

**文件**: [tools.ts](../../packages/backend/src/agents/tools.ts)

精确替换 HTML 文件中的代码片段（对齐 Claude Code Edit Tool 设计）：
- 参数：`node_id`, `old_string`, `new_string`, `filename?`, `replace_all?`
- 必须先读取当前内容（`get_node(include_html=true)` 或 `search_html` + `read_html_range`）
- `old_string` 必须精确匹配文件内容（含缩进和空格）
- 支持 viz 文件编辑：`filename="viz/{viz_id}.html"`

### 4.5 agent-flow.ts 传播 link

**文件**: [agent-flow.ts](../../packages/backend/src/agents/agent-flow.ts)

`tool_call_end` 事件中传播 `link`：
```typescript
yield {
  type: "tool_call_end",
  call_id: callId,
  result: { ...existingFields, link: toolOutput?.data?.link },
};
```

## 5. 消息传递设计（SSE）

### 5.1 事件流

```
tool_call_start  { tool_name: "create_node", call_id: "..." }
tool_call_end    { call_id: "...", result: { display: "已创建「分数」", result: "success", link: "/api/pages/default/math-fraction/fraction.html" } }
text             { content: "分数是..." }
done             { updated_nodes: ["math-fraction"], trace_id: "..." }
```

### 5.2 前端接收链路

```
SSE tool_call_end → api.ts onToolCallEnd → ChatPanel onToolCallEnd →
  ToolResultItem.link = data.result.link → ToolResultCard 渲染「查看详情 →」
```

## 6. UI 设计

### 6.1 知识图谱节点：页面指示器

**文件**: [KnowledgeMap.tsx](../../packages/frontend/src/components/KnowledgeMap/KnowledgeMap.tsx)

- `TreeNode` 使用 `has_html` 字段（非旧文档的 `has_pages`）
- 有 HTML 文件的节点在右上角显示 📄 图标（hit area 覆盖图标区域）
- 错题本节点显示 📕 图标
- **点击 📄 图标**触发 `onNodePageOpen`（非旧文档的"单击节点触发"，节点本体点击仍为选择/折叠）

### 6.2 TabBar + PageViewer 组件

**TabBar** — [TabBar.tsx](../../packages/frontend/src/components/TabBar/TabBar.tsx)

```typescript
export interface Tab {
  id: string;
  title: string;
  url?: string;
  type?: "map" | "page" | "preview" | "wrongbook" | "help" | "dependency-graph" | "note";
  nodeId?: string;            // 错题本标签页用
  nodeType?: string;          // 页面节点类型，驱动聊天「当前上下文」槽位分类
  noteNodeId?: string;        // 笔记标签页用
  noteUid?: string;           // 笔记标签页用
  noteScope?: { userId: string; mapId: string | null };
  noteReadOnly?: boolean;
  previewCommitHash?: string; // 历史版本预览用
  needsRefresh?: boolean;     // 服务器内容已更新，需刷新提示
}
```

功能增强（超出旧文档设计）：
- 右键菜单：关闭左侧/右侧/其它/所有
- `vertical` prop：移动端竖向布局
- `type` 字段区分不同标签页类型
- `needsRefresh`：页面更新后提示刷新

**PageViewer** — [PageViewer.tsx](../../packages/frontend/src/components/PageViewer/PageViewer.tsx)

```
┌─────────────────────────────────────────────────────┐
│ [知识地图] [分数知识介绍 ×] [分数测验 ×]             │  ← TabBar
├─────────────────────────────────────────────────────┤
│                                                     │
│   当前活跃标签页的内容（知识地图 或 iframe）          │
│                                                     │
└─────────────────────────────────────────────────────┘
```

两种渲染模式：
1. **桌面端**（`deploymentMode === "desktop"` + `htmlContent`）：使用 `srcDoc` 直接渲染 HTML 内容
2. **服务端模式**：使用 `src={url}` 从 API 加载

**iframe sandbox 属性**（与旧文档的安全偏差）：
```html
<iframe sandbox="allow-scripts allow-same-origin allow-fullscreen" />
```

旧文档要求 `sandbox="allow-scripts"`（禁止 `allow-same-origin`），但实际代码启用了 `allow-same-origin`。
原因：桌面端 `srcDoc` 模式需要同源才能加载 HTML 内容。这是一个已知的安全偏差，需在 [父子页面安全通讯规范](../安全设计/父子页面安全通讯规范.md) 中同步说明。

**父页面 postMessage 监听**：
```typescript
const TRUSTED_ORIGIN = window.location.origin;
window.addEventListener("message", (event) => {
  if (event.origin !== TRUSTED_ORIGIN) return;
  const { action, payload } = event.data;
  if (action === "navigate_back") /* 关闭标签页，切回地图 */;
  if (action === "submit_answers") handleExamSubmit(payload);
  if (action === "evaluate_answers") handleEvaluateAnswers(payload);
});
```

### 6.3 ToolResultCard：链接

**文件**: [ToolResultCard.tsx](../../packages/frontend/src/components/ToolResultCard/ToolResultCard.tsx)

- `onLinkClick?: (link: string) => void` prop
- 有 `onLinkClick`：拦截默认跳转，调用回调
- 无 `onLinkClick`：保持 `target="_blank"` 向后兼容

### 6.4 Layout：标签页状态协调

**文件**: [Layout.tsx](../../packages/frontend/src/components/Layout/Layout.tsx) 只做设备调度；状态与回调在 [useLayoutState.ts](../../packages/frontend/src/components/Layout/useLayoutState.ts)，桌面/移动视图分别在 [DesktopLayout.tsx](../../packages/frontend/src/components/Layout/DesktopLayout.tsx) / [MobileLayout.tsx](../../packages/frontend/src/components/Layout/MobileLayout.tsx)

- `tabs` 和 `activeTabId` 使用 `usePersistedState` 持久化
- `openPageTab(url, title, type)` 函数：URL 去重，已打开则切到已有标签页
- `handleNodePageOpen(nodeId)` 回调：获取节点 `html_files[0]`，新增标签页
- `ChatPanel` 传入 `onOpenPage` 回调

### 6.5 ChatPanel：传递 onOpenPage

**文件**: [ChatPanel.tsx](../../packages/frontend/src/components/ChatPanel/ChatPanel.tsx)

- `onOpenPage?: (url: string, title?: string) => void` prop
- `ToolResultCard` 传入 `onLinkClick` 回调

## 7. 完整端到端流程

### 流程 1：创建介绍页（单文件模式）

```
用户: "帮忙介绍一下 分数"
  ↓
LLM 调用（同一回复中）:
  1. plan_intro_page(node_id="math-fraction", knowledge_desc="分数")
  2. create_node(node_id="math-fraction", node_label="分数", parent_id="math",
                 node_type="page:intro", html="<h1>什么是分数</h1>...<div class='animation-container' id='anim-xxx'>加载中...</div>...")
  3. edit_html(node_id="math-fraction", old_string="加载中...", new_string="<完整动画代码>") ×N
  ↓
后端:
  - plan_intro_page 内部调 LLM 生成规划 → 返回动画 ID 列表
  - create_node 创建 math-fraction 节点 + 写 HTML → 返回 { link }
  - edit_html 替换占位符为完整动画代码
  ↓
SSE → 前端:
  - ToolResultCard 显示 ✓ + "已创建「分数」" + [查看详情 →]
  - 知识图谱刷新，分数节点显示 📄 图标
  ↓
用户点击 [查看详情 →] 或点击 📄 图标:
  - 新标签页「分数」被创建，自动切换到该标签页
  - PageViewer 渲染 HTML 内容
  - 点击 × 或 goBack() → 关闭标签页，切回知识地图
```

### 流程 2：创建练习/测验页

```
用户: "出一份分数加减法练习"
  ↓
LLM 调用:
  create_node(node_id="math-fraction-exercise", node_type="page:quiz",
              html="<h1>分数加减练习</h1>...<div data-q-id='q1'>...</div>...")
  ↓
后端返回 link → 前端同上打开标签页
```

> V19 前该示例的 `node_type` 为 `page:exercise`；V19 起练习页统一用 `page:quiz`。存量节点由迁移器改写类型，节点 ID 可保持不变。

### 流程 3：更新已有页面

```
用户: "分数介绍页的动画不动了"
  ↓
LLM 调用:
  review_animation(node_id="math-fraction", problem="动画不动", review_type="animation")
  ↓
子代理: 审核 HTML → 发现 JS 错误 → 用 edit_html 修复
```

或用户明确要求修改：
```
LLM 调用:
  search_html(node_id="math-fraction", query="关键文本") → 定位
  edit_html(node_id="math-fraction", old_string="...", new_string="...") → 精确替换
```

## 8. 关键文件清单

| 变更 | 文件 | 说明 |
|------|------|------|
| 定义 | `packages/shared/src/schemas/map.ts` | `NodeTypeSchema`（`knowledge` + `page:xxx` 类型体系） |
| 定义 | `packages/shared/src/schemas/chat.ts` | `ToolCallResult.link` 字段 |
| 实现 | `packages/backend/src/agents/tools.ts` | `buildHtmlDocument()`, `create_node`(含 html 参数), `edit_html`, `plan_intro_page` |
| 实现 | `packages/backend/src/agents/context.ts` | `SIMPLE_INTRO_PROMPT`, `SINGLE_FILE_INTRO_PROMPT` |
| 实现 | `packages/backend/src/agents/agent-flow.ts` | `tool_call_end` 传播 `link`; `plan_intro_page` 的 `step_progress` 事件 |
| 实现 | `packages/backend/src/agents/guard.ts` | `guardPlanIntroPage()` |
| 路由 | `packages/backend/src/routes/pages.ts` | `GET /api/pages/:userId/:nodeId/:fileName` + viz 路由 |
| 注册 | `packages/backend/src/index.ts` | `pageRoutes` 注册 |
| 组件 | `packages/frontend/src/components/TabBar/TabBar.tsx` | 标签栏（`Tab` 接口含 `type`/`needsRefresh` 等） |
| 组件 | `packages/frontend/src/components/PageViewer/PageViewer.tsx` | iframe 查看器 + postMessage 监听 + 刷新提示 |
| 组件 | `packages/frontend/src/components/KnowledgeMap/KnowledgeMap.tsx` | `has_html` 图标 + `onNodePageOpen` |
| 组件 | `packages/frontend/src/components/ChatPanel/ChatPanel.tsx` | `onToolCallEnd` 映射 `link` + `onOpenPage` prop |
| 组件 | `packages/frontend/src/components/ToolResultCard/ToolResultCard.tsx` | `onLinkClick` prop |
| 协调 | `packages/frontend/src/components/Layout/useLayoutState.ts`；`Layout.tsx` 仅按设备调度 | 标签页状态管理 + 回调接线 + `usePersistedState` |

## 9. 与旧文档的架构差异总结

| 维度 | 旧文档设计 | 当前实现 |
|------|-----------|---------|
| 页面模型 | `PageRef` 嵌入式结构（`pages: PageRef[]`） | "Page=Node" 扁平模型（`html_files: string[]`） |
| 页面类型 | `intro/exam/demo/game/solution` | `page:intro/page:quiz/page:review/page:reference/page:other/page:wrongbook/page:note`（V19 起练习页统一为 `page:quiz`） |
| 生成工具 | `generate_page(content=...)` 单一工具 | `plan_intro_page` + `create_node(html=...)` + `edit_html` 多工具协作 |
| 自动创建节点 | `generate_page` 内部自动创建 | `create_node` 本身就是创建，无"自动创建"逻辑 |
| HOST_ORIGIN | `{HOST_ORIGIN}` 后端环境变量替换 | `window.location.origin`（无需配置） |
| iframe sandbox | `sandbox="allow-scripts"`（禁止 allow-same-origin） | `sandbox="allow-scripts allow-same-origin allow-fullscreen"`（桌面端 srcDoc 需要） |
| LaTeX 渲染 | 无 | KaTeX + MathJax 自动渲染 + MutationObserver 动态重新渲染 |
| 答题评估 | 仅 `submitAnswers` postMessage | `checkAnswers()` 客户端评估 + `submitAnswers` 服务端提交 |
| Tab 类型 | 仅 `map` / `page` | `map` / `page` / `preview` / `wrongbook` + `needsRefresh` |
| 标签页管理 | 基本开关 | 右键菜单（关闭左侧/右侧/其它/所有）+ 持久化 |
| 动画审核 | 无 | `review_animation` 工具 + `reviewAnimationMode` 配置 |
