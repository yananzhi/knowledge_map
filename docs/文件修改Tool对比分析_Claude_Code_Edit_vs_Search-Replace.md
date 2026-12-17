# 文件修改 Tool 对比分析：Claude Code Edit Tool vs 我们的项目 Search-Replace

> **文档状态：⚠️ 对比基线过时，建议大部分已落地**（2026-06 审计）
> 旧search-replace.ts已被file-edit.ts(Tool Call模式)替代。P0唯一性检查/replace_all/编辑结果验证已落地。

> 生成日期：2026-05-28
> 目的：对比 Claude Code 开源源码中的 FileEditTool 与我们项目的 search-replace.ts，评估借鉴可行性

---

## 1. 架构差异总览

| 维度 | Claude Code `Edit` Tool | 我们的 `search-replace.ts` |
|---|---|---|
| **交互模式** | LLM 通过 tool call 调用，参数为结构化 JSON | LLM 在自然语言输出中嵌入标记文本，由解析器提取 |
| **参数 schema** | `{file_path, old_string, new_string, replace_all}` — 精确的 4 字段 | 无 schema — LLM 自由输出 `<<<<<<< SEARCH` / `=======` / `>>>>>>> REPLACE` 标记块 |
| **定位方式** | `old_string` 必须在文件中唯一，否则失败或用 `replace_all` | `search` 字符串在文件中查找，匹配失败则 fallback 到 trimmed 匹配 |
| **文件路径** | 显式传入 `file_path`（绝对路径） | 无 — 调用方在业务层确定目标文件 |
| **修改粒度** | 一次 tool call = 一次替换（但支持批量 edits） | 一次 LLM 输出可包含多个 SEARCH/REPLACE 块 |
| **幂等性** | 无 `replace_all` 时 `old_string` 不唯一则报错 | 不检查唯一性，取第一个 `indexOf` 匹配 |
| **反去标准化** | 有 — 弯引号 → 直引号归一化 + 去 sanitize token | 无 |
| **写入原子性** | 有 — 读前检查时间戳 + 内容比对防并发写 | 无 — 纯字符串替换，不涉及文件 I/O |
| **diff 输出** | 返回 structuredPatch（hunk 数组）+ git diff | 仅返回 `{result, errors, appliedCount}` |
| **适用场景** | 通用编程 agent 的核心文件编辑工具 | `generate_viz` tool 内部用于增量修改 HTML 可视化 |

---

## 2. Claude Code Edit Tool 详细分析

### 2.1 Tool Schema（LLM 看到的接口）

```json
{
  "type": "object",
  "properties": {
    "file_path": {
      "type": "string",
      "description": "The absolute path to the file to modify"
    },
    "old_string": {
      "type": "string",
      "description": "The text to replace"
    },
    "new_string": {
      "type": "string",
      "description": "The text to replace it with (must be different from old_string)"
    },
    "replace_all": {
      "type": "boolean",
      "default": false,
      "description": "Replace all occurrences of old_string (default false)"
    }
  },
  "required": ["file_path", "old_string", "new_string"]
}
```

**关键设计决策**：
- `file_path` 是必需参数 — 每次编辑都明确指定文件，避免歧义
- `old_string` 和 `new_string` 是必需的 — 语义清晰，LLM 必须同时提供"找什么"和"换成什么"
- `replace_all` 是可选的 boolean — `semanticBoolean` 实现，接受 `true`/`false`/`"true"`/`"false"`，兼容 LLM 输出格式偏差

### 2.2 LLM 提示词（prompt.ts）

```
Performs exact string replacements in files.

Usage:
- You must use your `Read` tool at least once in the conversation before editing.
  This tool will error if you attempt an edit without reading the file.
- When editing text from Read tool output, ensure you preserve the exact indentation
  (tabs/spaces) as it appears AFTER the line number prefix. The line number prefix
  format is: line number + tab. Everything after that is the actual file content to
  match. Never include any part of the line number prefix in the old_string or
  new_string.
- ALWAYS prefer editing existing files in the codebase. NEVER write new files unless
  explicitly required.
- Only use emojis if the user explicitly requests it. Avoid adding emojis to files
  unless asked.
- The edit will FAIL if `old_string` is not unique in the file. Either provide a
  larger string with more surrounding context to make it unique or use `replace_all`
  to change every instance of `old_string`.
- Use `replace_all` for replacing and renaming strings across the file. This
  parameter is useful if you want to rename a variable for instance.
```

**提示词设计要点**：
1. **强制先读后写** — "必须先用 Read tool 读取文件" — 这是最关键的约束，确保 LLM 知道文件当前内容
2. **行号前缀隔离** — 明确告诉 LLM 不要把 Read 输出的行号前缀放进 old_string
3. **唯一性约束** — old_string 不唯一时编辑失败，引导 LLM 扩大上下文或用 replace_all
4. **偏好编辑而非新建** — "ALWAYS prefer editing existing files"
5. **replace_all 的语义说明** — 明确"重命名变量"这一使用场景

