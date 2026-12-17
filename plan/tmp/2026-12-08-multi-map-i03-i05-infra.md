# 多地图 I03.4 / I05.2 / I05.3 基础设施 — 正交设计与用例矩阵

> 2026-12-08 · 对应 `plan/多知识地图/01-基础设施.md` 的 I03.4、I05.2、I05.3。
> 开发流程：`dev-with-tdd-review` 七步。代码基线 `dev@1d71fce0`，Node v20.19.1。

## 0. 范围与非目标

**本任务交付**

1. **I03.4 预览/确认协议**：通用 handler 注册表 + 预览快照落盘 + 确认时持锁重校验 + 差异返回 + 令牌/摘要绑定 + 确认幂等 + 取消。
2. **操作记录查询 API**：列表（按 status/type/map 过滤、分页）与单条详情（含预览摘要，不含令牌）。
3. **I05.2 待补快照**：发布后 Git 成功则记录提交；Git 不可用/失败则记录待补（绑定捕获内容）；Git 恢复后补记，且不夹带捕获后写入；单图回退影响检查注册表并接入 revert 路由。
4. **I05.3 通用结构/引用/编号**：闭合子树读取、选区根去重、合法 ID 分配、引用扫描（父子/关系/软链接/HTML/额外 JSON/计划）、节点引用改写。

**非目标**：F06 ZIP 过滤、F07 跨图复制、F08 跨图移入的业务政策；本任务只提供它们要复用的底座，不注册真实业务 handler。

## 1. 基线（TDD Step 1）

- 命令：`CODEBUDDY_SAFE_DELETE_ENABLED=0 <node20> scripts/test.mjs smoke`
- 结果：`shared / backend:manifest / electron / audit / scripts` 全绿；`frontend:manifest` **1 个既有失败**
  - `LearningPlanPanel.export.test.tsx > 两种下载模式 > F06 点菜单项不展开/收起卡片`
  - 单独复跑仍失败（expected `[]`，received `['p1']`），与 I03/I05 改动无关。
- 结论：记为基线已知失败；Step 6 的门禁为“无新增失败”，该用例保持原状态并在证据日志中标注。
- 环境注意：跑测试必须加 `CODEBUDDY_SAFE_DELETE_ENABLED=0`（已写入 `AGENTS.md`），否则宿主安全删除拦截层会让 teardown 假失败。

## 2. 数据契约

### 2.1 预览记录（`operations/<opId>.preview.json`）

```text
version: 1
preview: {
  operation_id, preview_token, type, source_map_id?, target_map_id?, parent_id?,
  request_digest, summary,
  effects: [{kind, label, count?, details[]}],
  facts: [{key, digest}],
  warnings: string[],
  handler_input: object,        // handler 归一化后的重建输入，不含路径
  objects: [{source_id, target_id, pages}],
  created_at, expires_at
}
```

- `preview_token`：`randomUUID()`，只在创建响应与确认/取消请求中出现；详情 API 不返回。
- `request_digest`：canonical JSON（键排序）+ sha256；绑定 type/源/目标/父节点/归一化输入/effects/facts。
- 默认 TTL 30 分钟；过期返回 `PREVIEW_EXPIRED`。
- 预览文件与操作记录分离：操作记录保持轻量、可列举；预览可较大。

### 2.2 操作记录扩展

`MapOperation` 增加两个可空快照状态（zod default，兼容旧文件）：

```text
source_snapshot: { status: "recorded"|"pending"|"unavailable", commit?, pending_id?, updated_at } | null
target_snapshot: 同上
```

### 2.3 待补快照（`operations/<opId>.snapshot-<mapId>.json`）

```text
version: 1
operation_id, map_id, message, parent_commit,
files: [{path, sha256, captured_blob|null, deleted: boolean}],
skipped: [{path, reason}],
status: "pending" | "recorded" | "superseded",
commit, created_at, updated_at
```

