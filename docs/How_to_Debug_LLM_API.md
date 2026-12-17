# How to Debug LLM API Issues

> **文档状态：⚠️ 部分过时**（2026-06 审计）
>
> **过时点**：L2日志usage字段名偏差(usage_input vs usage_inputTokens)；缺少Token Budget诊断字段；缺少finish_step_usage/finish_token_budget事件；行号引用偏移；chat-cli-parser.py的write_tools含已废弃create_intro_page
>
> **代码新增调试能力**：LlmRawLogService(自动原始日志)/Trace JSONL持久化/Invalid Tool Call日志/Stream Part全量追踪/HTML Playwright验证/Abort超时处理/Retry Without Tools机制/Token Budget汇总/createModel日志

本文档记录了为诊断 LLM 代理问题而添加的日志和工具，以及每种日志能排查的问题级别。

## 问题背景

Agent 编辑大 HTML 文件时，GLM-5.1 推理模型通过 huolilink 代理返回 `finish_reason: "other"`，导致 Agent 无响应。根因是 huolilink 代理在 GLM-5.1 thinking 阶段截断 SSE 流，未发送 `message_delta`（含 `stop_reason`）和 `message_stop` 事件。

## 日志层级总览

| 层级 | 日志位置 | 日志前缀 | 能排查的问题 |
|---|---|---|---|
| **L1: HTTP 请求/响应** | `services/llm.ts` custom fetch | `[llm-fetch]` | 代理返回错误状态码、响应体异常、流截断、请求超时 |
| **L2: Agent Step 元数据** | `agents/agent-flow.ts` onStepFinish | `step_finish` | finish_reason 异常、usage 为 null、response headers 缺失 |
| **L3: Stream Part 元数据** | `agents/agent-flow.ts` finish-step | `finish_step_response` | 最终确认 stop_reason、response id/model/timestamp |
| **L4: 大响应文件转储** | `services/llm.ts` dump logic | `[llm-fetch] DUMPED` | 分析 thinking 内容、检查重复/幻觉、SSE 事件完整性 |
| **L5: CLI 诊断工具** | `scripts/chat-cli.sh` + `chat-cli-parser.py` | 终端输出 | 快速复现问题、检测只读模式、检测 finish_reason=other |

---

## L1: HTTP 请求/响应拦截器

### 位置

`packages/backend/src/services/llm.ts` — `createLoggingFetch()` 函数

### 启用方式

自动启用，无需配置。所有通过 `createAnthropic()` / `createOpenAI()` 创建的模型都会使用此拦截器。

### 日志格式

**请求日志**：
```
[llm-fetch] REQUEST { url, body_chars, estimated_request_tokens, method }
```

**响应日志**：
```
[llm-fetch] RESPONSE { url, status, statusText, durationMs, response_headers, body_chars, body_preview, has_error, last_sse_event }
```

**网络错误日志**：
```
[llm-fetch] NETWORK_ERROR { url, error, durationMs }
```

### 关键字段说明

| 字段 | 含义 | 诊断用途 |
|---|---|---|
| `body_chars` | 请求/响应体的字符数 | 请求是否超过 context 限制（200K tokens ≈ 700K chars） |
| `estimated_request_tokens` | 请求体估算 token 数（chars / 3.5） | 快速判断是否接近 context 上限 |
| `status` | HTTP 状态码 | 代理是否返回错误（502 = upstream_error, 413 = payload too large） |
| `durationMs` | 请求耗时 | 是否超时（huolilink 截断通常在 100s+） |
| `last_sse_event` | 响应体中最后一个 `data:` 行 | **关键**：正常结束应为 `message_stop`，截断时停在 `content_block_delta` |
| `has_error` | 响应体是否包含 "error" | 代理是否返回了错误 JSON |
| `body_preview` | 响应体前 500 字符 | 快速查看错误信息或异常内容 |
| `response_headers` | 响应头 | 代理特有头（如 `x-ratelimit-*`、`x-request-id`） |

### 能排查的问题

1. **代理返回 HTTP 错误**：`status: 502` + `has_error: true` → 代理上游故障
2. **请求超过 context 限制**：`body_chars > 700000` 或 `estimated_request_tokens > 200000`
3. **SSE 流截断**：`last_sse_event` 不是 `message_stop` 或 `message_delta` → 代理在传输中途断开
4. **响应体异常**：`body_preview` 包含 `error`、`overloaded`、`context_length_exceeded`
5. **请求超时**：`durationMs` 异常长（>100s）且 `status: 200` 但 `last_sse_event` 不完整

### 典型故障模式

**huolilink 流截断**：
```
[llm-fetch] REQUEST { body_chars: 47031, estimated_request_tokens: 13437 }
[llm-fetch] RESPONSE { status: 200, durationMs: 1853, body_chars: 546066,
  last_sse_event: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":", I"}},
  has_error: false }
→ 没有 message_delta/message_stop → 流被截断
```

**huolilink 502 错误**：
```
[llm-fetch] RESPONSE { status: 502, durationMs: 50000, body_chars: 123,
  body_preview: {"error":{"message":"Service temporarily unavailable","type":"upstream_error"}},
  has_error: true }
```

