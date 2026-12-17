# Agent 调试方法

> **文档状态：⚠️ 部分过时**（2026-06 审计）
>
> **过时点**：guardUpdateStatus描述为"标记mastered前必须有测验记录"，实际是passthrough直接返回allowed:true；缺少6个新增Guard函数(guardUpdateMastery/guardAddRelation/guardUpdateNode/guardMergeNodes/guardAddIntermediateNode/guardEditHtml/guardPlanIntroPage)；trace事件列表不完整(缺loop_breaker/guard_check/stream_start/stream_part/empty_response/stream_aborted/stream_failed/retry_without_tools等)
>
> **代码新增调试能力**：[llm-fetch]拦截器+last_sse_event/LlmRawLogService/Token预算诊断/HTTP元数据记录/HTML Playwright验证/Provider Error降级重试/Debug Commits/Domain Mismatch两级检测/Context Warning阈值/Step Timing SSE事件

当 Agent 行为不符合预期（如只执行了部分步骤、创建失败、提前中断等），按以下流程排查。

## 0. 实时调试面板（先看实时状态，再翻 trace）

**「发消息后不知道后台执行到哪一步了？」** —— 先打开调试面板拿实时快照，再决定深挖哪条 trace。

调试面板是一个 token 守卫的只读页面，1.5s 轮询 backend 运行时状态，覆盖四个维度：进程信息（pid/平台/cwd/dataDir/commit/存活时长）、**运行中 turn 的实时进度**（当前 phase=排队中/等LLM/执行工具/后处理、第几轮、当前工具名、上次工具耗时、运行时长、锁持有时间）、写锁/队列状态、数据版本与脱敏 LLM 配置。

**访问**（`.env` 先设 `DEBUG_TOKEN`）：

```
http://localhost:5173/debug?token=<DEBUG_TOKEN>      # 开发模式（Vite，/api 由 proxy 转发到 3001）
http://localhost:3001/debug?token=<DEBUG_TOKEN>      # 打包 / Electron / LAN
```

面板里每条运行中 turn 的 traceId 可直接点击跳转 `/api/traces/:userId/:traceId`，事后深挖就用下面第 1 节的 trace 方法。详见 [调试页面设计](./调试/后端调试页面.md)。

## 1. 查看 Trace 日志

每次 Agent 对话都会生成 trace 日志，记录了完整的工具调用链路。

**位置**：`packages/backend/data/{userId}/traces/{traceId}.jsonl`

每个 trace 是一个 JSONL 文件（每行一个 JSON 对象），包含以下事件：
- `request`：用户消息 + 选中节点
- `tool_call_start` / `tool_call_end`：工具调用开始/结束（含参数、结果、rejection_reason）
- `invalid_tool_call`：LLM 输出的 tool call JSON 解析失败（截断或格式错误）
- `step_finish`：每轮 LLM 调用的元数据（finish_reason、token 用量）
- `tool_error_content`：AI SDK 报告的 tool-error content part（参数解析失败）
- `stream_text_done`：LLM 最终文本回复
- `finish_reason`：停止原因（如 `stop` 正常结束、`length` 输出截断、`tool-calls` 正常工具调用）
- `done` / `error`：对话结束

**快速定位问题**：

```bash
# 列出最近的 trace 文件
ls -lt packages/backend/data/default/traces/ | head -20

# 查看某个 trace 的工具调用（筛选 rejection 和 error）
cat packages/backend/data/default/traces/t_xxx.jsonl | jq 'select(.event == "tool_call_end") | {tool: .tool_name, result: .result, reason: .rejection_reason}'

# 查看无效 tool call（JSON 解析失败 / 截断）
cat packages/backend/data/default/traces/t_xxx.jsonl | jq 'select(.event == "invalid_tool_call") | {tool: .tool_name, error: .error_message, len: .raw_input_length, preview: .raw_input_preview}'

# 查看 finish_reason（判断是否因步数上限或输出截断而中断）
cat packages/backend/data/default/traces/t_xxx.jsonl | jq 'select(.event == "finish_reason")'

# 查看每步的 finish_reason 和 token 用量（诊断截断 vs 格式错误）
cat packages/backend/data/default/traces/t_xxx.jsonl | jq 'select(.event == "step_finish") | {step: .step_number, finish: .finish_reason, usage_total: .usage_total, usage_output: .usage_output}'
```

## 2. 识别常见中断原因

| finish_reason / 现象 | 可能原因 | 排查方向 |
|---|---|---|
| 对话在几步后停止 | `maxSteps` 步数上限（当前 30） | 检查 trace 中 Guard 拒绝、ID 格式错误等试错是否消耗了步数 |
| 工具被拒绝（rejected） | Guard 策略拦截 | 看 trace 中 `rejection_reason`，对照 guard.ts 中的策略 |
| 同一工具连续调用被拦截 | Loop Breaker | 看 trace 中 `tool_call` 序列，是否连续调用同一工具超过 `maxConsecutiveSameTool` 次 |
| "已创建 N 个节点，超过限制" | `CREATE_NODE_LIMIT` | 检查 trace 中 create_node 调用次数 |
| HTML 被 Guard 拒绝 | Unicode 数学符号 | 看 `rejection_reason` 中指出的具体符号，需改用 LaTeX |
| "解析出错" / invalid_tool_call | LLM 输出 token 被截断 | `step_finish` 中 `finish_reason: "length"` + 高 `usage_output` = 截断；`"tool-calls"` + 低 usage = JSON 格式错误 |
| "解析出错" 但 finish_reason 不是 length | JSON 格式错误 | LLM 输出了无效 JSON 但未被截断，查看 `raw_input_preview` 定位格式问题 |

