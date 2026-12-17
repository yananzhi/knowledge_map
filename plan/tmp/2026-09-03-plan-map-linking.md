# 学习计划↔知识地图双向链接（父节点归拢 + 面板跳转 + 删除联动）

日期：2026-09-03

## Context（为什么改）

用户需求三条（已确认）：
1. 同一学习计划创建的节点，在知识地图中归到一个父节点下，父节点即该计划要学习的内容（仅新计划生效，存量不迁移）。
2. 学习计划面板每一项（概念/任务/应用/前置四类全选）若有对应地图节点，要显示可点击链接，点击=聚焦到地图节点并打开页面。
3. 删除节点时，学习计划里的链接也要删除（清掉失效 node_id 引用）。

基线现状：
- `packages/shared/src/schemas/learning-plan.ts`：`LearningTask.node_id?`、`PlanApplication.node_id?` 已有，但 `LearningConceptEntry` 无 `node_id`，`PlanPrerequisite` 只有 `ref{plan_id,concept}` 无 `node_id`；前端 `LearningPlanPanel.tsx` 完全不渲染链接。
- 删除链路三条均不清理 plan：Agent `delete_node`→`mapService.moveToTrash`（`map-tools.ts:492`）；用户 `POST batch-delete`→`mapService.batchPermanentDelete`（`routes/map.ts:213`）；回收站 `permanentDelete/restore`。`LearningPlanService` 持有 `MapService`，反向无依赖，可在路由层/工具层调用清理。
- 前端跳转：`useLayoutState.handleSearchSelect` 只做高亮（`setHighlightNodeIds`），`handleNodePageOpen(nodeId, htmlFile, label)` 负责开页签（`/api/pages/:userId/:nodeId/:htmlFile`）。`LearningPlanPanel` 当前无 `onNavigate` props，经 `SharedOverlays.tsx:221` 裸挂载。
- Agent 归拢：`GUIDED_LEARNING_CRITERIA_PROMPT` 无父节点约束，`create_learning_plan` 单概念兜底后各 `create_node` 的 `parent_id` 散落。

## 改动清单

1. **shared schema（可选增量字段，无需 migrator）**：
   - `LearningConceptEntrySchema` += `node_id: z.string().optional()`（概念直链）。
   - `PlanPrerequisiteSchema` += `node_id: z.string().optional()`（前置直链，与 `ref` 正交）。
   - `mergeConceptProgress` / `mergeStatusById` 已是 `{...f, status}` 模式，天然保留 `node_id`；补单测锁定。
2. **backend `LearningPlanService.detachNodesFromPlans(userId, nodeIds)`**：
   - 语义：把所有 plans 中 `concepts[].node_id / concepts[].tasks[].node_id / prerequisites[].node_id / applications[].node_id ∈ deletedSet` 的置为 `undefined`，`updated_at` 刷新，原子写回；返回 `{ clearedCount, affectedPlans }`。
   - 空集/文件缺失/损坏 → 0 不抛错（复用 `readPlansSafe` 语义）。
   - `runExclusive` 串行写，避免与 advance/create  race。
3. **删除链路接入（双模式共用服务层，路由层调用）**：
   - `routes/map.ts` batch-delete 成功后 fire-and-forget 调 `detachNodesFromPlans(userId, 全量删除集)`（需从 `batchPermanentDelete` 返回推导全量集：当前只返回计数，需在路由层读 `readFullMap` 前后差集，或改 `batchPermanentDelete` 返回 `deletedIds`——选后者，小幅扩展返回并保持兼容）。
   - `agents/tools/map-tools.ts` `delete_node` 在 `moveToTrash` + relations 清理后调用 `ctx.learningPlanService.detachNodesFromPlans`（best-effort try/catch，不阻塞工具成功）。
   - trash `permanentDelete` 路径如有路由，一并接入；`restoreFromTrash` 不恢复链接（删即清，恢复不回填，避免僵尸引用）。