---

## L2: Agent Step 元数据

### 位置

`packages/backend/src/agents/agent-flow.ts` — `onStepFinish` 回调（约 line 247-275）

### 启用方式

自动启用，通过 trace 日志输出。

### 日志格式

```
step_finish { step_number, finish_reason, usage_*, raw_finish_reason_from_stepResult, response_id, response_modelId, response_timestamp, response_headers, request_body_chars }
```

### 关键字段说明

| 字段 | 含义 | 诊断用途 |
|---|---|---|
| `raw_finish_reason_from_stepResult` | AI SDK 原始 stop_reason（映射前） | `null` = 代理没返回 stop_reason（流截断）；`"end_turn"` / `"tool_use"` = 正常 |
| `finish_reason` | AI SDK 映射后的值 | `"other"` = 异常（可能是截断或未知 stop_reason） |
| `response_id` | LLM 响应 ID | 追踪特定请求 |
| `response_headers` | LLM 响应头 | 代理特有信息 |
| `request_body_chars` | 请求体大小 | 同 L1 的 body_chars，但按 step 记录 |
| `usage_*` | token 使用量 | `null` = 流截断导致 usage 缺失 |

### 能排查的问题

1. **finish_reason 异常**：`finish_reason: "other"` + `raw_finish_reason: null` → 代理截断流
2. **usage 缺失**：`usage_inputTokens: null` + `usage_outputTokens: null` → 流截断，usage 信息在 `message_delta` 中
3. **请求大小追踪**：按 step 看 `request_body_chars` 增长趋势，判断是否接近 context 限制
4. **代理响应头**：`response_headers` 中的 `x-*` 头可帮助识别代理类型和限流状态

---

## L3: Stream Part 元数据

### 位置

`packages/backend/src/agents/agent-flow.ts` — `finish-step` stream part 处理（约 line 453-475）

### 启用方式

自动启用，通过 trace 日志输出。

### 日志格式

```
finish_step_response { step_number, finish_reason, response_id, response_modelId, response_timestamp, response_headers }
```

### 能排查的问题

1. **最终确认 stop_reason**：与 L2 的 `raw_finish_reason` 交叉验证
2. **response_id 一致性**：同一 step 的 response_id 在 L2 和 L3 应一致
3. **响应时间戳**：`response_timestamp` 可判断代理延迟

---

## L4: 大响应文件转储

### 位置

`packages/backend/src/services/llm.ts` — dump logic（`FETCH_DUMP_THRESHOLD_CHARS` 以下）

### 启用方式

设置环境变量：
```bash
# 在 .env 中添加
LLM_FETCH_DUMP_DIR=/path/to/dump/directory
```

或启动时设置：
```bash
LLM_FETCH_DUMP_DIR=/path/to/dumps bash scripts/restart.sh
```

### 触发条件

响应体字符数 > 50,000（`FETCH_DUMP_THRESHOLD_CHARS`）时自动转储。

### 文件命名

```
fetch-dump-{ISO-timestamp}-{status}.txt
```

示例：`fetch-dump-2026-06-15T02-09-37-843Z.txt`（status=200 时省略状态码后缀）

### 日志确认

```
[llm-fetch] DUMPED { filePath: "/path/to/fetch-dump-xxx.txt", body_chars: 546066 }
```

### 能排查的问题

1. **Thinking 内容分析**：提取 `thinking_delta` 事件，检查推理模型是否在解决问题还是陷入重复/幻觉
2. **SSE 事件完整性**：检查是否有 `message_start` → `content_block_start` → `content_block_delta` → `content_block_stop` → `message_delta` → `message_stop` 完整序列
3. **截断位置**：最后一个 SSE 事件的类型和内容，判断代理在哪个阶段断开
4. **Token 使用量**：`message_delta` 事件中的 `usage` 字段（如果存在）

### 分析方法

```bash
# 1. 查看文件大小
ls -la /path/to/dumps/

# 2. 提取所有 thinking 内容
grep -o '"thinking":"[^"]*"' fetch-dump-xxx.txt | sed 's/"thinking":"//;s/"$//' > thinking-content.txt

# 3. 检查 SSE 事件类型分布
grep -o '"type":"[^"]*"' fetch-dump-xxx.txt | sort | uniq -c | sort -rn

# 4. 检查是否有 message_delta/message_stop（正常结束标志）
grep '"type":"message_delta"' fetch-dump-xxx.txt
grep '"type":"message_stop"' fetch-dump-xxx.txt

# 5. 查看最后一个 SSE 事件
tail -20 fetch-dump-xxx.txt | grep "^data:"

# 6. 检查 thinking 内容是否有重复模式
# 提取 thinking 文本，按行去重看重复率
grep -oP '"thinking":"[^"]*"' fetch-dump-xxx.txt | sort | uniq -c | sort -rn | head -20
```

---

## L5: CLI 诊断工具

### 位置

