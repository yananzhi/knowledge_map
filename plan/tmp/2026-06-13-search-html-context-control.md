# 2026-06-13 — search_html 上下文膨胀精确改进方案

## Context

生产环境测试发现：用户发送"帮我修复光的折射页面里筷子动画的问题"后，Agent 搜了 9 轮 `search_html` / `read_html_range`，从未调用 `edit_html`，最终 token 耗尽（`finish_reason=other`）。

根本原因：**每次 `search_html` / `read_html_range` 的完整返回值都永久进入 LLM 上下文，且从不清理**。搜索过程的垃圾上下文挤占了决策空间，导致 Agent 还没来得及编辑就断了。

核心改进思路（来自用户）："每次 search 一下看看需不需要加入上下文，不需要直接丢弃"——**事前过滤**优于**事后清理**。

---

## 现状问题精确分析

### 1. ToolResult 双重编码：同一段代码出现两次

AI SDK 的 `createToolModelOutput` 将 `execute()` 返回的 ToolResult 对象**整体序列化为 JSON** 发给 LLM。当前 `search_html` 返回：

```typescript
return {
  success: true,
  result: "success",
  display: "找到 23 个匹配「anim-chopstick」的代码（已截断）",
  data: {
    matches: [                        // ← 结构化数据
      { line: 107, endLine: 118, context: " 107: #anim-chopstick ...\n 108: ..." },
      { line: 130, endLine: 141, context: " 130: .chopstick-air ...\n 131: ..." },
      // ... 10 个 match
    ],
    totalMatches: 23,
    truncated: true,
  },
  detail: "Match (line 107-118):\n  107: #anim-chopstick ...\n 108: ...\n\nMatch (line 130-141):\n 130: .chopstick-air ...\n 131: ...\n\n[结果已截断：共23个匹配，显示前10个]",
  // ^^^^^^^ 格式化文本——和 data.matches[].context 内容完全相同！
};
```

**`detail` 和 `data.matches[].context` 包含完全相同的内容**，导致每条搜索结果在 LLM 上下文中出现两次。

### 2. 实际 token 增长（生产 trace 数据）

| Step | 工具 | 总 token | 增量 | 原因 |
|------|------|----------|------|------|
| 0 | `get_node(include_structure=true)` | 15,567 | — | 骨架 + system prompt |
| 1 | `search_html("anim-chopstick")` | 17,039 | +1,472 | 23匹配截断→10，含重复编码 |
| 2 | `read_html_range(20-90)` | 18,873 | +1,834 | 70行代码 |
| 3 | `search_html("chopstick-water")` | **29,156** | **+10,283** | 暴涨！上下文含3轮历史 |
| 4 | `read_html_range(20-82)` | 30,002 | +846 | |
| 5 | `search_html("chopstick-water")` 重复 | 37,759 | +7,757 | 重复搜索+历史膨胀 |
| 8 | `search_html("refract")` | **40,175** | | LLM 每次请求处理4万token |
| 10 | — | ? | | `finish_reason=other` 截断 |

### 3. `read_html_range` 也有双编码问题

```typescript
return {
  success: true,
  result: "success",
  display: "读取 line 20-90（共620行）",
  data: { lines: "   20: <style>\n   21: ...", startLine: 20, endLine: 90, totalLines: 620 },
  // data.lines = 带行号的完整代码内容
};
```

`data.lines` 就是发给 LLM 的代码内容，外层还有 `display` + 整个 JSON 结构的开销。

### 4. 关键缺失：无 `toModelOutput` 控制

AI SDK 提供了 `tool.toModelOutput` 钩子——工具可以自定义发给 LLM 的内容格式。我们**没有使用这个钩子**，所以整个 ToolResult JSON（含冗余字段）都发给了 LLM。

`toModelOutput` 返回类型 `ToolResultOutput`：
- `{ type: "text", value: string }` — 文本内容直接发给 LLM
- `{ type: "json", value: JSONValue }` — JSON 内容发给 LLM

