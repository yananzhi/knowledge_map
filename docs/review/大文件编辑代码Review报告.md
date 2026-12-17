# 大文件编辑代码 Review 报告

> **文档状态：P0/P1已全部修复，P2部分修复**（2026-06 审计）
> 8项已修复/1项部分修复/5项未修复(P2子代理模型配置/viz写mapService/P3边界测试/缓存/提示词瘦身)

> Review 范围：`af75142b` 之后的所有提交（共 13 个 commit）
> Review 日期：2026-06-13
> Review 人：AI Code Reviewer

---

## 1. 变更概览

本次变更旨在解决 **大 HTML 文件编辑时上下文膨胀** 的问题。核心痛点：`get_node(include_html=true)` 将完整 46KB HTML 塞入 LLM 上下文，导致推理模型（GLM-5.1）停止调用工具，Agent 流程提前终止。

### 变更统计
- 25 个文件变更，+6959/-594 行
- 新增核心文件：`html-search.ts`（737行）、`explore-html-agent.ts`（231行）
- 新增测试：`html-search.test.ts`（745行）、`tools.test.ts`（+495行新增）、3 个 e2e 真实 LLM 测试
- 新增 fixture：`refraction-intro-large.html`（708行 × 3 份）
- 新增设计文档 + 分析文档

