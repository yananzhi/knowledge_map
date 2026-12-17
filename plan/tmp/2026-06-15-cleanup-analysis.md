# 清理分析：大 HTML 编辑 bug 的猜测性代码

**日期**: 2026-06-15
**根因**: huolilink 代理在 GLM-5.1 thinking 阶段截断 SSE 流（不是我们代码的问题）
**目标**: 干掉基于错误假设的 hack，保留通用改进和诊断工具

---

## 一、总览：代码分类

| 分类 | 数量 | 策略 |
|---|---|---|
| 🔴 应删除 | 2 大块 | 基于错误假设的 hack |
| 🟡 应清理 | 3 处 | 调试日志、代码异味 |
| 🟢 应保留 | 6 大块 | 通用改进 / 诊断工具 |

---

## 二、🔴 应删除的代码

### 2.1 No-op retry / nudge 机制（agent-flow.ts L589-844 + L317 + L956-962）

**位置**：
- [agent-flow.ts:317](packages/backend/src/agents/agent-flow.ts#L317) — `retryAfterNoOp` 状态变量
- [agent-flow.ts:589-844](packages/backend/src/agents/agent-flow.ts#L589-L844) — 整个 no-op retry 块
- [agent-flow.ts:956-962](packages/backend/src/agents/agent-flow.ts#L956-L962) — 聊天历史保存分支（nudge 消息保存）

**删除理由**：
- 根因是**代理截断 SSE 流**，不是"Agent 不知道要编辑"
- 当代理截断流时，Agent 根本没机会输出工具调用（`finish_reason: "other"` + 空 `usage`），nudge 无法解决
- 当代理正常时，Agent 自行搜索后调用 `edit_html`，不需要 nudge
- bug 追踪文档明确记录："No-op retry 机制无效"——LLM 收到 nudge 后仍然选择先搜索
- nudge 消息 `"[系统提示：你刚才只查看了代码但没有进行修改。请立即使用 edit_html 工具完成修改，不要只输出文字描述。]"` 是基于错误假设的强制引导

**删除内容**：
1. 删除 `retryAfterNoOp = false`（L317）
2. 删除整个 `// --- No-op retry: if Agent only read but didn't write ---` 块（L589-844）
3. 删除 `if (retryAfterNoOp)` 分支（L956-962），只保留 else 分支的正常保存逻辑
4. 删除 `no_op_retry_check` 诊断日志（L611-627）

**保留的关联代码**：
- `MAP_DIRTY_TOOLS` 集合（L50）— 保留，它有其他用途（检测地图脏状态触发 system prompt 刷新）
- `SILENT_TOOLS` 集合（L49）— 保留，它是前端 SSE 事件的过滤机制，不是 hack

### 2.2 `canRetry` 计算中的 token budget 检查（agent-flow.ts L599-609）

**位置**：[agent-flow.ts:599-609](packages/backend/src/agents/agent-flow.ts#L599-L609)

```typescript
const totalOutputTokensFinish = stepTimings.reduce(...);
const totalReasoningTokensFinish = stepTimings.reduce(...);
const totalTextTokensFinish = stepTimings.reduce(...);
const configuredMaxTokensFinish = llmConfig.max_tokens ?? 0;
const canRetry = fullContent.length > 0
  && updatedNodes.length === 0
  && hadToolCalls
  && !hadDirtyToolCalls
  && roundIndex < 30
  && !retryAfterNoOp;
```

**删除理由**：这些变量仅为 `canRetry` 判断和 `no_op_retry_check` 日志服务，随 no-op retry 一起删除。

---

## 三、🟡 应清理的代码

### 3.1 `[DIAG]` 调试日志（agent-flow.ts 9 处 + chat-service.ts 4 处 + chat.ts 2 处）

**位置**：
- [agent-flow.ts:969,975,981](packages/backend/src/agents/agent-flow.ts#L969) — appendMessage 前后 DIAG 日志
- [agent-flow.ts:993,1004](packages/backend/src/agents/agent-flow.ts#L993) — generateSessionTitle DIAG 日志
- [agent-flow.ts:1042,1057](packages/backend/src/agents/agent-flow.ts#L1042) — generateChatGuidance DIAG 日志
- [agent-flow.ts:1158,1168](packages/backend/src/agents/agent-flow.ts#L1158) — retry 路径 generateSessionTitle DIAG 日志
- [agent-flow.ts:1186,1192,1198](packages/backend/src/agents/agent-flow.ts#L1186) — retry 路径 appendMessage DIAG 日志
- [agent-flow.ts:1212,1227](packages/backend/src/agents/agent-flow.ts#L1212) — retry 路径 generateChatGuidance DIAG 日志
- [chat-service.ts:133,262,413,484,494](packages/backend/src/services/chat-service.ts#L133) — session.json 写入 DIAG 日志
- [chat.ts:88,101](packages/backend/src/routes/chat.ts#L88) — PUT title 路由 DIAG 日志

**清理方式**：全部删除。这些是调试"聊天清除 bug"（a9f6609 commit）时加的临时日志，bug 已解决，日志不再需要。

### 3.2 LlmRawLogService 中 `NO_OP_RETRY` 和 `RETRY_WITHOUT_TOOLS` callType（agent-flow.ts L812 + L1112）

**位置**：
- [agent-flow.ts:812](packages/backend/src/agents/agent-flow.ts#L812) — `callType: "NO_OP_RETRY"`
- [agent-flow.ts:1112](packages/backend/src/agents/agent-flow.ts#L1112) — `callType: "RETRY_WITHOUT_TOOLS"`

**清理方式**：随 no-op retry 块一起删除。`LlmRawLogService` 本身保留（"MAIN_CHAT" callType 仍在用）。

### 3.3 重试不使用工具的回退路径注释（agent-flow.ts L1085）

**位置**：[agent-flow.ts:1085](packages/backend/src/agents/agent-flow.ts#L1085)

```typescript
// If first attempt with tools failed, retry without tools
```

**清理方式**：保留此路径（这是流式调用整体失败后的重试，不是 no-op retry），但应改进注释使其更清晰——当前注释容易和 no-op retry 混淆。

---

## 四、🟢 应保留的代码

### 4.1 Custom fetch 拦截器（llm.ts 全文）

**位置**：[llm.ts](packages/backend/src/services/llm.ts)

**保留理由**：诊断工具，长期有用。能拦截 LLM API 的原始 HTTP 请求/响应，记录 `last_sse_event`、`body_chars`、`status` 等。这次正是靠它确认了 huolilink 代理截断 SSE 流。

### 4.2 大响应转储（llm.ts L101-117 + `LLM_FETCH_DUMP_DIR`）

**位置**：[llm.ts:101-117](packages/backend/src/services/llm.ts#L101-L117)

**保留理由**：诊断工具，通过环境变量按需启用。这次靠它捕获了 580K 字符的 SSE 流做离线分析。

### 4.3 HTML 搜索/读取工具（search_html、read_html_range、explore_html）

**位置**：[tools.ts](packages/backend/src/agents/tools.ts) 中的工具定义 + [html-search.ts](packages/backend/src/agents/html-search.ts) 纯函数 + [explore-html-agent.ts](packages/backend/src/agents/explore-html-agent.ts) 子代理

**保留理由**：通用优化，减少 token 消耗。避免把整个大 HTML 塞进上下文是正确的架构方向，不管用什么 LLM 代理都有用。

### 4.4 get_node 大文件保护（HTML_SIZE_LIMIT + DOM skeleton）

**位置**：[tools.ts](packages/backend/src/agents/tools.ts) 中 get_node 的 `HTML_SIZE_LIMIT` 强制执行

**保留理由**：通用优化。大文件返回截断 HTML 既浪费 token 又不能让 LLM 有效编辑，返回 DOM skeleton + 引导用 search_html 是正确的架构。

### 4.5 Token budget 诊断日志

**位置**：
- [agent-flow.ts:219-246](packages/backend/src/agents/agent-flow.ts#L219-L246) — 每步 cumulative output tokens
- [agent-flow.ts:429-452](packages/backend/src/agents/agent-flow.ts#L429-L452) — finish-step usage 诊断
- [agent-flow.ts:514-532](packages/backend/src/agents/agent-flow.ts#L514-L532) — 流结束时 token budget 汇总

**保留理由**：诊断信息，对推理模型的 token 预算管理长期有用。虽然当前 `cumulative_output_tokens` 始终为 0（协议适配问题），但日志本身不造成性能开销，且修复适配问题后就能发挥作用。

### 4.6 HTTP response/request 元数据日志

**位置**：
- [agent-flow.ts:248-271](packages/backend/src/agents/agent-flow.ts#L248-L271) — stepResult 元数据
- [agent-flow.ts:454-473](packages/backend/src/agents/agent-flow.ts#L454-L473) — finish-step stream part 元数据
- [agent-flow.ts:505-513](packages/backend/src/agents/agent-flow.ts#L505-L513) — finish event 的 rawFinishReason

**保留理由**：诊断工具。这次正是靠 `raw_finish_reason: null` 确认了代理没返回 stop_reason。

### 4.7 系统提示词中的 HTML 工具使用指南（context.ts）

**位置**：[context.ts:130-206](packages/backend/src/agents/context.ts#L130-L206)

**保留理由**：通用指导。包括：
- `edit_html` 使用说明（先读后编辑、小文件/大文件策略）
- `search_html` / `read_html_range` / `explore_html` 参数说明
- 修复页面时的工具选择策略（规则路径/骨架路径/子代理兜底）
- `SINGLE_FILE_INTRO_PROMPT` 中的动画占位符必须填充的强制指令

这些都是合理的工具使用引导，不是基于错误假设的 hack。

### 4.8 CLI 诊断工具（chat-cli.sh + chat-cli-parser.py）

**位置**：[scripts/chat-cli.sh](scripts/chat-cli.sh) + [scripts/chat-cli-parser.py](scripts/chat-cli-parser.py)

**保留理由**：诊断工具，可复用。能快速测试 Agent 在真实 LLM 下的行为，检测只读模式和 `finish_reason: other`。

### 4.9 空响应错误处理（agent-flow.ts L933-949）

**位置**：[agent-flow.ts:933-949](packages/backend/src/agents/agent-flow.ts#L933-L949)

**保留理由**：通用错误处理。当 Agent 既没有文本输出也没有工具结果时，给用户合理的错误提示。这不是 no-op retry 的一部分。

### 4.10 `isTruncation` 处理（agent-flow.ts L427 + L493-497）

**位置**：[agent-flow.ts:427](packages/backend/src/agents/agent-flow.ts#L427) + [agent-flow.ts:493-497](packages/backend/src/agents/agent-flow.ts#L493-L497)

**保留理由**：通用错误处理。当 `finish_reason: "length"` 时给用户可操作的建议（增大 max_tokens），这对推理模型长期有用。

---

## 五、操作清单

| # | 操作 | 文件 | 行号范围 | 影响 |
|---|---|---|---|---|
| 1 | 删除 `retryAfterNoOp` 变量 | agent-flow.ts | L317 | 无功能影响 |
| 2 | 删除 no-op retry 块 | agent-flow.ts | L589-844 | 减少约 255 行 |
| 3 | 删除 `canRetry` 计算及其变量 | agent-flow.ts | L595-627 | 随 #2 一起删 |
| 4 | 删除聊天历史 `retryAfterNoOp` 分支 | agent-flow.ts | L956-962 | 简化保存逻辑 |
| 5 | 删除 `[DIAG]` 日志 | agent-flow.ts | 9 处 | 减少约 15 行 |
| 6 | 删除 `[DIAG]` 日志 | chat-service.ts | 5 处 | 减少约 10 行 |
| 7 | 删除 `[DIAG]` 日志 | chat.ts | 2 处 | 减少约 5 行 |
| 8 | 改进 L1085 注释 | agent-flow.ts | L1085 | 仅改注释 |

**预估净减**：约 280 行代码

---

## 六、不在此次清理范围

| 项 | 原因 |
|---|---|
| 改进方向 1（代理截断降级重试） | 新功能，不是清理 |
| 改进方向 2（强化 nudge 消息） | 已不需要，随 no-op retry 删除 |
| 改进方向 3（限制搜索轮次） | 新功能设计，需要另行讨论 |
| 改进方向 4（修复 `cumulative_output_tokens` 始终为 0） | 独立 bug，不在本次清理范围 |
| 改进方向 5（SILENT_TOOLS 发送进度事件） | 独立功能需求，不在本次清理范围 |
| 改进方向 6（切换默认代理） | 运维决策，不在代码清理范围 |

---

## 七、验证步骤

1. `cd packages/backend && npm test` — mock 测试应全部通过
2. `cd packages/backend && npm run build` — 编译无错误
3. 检查 agent-flow.ts 的 `chatStream` 函数行数 < 1000（当前 ~1258 行，删除后应 < 980 行）
4. 确认 `MAP_DIRTY_TOOLS` 仍被使用（`mapDirtyInStep` 检测，触发 system prompt 刷新）
5. 确认 `SILENT_TOOLS` 仍被使用（SSE 事件过滤）
