# 阶段 4：Codex 创建节点并生成页面

## 目标

把 MCP 增加 `read_page` / `write_page`，扩展 Skill，使 Codex 能自己生成页面 HTML 后提交给 Knowledge World。

## 流程

```text
查询父节点 → 创建节点 → Codex 生成 HTML → write_page → 回读页面 → 返回链接
```

Codex 生成页面时使用项目已有页面约束和 HTML 安全边界；Knowledge World 负责内容准入、文件路径安全和页面绑定。

## 端到端验收

用户说“在数学下创建分数页面，包含公式、例题和练习”。Codex 创建 `math-fraction`，生成 HTML，写入 `math-fraction.html`，再读取页面并返回 URL。

验到：不使用内置 LLM 的完整单页闭环。页面视觉质量和内容正确性只做基础结构检查，不把模型生成质量当作确定性断言。

## 测试

- MCP 工具集成测试。
- 后端页面终态测试。
- 至少一个真实 Codex 手工验收记录。

## 实施结果（2026-11-25）

- MCP 新增 `read_page` / `write_page` 工具，客户端绑定用户和 MCP token 后调用阶段 3 页面 API。
- Skill 已扩展为“确认父节点 → 创建节点 → 生成 HTML → 写入 → 回读”的单页工作流，并要求覆盖时携带确认与并发基线。
- 真实 stdio MCP 集成测试已覆盖六个工具发现，以及创建节点后写入并回读页面内容、SHA-256、URL 和 revision。
- 测试通过；该闭环不调用 Knowledge World 内置 LLM。内容质量仍需在新 Codex 会话中用自然语言手工验收。