4. **Agent 父节点归拢（仅新计划，能力支撑 + 约定，不改提示词字节）**：
   - `GUIDED_LEARNING_CRITERIA_PROMPT` **不改**：`guided-learning-hash.test.ts` 守护 ON 态录制 hash，
     改一字即全量 `recorded-responses.json` 失效需重录，代价不成比例。
   - 归拢能力已具备：`create_node(parent_id)` 可建父节点并挂载；`update_learning_plan`
     的 concepts/prerequisites/applications patch 透传 `node_id`（本改动新增字段），回填直链无阻。
   - 行为引导走运行时 display（`learning-tools.ts` `PLAN_MAP_LINK_HINT`，拼在
     `create_learning_plan` 创建/复用成功 display 末尾）：display 是运行时文本，不参与
     prompt hash，hash 测试保持全绿；`learning-tools.test.ts` E4/E5 锁定该提示存在。
     约定内容：新计划先按 `goal_concept` 确保父节点存在，后续 `create_node` 的
     `parent_id` 挂该父节点下，每建一页回填对应条目 `node_id`。提示词强化待下次重录窗口一并做。
6. **读时语义解析（2026-09-04 追加：不依赖 Agent 回填）**：
   - 实测 Agent 建页后从不调 `update_learning_plan` 回填（`update` 的 inputSchema 把
     条目写成裸 object，LLM 不知道有 `node_id` 字段；改 schema 会动录制 hash）。
   - 改为详情接口读时解析：`LearningPlanService.resolvePlanLinks` + `GET detail` 接线，
     不落盘。判定 = 同一知识（归一化去空白/标点/“的”后相等且全图唯一），子话题
     不得链父概览、无专属页就空着。`learning-plan-resolve.test.ts` 7 用例锁定。
5. **前端面板链接 + 跳转**：
   - `LearningPlanPanel` 新增 `onNavigateToNode?: (nodeId: string) => void`；四类条目有 `node_id` 即渲染“📍地图”按钮（`data-testid=plan-goto-{kind}-{id}`）。
   - `SharedOverlays` 透传；`useLayoutState` 提供 `handlePlanGotoNode(nodeId)` = `setHighlightNodeIds([nodeId])` + 解析主 html（经 `knowledgeMapRef.getNodesForSearch()` 或 `apiGetNode` 取首个 html）+ `handleNodePageOpen`；无 html 则仅高亮。桌面/移动共用同一回调（`SharedOverlays` 即双端入口，无需改两套 Layout 分支）。

## 正交场景（维度覆盖）

- A schema：concept/prereq 新 `node_id` 可缺省解析；旧文件无字段仍合法。
- B detach：单 task 命中清除；concept 直链清除；application/prereq 清除；多 plan 仅影响命中 plan；空集 no-op；级联删除子孙集全清；删除后 `updated_at` 推进。
- C 接入：agent `delete_node` 后 plan 链接清；`batch-delete` 路由后 plan 链接清。
- D 面板：有/无 `node_id` 渲染差异；点击回调 nodeId 正确。
- E 归拢 prompt：文案含父节点 + 回填 `node_id` 约束（文本断言）。

## 关键文件

- `packages/shared/src/schemas/learning-plan.ts`
- `packages/backend/src/services/learning-plan-service.ts`（+ `.test.ts`）
- `packages/backend/src/services/map-service.ts`（`batchPermanentDelete` 返回扩展）
- `packages/backend/src/routes/map.ts`
- `packages/backend/src/agents/tools/map-tools.ts`、`context-prompts.ts`
- `packages/frontend/src/components/LearningPlanPanel/LearningPlanPanel.tsx`（+ test）、`Layout/SharedOverlays.tsx`、`Layout/useLayoutState.ts`、`Layout/types.ts`

## 验证步骤

- `npm run build -w @knowledge-world/shared && npm run build -w @knowledge-world/backend && npm run build -w @knowledge-world/frontend`
- `node scripts/test.mjs smoke`（必须全绿；含新增单测）
- 前端手动：建计划→建页回填 node_id→面板点📍→地图高亮+开页；删节点→重开面板链接消失。