- 捕获内容落在 `operations/<opId>.snapshot-<mapId>/blobs/<n>`，不进入地图 Git 工作树。
- 补记时逐文件比对当前 digest：一致才进入本次补记提交；不一致记入 `skipped`，**绝不把后续写入夹带进历史**。
- 全部文件都被跳过 → `superseded`；部分可记 → `recorded` + `skipped` 明细。

### 2.4 引用事实

```text
ReferenceEdge {
  kind: parent|children|relation|link|html|wrongbook|quiz-evaluation|plan,
  from, to, location,
  scope: internal|crossing-in|crossing-out|broken
}
```

- `internal`：两端都在选区；
- `crossing-in`：选区外指向选区内（A 剩余节点/计划指向迁出节点）；
- `crossing-out`：选区内指向选区外（迁出节点的外部关系/软链接）；
- `broken`：目标节点不存在（不区分方向，额外带 `from_in_subtree`）。

## 3. 正交维度

### D1 I03 预览/确认

| 维度 | 取值 |
|---|---|
| D1.1 handler 注册 | 已注册 / 未注册 |
| D1.2 输入校验 | 合法 / 非法 schema / 缺 type |
| D1.3 地图状态 | 源/目标 active / 目标 archived / 地图不存在 / source 可空 |
| D1.4 令牌与摘要 | 正确 / token 错 / 摘要错 / 过期 / 已完成重复确认 |
| D1.5 重校验 | 事实不变 / 单事实变化 / 父节点消失 / 多差异 |
| D1.6 状态机 | prepared→completed / prepared→cancelled / committing 恢复 / failed / 重复取消 |
| D1.7 并发 | 同操作两次确认 / A→B 与 B→A / 确认与归档 |
| D1.8 查询 | 列表 / status 过滤 / type 过滤 / map 过滤 / 分页 / 详情 / 不存在 |

### D2 I05.2 待补快照

| 维度 | 取值 |
|---|---|
| D2.1 Git 可用性 | 可用 / 不可用 |
| D2.2 提交结果 | 成功 / 失败 |
| D2.3 捕获后文件变化 | 未变 / 改内容 / 删除 / 新增无关文件 |
| D2.4 补记结果 | 全部记录 / 部分记录+skipped / 全部跳过→superseded |
| D2.5 记录状态 | source/target recorded / pending / unavailable |
| D2.6 回退影响 | 无 checker / checker 放行 / checker 阻断 / checker 抛错 / force |
| D2.7 启动恢复 | pending 可补 / Git 仍不可用保持 pending / committing 操作续做并完成 |

### D3 I05.3 结构与引用

| 维度 | 取值 |
|---|---|
| D3.1 选区 | 单根 / 父子同时选 / 多根 / 重复 / 不存在 / 地图根 root |
| D3.2 子树 | 单层 / 深链 / 含软链接 / 含缺失子节点 |
| D3.3 编号 | 无冲突 / 单冲突 / 多冲突 / 占用集合含外部保留 ID |
| D3.4 引用种类 | parent / children / relation / link / HTML / wrongbook / quiz-evaluation / plan |
| D3.5 引用方向 | internal / crossing-in / crossing-out / broken |
| D3.6 改写策略 | 内部映射 / 外部保留 / 外部丢弃 / 软链接外部置空 |
| D3.7 HTML 形状 | 相对 / 绝对 URL / query / hash / 相似前缀 ID / 带数字 ID |
| D3.8 坏输入 | 非法 JSON / 坏 HTML / 缺失页面文件 |

## 4. 用例矩阵（按维度覆盖，非按数量）

### 4.1 `preview-service.test.ts`（服务层，约 18 例）

