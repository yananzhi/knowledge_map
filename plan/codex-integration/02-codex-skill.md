# 阶段 2：Codex Skill

## 目标

新增项目级 `.agents/skills/knowledge-world/SKILL.md`，教 Codex 使用阶段 1 的 MCP 工具完成查询和创建节点。

## 设计

Skill 只描述工作流，不实现数据操作。规则包括：

1. 先 `get_map` 或 `search_nodes`，不得猜节点 ID。
2. 创建前确认父节点存在。
3. 使用合法 kebab-case node ID。
4. 创建后用 `get_node` 回读确认。
5. 不直接修改 `data/` 下文件。
6. 遇到 `REVISION_CONFLICT` 先重读再重试。

Skill 的 description 要明确触发“查询知识地图”“创建知识节点”“把节点添加到 Knowledge World”等自然语言请求。

## 端到端验收

在新 Codex 会话中提出“找一下数学节点，并在它下面创建分数节点”。

验到：Skill 能触发，Codex 按顺序调用查询和创建工具，并回读结果。暂不验页面和批次。

## 测试

- YAML/frontmatter 结构检查。
- Skill 文档中的工具名与 MCP 工具清单一致性脚本。

## 实施结果（2026-11-25）

- 已新增项目级 `.agents/skills/knowledge-world/SKILL.md`。
- Skill 明确了查询→确认父节点→创建→回读的顺序，以及并发冲突、ID 不合法和未支持操作的处理边界。
- 已新增 `references/tool-contract.md` 和 `scripts/check-tool-contract.mjs`。
- 已通过结构检查和工具契约检查；四个 Skill 工具名与 MCP Server 注册名一致。
- 新 Codex 会话中的自然语言触发仍需在连接 MCP 后手工验收；本阶段不把页面和批量能力提前纳入。
- 新会话手工触发记录。
