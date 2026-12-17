# Muse Spark 1.2 工具调用对照实验

## 背景
用户怀疑 `muse-spark-1.2-contributor` 在 OpenCode Go 中能完整工具调用，但在自研工具中仅幻觉调用。

## 实验设计
- 自建文件夹 `tmp-demo-tool-test/sample.txt` 内容 `Line1: original content`
- 注册工具 `read_file {path}`, `append_file {path, content}`
- 用 `opengo` 配置 `muse-spark-1.2-contributor` / `https://opencode.ai/zen/go/v1` / 代理 `http://127.0.0.1:18889` 分别走 `openai` (Chat) 与 `openai-responses` (Responses) 协议
- 提示词：`读取 tmp-demo-tool-test/sample.txt 并追加 Hello`

## 结果

### 1. Chat 协议 (`provider.chat()` → `/chat/completions`)
- 3 步完成：`read_file` → `append_file` → 文本总结
- 文件实际被追加 `Hello`
- 日志：`hasProxy:true`, `status 200 is_sse:true`, `finish stop`

### 2. Responses 协议 (`provider.responses()` → `/responses`)
- 第一步 `read_file` 成功，`finish tool-calls`
- 第二步 `append_file` 请求返回 `400 No function call found for function call output with call_id 'call_...'`
- 上游 `Console Go` 报错：`Upstream request failed: [invalid_request_error]`
- 文件未被追加，`finish other/error`
- 同一工具集、同一模型，仅 `store:true/false` 均失败；`minimax-m3` 经 Responses 同样工具链却成功（3 步），说明为 **模型/代理对 Responses 多步工具的兼容性问题**，非 `store` 或工具定义问题
- 无工具时 LLM 仍会文本幻觉“正在调用工具”，需靠 `fullStream` 的 `tool-call` 事件而非文本判断

### 3. 单步 vs 多步
- Responses 单步 `read_file` 可成功；多步（读后追加）必败
- Chat 单步与多步均成功

## 结论
- `muse-spark-1.2-contributor` 经 **Chat Completions** 工具调用完整可用；经 **Responses** 多步工具调用在当前 `opencode` 代理下必现 `call_id` 失配，属提供方实现缺陷，非我方提示词或代理配置问题
- OpenCode Go 可能对该模型使用 Chat 路径或对 Responses 做了定制封装（如 `store:false` + 特定 `instructions`），建议自研侧对该模型 **优先走 `openai` 协议**，`openai-responses` 仅用于无工具或单步场景
- 代理已修复：`llm.ts` 原 `openai/anthropic/openai-responses` 未透传 `proxy_url` 导致 `/responses` 直连 `403 RegionError`，已补 `createHostProxyFetch` 按 `host` 路由 `ProxyAgent`（`af66233`）

## 复现
```js
const model = createModel({protocol:"openai-responses", base_url:"https://opencode.ai/zen/go/v1", proxy_url:"http://127.0.0.1:18889", ...});
streamText({model, prompt:"读取 tmp-demo-tool-test/sample.txt 并追加 Hello", tools: {read_file, append_file}, stopWhen: stepCountIs(5)})
// Responses: 1 tool-call 后 400；Chat: 2 tool-calls 成功
```

## 建议
- 该模型在自研 Agent 中改用 `protocol: "openai"`（`base_url` 同 `https://opencode.ai/zen/go/v1`，SDK 自动走 `/chat/completions`），经验证 `hasProxy:true` 时 `200` 且文件真实落盘
- 如需继续使用 Responses，需联系 `opencode` 修复多步 `function_call_output` 的 `call_id` 关联，或改用单步工具设计

