---
name: knowledge-world
description: >-
  This skill should be used when the user asks to query the Knowledge World knowledge map,
  search for knowledge nodes, inspect a node, create a knowledge node, generate a knowledge page,
  or add and write a page or a batch of pages under an existing topic. Trigger for requests such as “查询知识地图”,
  “找一下数学节点”, “创建知识节点”, “生成一个知识页面”, “在这个节点下面添加一个知识点并写页面”,
  “批量创建一组学习页面”, or “把这个节点加到 Knowledge World”，even when the user does not mention MCP or this skill.
argument-hint: "[查询或创建知识地图请求]"
---

# Knowledge World 节点操作

通过已经连接的 Knowledge World MCP Server 操作知识地图。MCP Server 当前提供八个工具：
`get_map`、`search_nodes`、`get_node`、`create_node`、`read_page`、`write_page`、`preview_batch`、`apply_batch`。

## 工作流程

1. 先判断请求是只读查询还是创建节点。只读请求不能调用写工具。
2. 查询时优先调用 `search_nodes`；需要了解完整树或确认当前 revision 时调用 `get_map`。
3. 创建前必须确认父节点存在：先用 `search_nodes` 或 `get_node` 找到精确的父节点 ID。不要根据名称猜 ID，也不要把用户输入的显示名称直接当作 ID。
4. 创建节点时使用 `create_node`，其中 `parent_id` 必须是已确认的节点 ID，`node_id` 必须是小写 kebab-case（例如 `math-fraction`），`label` 保留用户要求的显示名称。
5. 创建成功后必须调用 `get_node` 回读，确认 ID、标签和父节点已经落盘，再向用户报告结果。
6. 用户要求创建页面时，先生成完整 HTML，再调用 `write_page` 写入 `{node_id}.html`。首次写入可以不带 `confirm`；覆盖已有页面必须带 `confirm: true`，并尽量带上先前 `read_page` 返回的 `expected_sha256` 与 `revision`。
7. `write_page` 成功后必须调用 `read_page` 回读，确认正文、SHA-256 和 revision，再报告页面 URL。
8. 用户要求批量创建时，先为每项确定父节点、合法 ID、HTML 文件名和页面内容，调用 `preview_batch`，把返回的项目数、写入范围和 revision 告知用户并等待明确确认；确认后使用同一个 `preview_token`、新的稳定 `idempotency_key` 调用 `apply_batch(confirm=true)`。
9. `apply_batch` 成功后回读至少一个代表性节点/页面，并报告每项实际 ID、页面 URL 和 revision。重复提交同一幂等键可以复用结果，不得另建节点。
10. 如果返回 `REVISION_CONFLICT`、`PAGE_HASH_MISMATCH` 或类似并发错误，重新读取页面和地图，合并用户仍要保留的内容后最多重试一次。不要使用旧快照强行覆盖。
11. 如果父节点不存在、目标 ID 已存在、ID 不合法或用户意图不明确，先说明具体问题并询问；不要猜测、改名或创建替代节点。

## 边界

- 不直接读写 Knowledge World 的 `data/` 目录，不调用后端内部 Service，不修改 `map.json`。
- 当前阶段不删除节点、不调用 Knowledge World 内置 LLM。外部批量只通过 `preview_batch` / `apply_batch` 操作；不能直接修改 `data/`，也不能把外部批量误报为 Knowledge World 内置 Batch Skill。
- 一次创建多个节点时，先列出拟创建的父子关系和 ID；只有用户明确要求批量创建时才逐个调用 `create_node`，每个节点创建后都回读确认。
- 报告结果时使用实际返回的 ID 和标签，并说明失败的节点及后端错误，不把工具调用意图当成成功。
