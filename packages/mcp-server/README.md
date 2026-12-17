# Knowledge World MCP Server

这是 Knowledge World 的本地 stdio MCP 适配器。它绑定一个用户，通过 Knowledge World HTTP API 提供受控的地图操作，不直接读取或写入 `data/`。

## 配置

- `KW_USER_ID`：必填，MCP 进程绑定的 Knowledge World 用户。
- `KW_BASE_URL`：可选，默认 `http://127.0.0.1:3001`。
- `KW_SESSION_COOKIE`：可选，需要后端会话鉴权时传入。
- `KW_MCP_TOKEN`：可选，预留给后端 MCP 专用鉴权。

## 启动

先构建 workspace，再让 MCP 客户端以 stdio 启动：

```text
node packages/mcp-server/dist/index.js
```

MCP 工具为 `get_map`、`search_nodes`、`get_node`、`create_node`、`read_page`、`write_page`、`preview_batch` 和 `apply_batch`。页面与批量写入需要配置 `KW_MCP_TOKEN`，并由后端 `MapService` 负责校验、写锁、页面绑定和持久化。

## Codex 配置

Codex 的本地 stdio MCP 配置可以放在用户级 `~/.codex/config.toml`，或可信项目的 `.codex/config.toml`。下面的路径和用户 ID 需要替换成实际值：

```toml
[mcp_servers.knowledge_world]
command = "C:\\Users\\HONOR\\AppData\\Local\\nvm\\v20.19.1\\node.exe"
args = ["D:\\work_dir\\knowledge_map\\packages\\mcp-server\\dist\\index.js"]
cwd = "D:\\work_dir\\knowledge_map"
env = {
  KW_USER_ID = "replace-with-user-id",
  KW_BASE_URL = "http://127.0.0.1:3001",
  KW_MCP_TOKEN = "replace-with-the-same-token-as-backend"
}
default_tools_approval_mode = "writes"
```

`KW_MCP_TOKEN` 必须同时配置在 Knowledge World 后端和 MCP 进程中；不要把真实 token 提交到仓库。也可以删掉 `env`，改用 Codex 启动环境中的变量并在配置中列出 `env_vars = ["KW_USER_ID", "KW_BASE_URL", "KW_MCP_TOKEN"]`。配置完成后重启 Codex，并检查 MCP 工具列表是否出现八个工具。
