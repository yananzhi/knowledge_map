# 导入缺少 Git 快照 + 数据写操作快照审查

## Context

导入 ZIP 功能（`forkSubtree`）会批量写入多个节点、HTML 文件、修改 map.json，但在导入前没有创建 Git 快照。如果导入出错或用户反悔，无法通过历史管理回退。同时审查了所有对知识地图数据的写操作，发现只有导入缺失快照。

## 审查结果

### 已有快照的写操作（无需修改）

- AI 对话：pre-prompt / post-prompt（`routes/chat.ts:179,217`）
- 批量删除：pre-batch-delete（`routes/map.ts:101` + `ipc-handlers.ts:108`）
- 移动节点：pre-move（`routes/map.ts:126`）
- 克隆节点：pre-clone（`routes/map.ts:152`）
- 删除会话：pre-delete-session（`routes/chat.ts:67` + `ipc-handlers.ts:255`）
- 修改会话标题：session-title（`routes/chat.ts:94`）
- 数据迁移：pre-migrate（`data-migrators.ts:402`）
- 回放：pre-replay / post-replay（`replay-routes.ts:115,169`）

### 不需要快照的写操作

- **添加节点**（`routes/map.ts:62` / `ipc-handlers.ts:89`）：单节点操作，可手动删除，风险低
- **修改节点状态**（`routes/map.ts:75` / `ipc-handlers.ts:94`）：可手动改回，风险低
- **配置写入**（config 相关路由）：config.json 已在 .gitignore，不纳入 git 追踪
- **Agent 工具写操作**：被 pre/post-prompt 快照覆盖
- **quiz-evaluate 中的写操作**：被 AI 对话的 pre/post-prompt 覆盖（通过 agent flow）

### 需要补快照的写操作

| 操作 | HTTP 路由 | IPC Handler | 风险 |
|---|---|---|---|
| **导入 ZIP** | `routes/share.ts:61-82` | `ipc-handlers.ts:599-608` | **高** — 批量写入多节点+HTML+map.json |

## 实现方案

### 1. HTTP 路由层：`routes/share.ts`

在 `POST /api/share/:userId/import` 中，调用 `shareService.forkSubtree()` 之前添加 git 快照。

需要：
- 引入 `GitStateService`
- 在调用 `forkSubtree` 前调用 `ensureRepo` + `autoCommit`，消息：`pre-import: 导入前快照`
- 导入成功后调用 `autoCommit`，消息：`post-import: 导入了 N 个节点`
- 返回结果中加入 `commit_hash`

### 2. IPC 层：`ipc-handlers.ts`

在 `SHARE_IMPORT_SUBTREE` handler 中，同样添加导入前后快照。

### 3. commit-message-formatter.ts

添加 `pre-import` 和 `post-import` 的格式化映射：
- `pre-import: ...` → `导入前快照`
- `post-import: ...` → `导入后快照（N个节点）`

### 4. 测试

为导入快照添加 mock 测试，验证：
- 导入前有 `pre-import` 快照
- 导入成功后有 `post-import` 快照

## 关键文件

- `packages/backend/src/routes/share.ts` — HTTP 导入路由
- `packages/electron/src/ipc-handlers.ts` — IPC 导入 handler
- `packages/backend/src/services/commit-message-formatter.ts` — 快照消息格式化
- `packages/backend/src/services/share-service.ts` — 不需要改（写操作在路由层包裹快照即可）

## 验证步骤

1. `npm run build` 全量编译
2. `cd packages/backend && npm test` 运行 mock 测试
3. 手动验证：导入 ZIP → 检查历史记录中有 `导入前快照` 和 `导入后快照`
