# Insert 新节点居中保证可见 — 正交场景设计

日期：2026-09-06
需求：知识地图上对某节点 Insert 新子节点时，若父节点子节点过多，新节点落在屏幕窗口之外。要求 Insert 后新节点保证在窗口内（直接居中）。

## 现状探查（KnowledgeMap.tsx）

- `handleInsertChild(parentId)`（line ~508）：`apiAddNode` → `editingNodeIdRef=tempId` → `loadData()`（`setTreeData`，React 异步渲染）→ `updateFnRef.current?.()`（stale treeData，无实质作用）→ `onNodeSelect(tempId)` → `beginEditNode(tempId, …)`（rAF 最多重试 30 帧等 D3 挂载 `<g data-node-id>`）。
- 全程**不触碰 zoom/pan**（B2 守护的 INV-5：刷新不重置视图）。父子节点多时新子节点排在可视区外 → 用户看不到正在编辑的节点。
- 已有复用点：`zoomToNode(nodeId)`（line ~288）把节点居中（scale=1，`tx=w/2-nx`，`ty=h/2-ny`，500ms transition），focus / highlight / 回到视图中心都在用。
- D3 渲染是异步的（`setTreeData` → effect → `update()`），所以居中必须等 `<g data-node-id>` 挂载（与 `beginEditNode.mountEditor` 同样的 rAF 重试模式）。
- 折叠的父节点：`loadData` 从 localStorage 恢复 `collapsedNodeIds` 并 `applyCollapsedNodeIds`，新子节点会被藏进 `_children` 不渲染 → 居中找不到 DOM。Insert 前需把 parentId 移出折叠集合（state + localStorage 同步写，loadData 读 localStorage，时序安全；与 loadData 内自愈写 localStorage 同模式）。
- 触发路径共两条，都经 `handleInsertChildRef`：Insert 键（desktop）/ 右键菜单"插入子节点"（desktop+mobile 共用 `contextMenu`）。修一处，两端生效。

## 决策

- **无条件居中**（而非"屏外才平移"）：Insert 是显式创建+立即行内编辑的手势，注意力本就应在新节点上；与 focus/highlight 的 scale=1 居中语义一致；无分支=可测性最好。代价是已可见场景也会有一次平移动画，可接受。
- 只动 Insert 路径，不碰通用刷新路径（INV-5 不受影响：agent/导入/轮询刷新不调用 `handleInsertChild`）。

## 正交维度

| # | 维度 | 取值 | 说明 |
|---|---|---|---|
| D1 | 触发路径 | Insert 键 / 右键菜单插入子节点 | 同一 `handleInsertChild`，单路径；测 Insert 键，菜单路径代码同源注明 |
| D2 | 父节点折叠状态 | 展开 / 折叠 | 唯一代码分支（折叠需先展开）。子节点多/少不产生分支（always-center 无条件执行），合并为"展开" |
| D3 | 初始视图 | 默认 zoom / 用户已缩放平移 | `zoomToNode` 覆盖写 transform，两种初态都要断言终态居中 |
| D4 | D3 挂载时序 | 首帧已挂载 / 延迟多帧挂载 | rAF 重试覆盖；测试走真实异步渲染即自然覆盖延迟路径 |
| D5 | 设备布局 | desktop / mobile | 同一 `KnowledgeMap` 组件同一回调；desktop 测试覆盖，mobile 共用注明 |
| D6 | 焦点模式 | 全景 / 焦点子树内 | 父节点必已渲染（否则点不到 Insert），新子节点必在同一渲染树内；全景测试覆盖，焦点模式同路径注明 |

高风险类别映射：状态迁移（折叠→展开）/ 时序竞态（D4）/ 空状态（无选中 Insert no-op，既有测试已覆盖）/ 异常路径（`apiAddNode` 失败既有 try/catch，既有行为不变）。

## 用例清单（维度覆盖，非数量）

1. **主场景**：多子节点父 + Insert 键 → 新节点 `<g>` 出现后视图居中到它（g.transform == 以新节点位置算出的 center transform），且行内编辑启动。（D1键 × D2展开 × D3默认 × D4延迟；**先失败**）
2. **折叠父**：折叠 math → Insert → parentId 移出折叠集合，新节点渲染可见且编辑启动。（D2折叠；**先失败**）
3. **非默认视图**：预设 localStorage zoomTransform → 等 initialZoom 生效 → Insert → 终态仍居中新节点。（D3非默认；**先失败**）
4. 既有覆盖不再重复：无选中 no-op、readOnly 抑制（`KnowledgeMap.inline-edit.test.tsx` 已有）。

新文件：`packages/frontend/src/components/KnowledgeMap/KnowledgeMap.insert-center.test.tsx`。
初始 3 用例（均先失败后通过）＋隔离评审追加 8 回归用例，最终 11 用例：

4. 折叠祖先（root→a→b，折叠 a 后在 b 上 Insert）：整条祖先链展开（评审 B1 真 bug）。
5. 折叠持久化损坏（非数组 JSON）：Insert 不崩（loadData catch-all 兜底 + 本代码 Array.isArray 守卫）。
6. apiAddNode 失败：不展开折叠父节点（评审 E1 真 bug，展开移入成功后）。
7. 快速连按两次 Insert：第二次忽略，不重复创建（评审 S1 真 bug，`insertInFlightRef`）。
8. 失败后重试：守卫释放，重试正常（`finally`）。
9. onNodeSelect 监听抛错：editing 守卫释放，label 不永久隐藏（评审 S2 真 bug）。
10. 焦点视图下 Insert：700ms 后再确认居中，不被 focus 回跳抢走（评审 R1 真 bug）。
11. 后端 stale（新节点缺失）：放弃居中时 `console.warn`，不静默（评审 B2/P10）。

测试环境注记：initialZoom 的**默认分支**（无 stored 值时 `translate(w/4,h/2)`）在 jsdom 下静默失败
（`zoom.transform` 同步调用抛 `Cannot read properties of null (reading 'x')`，被 try/catch 吞掉；
stored 分支同形状调用正常；真实浏览器不受影响——否则所有新用户初始视图都会错位，早有报障）。
pre-existing 问题，本任务不修；测试统一用 stored 路径预设初始视图（与 B2 相同模式）。
用例 1/3 用不同的 stored 初态（(100,50,1.5) vs (-200,300,0.5)）区分，避免重复同一逻辑路径。
