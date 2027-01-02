# explore_html 子代理实现计划（任务拆分版）

> 创建日期：2026-06-12
> 关联设计文档：[docs/大文件处理设计.md](../../../docs/大文件处理设计.md)
> 本文件位置：`plan/tmp/2026-06-12-explore-html-agent.md`

## Context

`get_node(include_html=true)` 将 46KB HTML 全量塞入 LLM 上下文，导致弱推理模型放弃操作。设计文档规划了三层渐进方案，本计划拆为 **8 个独立可验证的小任务**。

## 调研结论

Claude Code 的 Agent 对父 LLM 来说就是一个普通注册工具。`call()` 内部启动独立的 `streamText` 循环，子代理有独立的上下文和工具集，只返回最终文本给父 LLM。

我们不需要照搬 Claude Code 完整 Agent 基础设施：
- 只有一个子代理类型（explore_html），不需要通用 agent 注册系统
- 项目已有 tool 内部调 LLM 的模式（`plan_intro_page` 调用 `generateText`）
- AI SDK 的 `streamText`/`generateText` 可以在 tool 的 `execute()` 中嵌套调用

## 任务拆分

### Task 1: `html-search.ts` — HTML 搜索核心纯函数 ✅ 已完成

**新建** `packages/backend/src/agents/html-search.ts` + `html-search.test.ts`

实现两个纯函数：
- `searchInHtml(htmlContent, query, options)` → 带行号的匹配+上下文
- `readHtmlRange(htmlContent, startLine, endLine, maxLines?)` → 指定行范围

**不改** tools.ts / context.ts / agent-flow.ts

**完成标准**：单元测试通过 + `npm run build` 通过

**验证**：`cd packages/backend && npx vitest run src/agents/html-search.test.ts`

---

### Task 2: `search_html` 工具注册 ✅ 已完成

**修改** `packages/backend/src/agents/tools.ts` — 在 `createAgentTools()` 中新增 `search_html` 工具，调用 Task 1 的 `searchInHtml()`。

参数 schema：node_id, query, filename?, context_lines?, case_sensitive?, max_matches?

**不改** get_node / context.ts

**完成标准**：工具 schema 正确，mock 测试中可调用，现有测试全部通过

**依赖**：Task 1

**验证**：`cd packages/backend && npm test`

---

### Task 3: `read_html_range` 工具注册 ✅ 已完成

**修改** `tools.ts` — 新增 `read_html_range` 工具，调用 Task 1 的 `readHtmlRange()`，限制最大 200 行。

参数 schema：node_id, start_line, end_line, filename?

**完成标准**：工具 schema 正确，mock 测试中可调用，现有测试全部通过

**依赖**：Task 1

**验证**：`cd packages/backend && npm test`

---

### Task 4: `get_node` 加 HTML 大小限制 ✅ 已完成

**修改** `tools.ts` 的 `get_node` execute（~line 1301）：

- HTML body ≥ 20KB：截断到 20KB + 返回 `html_truncated: true` + `html_total_size`
- 小文件照旧全量返回

**不加** include_structure、不改 context.ts

**完成标准**：大 HTML 返回截断，小 HTML 照旧，现有测试全部通过

**验证**：`cd packages/backend && npm test`

---

### Task 5: `extractDomSkeleton` + `include_structure` 参数 ✅ 已完成

1. 在 `html-search.ts` 中新增 `extractDomSkeleton(htmlBody)` 函数
   - 树形缩进格式，只保留 tag + id/class，不含文本
   - `<style>` `<script>` 只统计行数/函数数
2. 在 `get_node` 中新增 `include_structure` 参数（与 `include_html` 互斥）

**完成标准**：骨架 ~500B-1KB，单元测试 + 现有测试通过

**依赖**：Task 1（html-search.ts 已存在）

**验证**：`npx vitest run src/agents/html-search.test.ts && npm test`

---

### Task 6: 更新系统提示词 ✅ 已完成

**修改** `packages/backend/src/agents/context.ts`

增加：
1. HTML 命名规则（anim-{keyword}, viz/{keyword}.html 等）
2. 修复页面时的工具选择策略（规则路径优先 → explore_html 兜底）
3. 修改 `edit_html` 的"先读后写"推荐从 `get_node(include_html=true)` 改为 `search_html`
4. 新增工具说明（search_html, read_html_range, explore_html）

**完成标准**：提示词包含命名规则和工具引导，现有测试通过

**验证**：`cd packages/backend && npm test`

---

### Task 7: `explore_html` 子代理 ✅ 已完成

**新建** `packages/backend/src/agents/explore-html-agent.ts` + **修改** `tools.ts`

