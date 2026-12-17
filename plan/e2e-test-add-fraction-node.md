# 修复“添加分数节点”功能 — 完成报告

## 问题

用户发送“我需要在数学节点下添加一个分数节点”时，AI 助手返回 `未知操作类型: undefined`。

## 真正根因

初始假设是 LLM 省略了 `action` 参数导致 `undefined`，但实际调试发现更根本的问题：

**AI SDK v6 的 `tool()` 函数将 schema 存储为 `parameters` 属性，但内部 `prepareToolsAndToolChoice()` 读取 `tool.inputSchema` 属性。**

当 `inputSchema` 为 `undefined` 时，`asSchema(undefined)` 返回一个空 schema `{ properties: {}, additionalProperties: false }`，该 schema **没有 `type: "object"` 字段**。DeepSeek API 要求 function 的参数 schema 必须有 `"type": "object"`，因此返回：

```
Invalid schema for function 'update_map': schema must be a JSON Schema of 'type: "object"', got 'type: null'.
```

由于工具调用直接失败（400 错误），AI SDK 的 `agent-flow.ts` 进入 fallback 路径：先尝试无工具重试，再走 intent detection，最终 intent 检测返回 `chat` 类型（不创建节点），用户看到的是 LLM 的文本回复加上工具错误。

## 修复方案

1. **[tools.ts](packages/backend/src/agents/tools.ts)** — 核心修复：
   - 不再使用 `tool()` 函数（它把 schema 存为 `parameters`，AI SDK 不读）
   - 改为直接构造工具对象，使用 `inputSchema` 作为属性名
   - `inputSchema` 使用 `jsonSchema()` 包装的标准 JSON Schema，确保包含 `type: "object"`
   - 保留 Zod schema 用于 execute 内部的运行时参数校验
   - 所有 4 个工具（update_map, generate_page, record_progress, search_knowledge）均做此修改

2. **[context.ts](packages/backend/src/agents/context.ts)** — 系统提示词增强：
   - 在 `BASE_SYSTEM_PROMPT` 中添加工具使用规范
   - 明确指导 LLM 如何调用 `update_map` 工具
   - 提供具体的 action 参数示例，减少 LLM 误解的概率

3. **[agent-flow-e2e.test.ts](packages/backend/src/agents/agent-flow-e2e.test.ts)** — 新增端到端测试：
   - 使用真实 LLM（DeepSeek）测试完整流程
   - 发送“我需要在数学节点下添加一个分数节点”
   - 验证 `math-fraction` 节点创建成功
   - 验证不再出现 `未知操作类型: undefined` 错误

## 测试结果

- E2E 测试（真实 DeepSeek LLM）：2/2 通过
- 现有 mock LLM 测试：146/146 通过（全部回归通过）
- 路由测试：44/44 通过

## 经验教训

AI SDK v6 的 `tool()` 函数创建 `{ parameters, execute, description }` 结构，但内部模型调用时读取 `inputSchema`。当使用 Zod schema 作为 `parameters` 时，AI SDK 内部的 `asSchema()` 能正确处理（因为它识别 Zod 的 `~standard` 标记），但当 `parameters` 被正确识别时，`inputSchema` 仍为 `undefined`——**这看起来是 AI SDK v6 的一个 bug 或 API 设计不匹配**。

规避方法：直接使用 `inputSchema` 属性名 + `jsonSchema()` 包装的标准 JSON Schema，绕过 `tool()` 函数的 `parameters` 映射问题。
