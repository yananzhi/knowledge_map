# Bug：Agent 编辑大 HTML 文件时无响应（GLM-5.1 推理模型失败模式）

**日期**: 2026-06-15
**状态**: ✅ 根因已确认 — huolilink 代理在 GLM-5.1 thinking 阶段截断 SSE 流
**关联**: [[bug-大文件无影响]] — 同一问题的不同角度，本文档包含更完整的诊断和 CLI 工具

## 现象

让 Agent 修改"光的折射介绍"页面（`science-light-refraction-intro`）的动画时：
- **huolilink 代理**：Agent 反复搜索/阅读代码，最终思考卡住，不调用 `edit_html`，返回 `finish_reason: "other"`
- **讯飞代理**：Agent 正常搜索后调用 `edit_html` 修改，成功完成（16 步，5 次 edit_html 调用成功）
- **测试通过但实际不行**：mock 测试无法复现，因为 mock LLM 总是按预期调用工具

## CLI 诊断工具

### chat-cli.sh

位置：`scripts/chat-cli.sh`

用途：通过 HTTP API 向 Agent 发送提示词，模拟真实用户操作，观察 Agent 的工具调用序列和 finish_reason。

```bash
# 基本用法
bash scripts/chat-cli.sh "你的提示词"

# 指定节点（模拟用户选中节点后聊天）
bash scripts/chat-cli.sh "修复动画问题" --node science-light-refraction-intro

# 指定超时（默认 300 秒）
bash scripts/chat-cli.sh "修复动画" --node science-light-refraction-intro --timeout 180

# 指定用户 ID（默认 default）
bash scripts/chat-cli.sh "测试" --user test-user

# 指定 session ID（用于续接已有会话）
bash scripts/chat-cli.sh "继续修改" --session abc123

# 原始 SSE 模式（查看所有 SSE 事件，用于调试协议层问题）
bash scripts/chat-cli.sh "测试" --raw

# 摘要模式（默认，自动检测只读模式和 finish_reason=other）
bash scripts/chat-cli.sh "测试" --summary
```

### chat-cli-parser.py

位置：`scripts/chat-cli-parser.py`

SSE 事件解析器，由 `chat-cli.sh` 自动调用。功能：
- 解析 SSE 事件流，提取 step timing、tool calls、text、errors
- 自动检测 **只读模式**（Agent 只用了 search_html/read_html_range，没调用 edit_html）
- 自动检测 **finish_reason=other**（推理模型思考耗尽预算的典型标志）
- 标记 SILENT_TOOLS（不发送 SSE 事件的工具，如 search_html、read_html_range）

### 前置条件

1. 服务已启动：`bash scripts/restart.sh`
2. 后端端口默认 3001（从 `.env` 读取 `BACKEND_PORT`）

## 根因分析（✅ 已确认）

### 根因：huolilink 代理在 GLM-5.1 thinking 阶段截断 SSE 流

**关键证据**（来自 custom fetch 拦截器）：

1. **huolilink 最后一步响应体 546K 字符**，但最后一个 SSE 事件是 `content_block_delta`（`thinking_delta`），**没有 `message_delta` 或 `message_stop` 事件**
2. **`raw_finish_reason: null`** — 因为代理没有发送包含 `stop_reason` 的 `message_delta` 事件，AI SDK 无法获取到原始 stop_reason
3. **`finish_reason: "other"`** — Anthropic SDK 的默认分支映射，任何无法识别的 stop_reason 都映射为 `other`
4. **Step 5 的 `usage: {inputTokens: null, outputTokens: null}`** — 因为流被截断，usage 信息也缺失

**对比讯飞代理**（同一提示词，同一任务）：
- 16 步全部正常完成，`raw_finish_reason: "tool_use"` 或 `"end_turn"`
- 成功调用 `edit_html` 5 次，全部 `result: "success"`
- 最终 `finish_reason: "stop"` + `raw_finish_reason: "end_turn"` — 正常结束
- 请求大小从 31K 增长到 87K 字符（~25K tokens），没有超过 context 限制

### 假设验证结果

| 假设 | 验证结果 |
|---|---|
| A-1: 输入超过 200K context 限制 | ❌ **不成立** — 最大请求 body 仅 87K 字符（~25K tokens），远低于 200K |
| A-2: thinking 超过 max_tokens | ⚠️ **部分成立** — GLM-5.1 产生了 546K 字符的 thinking 输出，但代理没有返回 stop_reason=max_tokens，而是直接截断流 |
| B: huolilink 代理自身问题 | ✅ **确认成立** — 讯飞代理（astron-code-latest）同样任务完全正常 |

### 额外发现：huolilink 502 错误

在一次测试中，huolilink 代理在 Step 2 返回了 **HTTP 502** 错误：
```json
{"error":{"message":"Service temporarily unavailable, please retry later","type":"upstream_error"}}
```
耗时 50 秒，AI SDK 自动重试后成功。这进一步证明 huolilink 代理的稳定性有问题。