---

## 改进方案：分级返回 + toModelOutput 控制

### 核心原则

1. **LLM 只看到它做决策需要的信息**——行号摘要、匹配位置、关键标识符
2. **完整代码内容只在 LLM 真正需要时才进入上下文**——且只进入一次
3. **没找到匹配的搜索结果，上下文占用接近零**

### 方案 A：`toModelOutput` 钩子（消除双重编码）

AI SDK 的 `tool()` 定义支持 `toModelOutput` 回调，可以自定义发给 LLM 的内容。这是**在 AI SDK 框架内**的标准方式。

#### search_html 的 toModelOutput

```typescript
search_html: {
  description: "...",
  inputSchema: searchHtmlInputSchema,
  execute: async (rawArgs) => { /* 保持不变 */ },
  // 新增：控制发给 LLM 的内容
  toModelOutput: async ({ output }) => {
    // output = execute() 返回的 ToolResult 对象
    if (!output.success) {
      return { type: "text", value: `搜索失败: ${output.display}` };
    }
    if (output.data.totalMatches === 0) {
      return { type: "text", value: output.display }; // "未找到匹配「XX」的代码"
    }
    // 有匹配：只发 detail（格式化的匹配摘要），不发 data（结构化副本）
    return { type: "text", value: output.detail ?? output.display };
  },
},
```

**效果**：每个搜索结果在上下文中只出现一次（`detail`），不再有 `data.matches[].context` 的重复副本。**节省约 50%**。

#### read_html_range 的 toModelOutput

```typescript
read_html_range: {
  description: "...",
  inputSchema: readHtmlRangeInputSchema,
  execute: async (rawArgs) => { /* 保持不变 */ },
  toModelOutput: async ({ output }) => {
    if (!output.success) {
      return { type: "text", value: `读取失败: ${output.display}` };
    }
    // 只发带行号的代码内容，不发 ToolResult JSON 外壳
    return { type: "text", value: output.data.lines ?? output.display };
  },
},
```

#### explore_html 的 toModelOutput

```typescript
explore_html: {
  toModelOutput: async ({ output }) => {
    if (!output.success) {
      return { type: "text", value: `探索失败: ${output.display}` };
    }
    return { type: "text", value: output.detail ?? output.display };
  },
},
```

### 方案 B：`detail` 分级（进一步压缩上下文体积）

在方案 A 基础上，对 `search_html` 的 `detail` 字段做分级控制，根据匹配数量自动调整详细程度：

#### 精确定义

| 匹配数 | detail 内容 | 估算大小 | LLM 能做什么 |
|--------|-------------|----------|-------------|
| 0 | `"未找到匹配「XX」的代码"` | ~30B | 知道没找到，换关键词 |
| 1-3 | 完整上下文（context_lines 行代码 + 行号） | ~1-3KB | 看到 enough 代码，可直接 edit_html |
| 4-max_matches | **精简上下文**：匹配行 + 2行上下文 + 行号 | ~1-2KB | 定位行号，需 read_html_range 看完整代码 |
| >max_matches（截断）| **只有索引**：每匹配行首80字符 | ~0.5-1KB | 知道哪些行有匹配，用 read_html_range 精确读取 |

#### 精简上下文格式（4-max_matches 个匹配）

```
Match 1 (line 107-112):
  107: #anim-chopstick { position: relative; width: 100%; ... }
  108: #anim-chopstick .cup { ... }
  109: #anim-chopstick .water-line { ... }
  110: #anim-chopstick .chopstick-air { ... rotate(-20deg); ... }
  111: #anim-chopstick .chopstick-water { ... rotate(-12deg); ... }  ← 目标
  112: #anim-chopstick .label-air { ... }
```

上下文从 `context_lines`（默认5行）缩减为 **2行**，但匹配行本身的代码完整显示。