## 3. 逐步还原 Agent 执行过程

根据 trace 日志，可以还原每一轮 LLM 的决策：

1. 找到 `request` 事件 → 用户输入了什么
2. 按时间顺序读取 `tool_call` 事件 → LLM 依次调用了哪些工具
3. 每个工具调用的 `result` → 成功/失败/被拒
4. 如果有 `rejected` → LLM 会在下一轮调整参数重试
5. `stream_text_done` → LLM 最终回复
6. `finish_reason` → 为什么停了

**典型"只执行了一步"的 trace 模式**：

```
request → tool_call(create_node, rejected, "Unicode数学符号") 
        → tool_call(create_node, error, "节点ID格式错误")
        → tool_call(search_nodes, success)
        → tool_call(get_node, success)
        → tool_call(create_node, success)
        → finish_reason: stop (步数用完)
```

Guard 拒绝 + 格式错误 + 探索性查询消耗了大量步数，只剩一次成功创建。

## 4. 运行限制的代码位置

| 限制 | 代码位置 | 当前值 |
|---|---|---|
| LLM 最大往返轮数 | `agent-flow.ts` `maxSteps` 参数 | 30 |
| 每轮最大创建节点数 | `guard.ts` `CREATE_NODE_LIMIT` | 30 |
| 同一工具连续调用上限 | `loop-breaker.ts` `maxConsecutiveSameTool` | 30 |
| 相同参数重复调用上限 | `loop-breaker.ts` `maxIdenticalCalls` | 2 |
| System prompt 中的限制描述 | `context.ts` `BASE_SYSTEM_PROMPT` "运行限制"段 | 30/30/2 |

> 这些值目前硬编码，将来应改为可配置。详见 `plan/小问题跟踪.md` 第 3 项。

## 5. 临时调整限制值

如果需要临时调整限制来测试：

1. 修改 `packages/backend/src/agents/agent-flow.ts` 中 `maxSteps` 参数
2. 修改 `packages/backend/src/agents/guard.ts` 中 `CREATE_NODE_LIMIT`
3. 修改 `packages/backend/src/agents/loop-breaker.ts` 中 `LOOP_BREAKER_CONFIG`
4. 修改 `packages/backend/src/agents/context.ts` 中 `BASE_SYSTEM_PROMPT` 的"运行限制"段
5. 修改 `packages/backend/src/services/chat-service.ts` 中 `stepCountIs` 的默认值
6. 重新编译并重启服务

## 6. Guard 策略详解

Guard 是在工具执行前的校验层，定义在 `guard.ts` 中：

- **`checkHtmlMathNotation`**：检查 HTML 中的 Unicode 数学符号（²³√±Δ 等），要求改用 LaTeX
- **`guardCreateNode`**：创建节点数上限 + 嵌套深度限制（>20 层）+ 通用敏感词检查
- **`guardUpdateStatus`**：标记 mastered 前必须有测验记录
- **`guardGeneral`**：所有工具的敏感词检查

Guard 拒绝时，LLM 会收到 `rejection_reason` 文本，可在下一轮调整后重试。每次重试消耗一个 step。

## 8. "解析出错"诊断

当 LLM 生成较长的 HTML 内容（如 `create_node` 的 `html` 字段）时，可能出现 "解析出错"。根因有两种：

**1. 输出 token 截断（已确认的常见原因）**

LLM 输出 token 超过 `maxTokens` 限制，JSON 在 HTML 字段中间被截断，`JSON.parse` 失败报 `Unexpected end of JSON input`。

诊断特征（在 trace 日志中）：
- `invalid_tool_call` 事件，`error_message` 含 "Unexpected end of JSON input"
- `step_finish` 事件，`finish_reason: "length"`（不是 `"tool-calls"` 或 `"stop"`）
- `raw_input_length` 较大（如 > 10KB）
- `raw_input_preview` 在 HTML 标签中间截断

**2. JSON 格式错误**

LLM 输出了完整 JSON 但格式有误（如多余的逗号、未转义的引号）。

诊断特征：
- `invalid_tool_call` 事件，`error_message` 含其他 JSON 解析错误（如 "Unexpected token"）
- `step_finish` 事件，`finish_reason: "tool-calls"`（LLM 认为自己正常完成了工具调用）

**处理方式**：LLM 在收到解析错误后通常会自我修正——缩短 HTML 内容或修正格式，重新调用工具。Agent 会自动重试，无需人工干预。如果频繁截断，可考虑增大 LLM 的 `maxTokens` 或在 system prompt 中要求更简洁的 HTML。

> 此诊断结论基于 `test-cases/40-long-html-parse-error` 真实 LLM 测试的 trace 数据。

## 7. 回放测试验证

修改限制值后，可用真实 LLM 测试验证：

```bash
cd packages/backend
npm run test:real:record    # 录制模式，记录新行为
npm run test:real:only-cached  # 回放已有录制，0 token
```

对比修改前后的 trace 日志，确认 Agent 行为变化符合预期。