### 故障链总结

```
Agent 发送请求 → huolilink 转发 → GLM-5.1 开始 thinking
  → GLM-5.1 产生大量 thinking_delta 事件（546K 字符）
  → huolilink 代理在 thinking 阶段超时/达到限制，直接断开 SSE 流
  → 没有 message_delta（含 stop_reason）和 message_stop 事件
  → AI SDK 无法获取 stop_reason → 映射为 finish_reason: "other"
  → usage 为 null → Agent 判定为空响应 → 前端显示"未收到模型响应"
```

## 关键发现详情

### 1. GLM-5.1 推理模型的失败模式（huolilink 代理下）

**间歇性**：5 次测试中 4 次呈现此模式，1 次成功完成（7 步，3 次 edit_html）。

```
Step 0: ~2800ms,  tokens=12875, finish=tool-calls  → search_html
Step 1: ~1500ms,  tokens=25892, finish=tool-calls  → read_html_range
Step 2: ~3400ms,  tokens=15872, finish=tool-calls  → read_html_range
Step 3: ~2600ms,  tokens=16684, finish=tool-calls  → read_html_range
Step 4: ~100000ms, tokens=?,     finish=other       → 推理阶段，流被截断！
```

### 2. finish_reason: "other" 的含义

Anthropic SDK 的 `stop_reason` 映射规则（`@ai-sdk/anthropic/dist/index.mjs`）：
- `end_turn` / `stop_sequence` → `stop`
- `max_tokens` → `length`
- `compaction` → `other`
- **其他所有值** → `other`（默认分支）

在 huolilink 的情况下，`raw_finish_reason: null` — 代理根本没有返回 stop_reason，所以 AI SDK 走了默认分支。

### 3. custom fetch 拦截器捕获的数据

**huolilink 最后一步（失败步）**：
```
REQUEST: body_chars=47031, est_tokens=13437
RESPONSE: status=200, duration=1853ms, body=546066 chars, has_error=False
LAST_SSE: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":", I"}}
→ 没有 message_delta，没有 message_stop，没有 stop_reason
```

**讯飞代理（成功完成）**：
```
所有 16 步: status=200, LAST_SSE type=message_stop (正常结束)
Step 15: finish_reason=stop, raw_finish_reason=end_turn
→ edit_html 调用 5 次，全部成功
```

### 4. No-op retry 机制无效

[agent-flow.ts](../../packages/backend/src/agents/agent-flow.ts) 中的 no-op retry 逻辑：
- 检测到 Agent 只用了只读工具 → 注入 nudge 消息重试
- 当前 nudge：`"[系统提示：你刚才只查看了代码但没有进行修改。请立即使用 edit_html 工具完成修改，不要只输出文字描述。]"`
- **问题**：LLM 收到 nudge 后仍然选择先搜索，因为 nudge 没有附带之前搜索到的代码

### 5. cumulative_output_tokens 始终为 0

- 每个 step 的 `usage_outputTokens` 有值（如 25757）
- 但 `cumulative_output_tokens` 始终为 0
- 原因：Anthropic 协议适配器提取 usage 的方式与 AI SDK 的累积统计不兼容

### 6. SILENT_TOOLS 导致前端无反馈

以下工具不发送 `tool_call_start` / `tool_call_end` SSE 事件：
- `search_html`, `read_html_range`, `explore_html`
- `get_node`, `search_nodes`, `update_mastery`, `record_progress`

Agent 在搜索阶段，前端看不到任何工具调用，用户只看到"无响应"。

## 复现步骤

```bash
# 1. 启动服务
bash scripts/restart.sh

# 2. 用 CLI 工具测试（huolilink 代理，4/4 复现）
bash scripts/chat-cli.sh \
  "修复光的折射介绍页面中第一个动画的问题：水面和筷子弯曲点位置不一致" \
  --node science-light-refraction-intro --timeout 300

# 3. 观察输出：
# - Steps 0-4: finish=tool-calls (只读工具)
# - Step 5: finish=other, ~100秒, 无输出
# - PATTERN DETECTED: Agent only used READ tools, never called WRITE tools!
# - FINISH_REASON=OTHER detected!
```

## 改进方向

### 方向 1：处理 huolilink 代理的流截断（最优先）

当检测到 `finish_reason: "other"` + `raw_finish_reason: null` 时，这是代理截断流的标志。可以：
- **降级重试**：切换到讯飞代理或其他稳定代理重试
- **禁用 thinking 重试**：设置 `experimental_thinking: {type: "disabled"}` 后重试，避免 thinking 阶段被截断
- **缩减上下文重试**：去掉之前的搜索结果，只保留 nudge + 关键代码片段，减少 thinking 工作量

### 方向 2：强化 no-op retry 的 nudge 消息