### 2.3 核心实现逻辑（FileEditTool.ts call 方法）

```
1. discoverSkills(file_path)        — 后台发现技能目录
2. diagnosticTracker.beforeEdit()   — LSP 诊断追踪
3. mkdir + fileHistory.backup()     — 确保目录存在 + 备份
4. readFileForEdit()                — 原子读：内容 + 编码 + 行尾
5. staleness check                  — 对比时间戳 + 内容，防止读后文件被修改
6. findActualString()              — 引号归一化匹配
7. preserveQuoteStyle()            — 弯引号风格保持
8. getPatchForEdit()               — 应用替换 + 生成 diff
9. writeTextContent()              — 写入磁盘（保持原编码和行尾）
10. LSP notify + VSCode notify     — 通知语言服务和编辑器
11. updateReadTimestamp()           — 更新读时间戳，防止后续过期写
12. log analytics                  — 记录编辑统计
```

### 2.4 辅助工具函数（utils.ts）

| 函数 | 作用 | 我们是否有对应 |
|---|---|---|
| `findActualString(file, search)` | 精确匹配 → 弯引号归一化匹配 | 有 trimmed fallback，但无引号归一化 |
| `normalizeQuotes(str)` | `'`→`'`、`"`→`"` 等 | 无 |
| `preserveQuoteStyle(old, actual, new)` | 匹配用弯引号时，new_string 也用弯引号 | 无 |
| `applyEditToFile(content, old, new, all)` | 核心替换（处理尾部换行 strip） | 有，但更简单 |
| `stripTrailingWhitespace(str)` | 去行尾空格（.md 除外） | 无 |
| `normalizeFileEditInput()` | 反去标准化（`<fnr>`→`<function_results>` 等） | 无 |
| `desanitizeMatchString()` | 处理 Claude 特有的 token 替换 | 无 |
| `getPatchForEdits()` | 批量应用 + 验证每次编辑确实改了文件 + 生成 diff | 无 |
| `areFileEditsEquivalent()` | 对比两组 edits 是否等价 | 无 |

---

## 3. 我们的 Search-Replace 详细分析

### 3.1 数据结构

```typescript
interface SearchReplaceBlock {
  search: string;
  replace: string;
}

interface ApplyResult {
  result: string;      // 替换后的完整内容
  errors: string[];     // 错误信息
  appliedCount: number; // 成功应用的块数
}
```

### 3.2 解析器

基于状态机的文本解析，从 LLM 的自然语言输出中提取 SEARCH/REPLACE 块：

```
状态：idle → search → replace → idle

idle:     遇到 "<<<<<<< SEARCH" → 进入 search
search:   遇到 "======="       → 进入 replace
replace:  遇到 ">>>>>>> REPLACE" → 产出 block，回到 idle
replace:  输出结束仍未闭合      → 容忍，仍产出 block
```

**设计特点**：
- 用 `line.trim()` 匹配标记 — 容忍标记前的缩进
- 容忍未闭合的 REPLACE 块 — 应对 LLM 忘记写结束标记
- 不产出错误 — 解析层不做匹配验证，只提取结构

### 3.3 应用器

```typescript
applySearchReplace(currentCode, blocks):
  对每个 block:
    1. 精确 indexOf 匹配 → 找到则替换
    2. 失败 → trimmed 匹配 → 找到则替换
    3. 都失败 → 记录错误，跳过
  返回 { result, errors, appliedCount }
```

### 3.4 使用方式（generate_viz tool）

```
1. 如果已有 viz HTML 文件 → 提示 LLM："请使用 SEARCH/REPLACE 块修改代码"
2. 解析 LLM 输出 → parseSearchReplaceBlocks()
3. 有块 → applySearchReplace(existingBody, blocks)
4. 无块 → fallback 到 cleanHtmlBody(整段输出)
5. 新文件 → 直接 cleanHtmlBody(整段输出)
```

LLM 提示词（中文）：
```
请使用 SEARCH/REPLACE 块修改代码。格式：
<<<<<<< SEARCH
需要替换的原始代码片段
=======
替换后的新代码片段
>>>>>>> REPLACE

可以输出多个 SEARCH/REPLACE 块。只修改需要改的部分，不要输出未修改的代码。
如果修改幅度很大，也可以输出完整的 HTML 片段（不含 SEARCH/REPLACE 标记）。
```

---

## 4. 深度对比分析

### 4.1 交互模式：Tool Call vs 自由文本标记

