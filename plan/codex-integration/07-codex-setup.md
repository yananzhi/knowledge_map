# Codex 接入配置与手工验收

## 目的

前六个阶段已经把 MCP Server 和项目级 Skill 放进仓库；本文件记录把它们接到本地 Codex 会话所需的最后一步。配置属于运行环境，不把用户 ID、token 或机器绝对路径写入代码。

## 配置

1. 启动 Knowledge World 后端，确认 `BACKEND_PORT` 对应的地址可访问。
2. 在后端 `.env` 设置随机的 `KW_MCP_TOKEN`。
3. 在 Codex 的 MCP 配置中注册 `knowledge_world` stdio Server，`command` 指向 Node 20.19.1，`args` 指向 `packages/mcp-server/dist/index.js`。
4. 给 MCP 进程设置相同的 `KW_USER_ID`、`KW_BASE_URL` 和 `KW_MCP_TOKEN`。
5. 在新 Codex 会话中打开本仓库，使 `.agents/skills/knowledge-world/SKILL.md` 被加载。

示例配置见 `packages/mcp-server/README.md`。Codex 的 stdio 配置使用 `command`、`args`、`cwd`、`env` 和工具审批策略；写工具建议保持 `writes` 或 `prompt` 审批，不要为这个 Server 关闭确认。

## 手工验收

按以下顺序在新 Codex 会话中执行：

1. “查询知识地图，找出数学节点。”应调用 `search_nodes` 或 `get_map`，只读完成。
2. “在数学节点下创建分数节点。”应先确认父节点，再调用 `create_node`，最后调用 `get_node` 回读。
3. “给分数节点生成一个 HTML 页面。”应生成页面内容，调用 `write_page`，再调用 `read_page` 回读并报告 URL、revision 和 SHA-256。
4. “为三角函数创建三个页面。”应先调用 `preview_batch`；只有用户明确确认后才调用 `apply_batch`。

每一步都要检查工具返回的实际 ID、页面 URL 和 revision。若 MCP 未连接，或返回 `MCP_NOT_CONFIGURED` / `MCP_UNAUTHORIZED`，先修正进程环境和 token，不要改写数据目录。

## 验收边界

这份手工验收验证 Codex 会话中的 Skill 触发、工具选择和确认行为；自动化测试已经覆盖 MCP 协议、后端路由、页面并发保护和批量回滚。它不验证页面文案质量，也不把 Knowledge World 内置 LLM 当作外部 MCP 的依赖。
