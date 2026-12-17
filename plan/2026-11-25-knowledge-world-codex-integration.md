# Knowledge World × Codex 集成总设计

> 状态：待分阶段实施
>
> 目标：让 Codex 通过受控工具读写 Knowledge World 的知识地图、节点和页面，并逐步支持由 Codex 生成内容的批量建页。

## 0. 范围与结论

本方案覆盖本地 Codex 与 Knowledge World 桌面/server 两种部署模式。Knowledge World 自己的内置 LLM 继续负责原有聊天 Agent、页面规划和内部 Batch Skill；Codex 通过本地 MCP Server 成为外部操作者。

MCP 不是内置 LLM 的替代品。MCP 提供受控动作和实时数据，Codex Skill 提供动作编排规则；页面内容可以由 Codex 生成后提交给 Knowledge World。

## 1. 总体架构

```mermaid
flowchart LR
  User[用户在 Codex 中发话] --> Skill[Knowledge World Codex Skill]
  Skill --> MCP[本地 stdio MCP Server]
  MCP --> HTTP[Knowledge World HTTP API]
  HTTP --> Domain[MapService / PageService / TaskBatchService]
  Domain --> Data[(用户数据目录)]
  HTTP -.仅原有 Agent 路径.-> BuiltinLLM[Knowledge World 内置 LLM]
```

MCP Server 通过 HTTP 调用后端，不直接 import 后端 Service，也不直接改 `data/` 文件。这样能保留后端的 revision、写锁、Git 快照、数据迁移和 Electron 子进程边界。

## 2. 分阶段交付

| 阶段 | 产出 | 内置 LLM 是否必需 | 主要验收 |
|---|---|---:|---|
| 1 | 本地 MCP Server：`get_map`、`search_nodes`、`get_node`、`create_node` | 否 | Codex 查询并创建节点 |
| 2 | Codex Skill | 否 | 自然语言稳定路由到四个 MCP 工具 |
| 3 | `read_page` / `write_page` API | 否 | 读后改页、revision 冲突、页面绑定不漂移 |
| 4 | Codex 创建节点并生成页面 | 否 | 创建节点、生成 HTML、写入并返回链接 |
| 5 | `preview_batch` / `apply_batch` | 否 | Codex 生成多个页面并原子提交 |
| 6 | 评估是否暴露内置 Batch Skill | 是 | 明确区分外部生成批次与内部 LLM 批次 |

每个阶段先维护一个设计文档，再修改代码；实现后运行该阶段测试并回填结果。阶段之间不共享未验证的接口。

## 3. 统一安全边界

1. MCP Server 使用绑定用户的本地凭证，不让模型自由传入任意 `userId`。
2. 写操作使用 `expected_revision`；页面覆盖额外使用 `expected_sha256`。
3. 删除、覆盖和批量提交必须具备显式确认或预览令牌。
4. MCP API 不复用 `DEBUG_TOKEN`，不允许绕过 MapService。
5. 后端记录 `actor=codex`、工具名、目标、旧/新 revision 和 commit hash。
6. 桌面端优先 loopback 或 stdio；禁止把默认 `0.0.0.0` 监听直接当作公开 MCP 入口。

## 4. 外部工具契约

### 4.1 读取工具

- `get_map()`：返回地图树、节点摘要和当前 revision。
- `search_nodes(query, status?, parent_id?, has_html?)`：只读搜索。
- `get_node(node_id, include_page_index?)`：返回节点元数据、页面文件列表和 revision。

### 4.2 第一阶段写工具

- `create_node(parent_id, node_id, label, node_type?, tags?, status?)`。
- 失败时返回结构化错误：`INVALID_NODE_ID`、`PARENT_NOT_FOUND`、`ALREADY_EXISTS`、`REVISION_CONFLICT`。

### 4.3 页面工具

- `read_page(node_id, filename?)`：返回正文、sha256、页面 revision。
- `write_page(node_id, filename, content, expected_sha256?, expected_revision?, confirm?)`。

### 4.4 批量工具

- `preview_batch(items, expected_revision?)`：只计算影响，不写盘。
- `apply_batch(preview_token, items, confirm)`：在后端写锁内执行，返回每项结果。

## 5. 数据流示例

用户说：“在数学下面创建分数节点，并生成一个介绍页面。”

```text
Codex
  ├─ get_map()
  ├─ create_node(parent_id="math", node_id="math-fraction", ...)
  ├─ 本地生成 HTML
  └─ write_page(node_id="math-fraction", filename="math-fraction.html", ...)
      └─ Knowledge World 校验文件名、写锁、页面绑定、revision、Git 快照
```

这个流程完全不需要 Knowledge World 内置 LLM；如果用户要求“让软件自己的 Agent 规划并批量生成”，才进入第 6 阶段的另一条路径。

## 6. 文件组织建议

```text
packages/mcp-server/
  src/
    index.ts
    knowledge-world-client.ts
    tools/
  package.json
  README.md

.agents/skills/knowledge-world/
  SKILL.md
  references/
    tool-contract.md

plan/codex-integration/
  01-mcp-server.md
  02-codex-skill.md
  03-page-api.md
  04-codex-page-generation.md
  05-external-batch.md
  06-internal-batch-exposure.md
  07-codex-setup.md
```

## 7. 测试策略

- MCP Server：协议层单测、HTTP Client 单测、工具输入错误测试。
- 后端 API：Fastify route 测试、并发 revision 冲突测试、真实文件终态断言。
- Skill：结构校验和手工触发验证；Skill 本身不承担数据写入。
- 每个阶段至少一个端到端场景，覆盖“读 → 写 → 再读”的闭环。
- 页面和批量阶段增加真实后端测试；不依赖内置 LLM 的阶段不调用真实 LLM。

## 8. 风险与回滚

- 若 MCP 包装层不稳定，可保留 HTTP API，暂时用 Codex shell/脚本调用；不影响应用主流程。
- 若页面写入 API 出现页面绑定漂移，回滚新增路由，不回滚现有 `MapService` 数据格式。
- 第 5 阶段使用新的 `batch` 记录类型或命名空间，不修改现有内部 Batch Skill 的 schema。
- 第 6 阶段只做只读或显式 opt-in 试验，不能默认让外部 Codex 触发内置 LLM 消耗。

## 9. 阶段完成定义

每个阶段必须同时满足：设计文档存在、代码/文件变更完成、对应测试通过、至少一个端到端验收场景可复述，并在本文件的阶段表中回填结果。

## 10. 实施回填（2026-11-25）

| 阶段 | 状态 | 验证 |
|---|---|---|
| 1 | 已完成 | Node 20.19.1 编译；6 个 Client/工具/stdio 闭环测试 |
| 2 | 已完成 | Skill frontmatter、工具契约脚本和工作流边界检查 |
| 3 | 已完成 | 3 个页面路由测试：鉴权、写入读取、revision/hash/绑定安全 |
| 4 | 已完成 | stdio MCP 六工具扩展后的创建节点→写页→回读闭环 |
| 5 | 已完成 | preview 不写盘、三节点 apply、幂等重放、revision 冲突 |
| 6 | 已评估暂不暴露 | 工具清单边界测试；确认内置 Batch 仍需 `llmConfig` 和内部任务编排 |
| 配置 | 已完成 | `packages/mcp-server/README.md` 和 `plan/codex-integration/07-codex-setup.md` 记录 stdio 配置、token 配置和新会话手工验收 |

本轮实现没有修改数据 schema、没有直接读写生产 `data/`、没有调用内置 LLM，也没有提交或推送分支。
