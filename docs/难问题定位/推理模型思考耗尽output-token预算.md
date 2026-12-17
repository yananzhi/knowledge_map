# 推理模型（Reasoning Model）思考阶段耗尽 output token 预算

> **文档状态：⚠️ 核心修复已落地，存在遗留风险**（2026-06 审计）
> 引导词生成(generate-chat-guidance/generate-node-guidance)已修复(maxOutputTokens:4096+禁用思考)。但chat-service.ts generateSessionTitle短对话路径和guard.ts checkRelevanceWithLLM仍用maxOutputTokens:500，推理模型下仍有预算耗尽风险。

## 问题现象

调用 LLM 生成简短文本（如引导词、对话标题）时，`result.text` 为空字符串，`finishReason` 为 `"length"`。下游 `JSON.parse` 失败或得到空值，触发 fallback 逻辑，用户始终看到固定的 fallback 内容而非 LLM 生成的内容。

**关键特征**：
- 正常对话（长文本生成）不受影响——因为 `maxOutputTokens` 预算远大于思考消耗
- 只有短文本生成场景出问题——因为 `maxOutputTokens` 设得太小，被思考阶段独占
- 同一模型在 OpenAI 兼容接口下可能不出问题（因为 OpenAI API 把 reasoning_tokens 和 output_tokens 分开计费），但在 Anthropic 兼容代理（如 huolilink）下会出问题

## 根因

推理模型（GLM-5.1、DeepSeek-R1/flash、Claude Opus/Sonnet with thinking 等）在输出实际文本之前，会先进行"思考"（thinking），思考过程消耗 output token 预算。

当 `maxOutputTokens` 设置过低（如 500），思考阶段可能消耗全部或大部分 token 预算，导致：

```
finishReason: "length"    ← 响应被截断
result.text: ""           ← 实际输出为空（思考阶段吃完了预算）
```

AI SDK 的 `streamText` / `generateText` 无法区分"模型在思考"和"模型在输出"——它们看到的只是 output token 被消耗了。当预算耗尽，流被截断，此时如果模型还没开始输出实际文本，`result.text` 就是空的。

## 项目中两次踩坑记录

### 第一次：对话标题生成（`generateSessionTitle`）

**文件**：`packages/backend/src/services/chat-service.ts`，`generateSessionTitle` 方法

初始实现用 `generateText` + `maxOutputTokens: 500`。用户用 GLM-5.1（通过 huolilink Anthropic 代理），短对话场景下标题始终为 `null`。

修复：改用 `streamText`（huolilink 不支持非流式 Anthropic 接口），短对话 `maxOutputTokens: 500`，长对话 `maxOutputTokens: 4000`。注释中说明了推理模型的 token 预算问题。

**但教训没有被总结成规范**，导致第二次踩坑。

### 第二次：聊天引导词生成（`generateChatGuidance`）

**文件**：`packages/backend/src/agents/generate-chat-guidance.ts`

初始实现用 `generateText` + `maxOutputTokens: 500`。用户总是看到 4 个固定 fallback 引导词，而不是 LLM 生成的上下文相关引导词。

排查过程经历了多个误判：

1. **误判1：Markdown code fence** — LLM 返回的 JSON 被 `` ```json ``` `` 包裹，`JSON.parse` 失败。加了 `stripMarkdownCodeFence()` 修复。**这是真问题，但不是根因。**
2. **误判2：envDefaults fallback** — `getEffectiveLLMConfig` 在用户没配 active_llm 时 fallback 到环境变量中的 deepseek 配置，导致用错了模型。去掉 envDefaults 后问题依旧。**这也是真问题，但不是根因。**
3. **误判3：createModel 用错了 SDK** — 错误地把 huolilink 当作 OpenAI 兼容代理，改用 `createOpenAI`。**这是错误修复，被用户纠正**——huolilink 兼容的是 Anthropic 协议。
4. **根因定位**：`maxOutputTokens: 500` 下 GLM-5.1 思考阶段耗尽预算，`result.text` 为空。

最终修复：
- `maxOutputTokens: 500` → `maxOutputTokens: 4096`
- 对 Anthropic 协议加 `experimental_thinking: { type: "disabled" }`
- 改用 `streamText` 替代 `generateText`

## 排查方法论

### 如何识别这个问题

1. **看日志**：`finishReason: "length"` + `result.text` 为空 + 使用推理模型 = 确诊
2. **看现象**：LLM 调用不报错，但输出始终为空或始终走 fallback
3. **区分**：如果是 `JSON.parse` 错误但有 response text，说明是 code fence 问题；如果 response text 本身为空，大概率是 token 预算问题