#### 索引格式（>max_matches 个匹配，截断）

```
找到 23 个匹配「anim-chopstick」的代码（已截断，显示前5个）:

line 107: #anim-chopstick { position: relative; ...
line 111: #anim-chopstick .chopstick-water { ... rotate(-12deg); ...
line 130: <div class="chopstick-air"></div>
line 131: <div class="chopstick-water"></div>
line 205: const chopWater = document.querySelector('#anim-chopstick .chopstick-water');

提示：匹配数较多，仅显示每匹配行的首80字符。用 read_html_range 读取完整代码段。
```

每匹配行只显示 **该行的前80字符**，不显示上下文行。LLM 如果需要看完整代码，用 `read_html_range` 精确读取。

### 方案 C：旧结果自动清理（Micro-compact，补充方案）

在方案 A+B 基础上，当上下文中的搜索/读取结果超过一定数量时，自动清理最早的：

**触发条件（精确数值）**：
- 上下文中存在 > **5 个** `search_html` / `read_html_range` / `explore_html` 的工具结果
- 或累计搜索结果字符数 > **30,000**

**清理方式**：将最早的工具结果替换为占位符

```
[旧搜索结果已清理：search_html("anim-chopstick") — 找到23个匹配]
```

**实现方式**：在 `prepareStep` 回调中检查并修改 messages 数组。

**优先级**：P1（方案 A+B 先行，方案 C 后补）。

---

## 精确数值定义

### search_html 参数上限

| 参数 | 当前值 | 新值 | 说明 |
|------|--------|------|------|
| `max_matches` 默认 | 10 | **5** | 减少单次搜索结果量 |
| `max_matches` 上限 | 50 | **20** | 防止极端情况 |
| `context_lines` 默认 | 5 | **5**（不变） | 少匹配时保持完整上下文 |
| `context_lines` 上限 | 20 | **10** | 防止过大的上下文窗口 |
| detail 大小软上限 | 无 | **2000 字符** | 超过则自动降级到精简/索引格式 |

### detail 分级阈值（精确定义）

```
IF totalMatches == 0:
  detail = display 文本                                      // ~30 chars

IF totalMatches <= 3:
  detail = 完整上下文 (context_lines 行 + 匹配行)               // ~1-3KB

IF totalMatches >= 4 AND totalMatches <= max_matches:
  detail = 精简上下文 (匹配行 + 2行上下文)                      // ~1-2KB

IF totalMatches > max_matches (截断):
  detail = 索引格式 (每匹配行首80字符)                         // ~0.5-1KB
```

### detail 大小软上限

无论哪个级别，`detail` 字段超过 **2000 字符**时，自动降级：
- 级别 2（完整上下文）→ 降级为级别 3（精简上下文）
- 级别 3（精简上下文）→ 降级为级别 4（索引格式）

### read_html_range 参数上限

| 参数 | 当前值 | 新值 | 说明 |
|------|--------|------|------|
| 最大行数默认 | 200 | **150** | 减少单次读取量 |
| 硬上限 | 200 | **200**（不变） | 绝对不超过 |
| toModelOutput | 无 | **只发 data.lines** | 消除 JSON 外壳开销 |

### 上下文清理阈值（Micro-compact，方案 C）

| 指标 | 阈值 | 清理行为 |
|------|------|----------|
| 搜索/读取结果条数 | > **5** | 清理最早的，替换为 `[旧搜索结果已清理]` |
| 累计搜索结果字符数 | > **30,000** | 同上 |

---

## 改动清单

### 关键文件

1. **`packages/backend/src/agents/tools.ts`**
   - 为 `search_html`、`read_html_range`、`explore_html` 添加 `toModelOutput` 回调
   - 修改 `search_html` 的 `detail` 分级逻辑（调用 `formatSearchDetail`）
   - 调整 `searchHtmlArgsSchema` 参数上限：`max_matches` 默认 5（上限20），`context_lines` 上限 10
   - 调整 `readHtmlRangeArgsSchema`：`HARD_MAX_LINES` 保持 200，默认改为 150

