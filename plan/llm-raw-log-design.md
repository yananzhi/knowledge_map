# LLM 交互原始日志记录方案

## 背景

当前系统已有 `traces/` 目录记录 agent 执行流程的摘要日志（工具调用结果、guard 拒绝等），但**不包含原始的 LLM 请求/响应内容**。这导致以下问题无法排查：

- LLM 输出被截断（`finishReason: "length"`），无法看到实际发了什么、返回了什么
- 工具调用参数解析失败，无法确认 LLM 实际输出了什么格式
- 对话质量不好时，无法回溯 system prompt + messages 的完整组合
- 调试 prompt 效果时，只能看 trace 摘要，看不到原始输入输出

## 目标

在用户数据目录中，**按会话（session）**记录每次 LLM 交互的完整原始内容，便于事后回溯和调试。

## 文件路径

```
data/{userId}/llm-raw-logs/{sessionId}[-{title}].log
```

**文件名格式**：
- 无标题时：`s_20260610_173030_030.log`
- 有标题时：`s_20260610_173030_030-交互式正方体展开图折叠动画.log`

**标题处理规则**：
1. 标题从 `session.title` 获取，经过 slug 化处理（中文保留，特殊字符替换为 `_`）
2. 标题长度限制 50 字符，超出截断
3. **标题变更时重命名文件**：在 `chat-service.ts` → `updateSessionTitle()` 中同步重命名

**路径设计理由**：

| 选项 | 路径 | 优点 | 缺点 |
|---|---|---|---|
| ❌ 按 trace | `traces/{traceId}-raw.log` | 与现有 trace 对齐 | 一次绘画可能跨多个 trace（retry、title generation、guidance），文件分散 |
| ✅ 按 session | `llm-raw-logs/{sessionId}[-title].log` | 一次绘画的所有交互集中在一个文件，标题便于识别 | 需要传入 sessionId，标题变更需重命名 |
| ❌ 单一大文件 | `llm-raw-logs.log` | 最简单 | 文件无限增长，无法按绘画检索 |

**选择按 session**：用户在 UI 中的「绘画」对应 `ChatSession`，由 `sessionId` 唯一标识。一次绘画中的所有 LLM 调用（主对话、title 生成、guidance 生成、quiz 评估）都追加到同一个文件。

## 记录范围

一次绘画中涉及的所有 LLM 调用：

| 调用类型 | 触发位置 | 记录 |
|---|---|---|
| **主对话** | `chat-service.ts` → `chatStream()` | ✅ |
| **会话标题生成** | `chat-service.ts` → `generateSessionTitle()` | ✅ |
| **引导词生成** | `generate-chat-guidance.ts` → `generateChatGuidance()` | ✅ |
| **Quiz 评估** | `quiz-evaluate.ts` | ✅ |
| **Intro 规划** | `tools.ts` → plan_intro_page | ✅（作为主对话 tool 的一部分） |

## 文件格式（Human-Readable）

使用纯文本格式，便于直接打开阅读。每次 LLM 调用记录为一个「块」，块之间用分隔线隔开。

### 示例

```
═══════════════════════════════════════════════════════════════════════════════
[2026-06-10 17:30:30] MAIN_CHAT | trace: t_1779444555509_wsh3bc
═══════════════════════════════════════════════════════════════════════════════

▶ REQUEST
  Protocol: anthropic
  Model: claude-sonnet-4-20250514
  Base URL: https://api.anthropic.com/v1
  Max Tokens: 4096
  Max Steps: 30
  Tools: create_node, update_node, delete_node, search_nodes, get_node, ...

▶ SYSTEM PROMPT (2345 chars)
───────────────────────────────────────────────────────────────────────────────
你是一个学习内容创作助手，帮助用户创建结构化的学习内容...

▶ MESSAGES (3 messages)
───────────────────────────────────────────────────────────────────────────────
[USER] 按照这个学习计划，每一步生成对应的学习页面

[ASSISTANT] 好的，我来帮你创建这些学习页面。首先让我查看一下现有的节点...

[USER] 继续生成下一个

▶ RESPONSE (finish_reason: tool-calls, duration: 3420ms)
───────────────────────────────────────────────────────────────────────────────
[TEXT]
好的，我来创建「第2步：标准形式」的学习页面...

[TOOL CALLS]
  1. create_node (call_abc123)
     node_id: math-qe-standard-form
     label: 第2步：标准形式
     html: |
       <h1>标准形式</h1>
       <p>一元二次方程的标准形式是 $ax^2 + bx + c = 0$...</p>
       ...

[USAGE]
  Input: 2345 tokens
  Output: 567 tokens (reasoning: 123, text: 444)
  Total: 2912 tokens

═══════════════════════════════════════════════════════════════════════════════
[2026-06-10 17:30:45] TITLE_GENERATION | trace: t_1779444555509_wsh3bc
═══════════════════════════════════════════════════════════════════════════════

▶ REQUEST
  Protocol: anthropic
  Model: claude-sonnet-4-20250514
  Max Tokens: 500

▶ MESSAGES (1 message)
───────────────────────────────────────────────────────────────────────────────
[USER] 根据以下对话内容，生成一个不超过20字的会话标题。只输出标题本身...
       用户：按照这个学习计划...
       助手：好的，我来帮你创建...

▶ RESPONSE (finish_reason: stop, duration: 890ms)
───────────────────────────────────────────────────────────────────────────────
[TEXT]
一元二次方程九步通关学习页

[USAGE]
  Input: 456 tokens
  Output: 12 tokens
  Total: 468 tokens
```

