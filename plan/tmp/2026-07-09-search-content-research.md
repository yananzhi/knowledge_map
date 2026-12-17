# 2026-07-09 — 搜索文件内容功能 调研发现

> 状态：纯调研，未写代码。本文档固化"现有搜索/内容/基础设施"的关键事实，供方案设计依据。

## 一、现有"搜索节点"功能（已实现）

- **纯前端实现**，不经后端。文件：[NodeSearch.tsx](packages/frontend/src/components/NodeSearch/NodeSearch.tsx)
- 搜索算法：`label.toLowerCase().includes(query)`（[NodeSearch.tsx:28-61](packages/frontend/src/components/NodeSearch/NodeSearch.tsx#L28-L61)），只搜 **map.json 里的节点 title（label）**，不碰 HTML 内容。
- 评分：精确匹配=3 / 前缀匹配=2 / 子串匹配=1，最多 20 条，150ms 防抖。
- 唤起方式：Ctrl/Cmd+K，或 LeftSidebar / MobileHeader 的搜索图标。
- 选中后：`setHighlightNodeIds([nodeId])` → KnowledgeMap 自动展开折叠祖先 + zoom + 脉冲高亮。
- 双端共用同一组件，`useIsMobile()` 分支桌面弹层 / 移动全屏。

**结论**：现有搜索 UI 框架（弹层、键盘导航、高亮、面包屑路径、双端适配）可直接复用，只需把"数据源"从 `nodes.label` 扩展到"节点正文文本"，并改造结果项展示（加正文命中片段高亮）。

## 二、节点内容（HTML）的存储与体量

- **整文件存盘**，一个节点可有多个 html 文件（`html_files` 数组）。路径：`packages/backend/data/{userId}/nodes/{nodeId}/{nodeId}.html`。
- 存取见 [map-service.ts](packages/backend/src/services/map-service.ts)（`readNode`、`fse.readFile/writeFile`）。无独立 node-service。
- 节点 HTML 是**完整文档**（`<!DOCTYPE html>`），含：
  - `<style>` 块（CSS，占体积大头）
  - `<script>` 块（`postToHost`、`getAnswers`、`checkAnswers`、viz 工具栏等交互逻辑）
  - KaTeX/MathJax CDN 脚本引用
  - 正文里的 LaTeX `$...$` / `$$...$$`
  - quiz 题（`data-q-id` / `data-answer` / `data-explanation`）
  - 动画/可视化容器（`.animation-container` / `.viz-iframe`）

### 体量实测（取真实 fixture）

| 阶段 | 单节点字节（古诗样例） |
|---|---|
| 原始 HTML | 28KB |
| 剥 `<script>`/`<style>` | 9KB |
| 纯文本正文 | **4.5KB** |

- 全量 data-test 共 199 个 html 文件，原始约 1MB。
- **结论**：剥掉 CSS/JS 后正文约 4.5KB/节点，是原始 HTML 的 1/6。199 节点 × 4.5KB ≈ 900KB 纯文本，前端内存索引完全可行。

### 关键坑：必须做文本提取

直接对原始 HTML 做全文搜索会命中大量 CSS 选择器名（`.chopstick-air`）、JS 标识符（`postToHost`）、KaTeX 脚本 URL——对小朋友毫无意义。这与 `2026-06-13-search-html-context-control.md` 里 Agent 用 `search_html("anim-chopstick")` 命中 CSS 选择器是同一个坑。

**搜索前必须剥离 `<script>`/`<style>`，提取正文文本**，且要处理 LaTeX（搜公式源码 `$\frac{1}{2}$` vs 渲染态）。

## 三、搜索/embedding/向量 库依赖

- backend / frontend / shared 三个 `package.json` **均无** flexsearch / minisearch / fuse.js / lunr / sqlite / better-sqlite3 / embedding / vector 等依赖。
- 项目无任何现成全文检索索引、向量存储、向量检索代码。

## 四、LLM 调用基础设施（与语义搜索相关）

- LLM 入口：[llm.ts](packages/backend/src/services/llm.ts)，导出 `createModel(llmConfig)`（生成式 LanguageModelV3）、`createLoggingFetch`、`PROVIDER_PRESETS`。
- **无 embedding 接口**。grep 命中的 html-search.ts 里的 `embed` 是 HTML void element 清单（`"embed"` 在自闭合标签列表），不是向量 embedding。
- 用户已在配置里接了多种 LLM（GLM、Claude、讯飞等），这些厂商多数支持 embedding API（如 GLM embedding-3、各家的 text-embedding），但本工程尚未封装该能力。

## 五、历史管理 = git，但 git 不可依赖（关键约束）

- 历史管理就是 git。能力见 [git-state-service.ts](packages/backend/src/services/git-state-service.ts)：每个用户一个 repo，`autoCommit`/`autoCommitIfAvailable`、`log`、`resetToCommit`、`readFileAtCommit`、`listFilesAtCommit`、`createTestBranch`。前端历史 UI 走 [history-routes.ts](packages/backend/src/routes/history-routes.ts)。
- 节点内容变更会 auto-commit（`commitLocks` 保证串行），见 [chat.ts](packages/backend/src/routes/chat.ts) 的 pre-prompt / post-prompt autoCommit。
- **但 git 不保证可用**：用户可能没装 git，此时 `autoCommitIfAvailable` 静默跳过，历史管理整个不成立。**所以一切以 git 为前提的方案（commit id 版本校验、历史回溯搜索）都不可靠，不能作为正确性保证。**

> 曾考虑"每个索引绑 git commit id 做版本校验 + 历史回溯搜索"——因 git 不可依赖而作废。

## 五、Agent 的 search_html 工具（不直接复用，但可借鉴文本提取思路）

- 见 [html-search.ts](packages/backend/src/agents/html-search.ts)：Agent 编辑节点 HTML 时用，按行 grep + 上下文窗口 + 命中分级。是给 LLM 看行号的，不是给用户看正文的。
- 用户搜索场景不需要"行号 + 代码上下文"，需要"正文片段 + 高亮关键词 + 跳转到页面"，定位不同，不直接复用，但文本提取/高亮逻辑可借鉴。

## 六、数据结构关键事实

- `map.json`：树结构（节点 id、label、parent、children、ref 指向 `nodes/{id}/node.json`）。
- `node.json`：节点元数据 + `html_files` 数组 + mastery 等。
- 节点内容（正文）在 `{nodeId}/{htmlFile}`，不在 map.json/node.json 里。
- 现有"搜索节点"只读 map.json 的 label，不读 nodes/ 内容——**新功能是真正补这块空白**。

## 七、多语言 / 特殊内容

- 内容以中文为主，混杂英文（词汇页）、数学 LaTeX、代码片段。
- 中文无空格分词，影响搜索方案选型：纯 `includes` 子串匹配对中文够用（中文用户输入"分数"能直接匹配子串），但"语义相近"（如搜"除法"命中"分数"）需要分词或语义检索。
- LaTeX 公式：搜 `$\frac{1}{2}$` 源码意义不大，应考虑公式渲染态文本或单独处理。
