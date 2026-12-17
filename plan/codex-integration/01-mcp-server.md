# 阶段 1：本地 MCP Server

## 目标

新增一个本地 stdio MCP Server，通过 Knowledge World HTTP API 暴露四个工具：`get_map`、`search_nodes`、`get_node`、`create_node`。

## 不做什么

- 不直接读取或写入 `data/`。
- 不调用 Knowledge World 内置 LLM。
- 不暴露删除、页面写入、Batch、配置和 Debug API。

## 运行时流程

```text
Codex → stdio MCP → HTTP Client → Fastify /api → MapService → data/
```

示例：Codex 请求 `create_node` 时，MCP 只负责参数转换和结果格式化；节点关系、ID 校验、schema 和 revision 仍由后端负责。

## 设计

- 新建 `packages/mcp-server` workspace 包。
- 使用 `@modelcontextprotocol/sdk` 的 `McpServer` + `StdioServerTransport`。
- HTTP Client 支持 `baseUrl`、`userId`、可选 `Authorization`/`X-KW-MCP-Token`。
- `search_nodes` 第一版读取完整地图后在适配层按 `id`、`label`、`tags`、`status`、`parent`、`has_html` 过滤，避免新增后端搜索语义。
- 所有 MCP 结果都返回 JSON 文本；错误带 `code`、`message`、`retryable`。

## 端到端验收

1. 启动测试 Fastify app，连接 MCP stdio client。
2. 调用 `get_map`，返回默认地图和 revision。
3. 调用 `search_nodes(query="数学")`，返回数学节点。
4. 调用 `create_node(parent_id="math", node_id="math-fraction", label="分数")`。
5. 再次调用 `get_node("math-fraction")`，确认节点已经持久化。

验到：工具发现、HTTP 转换、节点创建和终态读取。暂不验页面生成、删除确认、Codex UI 自动触发。

## 测试

- `packages/mcp-server/src/knowledge-world-client.test.ts`
- `packages/mcp-server/src/tools.test.ts`
- `packages/mcp-server/src/mcp-server.integration.test.ts`
- 后端复用现有 map route 测试，不修改数据 schema。

## 实施结果（2026-11-25）

- 已新增 `packages/mcp-server` workspace 包、stdio Server、HTTP Client 和四个工具。
- 已新增 MCP Server README，说明用户绑定和启动环境变量。
- 已在 Node `v20.19.1` 下编译通过。
- 已通过 6 个测试：HTTP Client 2 个、工具适配器 3 个、真实 stdio MCP 读→搜→建→读闭环 1 个。
- 真实闭环测试启动临时 Fastify `mapRoutes` 和临时数据目录，验证节点最终持久化；没有调用内置 LLM。