2. **`packages/backend/src/agents/html-search.ts`**
   - 新增 `DetailLevel` 类型：`"full" | "compact" | "index"`
   - 新增 `DETAIL_CHAR_LIMIT = 2000` 常量
   - 新增 `INDEX_LINE_PREVIEW_LENGTH = 80` 常量
   - 新增 `COMPACT_CONTEXT_LINES = 2` 常量
   - 新增 `formatSearchDetail(result: SearchResult, level: DetailLevel): string` 纯函数
   - 新增 `selectDetailLevel(totalMatches: number, maxMatches: number): DetailLevel` 纯函数
   - 修改 `DEFAULT_MAX_MATCHES` 从 10 改为 5
   - 修改 `DEFAULT_MAX_LINES` 从 200 改为 150
   - `searchInHtml` 保持不变（返回原始 SearchResult）

3. **`packages/backend/src/agents/html-search.test.ts`**
   - 添加 `formatSearchDetail` 各级别测试
   - 添加 `selectDetailLevel` 测试
   - 添加降级逻辑测试（2000字符软上限）

4. **`docs/大文件处理设计.md`**
   - 新增 §11「search_html 上下文分级控制」，写入以上精确数值定义和分级逻辑

### 不需要改的文件

- `agent-flow.ts` — `SILENT_TOOLS` 集合不变（仍控制 SSE 事件，不控制 LLM 上下文）
- `explore-html-agent.ts` — 子代理内部工具格式保持不变（子代理有独立上下文，膨胀不影响主代理）
- `wrapTool.ts` — 无需修改，toModelOutput 是 AI SDK tool 定义层面的功能
- `chat-service.ts` — 无需修改，toModelOutput 在 tool 层面生效

---

## 预期效果

以生产 trace 的 9 轮搜索为例，估算改进后的上下文增长：

| Step | 工具 | 当前 token | 预期 token | 节省 |
|------|------|-----------|-----------|------|
| 1 | search_html("anim-chopstick") →23 | 17,039 | ~16,000 | 消除双编码+索引格式 |
| 2 | read_html_range(20-90) | 18,873 | ~18,200 | 消除JSON外壳 |
| 3 | search_html("chopstick-water") →3 | 29,156 | ~21,000 | 消除双编码+精简上下文 |
| 4 | read_html_range(20-82) | 30,002 | ~22,500 | 消除JSON外壳 |
| 5 | search_html("chopstick-water") 重复 | 37,759 | ~25,000 | 去重+精简 |
| 8 | search_html("refract") →9 | 40,175 | ~30,000 | 精简上下文 |

**预期：Agent 在 Step 8 时上下文约 30K token（而非 40K），仍有足够空间完成 edit_html。**

---

## 验证步骤

1. **单元测试**：`html-search.test.ts` 添加 `formatSearchDetail` 各级别测试
   - 0 匹配：返回 display 文本
   - 1 匹配：返回完整上下文
   - 3 匹配：返回完整上下文
   - 5 匹配：返回精简上下文（2行上下文）
   - 15 匹配（截断到5）：返回索引格式
   - 超过 2000 字符自动降级
2. **集成测试**：运行 `73-edit-large-html` 真实 LLM 测试，验证：
   - `search_html` 返回的 `detail` 按分级逻辑输出
   - `toModelOutput` 只发 `detail`，不发 `data`
   - Agent 仍能调用 `edit_html` 成功
3. **Token 对比**：对比改进前后同一请求的 step_finish token 数
   - 预期：Step 3 从 29,156 降至 ~21,000
4. **生产验证**：在生产环境重复同样的筷子动画修复请求，确认 Agent 不再在搜索阶段耗尽 token
5. **全量编译**：`npm run build`
6. **全量测试**：`cd packages/backend && npm run test:all`