### 格式规范

| 元素 | 格式 |
|---|---|
| **块分隔线** | `═` 重复 79 个字符 |
| **块头** | `[时间] CALL_TYPE \| trace: xxx` |
| **子分隔线** | `─` 重复 79 个字符 |
| **字段标签** | `▶ LABEL` 大写，前缀 `▶` |
| **消息角色** | `[USER]` / `[ASSISTANT]` / `[SYSTEM]` |
| **工具调用** | 编号 + 工具名 + call_id，参数用 YAML 风格缩进 |
| **长文本** | 超过 1000 字符的内容，显示前 500 + `... (截断，共 N 字符)` |

### `call_type` 枚举值

| call_type | 含义 |
|---|---|
| `MAIN_CHAT` | 主对话流（agent-flow 中的 chatStream） |
| `TITLE_GENERATION` | 会话标题生成 |
| `GUIDANCE_GENERATION` | 引导词生成 |
| `QUIZ_EVALUATION` | Quiz 答案评估 |
| `RETRY_WITHOUT_TOOLS` | 主对话失败后无工具重试 |

## 与现有 traces 的关系

```
traces/{traceId}.jsonl        → 执行流程摘要（工具调用结果、guard 决策、错误分类）
llm-raw-logs/{sessionId}[-title].log → 原始 LLM 输入输出（system prompt、messages、response）
```

两者通过 `trace_id` 关联。traces 回答「发生了什么」，raw logs 回答「LLM 收到了什么、返回了什么」。

## 脱敏规则

| 字段 | 处理 |
|---|---|
| `base_url` | **保留完整 URL**（不含 API key，只是 endpoint 地址，用于排查代理问题） |
| `messages` | **保留完整内容**（原始 LLM 输入，这是本功能的核心价值） |
| `system_prompt` | **保留完整内容** |
| `tools` | **只记录名称列表**（完整 schema 每次都一样且巨大，无调试价值） |
| API Key | **绝不记录**（不在任何字段中出现） |

## 文件大小预估与清理

| 场景 | 单次交互大小 | 10 轮对话 | 100 轮对话 |
|---|---|---|---|
| 短对话（无工具） | ~3 KB | ~30 KB | ~300 KB |
| 含 HTML 工具调用 | ~15-60 KB | ~150-600 KB | ~1.5-6 MB |
| 含大段 HTML 编辑 | ~60-250 KB | ~0.6-2.5 MB | ~6-25 MB |

**清理策略**：
- 文件随 session 自然产生，删除 session 时一并删除对应的 raw log
- 不主动清理，磁盘占用与用户数据成正比
- 如果未来需要，可增加按文件大小或时间的自动清理

## 实现要点

### 1. 新增 `LlmRawLogService`