### Commit 列表
| # | Commit | 说明 |
|---|--------|------|
| 1 | `d9cd3c6` | 清理 plan 文档 |
| 2 | `5642973` | 添加 html-search 纯函数 + 测试 + fixture |
| 3 | `7722c0f` | get_node 添加 20KB 大小限制 |
| 4 | `a661ed0` | get_node 添加 extractDomSkeleton + include_structure |
| 5 | `bc4945e` | 更新 system prompt 搜索策略 |
| 6 | `a9925d9` | 添加 explore_html 子代理 |
| 7 | `f5b267b` | 添加 SILENT_TOOLS + 集成测试 |
| 8 | `598ad36` | 添加设计文档 + 更新 todo |
| 9 | `87aea90` | 添加 e2e 真实 LLM 测试 + 修复 real mode 配置 |
| 10 | `3e59af7` | 添加非语义 ID e2e 测试 |
| 11 | `7b41acc` | 精简设计文档 + 添加 Agent e2e 规则 |
| 12 | `e5e856d` | 添加 Claude Code 上下文分析文档 |
| 13 | `28d3a84添加 cluster summary 到 search_html index 格式 + 优化搜索策略 prompt |

---

## 2. 架构设计评价

### 2.1 三层渐进式信息获取 — ⭐ 优秀

```
骨架(include_structure) → 搜索(search_html) → 读取(read_html_range) → 编辑(edit_html)
```

这个设计思路非常清晰，借鉴了 Claude Code 的 Explore Agent 模式，将"了解全貌 → 定位目标 → 精确修改"的流程工具化。关键创新点：

1. **edit_html 从磁盘读取文件**，不依赖 HTML 已在上下文中，彻底解决了上下文膨胀的根因
2. **行号贯穿始终**：search_html 返回行号 → read_html_range 用行号定位 → edit_html 用行号辅助构造唯一 old_string
3. **detail 分级自动降级**：full → compact → index，加上 2000 字符软上限，保证单次搜索结果不会过大

### 2.2 toModelOutput 消除双重编码 — ⭐ 优秀

AI SDK 默认将 ToolResult JSON 全量序列化发给 LLM，`detail` 和 `data.matches[].context` 会双重编码同一内容。通过 `toModelOutput` 只发格式化后的 `detail` 字段，**节省约 50% token**。这是一个非常实用的优化。

### 2.3 explore_html 子代理 — ✅ 合理但需关注成本

子代理运行在隔离的 LLM 上下文中，中间搜索过程不污染主代理上下文，只返回最终报告（~500B-1KB）。设计合理，但需注意：

- 每次 explore_html 调用会消耗额外的 LLM token（子代理多轮推理）
- `thoroughness=very thorough` 最多 10 步，在高频调用场景下成本不低
- 当前没有子代理调用次数限制或超时机制（仅有 `maxOutputTokens: 4096`）

---

## 3. 代码质量 Review

### 3.1 html-search.ts — 总体良好，有几处可改进

**✅ 优点：**
- 纯函数设计，无 I/O 副作用，易于测试
- 类型定义完整（SearchMatch, SearchResult, ReadRangeResult 等）
- 常量集中管理，命名清晰
- 搜索窗口合并逻辑正确（处理重叠区间）

**⚠️ 问题：**

1. **`extractDomSkeleton` 正则解析 HTML 不够健壮**（中等风险）
   - 使用 `/<(\/?)(\w+)((?:\s+[^>]*?)?)\s*(\/?)>|([^<]+)/gi` 解析 HTML
   - 不处理注释 `<!-- -->`、CDATA、自闭合属性（如 `<input disabled>`）
   - 对格式不规范的 HTML（如未关闭标签）可能产生错误的骨架
   - **建议**：在函数文档中明确标注此正则适用于"系统生成的结构化 HTML"，对任意 HTML 可能不准确；或考虑使用轻量 HTML parser（如 `node-html-parser`）

2. **`extractIdClass` 正则过于简单**（低风险）
   ```typescript
   const idMatch = attrs.match(/\bid\s*=\s*"([^"]*)"/);
   ```
   - 不处理单引号属性 `id='xxx'`
   - 不处理无引号属性 `id=xxx`
   - **建议**：改为 `/\bid\s*=\s*["']?([^"'\s>]+)/`

3. **`formatCompactDetail` 复杂度偏高**（代码可维护性）
   - 函数内有三层嵌套循环（matches → matchLines → matchLineNums）
   - 每个匹配的 compact 上下文判断逻辑是 O(n²)（对每个非匹配行遍历所有匹配行）
   - **建议**：预计算"需显示的行号集合"再一次性过滤，降低复杂度

4. **`splitLinesFromContext` 未使用**（代码整洁）
   ```typescript
   function splitLinesFromContext(_result: SearchResult): string[] {
     return [];
   }
   ```
   - 这个死函数应删除或标记为 `@deprecated`

### 3.2 explore-html-agent.ts — 设计精良

**✅ 优点：**
- 只读工具集，无法修改文件，安全性好
- 预加载 bodyContent 传给工具，避免重复读磁盘
- `stepCountIs` 控制最大步数，防止无限循环
- 清晰的输出格式规范

**⚠️ 问题：**

1. **`findPrimaryHtmlFile` 动态 import**（低风险）
   ```typescript
   const { findPrimaryHtmlFile } = await import("../services/map-service.js");
   ```
   - 每次调用都动态 import，虽然 Node.js 会缓存，但仍不如静态 import 高效
   - **建议**：改为顶层静态 import

2. **子代理无超时保护**（中等风险）
   - `generateText` 只有 `maxOutputTokens` 限制，没有 `timeoutMs` 或 `abortSignal`
   - 如果 LLM 提供商响应缓慢，子代理可能长时间挂起
   - **建议**：添加 `abortSignal` 参数，从主代理的 abortSignal 派生

3. **子代理模型选择**（设计考量）
   - 子代理继承主代理的 LLM 配置，使用同一个推理模型
   - 探索任务不需要强推理能力，用更便宜的非推理模型可能更高效
   - **建议**：允许为子代理配置独立的模型（如轻量级 chat 模型）

### 3.3 tools.ts 变更 — 合理

**✅ 优点：**
- `search_html`、`read_html_range`、`explore_html` 工具参数校验严格
- `get_node` 添加 `include_structure` 与 `include_html` 互斥约束（Zod refine）
- HTML 截断逻辑清晰（20KB 限制 + truncated 标志 + 提示）

**⚠️ 问题：**

1. **`edit_html` 重复定义 Zod schema**（代码重复）
   ```typescript
   execute: async (rawArgs) => {
     const editHtmlArgsSchema = z.object({ ... }); // 在 execute 内部重新定义
   ```
   - 这个 schema 应该在模块顶层定义，与其他工具 schema 保持一致
   - **建议**：将 `editHtmlArgsSchema` 移到模块顶层

2. **viz 文件直接 fse.writeFile 而不走 mapService**（一致性风险）
   ```typescript
   if (isVizFile) {
     await fse.writeFile(htmlFilePath, newFullHtml, "utf-8");
   } else {
     await mapService.addHtmlFile(userId, args.node_id, htmlFileName, newFullHtml);
   }
   ```
   - 主 HTML 走 mapService（有写锁和元数据更新），viz 文件直接写磁盘
   - 如果未来 mapService 增加审计日志、版本控制等，viz 文件会遗漏
   - **建议**：为 viz 文件也添加 mapService 支持或至少添加注释说明差异

3. **`readHtmlBodyFromDisk` 函数重复定义**（代码重复）
   - `tools.ts` 和 `explore-html-agent.ts` 各有一个 `readHtmlBodyFromDisk`
   - 逻辑完全相同
   - **建议**：提取到共享模块

### 3.4 context.ts 变更 — 系统提示词质量高

**✅ 优点：**
- 工具选择策略说明非常详细，包含三种路径的流程图
- HTML 命名规则文档化，帮助 LLM 推断搜索关键词
- 明确指出"大文件不要用 get_node(include_html=true)"，避免 LLM 退回到旧模式

**⚠️ 问题：**

1. **系统提示词过长**（LLM 效率考量）
   - BASE_SYSTEM_PROMPT 约 350 行，包含大量工具使用说明
   - 研究表明超长系统提示词可能导致 LLM 注意力分散
   - **建议**：考虑将工具说明拆分到各工具的 description 中，系统提示词只保留策略级指导

2. **`edit_html` 描述中要求先调用 `get_node(include_html=true)`**（与设计矛盾）
   ```
   你必须先通过 get_node(include_html=true) 了解当前代码内容
   ```
   但在工具选择策略中又说"大文件不要用 get_node(include_html=true)"，两者矛盾。
   - **建议**：修改 edit_html 的描述，改为"小文件可用 get_node(include_html=true)，大文件用 search_html + read_html_range"

---

## 4. 测试覆盖评价

### 4.1 单元测试 — ⭐ 覆盖充分

`html-search.test.ts`（745行）覆盖了：
- 基本搜索、大小写敏感、上下文行数、重叠窗口合并
- readHtmlRange 边界、截断
- extractDomSkeleton 结构标签、样式脚本摘要、深度限制
- selectDetailLevel 各阈值
- formatSearchDetail full/compact/index 三种格式
- clusterMatchLines 聚类逻辑

`tools.test.ts` 新增了 search_html 和 read_html_range 的集成测试。

### 4.2 E2E 测试 — ✅ 合理但依赖真实 LLM

3 个真实 LLM 测试（case 73/74/75）验证了语义 ID / 非语义 ID / 语义 ID 确认三条路径。这是最关键的验证，但：

- 依赖外部 LLM API，不可在 CI 中稳定运行
- 测试仅验证 `edit_html` 被成功调用，未验证修改结果是否正确
- **建议**：添加修改后的 HTML 断言（如验证筷子角度值是否变小）

### 4.3 缺失的测试

- **`extractDomSkeleton` 对格式不规范 HTML 的行为** — 无测试
- **`explore_html` 子代理** — 无单元测试（仅有 e2e）
- **HTML 截断边界** — 无 20KB 边界的精确测试
- **并发编辑安全性** — 无测试

---

## 5. 安全性 Review

### 5.1 路径遍历防护 — ✅ 基本到位

- `node_id` 通过 `isValidNodeId()` 校验（kebab-case 限制）
- `filename` 参数有隐式约束（通过 `path.join` + `pathExists` 检查）

**⚠️ 潜在风险：**

1. **`filename` 参数缺少显式路径校验**
   - 用户可控的 `filename` 直接传入 `path.join(nodeDir, args.filename)`
   - 如果 `args.filename` 为 `../../etc/passwd`，`path.join` 会生成指向 nodeDir 外的路径
   - 当前靠 `fse.pathExists()` 限制（文件不存在则报错），但写入场景（edit_html 创建新 viz 文件）无此保护
   - **建议**：添加 `filename` 校验，禁止 `..` 和绝对路径

2. **`explore_html` 子代理的 `findPrimaryHtmlFile` 动态 import**
   - 虽然路径是内部模块，但动态 import 模式值得审查
   - 低风险，仅作记录

### 5.2 资源消耗防护 — ⚠️ 需加强

- **子代理调用无频率限制**：主代理可无限次调用 `explore_html`，每次消耗 LLM token
- **子代理无超时**：如前述
- **search_html 无并发限制**：多轮对话中可能被高频调用

---

## 6. 性能考量

### 6.1 磁盘 I/O

- `readHtmlBodyFromDisk` 在 `search_html`、`read_html_range`、`explore_html` 中每次调用都重新读磁盘
- **建议**：考虑对同一文件在同一轮对话中缓存 bodyContent（但需注意 edit_html 后缓存失效）

### 6.2 正则性能

- `extractDomSkeleton` 的 `tokenRegex` 使用 `[\s\S]*?` 非贪婪匹配，在极端情况下可能回溯
- 对于系统生成的结构化 HTML（~46KB），实际性能无问题
- **风险**：如果用户上传超大 HTML（>1MB），可能出现性能问题

---

## 7. 文档质量

### 7.1 设计文档 — ⭐ 优秀

`docs/大文件处理设计.md` 精简清晰，包含：
- 问题定义
- 三层方案详解
- 参数/常量汇总
- 上下文开销对比表
- E2E 测试结果

### 7.2 分析文档 — ✅ 有价值

`docs/分析/agent上下文.md` 和 `Claude-Code上下文机制分析.md` 提供了问题发现和方案调研的过程记录，有助于团队理解设计决策。

---

## 8. 总结与建议优先级

### 整体评价：⭐⭐⭐⭐ (4/5)

本次变更设计思路清晰，实现质量较高，有效解决了大文件编辑的核心问题。三层渐进式信息获取 + toModelOutput 优化 + 子代理兜底的组合方案，既解决了上下文膨胀问题，又保留了对小文件的快捷路径。测试覆盖充分，文档质量优秀。

### 按优先级排序的改进建议

| 优先级 | 建议 | 类型 |
|--------|------|------|
| 🔴 P0 | `filename` 参数添加路径遍历校验（禁止 `..` 和绝对路径） | 安全 |
| 🔴 P0 | `edit_html` 描述中修改"先调用 get_node(include_html=true)"为与搜索策略一致的指引 | 正确性 |
| 🟡 P1 | `explore_html` 子代理添加 abortSignal / 超时保护 | 健壮性 |
| 🟡 P1 | 删除 `splitLinesFromContext` 死函数 | 代码整洁 |
| 🟡 P1 | `readHtmlBodyFromDisk` 提取到共享模块消除重复 | 代码整洁 |
| 🟡 P1 | `editHtmlArgsSchema` 移到模块顶层 | 代码整洁 |
| 🟢 P2 | `extractIdClass` 支持单引号和无引号属性 | 健壮性 |
| 🟢 P2 | `formatCompactDetail` 优化 O(n²) 为 O(n) | 性能 |
| 🟢 P2 | 子代理模型可独立配置 | 成本优化 |
| 🟢 P2 | viz 文件写入走 mapService | 一致性 |
| ⚪ P3 | 添加 extractDomSkeleton 对不规范 HTML 的边界测试 | 测试 |
| ⚪ P3 | 考虑同一轮对话中缓存 bodyContent | 性能 |
| ⚪ P3 | 系统提示词瘦身，工具说明下沉到 description | LLM 效率 |

---

## 附录：关键代码片段索引

| 关注点 | 文件 | 行号 |
|--------|------|------|
| 搜索核心逻辑 | `html-search.ts` | 184-244 |
| DOM 骨架提取 | `html-search.ts` | 308-469 |
| Detail 分级格式化 | `html-search.ts` | 584-731 |
| 子代理实现 | `explore-html-agent.ts` | 115-231 |
| get_node 截断逻辑 | `tools.ts` | 1378-1396 |
| search_html toModelOutput | `tools.ts` | 1494-1503 |
| edit_html 执行逻辑 | `tools.ts` | 1923-2058 |
| SILENT_TOOLS 更新 | `agent-flow.ts` | 49 |
| 系统提示词（搜索策略） | `context.ts` | 194-206 |
| E2E 测试（真实 LLM） | `test-real/73-edit-large-html-real.test.ts` | 全文件 |