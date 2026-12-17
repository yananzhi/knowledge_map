# LLM Raw Log 实现计划

## Context

用户需要在每次绘画（session）中记录原始 LLM 交互内容（发给大模型的请求 + 大模型返回的响应），便于事后排查问题。当前 `traces/` 只记录摘要，不含原始输入输出。设计文档见 `plan/llm-raw-log-design.md`。

## 改动清单

### 1. 新建 `LlmRawLogService`（核心服务）

**文件**: `packages/backend/src/services/llm-raw-log-service.ts`

```typescript
type CallType = "MAIN_CHAT" | "TITLE_GENERATION" | "GUIDANCE_GENERATION" | "QUIZ_EVALUATION" | "INTRO_PLANNING" | "RETRY_WITHOUT_TOOLS";

interface LlmRawLogRequest {
  protocol: string;
  model: string;
  baseUrl: string;
  systemPrompt?: string;
  messages: Array<{ role: string; content: string }>;
  tools?: string[];
  maxOutputTokens?: number;
  maxSteps?: number;
}

interface LlmRawLogResponse {
  finishReason: string;
  text: string;
  toolCalls: Array<{ toolName: string; toolCallId: string; input: unknown }>;
  usage?: { inputTokens?: number; outputTokens?: number; reasoningTokens?: number; totalTokens?: number };
  durationMs: number;
}

interface LlmRawLogRecord {
  traceId: string;
  sessionId: string;
  callType: CallType;
  request: LlmRawLogRequest;
  response: LlmRawLogResponse;
}
```

方法：
- `appendLog(userId, sessionId, title, record)` → 追加一条记录到 `.log` 文件
- `renameLogFile(userId, sessionId, oldTitle, newTitle)` → 标题变更时重命名
- `deleteLogFile(userId, sessionId, title)` → 删除 session 时删除
- `formatRecord(record)` → 将记录格式化为 human-readable 纯文本

格式化规则：
- 块分隔线：`═` × 79
- 子分隔线：`─` × 79
- 块头：`[YYYY-MM-DD HH:mm:ss] CALL_TYPE | trace: xxx`
- 消息角色：`[USER]` / `[ASSISTANT]`
- 工具调用：编号 + 工具名 + call_id，参数 YAML 风格缩进
- 文件名：`{sessionId}[-{slugified_title}].log`，存放在 `data/{userId}/llm-raw-logs/`

### 2. 在 `agent-flow.ts` 主对话流中收集数据并写入

**文件**: `packages/backend/src/agents/agent-flow.ts`

在 `executeAgentFlow()` 中：

**a) 主对话（MAIN_CHAT）**：
- 在 stream 循环前记录 `startTime = Date.now()`
- 在 stream 循环中，已有的 `fullContent` 和 `part.tool-call` / `part.tool-result` 收集工具调用
- stream 结束后，调用 `rawLogService.appendLog()`，request 侧数据从 `llmConfig` / `systemPrompt` / `messages` 获取，response 侧数据从收集的变量获取
- 需要把 `messages` 数组（传入 chatStream 的）保存下来，目前 chatStream 内部构造 messages 但不返回
- 需要新增 sessionId 传递：`effectiveSessionId` 已在作用域中
- 需要新增 session title 传递：从 `chatService.readSession()` 获取

**b) 重试路径（RETRY_WITHOUT_TOOLS）**：
- 类似主对话，在 retry 完成后写入

**c) 引导词生成（GUIDANCE_GENERATION）**：
- 传递 `rawLogService` 给 `generateChatGuidance()`，在函数内部 LLM 调用完成后写入
- 或者在 agent-flow.ts 中 guidance 生成完成后写入（因为 agent-flow 已经有 llmConfig、context 等信息）

选择方案：**在 agent-flow.ts 中写入**。原因：guidance 的 LLM 调用参数（system prompt、messages）是在 `generate-chat-guidance.ts` 内部构建的，外部无法获取。所以改为：
- 在 `generateChatGuidance()` 中新增参数 `rawLogService?` 和 `sessionId?` 和 `sessionTitle?`
- 在函数内部 LLM 调用完成后，如果 `rawLogService` 存在则写入

### 3. 在 `chat-service.ts` 标题生成中写入

**文件**: `packages/backend/src/services/chat-service.ts`

在 `generateSessionTitle()` 中：
- 新增 `rawLogService?` 参数
- LLM 调用完成后，如果 `rawLogService` 存在则写入 `TITLE_GENERATION` 记录
- 标题生成完成后**不触发** renameLogFile（因为此时 session title 还没更新到 index，raw log 文件还不存在或还是无标题的）

### 4. 在 `generate-chat-guidance.ts` 中写入

