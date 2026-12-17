# 阶段 3：安全页面读写 API

## 目标

新增 `read_page` / `write_page` 后端 API，允许外部 Codex 读取和提交页面，同时保留页面文件名、主页面绑定、写锁、revision 和 Git 快照约束。

## API 草案

```text
GET /api/mcp/v1/nodes/:userId/:nodeId/pages/:filename
PUT /api/mcp/v1/nodes/:userId/:nodeId/pages/:filename
```

写入 body：

```json
{
  "content": "<html>...</html>",
  "expected_revision": 17,
  "expected_sha256": "...",
  "confirm": true
}
```

## 设计要点

- 文件名必须复用现有 page filename 规则。
- 节点必须存在，软链接节点拒绝独立写入。
- `expected_sha256` 存在时必须与当前页面匹配。
- 写入复用 `MapService.addHtmlFile` 或新增明确的 replace 方法，禁止在路由中直接 `fs.writeFile`。
- 覆盖当前展示页需要显式 `confirm`。
- 成功返回页面 URL、sha256、revision、commit hash。

## 端到端验收

先创建节点和页面，读取页面得到 sha256；Codex 用旧 sha256 修改成功；另一个写入先发生后，旧 sha256 写入返回 409；重新读取后再写成功。

验到：并发保护、页面写入和终态。暂不验 Codex 自动生成内容。

## 测试

- route 单测：合法写入、非法文件名、节点不存在、软链接、hash 冲突、revision 冲突。
- 真实临时数据目录终态测试：页面内容、`html_files`、revision、Git commit。

## 实施结果（2026-11-25）

- 已新增 `/api/mcp/v1/nodes/:userId/:nodeId/pages/:filename` 的 GET/PUT 路由，并注册到共享 Fastify app。
- 读取只允许节点已登记的安全 `.html` 文件；软链接节点没有独立页面。
- 写入复用 `MapService.addHtmlFile` 和其写锁/页面绑定保护，成功后递增 revision，并尽力创建 Git 快照。
- 覆盖已有页面必须 `confirm: true`；可用 `expected_revision` 和 `expected_sha256` 做并发保护。
- MCP 页面 API 使用独立 `KW_MCP_TOKEN`/`X-KW-MCP-Token`，不复用 `DEBUG_TOKEN`。
- 已通过 TypeScript 编译和 3 个路由测试：鉴权、写入→读取→revision/hash 冲突→成功覆盖、非法文件名与软链接拒绝。