1. 未注册 handler → `INVALID_REQUEST`。
2. 输入 schema 失败 → `INVALID_REQUEST`，不落操作记录。
3. 目标地图 archived → `MAP_ARCHIVED`，不落预览。
4. 目标地图不存在 → `MAP_NOT_FOUND`。
5. 合法预览：操作记录 prepared、预览文件落盘、token/expires/digest 存在。
6. 预览响应不回传 handler_input 以外的内部路径；详情不含 token。
7. 确认成功：状态 completed、summary/objects 写入、预览文件清理。
8. 相同操作重复确认（同摘要）→ 返回原结果，不新增对象。
9. 确认时 token 错 → `PREVIEW_NOT_FOUND`。
10. 确认时摘要错 → `OPERATION_CONFLICT`。
11. 预览过期 → `PREVIEW_EXPIRED`。
12. 事实不变 → 确认成功；事实变化 → `stale` + 具体差异，操作仍 prepared。
13. 父节点消失 → stale 差异 key=`target.parent`。
14. 取消：状态 cancelled，预览清理；重复取消幂等。
15. 已完成操作取消 → `OPERATION_CONFLICT`。
16. committing 状态确认 → 续做并 completed（模拟 confirm 中途崩溃后重试）。
17. 同一操作两次并发确认 → 只应用一次（断言 handler.buildChanges 调用/文件只写一次）。
18. A→B 与 B→A 两个操作并发确认 → 不死锁，均完成。

### 4.2 `operation-routes.test.ts`（HTTP，约 8 例）

1. `POST /maps/operations/preview` 合法 → 201，返回 preview+operation。
2. 未注册类型 → 400 `INVALID_REQUEST`。
3. `POST /maps/operations/:id/confirm` 成功 → 200 completed。
4. stale → 409 `PREVIEW_STALE` + `differences`。
5. token 错 → 404 `PREVIEW_NOT_FOUND`。
6. `POST .../cancel` → 200 cancelled。
7. `GET /maps/operations` 支持 status/type/map 过滤与 limit/offset。
8. `GET /maps/operations/:id` 详情含 preview 摘要（effects/warnings）、不含 token；不存在 → 404。

### 4.3 `snapshot-service.test.ts`（约 14 例）

1. Git 可用、提交成功 → status recorded，commit 非空，操作 target_snapshot=recorded。
2. Git 不可用 → pending，捕获内容存在，操作 target_snapshot=pending。
3. Git 提交抛错 → pending，不抛给发布调用方。
4. 补记前文件未变 → 补记成功，commit 生成，pending 文件清理。
5. 补记前文件改内容 → 该文件 skipped，不进入提交；其余文件照记。
6. 补记前文件被删除 → 按删除处理（skipped 或删除提交，按语义断言）。
7. 捕获后新增无关文件 → 不进入本次补记。
8. 全部文件 skipped → status superseded，无提交。
9. 同一 map 多条 pending 按 created_at 顺序补记。
10. Git 仍不可用 → flush 保持 pending。
11. source/target 两图分别记录快照状态。
12. 操作记录快照状态与 pending 记录一致。
13. 启动恢复：committing 操作续做后 completed，快照状态保留。
14. 启动恢复：pending 快照在 Git 可用时补记、不可用时保持。

### 4.4 `revert-impact.test.ts`（约 7 例）

1. 无 checker → 空影响，revert 照旧。
2. checker 返回非阻断 → 结果带 warnings，revert 继续。
3. checker 返回阻断 → 409 `REVERT_BLOCKED` + impacts，不执行 revert。
4. `force=true` → 阻断也执行，响应含 impacts。
5. checker 抛错 → 视为阻断（fail-closed），附 checker-error。
6. 多个 checker 聚合，顺序稳定。
7. 注销 checker 后不再生效。

### 4.5 `map-structure/structure.test.ts`（约 10 例）

1. 单根闭合子树：含全部后代。
2. 父子同选 → 只保留父，子进 `dedupedDescendants`。
3. 多根保持输入顺序；重复根去重。
4. 不存在的 ID → `missing`，不阻断其他根。
5. `root` → `invalid`（地图根不能作为跨图源）。
6. 深链不爆栈（迭代 DFS）。
7. 缺失子节点 → `missingChildren` 上报。
8. `allocateSubtreeIds` 无冲突 → 恒等映射。
9. 冲突 → `-n2` 后缀；多冲突递增。
10. 占用集合含外部保留 ID 时仍避开。

