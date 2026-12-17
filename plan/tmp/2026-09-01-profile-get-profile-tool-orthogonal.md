# G1 画像可读 get_profile 正交设计

> 目标：Agent 可按需 `get_profile(depth, subject?, topic?)` 读取画像 L1/L2/L3，补齐“只能看 L1 摘要”的盲区。
> 范围：`packages/backend/src/agents/tools/profile-tools.ts` 新增 `get_profile` + `agents/tools/index.ts` 注册（常驻）+ `agents/context.ts` 提示语引导。
> 非目标：写画像（G2）、计划工具化（G3）。

## 维度拆解（正交）

| 维度 | 取值 | 说明 |
|---|---|---|
| D1 depth | 1 / 2 / 3 | 投影：1空树 2去evidence 3聚焦子树含 evidence |
| D2 scope.subject | 无 / 有且存在 / 有但不存在 | 决定是否聚焦单学科 |
| D3 scope.topic | 无 / 有且命中 / 有但未命中+回退 | depth=3 时才生效 |
| D4 画像存在性 | 空画像（无 profile.json / subjects=[]）/ 有画像 | 空画像走 emptyProfile + reconcile |
| D5 userId 合法性 | 合法 / 非法（路径穿越/空） | `isValidUserId` 拦截 |
| D6 服务异常 | 正常 / readProfileSafe 抛异常 | 不阻断，返回兜底 |
| D7 上下文注入 | 有 profile_summary L1（已存在） | 与 get_profile 并存，不互斥 |
| D8 工具元属性 | readOnly/silent/mapDirty | 读工具不应触发 mapDirty/plan 刷新 |

## 风险维度（高风险必覆盖）

- 合法↔非法状态转换：非法 userId → 400 风格错误，不抛 500
- 异常路径：depth 非 1/2/3 容错为 1；subject 空串视无
- 空/初始：空画像 + depth=2/3 不抛
- 幂等：同参两次调用结果一致
- 边界：knowledge_tree 深层 topic 聚焦、max evidence 8 条透出
- 类型安全：无 any，inputSchema 校验，Zod 兜底

## 组合策略（避免笛卡尔爆炸）

- 基础覆盖：D1×D4 各取一次（6 组合）已覆盖主要投影分支
- D2×D3 绑定测试：subject 存在 + topic 命中 / 未命中回退各一
- D5/D6 单独边界各一
- D8 单独校验工具元数据

总独立路径约 10-12 条，不以数量为门槛，以维度覆盖为门槛。