### 直接 API 测试验证

用 `curl` 直接调用 LLM API，观察 streaming response：

```bash
curl -X POST "${BASE_URL}/v1/messages" \
  -H "x-api-key: ${API_KEY}" \
  -H "anthropic-version: 2023-06-01" \
  -H "content-type: application/json" \
  -d '{
    "model": "GLM-5.1",
    "max_tokens": 500,
    "stream": true,
    "messages": [{"role": "user", "content": "生成3条引导词"}]
  }'
```

观察 stream events：
- `thinking` 事件大量出现（消耗 token）
- 在 `max_tokens` 耗尽前没有 `text` 事件出现
- 最后收到 `message_stop` 事件，但 `stop_reason: "max_tokens"`

把 `max_tokens` 改为 4096 重新测试：
- `thinking` 事件仍然出现
- thinking 结束后开始出现 `text` 事件
- 实际输出文本正常

### AI SDK 调试

在 AI SDK 调用后检查 `result`：

```typescript
const result = streamText({ model, ... });
const text = await result.text;
// 检查：
// result.usage — 查看 promptTokens / completionTokens
// result.finishReason — "length" 意味着被截断
// text.length — 0 意味着没有实际输出
```

## 修复方案

### 对所有短文本 LLM 调用

1. **`maxOutputTokens` 至少 4096**：推理模型的思考阶段可能消耗数百至数千 token。4096 是安全下限。

2. **禁用思考（如果模型协议支持）**：
   - Anthropic 协议：`experimental_thinking: { type: "disabled" }`
   - 其他协议：查找对应参数

3. **用 `streamText` 不用 `generateText`**：某些代理（如 huolilink）不支持非流式 Anthropic 接口，`streamText` 兼容性更好。

### 代码模板

```typescript
const result = streamText({
  model,
  system: SYSTEM_PROMPT,
  messages: [{ role: "user", content: userPrompt }],
  // 推理模型安全下限
  maxOutputTokens: 4096,
  // 禁用思考（简单任务不需要推理）
  ...(llmConfig.protocol === "anthropic"
    ? { experimental_thinking: { type: "disabled" } as any }
    : {}),
  abortSignal: signal,
  timeout: { chunkMs: 60_000 },
});
const text = await result.text;
```

## 为什么这个问题难以发现

1. **不报错**：LLM 返回 `finishReason: "length"` 不算错误——API 调用成功了，只是响应被截断。代码走 catch 的话只会 catch 网络错误和 API 错误，不会 catch "响应为空"。

2. **fallback 隐蔽了问题**：引导词生成失败时返回 `FALLBACK_GUIDANCE`，用户看到的是"能用但不智能"的引导词，不会崩溃也不会报错。只有用户注意到"每次都一样"才会意识到有问题。

3. **环境差异**：开发者用非推理模型测试一切正常，只有用户用推理模型时才出问题。本地 mock 测试完全无法覆盖。

4. **AI 的记忆盲区**：这个问题在 `generateSessionTitle` 中已经修过一次，但因为教训没有总结成规范，下一次修改 `generateChatGuidance` 时仍然犯了同样的错误。AI 的跨会话记忆依赖 CLAUDE.md 和文档，不写下来就会忘记。

## 预防措施

1. **CLAUDE.md 规范**：已加入「推理模型配置规范」，要求所有 LLM 调用的 `maxOutputTokens` 不低于 4096，简单任务必须禁用思考。新增 LLM 配置时必须确认是否为推理模型。

2. **代码审查检查点**：任何新增 `streamText` / `generateText` 调用时，检查：
   - `maxOutputTokens` 是否 ≥ 4096
   - 是否是简单任务 → 是否需要禁用思考
   - 是否处理了 `result.text` 为空的情况

3. **日志检查**：当看到 `[guidance] FALLBACK` 或 `generateSessionTitle failed` 日志时，检查 `finishReason` 和 `result.text` 长度。

## 相关文件

- `packages/backend/src/agents/generate-chat-guidance.ts` — 引导词生成（第二次踩坑）
- `packages/backend/src/services/chat-service.ts` `generateSessionTitle()` — 标题生成（第一次踩坑）
- `packages/backend/src/services/llm.ts` `createModel()` — 模型创建（按 protocol 选择 SDK）
- `CLAUDE.md` — 推理模型配置规范