### 4.6 `map-structure/references.test.ts`（约 16 例）

1. parent 边：子树根指向外部 → crossing-out。
2. children 边：外部父指向子树 → crossing-in。
3. relation 内部 → internal；外部 → crossing-out；外部节点指向内部 → crossing-in。
4. link_target 内部 → internal；外部 → crossing-out；缺失 → broken。
5. HTML 相对 URL；绝对 URL；query/hash；相似前缀 ID（`function` vs `function2`）；带数字 ID。
6. wrongbook parent_node_id / source_exam_nodes / wrong_records[].exam_node_id。
7. quiz-evaluation parent_node_id。
8. 计划 node_id → crossing-in（from `plan:<id>`）。
9. 坏 JSON → warnings，不抛。
10. 缺失节点引用 → broken，带 from_in_subtree。
11. `rewriteNodeReferences`：内部映射、外部保留、外部丢弃、软链接外部置空。
12. `rewritePlanNodeRefs`：计划内引用改写，外部保留/丢弃按策略。
13. 空 idMap → no-op。
14. 同一目标多来源 → 边不去重（保留位置），但按 scope 分组正确。

## 5. 实施顺序（TDD）

1. **I05.3 纯函数**：先写 `structure.test.ts` / `references.test.ts` → 红 → 实现 `services/map-structure/`。
2. **I03.4 服务**：先写 `preview-service.test.ts`（注册 fake handler）→ 红 → 实现 shared schema + preview-service + paths/errors。
3. **I03.4 路由/查询**：先写 `operation-routes.test.ts` → 红 → 实现路由 + operation-service 查询。
4. **I05.2 快照**：先写 `snapshot-service.test.ts` / `revert-impact.test.ts` → 红 → 实现 snapshot-service + revert-impact + GitStateService 扩展 + 启动接线。
5. 把新测试登记进 `scripts/test-multi-map.mjs` 的 `infra` 组。
6. Step 5 隔离子 Agent 评审 + TDD 确认；Step 6 smoke（`CODEBUDDY_SAFE_DELETE_ENABLED=0`）；Step 7 证据归档。

## 6. 验收标准

- 新增测试全绿；`infra` 组全绿。
- smoke 无新增失败（基线 1 个前端既有失败保持原状态）。
- 预览/确认：确认后预览文件清理、操作 completed、重复确认不产生第二份。
- 快照：捕获后写入的文件绝不出现在补记提交里（用 `git show --name-only` 断言）。
- 回退：注册阻断 checker 后 revert 不执行、文件 HEAD 不变。
- 文档：`AGENTS.md` 已写测试关闭安全删除拦截层的约定；`04-验证与发布.md` 回填本批结果（在文档工作树）。

## 7. 执行回填（2026-12-08）

- `node scripts/test-multi-map.mjs infra` → **166/166 PASS**（新增 7 个测试文件 + 评审 3 个 TDD 文件）。
- `CODEBUDDY_SAFE_DELETE_ENABLED=0 node scripts/test.mjs smoke` → **PASS 317.6s**：
  shared 304 / backend:manifest 1767 / frontend:manifest 877 / electron 58 / scripts 27 全绿。
- `shared / backend / frontend` 构建均通过。
- 隔离评审：6 类高风险 8 个怀疑点；5 个真实 bug 修复、1 个一致性修复、1 个非 bug 翻转、1 个仅格式修正。
- 主 Agent 追加修复：superseded 状态回写、revert 检查移入写锁（TOCTOU）、commitHash 校验、finalizePublish 保留 pages、选区 parent/children 合并去重。
- 证据日志：`plan/tmp/milestone-smoke-i03-i05.log`。

