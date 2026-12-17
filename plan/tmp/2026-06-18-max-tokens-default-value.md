# 修复：max_tokens 未配置时 Agent 输出被截断

## Context

用户未在 LLM 配置中设置 `max_tokens` 时，`chat-service.ts` 不传 `maxOutputTokens` 给 AI SDK，模型使用服务端默认值（如讯飞 `astron-code-latest` 默认 2048）。2048 对于多步 Agent 流程远远不够，导致第 8 步 `finish_reason: "length"` 被截断，Agent 创建了节点但没来得及创建介绍页面。

**根因**：软件没有为 `max_tokens` 设定合理的默认值，而是依赖模型默认值。不同模型的默认值差异很大（2048 ~ 8192），部分模型默认值太小，无法支撑 Agent 多步工具调用。

**修复目标**：当用户未配置 `max_tokens` 时，软件应设定一个合理的默认值（而非依赖模型默认），并在前端清晰提示。

## 改动清单

### 1. 后端：`chat-service.ts` — 设定 `max_tokens` 默认值

文件：`packages/backend/src/services/chat-service.ts`

当前代码（第 339-341 行）：
```ts
if (llmConfig.max_tokens) {
  streamOptions.maxOutputTokens = llmConfig.max_tokens;
}
```

改为：
```ts
const DEFAULT_MAX_OUTPUT_TOKENS = 8192;
streamOptions.maxOutputTokens = llmConfig.max_tokens || DEFAULT_MAX_OUTPUT_TOKENS;
```

**默认值选择 8192 的理由**：
- 2048 太小，Agent 多步调用时很容易截断
- 4096 是很多模型的默认值，但对于含长工具调用参数的步骤仍可能不够
- 8192 能覆盖绝大多数 Agent 步骤的输出需求（包括 `create_intro_page` 的工具调用参数）
- 项目内其他子功能的 maxOutputTokens 范围是 500 ~ 16000，8192 是合理的中间值
- `maxSteps=30`，每步 8192 上限，总理论消耗 30×8192=245,760，但实际步骤远少于 30，且每步实际输出远小于上限

### 2. 后端：`chat-service.ts` — 更新日志中的显示

第 349 行的日志也要同步更新：
```ts
max_tokens: llmConfig.max_tokens ?? "default",
```
改为：
```ts
max_tokens: llmConfig.max_tokens || DEFAULT_MAX_OUTPUT_TOKENS,
```

第 366 行同理：
```ts
max_output_tokens: llmConfig.max_tokens ?? "default",
```
改为：
```ts
max_output_tokens: llmConfig.max_tokens || DEFAULT_MAX_OUTPUT_TOKENS,
```

### 3. 后端：`agent-flow.ts` — 更新 token 预算诊断

文件：`packages/backend/src/agents/agent-flow.ts`

第 257 行：
```ts
const configuredMaxTokens = llmConfig.max_tokens ?? 0;
```
改为：
```ts
const DEFAULT_MAX_OUTPUT_TOKENS = 8192;
const configuredMaxTokens = llmConfig.max_tokens || DEFAULT_MAX_OUTPUT_TOKENS;
```

第 473 行和第 552 行也类似更新，把 `?? "default"` 和 `?? 0` 改为使用同样的默认值。

### 4. 后端：修复 `resolveEffectiveLlmConfig` 漏 `max_tokens`

文件：`packages/backend/src/routes/chat.ts`（第 308-317 行）
文件：`packages/backend/src/routes/replay-routes.ts`（第 280-289 行）

两处都添加 `max_tokens`：
```ts
async function resolveEffectiveLlmConfig(userId: string) {
  const llmConfig = await configService.getEffectiveLLMConfig(userId);
  return {
    protocol: llmConfig.protocol,
    provider: llmConfig.provider,
    model: llmConfig.model,
    apiKey: llmConfig.api_key,
    baseUrl: llmConfig.base_url,
    max_tokens: llmConfig.max_tokens,  // ← 新增
  };
}
```

虽然当前 `agent-flow.ts` 重新获取了完整配置，这个字段漏掉暂无功能影响，但属于潜在 bug，应一并修复。

### 5. 前端：`SettingsPanel.tsx` — 更新 placeholder 提示

文件：`packages/frontend/src/components/SettingsPanel/SettingsPanel.tsx`

第 721 行：
```tsx
placeholder="留空则使用模型默认值"
```
改为：
```tsx
placeholder="留空则默认 8192"
```

### 6. 提取常量避免魔法数字

在 `chat-service.ts` 顶部导出 `DEFAULT_MAX_OUTPUT_TOKENS = 8192`，在 `agent-flow.ts` 中 import 使用，避免两处硬编码不一致。

## 关键文件

- `packages/backend/src/services/chat-service.ts` — 主改动：默认值逻辑 + 日志
- `packages/backend/src/agents/agent-flow.ts` — token 预算诊断更新
- `packages/backend/src/routes/chat.ts` — 修复 resolveEffectiveLlmConfig
- `packages/backend/src/routes/replay-routes.ts` — 同上
- `packages/frontend/src/components/SettingsPanel/SettingsPanel.tsx` — placeholder 更新

## 验证步骤

1. `npm run build` 全量编译通过
2. `cd packages/backend && npm test` mock 测试通过
3. 启动应用，不配置 `max_tokens`，发送消息让 Agent 创建节点+介绍页面，确认不再出现 `finish_reason: "length"` 截断
4. 配置 `max_tokens` 为自定义值（如 4096），确认使用自定义值而非默认值
5. 检查日志中 `configured_max_tokens` 不再是 0 或 "default"，而是 8192