当前 nudge 太弱，LLM 收到后仍然选择搜索。改进：
- 在 nudge 中附带之前搜索到的关键代码片段，避免 LLM 再次搜索
- 更强的指令："禁止再次调用 search_html 或 read_html_range，只使用 edit_html"

### 方向 3：限制搜索轮次

- 系统提示中明确："对于已选中的节点，最多搜索 3 次，然后必须调用 edit_html"
- 代码层面：连续 3 次只读工具调用后，自动注入强制 nudge

### 方向 4：修复 usage 统计

修复 `cumulative_output_tokens` 始终为 0 的问题，这对 token budget 管理和故障诊断至关重要。

### 方向 5：SILENT_TOOLS 发送进度事件

让 `search_html`、`read_html_range` 等只读工具也发送 SSE 事件，让前端能看到 Agent 正在工作。

### 方向 6：考虑切换默认代理

如果 huolilink 代理的稳定性问题无法解决，考虑将默认代理切换为讯飞（已验证稳定）。

## 关键代码位置

| 文件 | 行号 | 说明 |
|---|---|---|
| `packages/backend/src/services/llm.ts` | 48-120 | 模型创建 + custom fetch 拦截器 |
| `packages/backend/src/agents/agent-flow.ts` | 49-50 | SILENT_TOOLS / MAP_DIRTY_TOOLS 定义 |
| `packages/backend/src/agents/agent-flow.ts` | 542-797 | No-op retry 逻辑 |
| `packages/backend/src/agents/agent-flow.ts` | 610 | Nudge 消息内容 |
| `packages/backend/src/agents/agent-flow.ts` | 220-248 | cumulative_output_tokens 统计 |
| `packages/backend/src/agents/agent-flow.ts` | 247-275 | stepResult.response/request 元数据记录 |
| `packages/backend/src/agents/agent-flow.ts` | 453-475 | finish-step stream part response 记录 |
| `packages/backend/src/services/chat-service.ts` | 363-365 | maxOutputTokens 配置 |
| `@ai-sdk/anthropic/dist/index.mjs` | — | finish_reason 映射（other = 默认分支） |

## Thinking 内容分析（2026-06-15 dump）

通过 `LLM_FETCH_DUMP_DIR` 环境变量启用大响应转储，成功捕获了 580K 字符的 SSE 响应体（5/5 测试中第 5 次失败步）。

### SSE 事件结构

| 事件类型 | 数量 | 说明 |
|---|---|---|
| `message_start` | 1 | 包含 model="glm-5.1", input_tokens=16163 |
| `content_block_start` | 1 | thinking block |
| `content_block_delta` (thinking_delta) | 4416 | thinking 内容片段 |
| `content_block_stop` | 0 | ❌ 缺失 — 流被截断 |
| `message_delta` | 0 | ❌ 缺失 — 无 stop_reason |
| `message_stop` | 0 | ❌ 缺失 — 流未正常结束 |

### Thinking 内容特征

**实际内容大小**: 36,481 字符（4416 个 thinking_delta 拼接），580K 主要是 SSE 事件格式开销。

**分析循环模式**（不是幻觉重复）：
- `"actually"` 出现 37 次 — 模型频繁推翻之前的结论
- `"wait"` 出现 23 次 — 反复重新审视
- `"let me reconsider"` 出现 4 次
- `"different approach"` 出现 7 次 — 不断切换分析方法
- `"going in circles"` 出现 1 次 — 模型自己意识到陷入循环
- `"should align"` 出现 3 次 — 反复确认坐标应该对齐但视觉上不对

**关键模式**: 模型反复确认 "在 SVG 坐标系中所有元素应该对齐"，但无法找到视觉不对齐的根本原因。每次确认后都推翻自己的分析，切换到 "different approach"，但新的方法又回到了同样的结论。

**流截断位置**: 模型正在输出修复方案时被截断 — 最后几个 thinking_delta 是 `"I think the cleanest fix is:\n1. Keep preserveAspectRatio=\"none\"\n2"`。模型在即将给出答案时被 huolilink 代理截断。

### 对比成功的步骤

同一测试中成功的步骤（270K 和 306K dump 文件）：
- 有完整的 `content_block_stop` + `message_delta` + `message_stop` 事件
- thinking_delta 数量也很多（1985 和 2263），但模型最终能输出 `tool_use` 和 `text`
- 结论：thinking 数量多不是问题，**关键是代理是否在 thinking 阶段截断流**

### 诊断结论

**GLM-5.1 的 thinking 不是幻觉** — 没有发现重复文本块，内容是真实的分析推理。但它确实陷入了 **分析循环**：不断推翻结论、切换方法，消耗大量 thinking tokens。

**根因仍然是 huolilink 代理截断** — 成功的步骤同样有大量 thinking，但代理没有截断，模型最终能输出答案。问题不是 thinking 太多，而是 huolilink 代理对 thinking 长时间的 SSE 流处理有 bug。