1. `runExploreHtmlAgent()` 函数：
   - 构建只读工具集：search_html_readonly + read_html_range_readonly（node_id 固定，子代理不需要传）
   - 构建子代理系统提示词（只读 + HTML 命名规则 + 搜索策略 + 输出格式）
   - 调用 `streamText()` 启动子代理循环
   - maxSteps 根据 thoroughness：quick=3, medium=6, very thorough=10
   - 收集最终文本输出返回给父代理

2. `tools.ts` 注册 `explore_html` 工具：
   - 参数：node_id, task, filename?, thoroughness?
   - execute() 调用 `runExploreHtmlAgent()`

子代理系统提示词核心：
```
你是一个 HTML 页面探索专家。只读模式。
工具：search_html（搜索）+ read_html_range（按行读取）
命名规则：anim-{keyword}, {keyword}-canvas, viz/{keyword}.html
策略：先按规则构造搜索 → 没找到搜 HTML 标签 → 不明确用 read_html_range
输出格式：行号范围 + 关键标识符 + 上下文摘要
```

**完成标准**：工具可调用，子代理中间结果不进主上下文，全量测试通过

**依赖**：Task 2 + Task 3

**验证**：`cd packages/backend && npm test`

---

### Task 8: 集成测试 + SILENT_TOOLS ✅ 已完成

1. `agent-flow.ts` 更新 SILENT_TOOLS 加入 search_html / read_html_range / explore_html
2. 新增 mock 测试用例覆盖：
   - 用例 A：规则路径（search_html → edit_html）
   - 用例 B：规则失败 + 子代理兜底（search_html 失败 → explore_html → edit_html）
   - 用例 C：大文件截断（get_node → html_truncated）
   - 用例 D：骨架路径（include_structure → search_html → edit_html）

**完成标准**：全量测试通过，可 commit `[test-all:passed]`

**依赖**：Task 1-7

**验证**：`cd packages/backend && npm run test:all`

---

## 依赖图

```
Task 1 ──→ Task 2 ──┐
Task 1 ──→ Task 3 ──┤──→ Task 7 ──→ Task 8
Task 1 ──→ Task 5 ──┘
Task 4（独立）
Task 6（独立）
```

**建议执行顺序**：1 → 4 → 2+3 → 5 → 6 → 7 → 8

## 关键代码位置（供新 session 参考）

| 文件 | 关键行/区域 | 说明 |
|---|---|---|
| `packages/backend/src/agents/tools.ts:1098` | `createAgentTools()` | 工具注册入口 |
| `packages/backend/src/agents/tools.ts:1301-1305` | `get_node` include_html 逻辑 | 大文件膨胀入口 |
| `packages/backend/src/agents/tools.ts:1630-1667` | `edit_html` 定义 | old_string/new_string 模式 |
| `packages/backend/src/agents/tools.ts:2296-2320` | `plan_intro_page` | 现有的 tool 内部调 LLM 模式 |
| `packages/backend/src/agents/agent-flow.ts:49-50` | SILENT_TOOLS / MAP_DIRTY_TOOLS | 工具分类 |
| `packages/backend/src/agents/agent-flow.ts:148-160` | chatStream 调用 | 主代理循环 |
| `packages/backend/src/agents/context.ts:38-249` | BASE_SYSTEM_PROMPT | 系统提示词 |
| `packages/backend/src/agents/wrapTool.ts:27-44` | wrapTools() | 工具包装（guard + loop breaker） |
| `packages/backend/src/services/chat-service.ts:310-380` | chatStream() | AI SDK streamText 调用 |

## Claude Code 参考源码位置

| 文件 | 说明 |
|---|---|
| `.claude/Claude_Code-_Source_Code/tools/AgentTool/AgentTool.tsx` | Agent 工具主定义 |
| `.claude/Claude_Code-_Source_Code/tools/AgentTool/prompt.ts` | Agent 工具描述（给 LLM 看的） |
| `.claude/Claude_Code-_Source_Code/tools/AgentTool/built-in/exploreAgent.ts` | Explore Agent 定义 |
| `.claude/Claude_Code-_Source_Code/tools/AgentTool/builtInAgents.ts` | 内置 Agent 注册 |
| `.claude/Claude_Code-_Source_Code/tools/AgentTool/runAgent.ts` | 子代理循环执行 |
| `.claude/Claude_Code-_Source_Code/tools/AgentTool/loadAgentsDir.ts` | Agent 定义类型 |

## 设计文档

完整设计文档在 `docs/大文件处理设计.md`，包含：
- 第 5 章：三层渐进方案（骨架 → search_html → explore_html → read_html_range → edit_html）
- 第 5.5 章：规则优先 + 子代理兜底的完整流程
- 第 8 章：搜索关键词转换机制（语义扩展映射）
- 第 9 章：Claude Code Explore Agent 深度分析
- 第 10 章：explore_html 子代理方案