**文件**: `packages/backend/src/agents/generate-chat-guidance.ts`

新增参数 `rawLogService?`, `sessionId?`, `sessionTitle?`
在 LLM 调用完成后写入 `GUIDANCE_GENERATION` 记录

### 5. 在 `quiz-evaluate.ts` 中写入

**文件**: `packages/zapzh/workdir/knowledge_map/packages/backend/src/agents/quiz-evaluate.ts`

新增参数 `rawLogService?`, `sessionId?`, `sessionTitle?`
在 LLM 调用完成后写入 `QUIZ_EVALUATION` 记录

### 6. 在 `tools.ts` 中传递参数

**文件**: `packages/backend/src/agents/tools.ts`

- `createAgentTools()` 需要新增 `rawLogService?`, `sessionId?`, `sessionTitle?` 参数
- 传递给 `executeQuizEvaluation()` 和 `plan_intro_page` 的 execute 函数
- `plan_intro_page` 工具内部也有 `generateText` 调用，写入 `INTRO_PLANNING` 记录

### 7. 标题变更时重命名文件

**文件**: `packages/backend/src/services/chat-service.ts`

在 `updateSessionTitle()` 中：
- 获取 old title（从 index 中读取当前 meta.title）
- 调用 `rawLogService.renameLogFile(userId, sessionId, oldTitle, newTitle)`
- 需要在 ChatService 中持有一个 `LlmRawLogService` 实例（或每次 new，与现有 ChatService 风格一致）

### 8. 删除 session 时删除日志

**文件**: `packages/backend/src/services/chat-service.ts`

在 `deleteSession()` 中：
- 获取 session title（从 index 中读取 meta.title）
- 调用 `rawLogService.deleteLogFile(userId, sessionId, title)`

### 9. 获取 messages 数组的问题

`chatStream()` 内部构造 `messages` 数组（history + userMessage + truncation hint），但不返回。需要修改 `chatStream()` 返回值，增加 `messages` 字段，这样 agent-flow 可以拿到完整的请求 messages 用于 raw log。

**当前返回**: `{ result, updatedHistory }`
**改为**: `{ result, updatedHistory, messages }` — 增加 `messages` 字段

### 10. 新建测试文件

**文件**: `packages/backend/src/services/llm-raw-log-service.test.ts`

测试：
- `formatRecord()` 输出格式正确
- `slugify()` 处理中文、特殊字符、长度限制
- `makeFileName()` 无标题/有标题文件名正确
- `appendLog()` 正确写入文件
- `renameLogFile()` 正确重命名
- `deleteLogFile()` 正确删除
- 空标题/undefined 标题的边界情况

## 关键文件列表

| 文件 | 改动类型 |
|---|---|
| `packages/backend/src/services/llm-raw-log-service.ts` | **新建** |
| `packages/backend/src/services/llm-raw-log-service.test.ts` | **新建** |
| `packages/backend/src/agents/agent-flow.ts` | 修改：收集数据、调用 appendLog |
| `packages/backend/src/services/chat-service.ts` | 修改：chatStream 返回 messages、updateSessionTitle 重命名、deleteSession 删除、generateSessionTitle 写入 |
| `packages/backend/src/agents/generate-chat-guidance.ts` | 修改：新增参数、写入 GUIDANCE_GENERATION |
| `packages/backend/src/agents/quiz-evaluate.ts` | 修改：新增参数、写入 QUIZ_EVALUATION |
| `packages/backend/src/agents/tools.ts` | 修改：传递 rawLogService/sessionId/sessionTitle |

## 实现顺序

1. **新建 `llm-raw-log-service.ts`** — 核心服务，包含格式化和文件操作
2. **新建测试** — 验证格式化和文件操作
3. **修改 `chat-service.ts`** — chatStream 返回 messages、updateSessionTitle 联动、deleteSession 联动
4. **修改 `agent-flow.ts`** — 主对话和重试路径写入
5. **修改 `generate-chat-guidance.ts`** — 引导词生成写入
6. **修改 `quiz-evaluate.ts`** — quiz 评估写入
7. **修改 `tools.ts`** — 参数传递 + plan_intro_page 写入
8. **运行全量编译 + 全量测试**

## 验证步骤

1. `npm run build` 全量编译通过
2. `cd packages/backend && npm test` mock 测试通过
3. 手动测试：启动应用，发送一条对话，检查 `data/{userId}/llm-raw-logs/` 下是否生成了 `.log` 文件
4. 检查 `.log` 文件内容是否 human-readable
5. 修改会话标题，检查文件是否重命名
6. 删除会话，检查 `.log` 文件是否被删除
