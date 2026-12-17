# 引导词系统长任务 Prompt

以下是给 agent 执行的单条 prompt，模拟"设计文档已就绪，要求全栈实现"的真实场景。

---

请实现**聊天引导词**（Chat Guidance）功能。设计文档在 `docs/内容设计/引导词系统设计.md`，请先完整阅读该文档的 §2.2 聊天引导词章节（从"定义"到"测试用例设计"的所有内容），然后按照文档实现。**只实现聊天引导词（P0），不实现节点引导词和页面内引导词。**

## 需求概要

在 AI 回复结束后以及空白会话中，在聊天面板底部展示一组可点击的引导词 chip。用户点击 chip 会将对应消息发送到聊天框。引导词由 LLM 生成，失败时使用硬编码 fallback。

## 实现范围

这个功能跨越全部 4 个包，你需要：

### 1. shared 包 — 类型与常量

在 `packages/shared/src/schemas/chat.ts` 中新增：
- `ChatGuidanceWord` 类型：`{ text: string; message: string }` 及对应 Zod schema
- `FALLBACK_GUIDANCE` 常量：4 条硬编码 fallback 引导词
- 在 `packages/shared/src/index.ts` 中导出

### 2. backend 包 — 引导词生成 + 路由 + agent-flow 集成

**新建 `packages/backend/src/agents/generate-chat-guidance.ts`**：
- 核心函数 `generateChatGuidance(llmConfig, context, recentMessages?, modelOverride?, signal?, dataDir?, userId?, traceId?, sessionId?, sessionTitle?)`
- 两种场景：空白会话（基于地图概览 + 选中节点）和对话后（基于最近消息 + 节点上下文）
- 使用 `streamText`（不是 `generateText`）调用 LLM
- 解析 LLM 返回的 JSON 数组，验证每条有 `text` + `message`，text 截断到 12 字
- 2-4 条范围内：不足 2 条补 fallback，超过 4 条截断
- **重要**：LLM 经常在 JSON 外面包 markdown code fence（\`\`\`json ... \`\`\`），必须在 JSON.parse 前剥离。在 `packages/backend/src/agents/llm-text-utils.ts` 中新增 `stripMarkdownCodeFence()` 工具函数
- 长上下文（>50 条消息）跳过 LLM 直接返回 fallback
- 失败/超时/异常一律返回 fallback，不能让引导词的失败影响主对话流
- 用 `logInfo`/`logWarn`/`logError` 记录详细日志（请求开始、LLM 响应、解析结果、fallback 原因）

**修改 `packages/backend/src/agents/agent-flow.ts`**：
- SSE 事件类型联合新增 `"chat_guidance"`
- 在 `fullStream` 循环结束后、`yield done` 之前，调用 `generateChatGuidance` 并 `yield { type: "chat_guidance", words, is_fallback }`
- retry 路径也需要在 yield done 之前 yield chat_guidance
- 用 `agentLog` + `appendTraceLog` 记录 trace 日志

**修改 `packages/backend/src/routes/chat.ts`**：
- 新增 `GET /api/chat/:userId/guidance?selected_node_id=xxx` 端点
- 空白会话场景专用，前端在空白会话停留时请求
- 注意：`getEffectiveLLMConfig(userId)` 不传第二个参数（不要传空 `{}`），否则在用户没有配置 active_llm 时 base_url 会是 undefined
- 用 `req.log` 或 `logInfo`/`logWarn` 记录请求日志

### 3. frontend 包 — transport 层 + ChatPanel 集成

**修改 `packages/frontend/src/services/transport.ts`**：
- `StreamCallbacks` 新增 `onChatGuidance?: (words: ChatGuidanceWord[]) => void`
- `dispatchSSEEvent` 新增 `"chat_guidance"` case

**修改 `packages/frontend/src/services/api.ts`**：
- 新增 `apiGetGuidance(userId, selectedNodeId?, signal?)` 函数

**修改 `packages/frontend/src/services/http-transport.ts`**：
- SSE 事件解析中处理 `chat_guidance` 事件

**修改 `packages/frontend/src/components/ChatPanel/ChatPanel.tsx`**：
- 新增 `guidanceWords` state
- 对话后引导词：在 `apiSendMessage` 的 callbacks 中通过 `onChatGuidance` 接收
- 空白会话引导词：
  - `allMessages.length === 0 && !loadingSession && !streaming && !input.trim()` 时启动 2 秒 timer
  - 2 秒后请求 `apiGetGuidance`，带 AbortController
  - 用户开始输入则取消 timer 和 abort 请求
  - 用户发送消息时清除 `guidanceWords`
- 引导词 chip 渲染在输入框上方，`!streaming` 时才显示
- chip 点击直接调 `handleSendWithMessage(word.message)`，不需要 `setInput + setTimeout` hack
- 桌面端和移动端都渲染（chip 在 ChatPanel 内，两端共用）

### 4. electron 包 — IPC 通道

**修改 `packages/electron/src/ipc-channels.ts`**：
- 新增 `chat:guidance` IPC channel

**修改 `packages/electron/src/ipc-handlers.ts`**：
- 新增 `chat:guidance` handler，调用 backend 的 guidance API

## 测试要求

按照设计文档 §2.2 的测试用例表实现以下测试：

1. **`packages/backend/src/agents/generate-chat-guidance.test.ts`**：mock LLM，测试正常生成、JSON 解析失败走 fallback、LLM 异常走 fallback、长上下文跳过、text 截断、数量边界
2. **`packages/backend/src/agents/agent-flow.test.ts`** 新增 describe 块：测试 `chat_guidance` 在 `done` 之前 yield、retry 路径也 yield、长上下文 yield fallback
3. **`packages/backend/src/routes/chat-guidance.test.ts`**：Fastify inject 测试 guidance API 端点
4. **`packages/frontend/src/services/transport.test.ts`** 新增 describe 块：测试 `dispatchSSEEvent` 的 `chat_guidance` case
5. **`packages/frontend/src/components/ChatPanel/ChatPanel.test.tsx`** 新增 describe 块：测试空白会话 2 秒 timer、用户输入取消、发送清除、chip 点击

## 关键约束

- **引导词失败不能影响主对话流**：fallback 是硬性要求，不能让引导词的异常/超时阻塞 `done` 事件
- **双模式不互伤**：HTTP SSE 和 Electron IPC 两种模式都要正确处理 `chat_guidance` 事件
- **竞态处理**：前端三层守卫（timer 延迟 → abort 取消 → 发送清除），不能出现用户已输入后还弹出引导词
- **日志必须记录**：引导词不持久化，但日志中必须有完整记录（生成内容、是否 fallback、来源场景）
- **推理模型兼容**：maxOutputTokens 至少 4096，Anthropic 协议下禁用 thinking
- 所有测试必须通过后才能提交

## 参考文件

设计文档是唯一的规格说明，但你需要参考以下现有代码的模式：
- `packages/backend/src/agents/agent-flow.ts` — SSE 事件 yield 模式
- `packages/backend/src/routes/chat.ts` — 路由注册和 Fastify inject 测试模式
- `packages/frontend/src/services/transport.ts` — StreamCallbacks + dispatchSSEEvent 模式
- `packages/frontend/src/components/ChatPanel/ChatPanel.tsx` — 现有 ChatPanel 逻辑
- `packages/electron/src/ipc-handlers.ts` — IPC handler 注册模式
