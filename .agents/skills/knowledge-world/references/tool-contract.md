# Knowledge World MCP 工具契约（阶段 1）

MCP Server 进程通过 `KW_USER_ID` 固定操作用户。Skill 不把用户 ID 作为自然语言参数传给工具，也不绕过 MCP 直接访问后端。

| 工具 | 输入 | 用途 |
| --- | --- | --- |
| `get_map` | `{}` | 读取完整地图和当前 revision |
| `search_nodes` | `query`，可选 `status`、`parent_id`、`has_html`、`limit` | 按 ID、标签、标签词、状态、父节点和页面存在性筛选 |
| `get_node` | `node_id` | 按精确 ID 读取一个节点 |
| `create_node` | `parent_id`、`node_id`、`label`，可选 `status` | 在已有父节点下创建一个节点 |
| `read_page` | `node_id`、`filename` | 读取已登记 HTML 页面、SHA-256 和 revision |
| `write_page` | `node_id`、`filename`、`content`，可选 `expected_revision`、`expected_sha256`、`confirm` | 通过安全 API 新建或覆盖页面 |
| `preview_batch` | `items`，可选 `expected_revision` | 校验一组新节点和页面，不写盘，返回一次性 preview token |
| `apply_batch` | `preview_token`、`idempotency_key`、完整 `items`、`confirm=true` | 在统一写锁内提交已预览批次 |

`create_node` 的 `node_id` 要符合小写 kebab-case。页面文件名必须是安全的单层 `.html` basename。覆盖页面需要 `confirm=true`，并建议带上 `expected_sha256` 和 `expected_revision`。批量必须先 preview，得到 token 后由用户确认再 apply，并提供稳定幂等键。工具返回 JSON 文本；HTTP 或后端错误会包含 `code`、`message` 和 `retryable`。