| 方面 | Tool Call（Claude Code） | 自由文本标记（我们） |
|---|---|---|
| **LLM 输出可靠性** | 高 — schema 强制校验，缺少必填字段直接报错 | 低 — 依赖 LLM 正确输出标记格式，可能格式错误 |
| **LLM 输出效率** | 高 — 只输出 diff 部分，token 开销小 | 中等 — 输出含标记文本，有额外标记 token |
| **多 LLM 适配** | 好 — 所有支持 tool use 的 LLM 都能用 | 中等 — 非 Claude 系 LLM 可能不熟悉此标记格式 |
| **多文件编辑** | 自然 — 每次调用指定 file_path | 不支持 — 当前设计单文件 |

**结论**：如果我们的 agent 框架支持 tool use（function calling），用 Claude Code 的 Tool Call 模式更可靠。如果 LLM 不支持 tool use 或支持不好（如某些开源模型），自由文本标记是更实用的 fallback。

### 4.2 唯一性约束

Claude Code 的核心设计：**`old_string` 必须在文件中唯一**。

- 不唯一 → 编辑失败 → LLM 被迫扩大上下文或使用 replace_all
- 这是一个**防御性设计**：防止 LLM 的 old_string 太短导致误匹配

我们的设计：
- 不检查唯一性，`indexOf` 取第一个匹配
- trimmed fallback 更宽松

**风险**：LLM 给的 search 片段太短时，可能匹配到错误位置。

### 4.3 弯引号与 Token 去 sanitize

Claude Code 专门处理了两个 LLM 输出偏差问题：

1. **弯引号问题**：LLM 输出直引号 `"` 但文件中有弯引号 `"` — 通过 `findActualString` 归一化后匹配，再通过 `preserveQuoteStyle` 保持文件原有风格
2. **Token sanitize**：Claude 的 tokenizer 会替换某些 token（如 `<function_results>` → `<fnr>`），LLM 看不到原文所以会输出替换后的版本 — `desanitizeMatchString` 反向恢复

这两个问题在我们的场景下也可能出现，特别是使用 Claude API 时。

### 4.4 并发安全与原子性

Claude Code 有完善的读后写防护：
- 读文件时记录时间戳
- 写入前比对时间戳和内容
- 如果文件在读取后被修改 → 抛出错误

我们的 search-replace 是纯函数，不涉及文件 I/O，所以这个问题在调用层处理。但我们的调用层（generate_viz）没有这个防护。

### 4.5 批量编辑与顺序安全

Claude Code 的 `getPatchForEdits` 有一个关键安全检查：

```typescript
// Check if old_string is a substring of a new_string from a previous edit
for (const previousNewString of appliedNewStrings) {
  if (previousNewString.includes(oldStringToCheck)) {
    throw new Error('Cannot edit file: old_string is a substring of a new_string from a previous edit.');
  }
}
```

这防止了"前面的编辑修改了后面的编辑要找的文本"这类问题。我们的 `applySearchReplace` 是顺序执行但没有这个检查。

---

## 5. 借鉴建议

### 5.1 可以直接借鉴的

| 借鉴项 | 难度 | 优先级 | 说明 |
|---|---|---|---|
| **唯一性检查** | 低 | P0 | 如果 search 在文件中出现多次，报错而非静默取第一个匹配。这是最大的正确性风险 |
| **LLM 提示词优化** | 低 | P0 | 借鉴 Claude Code 的提示词结构：强制先读后写、唯一性约束说明、replace_all 语义 |
| **replace_all 语义** | 低 | P1 | 增加 replace_all 标记，允许 LLM 做全量替换（重命名变量等场景） |
| **批量编辑顺序安全检查** | 中 | P1 | 检查后续 block 的 search 是否出现在前面 block 的 replace 中 |
| **编辑结果验证** | 低 | P1 | 替换后检查文件是否确实变了，没变则报错 |

### 5.2 值得借鉴但需适配的

| 借鉴项 | 难度 | 优先级 | 说明 |
|---|---|---|---|
| **Tool Call 模式** | 高 | P1 | 如果框架支持 function calling，将 SEARCH/REPLACE 升级为正式 tool call，参数 schema 化。这是正确性最大的提升 |
| **弯引号归一化** | 低 | P2 | 使用 Claude API 时有价值；其他 LLM 可能不需要 |
| **Token desanitize** | 中 | P2 | 仅在使用 Claude API 且 LLM 看不到某些 token 时需要 |
| **行尾空格 strip** | 低 | P2 | .md 除外 — 小改进，减少 LLM 输出尾空格导致的匹配失败 |
| **读后写时间戳检查** | 中 | P2 | 在调用层而非 search-replace 层实现 |

### 5.3 不建议借鉴的

| 项 | 原因 |
|---|---|
| LSP 通知、VSCode 通知 | 我们不是 IDE 工具，不需要 |
| File History 备份 | 我们的文件管理策略不同 |
| Skill Discovery | Claude Code 专有功能 |
| structuredPatch 输出 | 我们不需要给 LLM 返回 diff，除非要展示给用户 |