```typescript
// packages/backend/src/services/llm-raw-log-service.ts

type CallType = "MAIN_CHAT" | "TITLE_GENERATION" | "GUIDANCE_GENERATION" | "QUIZ_EVALUATION" | "RETRY_WITHOUT_TOOLS";

interface LlmRawLogRecord {
  traceId: string;
  sessionId: string;
  callType: CallType;
  request: {
    protocol: string;
    model: string;
    baseUrl: string;
    systemPrompt?: string;
    messages: Array<{ role: string; content: string }>;
    tools?: string[];
    maxOutputTokens?: number;
    maxSteps?: number;
  };
  response: {
    finishReason: string;
    text: string;
    toolCalls: Array<{ toolName: string; toolCallId: string; input: unknown }>;
    usage?: { inputTokens?: number; outputTokens?: number; reasoningTokens?: number; totalTokens?: number };
    durationMs: number;
  };
}

export class LlmRawLogService {
  constructor(private dataDir: string) {}

  private logsDir(userId: string): string {
    return path.join(this.dataDir, userId, "llm-raw-logs");
  }

  /**
   * 生成文件名：sessionId[-title].log
   * 标题经过 slug 化处理，限制 50 字符
   */
  private makeFileName(sessionId: string, title?: string | null): string {
    if (!title) return `${sessionId}.log`;
    const slug = this.slugify(title);
    return `${sessionId}-${slug}.log`;
  }

  /**
   * 标题 slug 化：保留中文，特殊字符替换为 _
   */
  private slugify(title: string): string {
    return title
      .replace(/[\/\\:*?"<>|]/g, "_")  // 文件系统非法字符
      .replace(/\s+/g, "_")             // 空格转下划线
      .slice(0, 50);                    // 限制长度
  }

  /**
   * 追加一条 LLM 交互记录
   */
  async appendLog(userId: string, sessionId: string, title: string | null | undefined, record: LlmRawLogRecord): Promise<void>;

  /**
   * 重命名日志文件（标题变更时调用）
   */
  async renameLogFile(userId: string, sessionId: string, oldTitle: string | null | undefined, newTitle: string | null | undefined): Promise<void>;

  /**
   * 删除日志文件（删除 session 时调用）
   */
  async deleteLogFile(userId: string, sessionId: string, title: string | null | undefined): Promise<void>;

  /**
   * 格式化记录为 human-readable 文本
   */
  private formatRecord(record: LlmRawLogRecord): string;
}
```

### 2. 记录点

在以下位置插入记录调用：

| 位置 | 记录时机 | callType |
|---|---|---|
| `agent-flow.ts` → `chatStream()` 调用前后 | stream 完成后一次性写入 | `MAIN_CHAT` |
| `agent-flow.ts` → retry without tools | 重试流完成后写入 | `RETRY_WITHOUT_TOOLS` |
| `chat-service.ts` → `generateSessionTitle()` | 标题生成完成后写入 | `TITLE_GENERATION` |
| `generate-chat-guidance.ts` → `generateChatGuidance()` | 引导词生成完成后写入 | `GUIDANCE_GENERATION` |
| `quiz-evaluate.ts` | 评估完成后写入 | `QUIZ_EVALUATION` |

### 3. 标题变更联动

在 `chat-service.ts` → `updateSessionTitle()` 中：

```typescript
async updateSessionTitle(userId: string, sessionId: string, title: string, source: TitleSource = "llm"): Promise<boolean> {
  // ... 现有逻辑 ...

  // 重命名 raw log 文件
  const rawLogService = new LlmRawLogService(this.dataDir);
  await rawLogService.renameLogFile(userId, sessionId, oldTitle, title);

  return true;
}
```

### 4. 删除 session 时的联动

`chat-service.ts` → `deleteSession()` 中增加一步：删除对应的 `llm-raw-logs/{sessionId}[-title].log`。

### 5. 数据收集方式

主对话流中，AI SDK 的 `streamText()` 返回的 `result` 对象可获取：
- `result.text` → 完整文本响应
- `result.usage` → token 用量
- `result.steps` → 每轮的工具调用详情
- `result.finishReason` → 结束原因

需要在 `agent-flow.ts` 的 stream 循环中收集 tool_calls，完成后一次性写入。

## 不记录什么

- ❌ **API Key**：安全红线
- ❌ **工具的完整 JSON Schema**：每次请求都一样，占空间，无调试价值
- ❌ **工具的执行结果**：已在 traces 中记录
- ❌ **Guard 决策详情**：已在 traces 中记录
- ❌ **Streaming 中间状态**：只记录最终完整结果

## 开放问题（待确认）

1. **是否需要前端查看入口？** 当前方案只写文件，查看需要直接打开 `.log` 文件。如果需要 UI 入口，后续可以加。
2. **是否需要按 trace_id 索引？** 当前通过 trace_id 字段可以 grep，如果需要频繁交叉查询，可以考虑加索引。
3. **messages 中的 HTML 内容可能很大**（一个 intro page 的 HTML 可能有几万字符），是否需要截断？建议保留完整，因为这是调试 HTML 问题的核心数据。
