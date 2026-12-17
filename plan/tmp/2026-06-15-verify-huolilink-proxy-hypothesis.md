# 探索计划：验证 GLM-5.1 finish_reason=other 的两个假设

**日期**: 2026-06-15
**状态**: 待探索

## Context

Agent 编辑大 HTML 文件时，GLM-5.1 推理模型在搜索/阅读代码后进入思考阶段，最终返回 `finish_reason: "other"`，`raw_finish_reason: null`，`usage: {inputTokens: null, outputTokens: null}`。

用户提出两个假设：
1. **假设 A**：huolilink 代理没有正确处理 LLM 错误（如达到 max_tokens 或超过 200K context 限制）
2. **假设 B**：是 huolilink 代理自身的问题，换个代理就能正常

关键 trace 数据：5901 个 reasoning-delta（GLM-5.1 在思考）→ 但 usage=null、raw_finish_reason=null → 代理返回了无法解析的响应。

## Step 1：添加 custom fetch 拦截器

**文件**：`packages/backend/src/services/llm.ts`

在 `createAnthropic()` 和 `createOpenAI()` 中添加自定义 `fetch` 参数，拦截 HTTP 请求/响应，记录：
- 请求 body 大小和估算 token 数（验证是否超过 context 限制）
- 响应 status、headers、body preview（验证代理是否返回错误）
- 持续时间（验证是否超时）

## Step 2：onStepFinish 中记录 response 元数据

**文件**：`packages/backend/src/agents/agent-flow.ts`（约 line 169-248）

添加 `stepResult.response`（id、modelId、headers）和 `stepResult.request`（body size），以及 `stepResult.rawFinishReason`。

## Step 3：finish-step stream part 中记录 response 信息

**文件**：同上，约 line 399-456

## Step 4：用讯飞代理验证假设 B

切换 `active_llm` 到 `xunfei anthropic`，用相同提示词测试。

讯飞配置已在 config.json 中存在，只需切换 active_llm。

## Step 5：分析对比结果

| 假设 | 预期 |
|---|---|
| A-1: 输入超过 context | 请求 body 过大或代理返回 413 |
| A-2: thinking 超 max_tokens | stop_reason 为 max_tokens 或 thinking ≥ 100K |
| B: huolilink bug | 讯飞代理正常完成，不出现 other |