- `scripts/chat-cli.sh` — HTTP 客户端，发送提示词并接收 SSE 流
- `scripts/chat-cli-parser.py` — SSE 事件解析器，输出结构化摘要

### 使用方法

```bash
# 基本用法
bash scripts/chat-cli.sh "你的提示词"

# 指定节点
bash scripts/chat-cli.sh "修复动画问题" --node science-light-refraction-intro

# 指定超时
bash scripts/chat-cli.sh "修复动画" --node science-light-refraction-intro --timeout 180

# 原始 SSE 模式（查看所有 SSE 事件）
bash scripts/chat-cli.sh "测试" --raw

# 摘要模式（默认）
bash scripts/chat-cli.sh "测试" --summary
```

### 自动检测的问题

1. **只读模式**：Agent 只用了 `search_html`/`read_html_range` 等只读工具，没调用 `edit_html`
   - 输出：`*** PATTERN DETECTED: Agent only used READ tools, never called WRITE tools! ***`
2. **finish_reason=other**：推理模型思考耗尽预算
   - 输出：`*** FINISH_REASON=OTHER detected! ***`
3. **流中断**：没有收到 `done` 事件
   - 输出：`Stream ended without done event (likely timeout or error)`

### 输出格式

```
============================================================
RESULT (elapsed: 82.2s)
============================================================

Steps: 7
  [OK] Step 0: 3823ms, tokens=13841, finish=tool-calls
  [STOP] Step 6: 4382ms, tokens=38756, finish=stop

Tool calls: 3
  [---] edit_html: {"node_id": "science-light-refraction-intro", ...}
  [OK] edit_html: result=success

Agent text (676 chars):
  修复完成！...

Done: updated_nodes=['science-light-refraction-intro'], trace_id=t_xxx
============================================================
```

---

## 诊断流程

### 场景 1：Agent 无响应（finish_reason=other）

```
1. 用 chat-cli.sh 复现 → 确认 finish_reason=other
2. 查看服务端日志 [llm-fetch] RESPONSE → 检查 last_sse_event
   - last_sse_event 不是 message_stop → SSE 流截断
   - status != 200 → 代理返回错误
3. 查看 step_finish trace → 检查 raw_finish_reason
   - null → 代理没返回 stop_reason（流截断）
4. 如需分析 thinking 内容 → 启用 LLM_FETCH_DUMP_DIR，重跑测试
5. 对比其他代理 → 切换 active_llm，用 chat-cli.sh 验证
```

### 场景 2：Agent 只搜索不编辑（只读模式）

```
1. 用 chat-cli.sh 复现 → 确认 "PATTERN DETECTED: Agent only used READ tools"
2. 查看 step_finish trace → 检查 finish_reason
   - tool-calls + 只读工具 → LLM 选择问题，不是代理问题
   - other → 可能是 thinking 阶段被截断
3. 检查 nudge 消息是否生效 → agent-flow.ts no-op retry 逻辑
```

### 场景 3：代理返回 HTTP 错误

```
1. 查看服务端日志 [llm-fetch] RESPONSE → status + has_error
2. 502 upstream_error → 代理上游故障，等一会重试
3. 413 payload too large → 请求超过代理限制，缩减上下文
4. 429 rate limit → 代理限流，降低请求频率
```

### 场景 4：推理模型 thinking 耗尽预算

```
1. 启用 LLM_FETCH_DUMP_DIR
2. 用 chat-cli.sh 复现
3. 分析 dump 文件：
   - SSE 事件类型分布 → thinking_delta 数量
   - 是否有 message_delta（含 stop_reason: max_tokens）
   - thinking 内容是否有重复/幻觉
4. 解决方案：
   - 增大 maxOutputTokens（至少 4096，推理模型建议 100K+）
   - 简单任务禁用 thinking：experimental_thinking: {type: "disabled"}
   - 缩减上下文减少 thinking 工作量
```

---

## 配置速查

| 配置项 | 位置 | 默认值 | 说明 |
|---|---|---|---|
| `LLM_FETCH_DUMP_DIR` | `.env` 或环境变量 | 未设置（不转储） | 大响应转储目录 |
| `FETCH_DUMP_THRESHOLD_CHARS` | `services/llm.ts` | 50,000 | 转储阈值（字符数） |
| `BACKEND_PORT` | `.env` | 3001 | 后端端口（chat-cli.sh 使用） |
| `active_llm` | `data/{userId}/config.json` | — | 当前使用的 LLM 配置名 |

## 关键代码位置

| 文件 | 行号 | 说明 |
|---|---|---|
| `packages/backend/src/services/llm.ts` | 26-121 | custom fetch 拦截器 + 大响应转储 |
| `packages/backend/src/agents/agent-flow.ts` | 247-275 | onStepFinish response/request 元数据 |
| `packages/backend/src/agents/agent-flow.ts` | 453-475 | finish-step stream part response 记录 |
| `packages/backend/src/agents/agent-flow.ts` | 542-797 | No-op retry 逻辑 |
| `scripts/chat-cli.sh` | — | CLI 诊断工具 |
| `scripts/chat-cli-parser.py` | — | SSE 事件解析器 |