---

## 6. 关于 LLM 提示词兼容性

> **核心问题**：很多 LLM 都在适配 Claude Code 的提示词格式，我们是否应该直接用 Claude Code 的 Edit tool 定义和提示词？

### 6.1 现状

Claude Code 的 Edit tool 定义已经成为事实标准，原因：
1. Claude Code 用户量大，大量 LLM 在训练/微调时见过 Claude Code 的 prompt
2. Cursor、Cline、Aider 等工具也采用类似的 old_string/new_string 替换模式
3. 结构化 tool call 比自由文本标记更容易被 LLM 正确执行

### 6.2 适配路径

**如果我们的框架支持 function calling / tool use**：
- 直接定义 Edit tool，schema 和描述尽量与 Claude Code 一致
- 好处：LLM 见过类似定义，执行正确率高；token 效率高（只传 diff）；schema 校验自动拦截格式错误

**如果我们的框架只能用自然语言输出**：
- 保持 SEARCH/REPLACE 标记格式（这也是 Aider 的做法，很多 LLM 也见过）
- 但增加唯一性约束的提示，并增加 replace_all 的标记语法
- 借鉴 Claude Code 的提示词结构，把关键约束写清楚

### 6.3 提示词对比

Claude Code 的提示词核心约束（我们应借鉴的）：

1. **"必须先读后写"** — 我们当前没有这个约束
2. **"old_string 必须唯一"** — 我们没有检查唯一性
3. **"用 replace_all 做全量替换"** — 我们没有这个功能
4. **"不要把行号前缀放进去"** — 如果我们给 LLM 带行号的内容，需要加这个

我们的提示词核心约束（值得保留的）：
1. **"可以输出多个 SEARCH/REPLACE 块"** — 这是标记格式的优势，一次输出多改
2. **"如果修改幅度很大，可以输出完整代码"** — 好的 fallback 策略

### 6.4 建议的提示词模板

如果保持 SEARCH/REPLACE 标记格式，建议提示词改为：

```
使用 SEARCH/REPLACE 块修改代码。格式：
<<<<<<< SEARCH
需要替换的原始代码片段
=======
替换后的新代码片段
>>>>>>> REPLACE

规则：
- 你必须先读取当前文件内容，再进行修改
- SEARCH 片段必须在文件中唯一出现，如果不唯一，扩大上下文使其唯一
- 保留原始缩进，不要添加或删除空格
- 如果要在全文替换某个字符串（如重命名变量），在 SEARCH 行后加 :REPLACE_ALL
  <<<<<<< SEARCH:REPLACE_ALL
  oldName
  =======
  newName
  >>>>>>> REPLACE
- 可以输出多个 SEARCH/REPLACE 块
- 如果修改幅度很大（超过 50% 的代码），可以直接输出完整的新代码，不需要 SEARCH/REPLACE 标记
```

---

## 7. 结论

### 核心判断

**我们应该借鉴 Claude Code Edit tool 的设计，但不需要照搬实现。**

具体来说：

1. **提示词层面**（高优先级）：Claude Code 的提示词经过大量验证，其中的约束（先读后写、唯一性、replace_all）是 LLM 正确执行编辑的关键保障。我们应该将这些约束融入我们的提示词。

2. **Schema 层面**（中优先级）：如果我们的框架支持 tool use，应该定义结构化的 Edit tool，schema 与 Claude Code 对齐。这是最大的正确性提升。

3. **实现层面**（按需）：
   - 唯一性检查 — 必须加
   - 批量编辑安全检查 — 推荐加
   - 弯引号/token desanitize — 用 Claude API 时再加
   - 文件 I/O 原子性 — 在调用层处理

4. **不借鉴的部分**：LSP/IDE 集成、File History、Skill Discovery — 这些是 IDE 工具特有需求。

### 行动建议

| 优先级 | 行动 | 工作量 |
|---|---|---|
| **P0** | 在 search-replace.ts 中增加唯一性检查：search 在文件中出现多次时报错 | 0.5 天 |
| **P0** | 优化 LLM 提示词：加入"先读后写"、"唯一性约束"、"保留缩进" | 0.5 天 |
| **P1** | 增加 replace_all 支持（标记语法如 `SEARCH:REPLACE_ALL`） | 1 天 |
| **P1** | 批量编辑顺序安全检查 | 0.5 天 |
| **P1** | 评估框架是否支持 tool use — 如果支持，定义结构化 Edit tool | 1-2 天 |
| **P2** | 弯引号归一化（如使用 Claude API） | 0.5 天 |
| **P2** | 编辑结果验证（替换后文件确实变了） | 0.5 天 |
