# 阶段 5：Codex 生成批量页面

## 目标

新增 `preview_batch` / `apply_batch`，让 Codex 自己生成多个节点和页面，由 Knowledge World 负责预览、校验、持久化和结果汇总。

## 两阶段协议

1. `preview_batch`：检查父节点、ID 冲突、页面文件名、revision 和预计写入范围，返回一次性 preview token。
2. `apply_batch`：提交 preview token、完整节点/页面内容和确认标志，在统一写锁内执行。

## 不修改现有内部 Batch Skill

外部批量协议使用独立命名空间和 idempotency key，不读取或覆盖现有 `tasks/*.json` 的内部 LLM 批次状态。

## 端到端验收

Codex 规划“为三角函数创建正弦、余弦、正切三个页面”，预览返回三项；用户确认后一次提交；重复提交同一 idempotency key 不重复创建；中途 revision 改变时整体拒绝并要求重新预览。

## 测试

- preview 不写盘测试。
- apply 原子性和重复提交测试。
- revision 冲突和单项错误报告测试。
- 临时目录终态树断言。

## 实施结果（2026-11-25）

- 已新增 `/api/mcp/v1/users/:userId/batch/preview` 和 `/api/mcp/v1/users/:userId/batch/apply`，并加入 MCP 的 `preview_batch` / `apply_batch` 工具。
- Preview 只读取地图并校验 ID、父子关系、文件名、内容大小和 revision，返回带过期时间的一次性 token，不写盘。
- Apply 要求 `confirm=true`、完整 items、稳定 `idempotency_key` 和 MCP token；在单用户写锁内按父子拓扑创建节点和页面，使用 Git 预快照支持失败回滚。
- 重复提交同一幂等键复用结果；preview 后 revision 改变会整体拒绝。外部批量不读写现有 `tasks/*.json`，不调用内置 Batch Skill。
- 已通过后端 2 个批量测试和真实 stdio MCP 集成测试；覆盖 preview 不写盘、三节点页面提交、重复提交和 revision 冲突。
