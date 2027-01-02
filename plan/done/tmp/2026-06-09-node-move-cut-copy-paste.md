# 知识节点移动与剪切/复制/粘贴 实现计划

> 实施复核（当前 dev）：单图 move/clone API、后端 `MapService.moveNode/cloneSubtree` 与地图 UI 剪切板及桌面/移动入口均已落地；之后又扩展了跨图复制/移入、撤销与事务保护。本文件归档的是最初单图实现计划，后续扩展见多地图设计和交叉功能测试文档。核心证据：`packages/backend/src/services/map-service-move-clone.test.ts`、`packages/backend/src/routes/map-revision-cc4.test.ts`、`packages/frontend/src/components/KnowledgeMap/KnowledgeMap.edit-state-machine.test.tsx`、`KnowledgeMap.cross-func-m4-mobile-desktop-paste-parity.test.tsx`。

> 创建日期：2026-06-09
> 对应设计文档：[知识节点移动与剪切复制粘贴设计.md](../../../docs/UI功能设计/知识节点移动与剪切复制粘贴设计.md)

## 1. 实现步骤总览

| # | 阶段 | 内容 | 涉及文件 |
|---|---|---|---|
| 1 | 后端：moveNode 服务 | 在 map-service.ts 新增 moveNode 方法 | `packages/backend/src/services/map-service.ts` |
| 2 | 后端：cloneSubtree 服务 | 在 map-service.ts 新增 cloneSubtree 方法 | `packages/backend/src/services/map-service.ts` |
| 3 | 后端：API 路由 | 新增 move 和 clone 两个 POST 路由 | `packages/backend/src/routes/map.ts` |
| 4 | 后端：单元测试 | moveNode 和 cloneSubtree 的测试 | `packages/backend/src/services/map-service.test.ts` |
| 5 | 前端：API 函数 | 新增 apiMoveNode 和 apiCloneNode | `packages/frontend/src/services/api.ts` |
| 6 | 前端：剪切板状态 | KnowledgeMap 中管理 clipboard state + 视觉反馈 | `packages/frontend/src/components/KnowledgeMap/KnowledgeMap.tsx` |
| 7 | 前端：右键菜单扩展 | 桌面端+移动端菜单添加 Cut/Copy/Paste | `packages/frontend/src/components/KnowledgeMap/KnowledgeMap.tsx` |
| 8 | 前端：Paste 操作逻辑 | 校验 + 调 API + 刷新地图 + 高亮 | `packages/frontend/src/components/KnowledgeMap/KnowledgeMap.tsx` |
| 9 | 全量编译 + 全量测试 | `npm run build && cd packages/backend && npm run test:all` | — |

---

## 2. 详细步骤

### Step 1：后端 — map-service.ts 新增 moveNode

**目标**：将 `move_node` tool 中的 move 逻辑提取为 map-service 的方法，供 tool 和 API 路由共用。

**改动**：

在 `MapService` 类中新增方法：

```typescript
/** Move a node to a new parent. Reuses cycle detection from path-guard. */
async moveNode(userId: string, nodeId: string, newParentId: string): Promise<{ oldParentId?: string }> {
  return this.withWriteLock(userId, async () => {
    const node = await this.readNode(userId, nodeId);
    const fullMap = await this.readFullMap(userId);

    // Validate new parent exists
    if (newParentId !== "root" && !fullMap.nodes[newParentId]) {
      throw new Error(`new parent node "${newParentId}" not found`);
    }

    // Cycle detection
    if (wouldCreateCycle(nodeId, newParentId, fullMap.nodes)) {
      throw new Error("move would create a cycle");
    }

    const oldParentId = node.parent;

    // Update node's parent
    node.parent = newParentId === "root" ? undefined : newParentId;
    await this.writeNode(userId, node);

    // Add to new parent's children
    if (newParentId === "root") {
      const map = await this.readMap(userId);
      if (!map.children.some(c => c.id === nodeId)) {
        map.children.push({ id: node.id, label: node.label, ref: `nodes/${node.id}/node.json` });
        await this.writeMap(userId, map);
      }
    } else {
      const newParent = await this.readNode(userId, newParentId);
      if (!newParent.children.includes(nodeId)) {
        newParent.children.push(nodeId);
        await this.writeNode(userId, newParent);
      }
    }

    // Remove from old parent's children
    if (oldParentId) {
      try {
        const oldParent = await this.readNode(userId, oldParentId);
        oldParent.children = oldParent.children.filter(c => c !== nodeId);
        await this.writeNode(userId, oldParent);
      } catch {
        logWarn("map-service: moveNode old parent missing", { userId, nodeId, oldParentId });
      }
    } else {
      // Was root-level: remove from map.json
      try {
        const map = await this.readMap(userId);
        map.children = map.children.filter(c => c.id !== nodeId);
        await this.writeMap(userId, map);
      } catch {
        logWarn("map-service: moveNode failed to update map.json for old parent", { userId, nodeId });
      }
    }

    return { oldParentId };
  });
}
```

**注意**：需要在 map-service.ts 顶部 import `wouldCreateCycle` from path-guard.js。

**重构**：`move_node` tool 的 execute 可改为调用 `mapService.moveNode()`，避免逻辑重复。但这步重构是可选的——tool 当前逻辑已可工作，可留后续清理。

### Step 2：后端 — map-service.ts 新增 cloneSubtree

**目标**：深拷贝一棵子树到新父节点下。

**改动**：

在 `MapService` 类中新增方法：

```typescript
/** Deep-clone a subtree under a new parent. Returns id map for old→new IDs. */
async cloneSubtree(
  userId: string,
  sourceNodeId: string,
  targetParentId: string,
): Promise<{ idMap: Record<string, string>; clonedCount: number; htmlCount: number }> {
  return this.withWriteLock(userId, async () => {
    const fullMap = await this.readFullMap(userId);
    const allNodes = fullMap.nodes;

    if (!allNodes[sourceNodeId]) {
      throw new Error(`source node "${sourceNodeId}" not found`);
    }

    // Validate target parent exists
    if (targetParentId !== "root" && !allNodes[targetParentId]) {
      throw new Error(`target parent node "${targetParentId}" not found`);
    }

    // Cycle detection: target cannot be inside source subtree
    const subtreeIds = collectSubtreeIds(allNodes, sourceNodeId);
    if (targetParentId !== "root" && subtreeIds.includes(targetParentId)) {
      throw new Error("target parent is inside the source subtree (would create cycle)");
    }

    // Generate new IDs (resolve conflicts with existing)
    const existingIds = new Set(Object.keys(allNodes));
    const idMap = resolveCloneIds(subtreeIds, existingIds);

    // Topological sort: clone parents before children
    const sortedIds = topologicalSortForClone(allNodes, sourceNodeId);

    let clonedCount = 0;
    let htmlCount = 0;

    for (const originalId of sortedIds) {
      const newId = idMap[originalId];
      const sourceNode = allNodes[originalId];

      // Build cloned node
      const clonedNode: KnowledgeNode = {
        ...KnowledgeNodeSchema.parse(sourceNode),
        id: newId,
        parent: (originalId === sourceNodeId)
          ? (targetParentId === "root" ? undefined : targetParentId)
          : (idMap[sourceNode.parent!] ?? sourceNode.parent),
        children: sourceNode.children.map(c => idMap[c] ?? c),
        status: "unvisited",            // reset status
        relations: sourceNode.relations
          .map(r => idMap[r] ?? r)       // remap internal refs, keep external refs
          .filter(r => r !== undefined),
        _version: CURRENT_DATA_VERSION,
      };

      // Clear mastery fields (start fresh)
      // Note: KnowledgeNode = KnowledgeNodeSchema & Mastery, mastery fields are optional

      await this.writeNode(userId, clonedNode);

      // Copy HTML files
      const sourceDir = this.nodeDir(userId, originalId);
      const targetDir = this.nodeDir(userId, newId);
      for (const htmlFile of sourceNode.html_files) {
        try {
          const content = await fse.readFile(path.join(sourceDir, htmlFile), "utf-8");
          const remapped = remapHtmlUrls(content, idMap);
          await fse.ensureDir(targetDir);
          await fse.writeFile(path.join(targetDir, htmlFile), remapped, "utf-8");
          htmlCount++;
        } catch {
          logWarn("map-service: cloneSubtree skipping unreadable html", { userId, originalId, htmlFile });
        }
      }

      // NOTE: viz/ directory not copied — multi-file viz pattern is being deprecated.
      // All new HTML pages are single-file; existing viz/ files remain in place
      // but are not replicated on clone.

      // Write fresh mastery.json (empty)
      await fse.writeJson(path.join(targetDir, "mastery.json"), { _version: CURRENT_DATA_VERSION }, { spaces: 2 });

      clonedCount++;
    }

    // Attach to target parent
    if (targetParentId === "root") {
      const map = await this.readMap(userId);
      const newRootId = idMap[sourceNodeId];
      const rootClonedNode = await this.readNode(userId, newRootId);
      if (!map.children.some(c => c.id === newRootId)) {
        map.children.push({ id: newRootId, label: rootClonedNode.label, ref: `nodes/${newRootId}/node.json` });
        await this.writeMap(userId, map);
      }
    } else {
      const targetParent = await this.readNode(userId, targetParentId);
      const newRootId = idMap[sourceNodeId];
      if (!targetParent.children.includes(newRootId)) {
        targetParent.children.push(newRootId);
        await this.writeNode(userId, targetParent);
      }
    }

    return { idMap, clonedCount, htmlCount };
  });
}
```

**辅助函数**（可在 map-service.ts 内部或提取为独立工具函数）：

```typescript
/** Generate new IDs for cloned subtree, resolving conflicts. */
function resolveCloneIds(
  subtreeIds: string[],
  existingIds: Set<string>,
): Record<string, string> {
  const idMap: Record<string, string> = {};
  const usedIds = new Set(existingIds);

  for (const originalId of subtreeIds) {
    let candidate = originalId;
    if (usedIds.has(candidate)) {
      let suffix = 2;
      while (usedIds.has(`${candidate}-${suffix}`)) suffix++;
      candidate = `${candidate}-${suffix}`;
    }
    usedIds.add(candidate);
    idMap[originalId] = candidate;
  }

  return idMap;
}

/** Topological sort for cloning: parents before children. */
function topologicalSortForClone(
  nodes: Record<string, KnowledgeNode>,
  rootId: string,
): string[] {
  const result: string[] = [];
  const walk = (id: string) => {
    result.push(id);
    const node = nodes[id];
    if (!node) return;
    for (const childId of node.children) {
      if (nodes[childId]) walk(childId);
    }
  };
  walk(rootId);
  return result;
}
```

**注意**：
- `collectSubtreeIds` 已在 `share-service.ts` 中存在，但它是文件内函数不导出。考虑直接在 map-service.ts 内写一个简化版，或将 share-service 的版本导出。
- `remapHtmlUrls` 同理——在 share-service.ts 内，不导出。考虑提取到 shared 包或直接复制。

### Step 3：后端 — routes/map.ts 新增路由

**新增路由**：

```typescript
// POST /api/map/:userId/nodes/:nodeId/move
app.post("/api/map/:userId/nodes/:nodeId/move", async (req, reply) => {
  const { userId, nodeId } = req.params as { userId: string; nodeId: string };
  const body = req.body as { new_parent_id?: string };

  if (!body.new_parent_id) {
    req.log.warn({ userId, nodeId, body }, "map: POST move validation failed: new_parent_id missing");
    return reply.code(400).send({ error: "new_parent_id is required" });
  }

  try {
    const result = await mapService.moveNode(userId, nodeId, body.new_parent_id);
    return { ok: true, moved_node_id: nodeId, ...result, new_parent_id: body.new_parent_id };
  } catch (err) {
    req.log.error({ userId, nodeId, new_parent_id: body.new_parent_id, err }, "map: POST move failed");
    const msg = err instanceof Error ? err.message : "Move failed";
    if (msg.includes("cycle")) return reply.code(409).send({ error: msg });
    if (msg.includes("not found")) return reply.code(404).send({ error: msg });
    return reply.code(500).send({ error: msg });
  }
});

// POST /api/map/:userId/nodes/:nodeId/clone
app.post("/api/map/:userId/nodes/:nodeId/clone", async (req, reply) => {
  const { userId, nodeId } = req.params as { userId: string; nodeId: string };
  const body = req.body as { target_parent_id?: string };

  if (!body.target_parent_id) {
    req.log.warn({ userId, nodeId, body }, "map: POST clone validation failed: target_parent_id missing");
    return reply.code(400).send({ error: "target_parent_id is required" });
  }

  try {
    const result = await mapService.cloneSubtree(userId, nodeId, body.target_parent_id);
    return { ok: true, ...result };
  } catch (err) {
    req.log.error({ userId, nodeId, target_parent_id: body.target_parent_id, err }, "map: POST clone failed");
    const msg = err instanceof Error ? err.message : "Clone failed";
    if (msg.includes("cycle")) return reply.code(409).send({ error: msg });
    if (msg.includes("not found")) return reply.code(404).send({ error: msg });
    return reply.code(500).send({ error: msg });
  }
});
```

### Step 4：后端测试

在 `packages/backend/src/services/map-service.test.ts`（或新建 `map-service-move-clone.test.ts`）中新增测试：

**moveNode 测试**：
1. 移动节点到新父节点 — parent/children 正确更新
2. 移动节点到根级 — map.json 正确更新
3. 从根级移到子节点 — map.json 移除、新父 children 添加
4. 循环检测 — 移动父节点到子节点下应抛错
5. 目标父节点不存在 — 应抛错
6. 源节点不存在 — 应抛错

**cloneSubtree 测试**：
1. 克隆单节点（无子节点）— 新节点存在，ID 不冲突
2. 克隆含子节点的子树 — 递归克隆，parent/children 映射正确
3. ID 冲突解决 — 新 ID 自动加后缀
4. HTML 文件复制 — 内容正确，URL 中 nodeId 映射
5. 克隆后状态重置 — status="unvisited"，mastery 为空
6. 目标在源子树内 — 循环检测抛错
7. relations 映射 — 子树内映射，子树外保留

### Step 5：前端 — api.ts 新增 API 函数

```typescript
export async function apiMoveNode(
  userId: string,
  nodeId: string,
  newParentId: string,
  transport: Transport = defaultTransport(),
): Promise<{ ok: boolean; moved_node_id: string; old_parent_id?: string; new_parent_id: string }> {
  const res = await transport.fetch(
    `${baseUrl()}/api/map/${userId}/nodes/${nodeId}/move`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ new_parent_id: newParentId }),
    },
  );
  if (!res.ok) throw new Error(`Move node failed: ${res.status}`);
  return res.json();
}

export async function apiCloneNode(
  userId: string,
  nodeId: string,
  targetParentId: string,
  transport: Transport = defaultTransport(),
): Promise<{ ok: boolean; id_map: Record<string, string>; cloned_count: number; html_count: number }> {
  const res = await transport.fetch(
    `${baseUrl()}/api/map/${userId}/nodes/${nodeId}/clone`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ target_parent_id: targetParentId }),
    },
  );
  if (!res.ok) throw new Error(`Clone node failed: ${res.status}`);
  return res.json();
}
```

### Step 6：前端 — KnowledgeMap 剪切板状态 + 视觉反馈

**改动文件**：`packages/frontend/src/components/KnowledgeMap/KnowledgeMap.tsx`

1. 新增 `ClipboardState` 接口和 `clipboard` state
2. 新增 `clipboardRef` 稳定引用（避免 update 闭包问题）
3. 在 D3 update 函数的 `nodeMerge.each()` 中添加剪切节点的样式逻辑
4. 在 `selectedNodeId` useEffect 中同步更新剪切节点的样式（轻量更新）

```typescript
// 新增 state
const [clipboard, setClipboard] = useState<ClipboardState | null>(null);
const clipboardRef = useRef(clipboard);
clipboardRef.current = clipboard;

// D3 update 中 nodeMerge.each() 内：
const isCutNode = clipboardRef.current?.mode === 'cut' && clipboardRef.current.nodeId === d.data.id;
sel.select('.node-rect')
  .attr('stroke-dasharray', isCutNode ? '4 2' : null)
  .attr('opacity', isCutNode ? 0.5 : null);
```

### Step 7：前端 — 右键菜单扩展

**桌面端**：在已有"设为焦点"和"导出子树"之间插入分隔线和 Cut/Copy/Paste 选项。

**移动端**：在 bottom sheet 中添加对应选项。

关键逻辑：
- `nodeId === "root"` 时：不显示 Cut/Copy/Paste
- Paste 条件检查：`canPaste(nodeId, clipboard, fullMapDataRef.current?.nodes ?? {})`
- Cut 点击：`setClipboard({ mode: 'cut', nodeId, userId: effectiveUserId })`
- Copy 点击：`setClipboard({ mode: 'copy', nodeId, userId: effectiveUserId })`
- Paste 点击：根据 `clipboard.mode` 调用 `apiMoveNode` 或 `apiCloneNode`
- 剪切板切换时需要刷新被剪切节点的样式（调用 `updateFnRef.current?.()`）

### Step 8：前端 — Paste 操作逻辑（含父节点状态确认）

Paste 时需检查**被移入子节点 status 是否高于目标父节点 status**（仅 Move 场景；Clone 新节点恒为 unvisited 不会触发）。

**status 优先级**：`unvisited < need_review < mastered`

```typescript
const STATUS_PRIORITY: Record<string, number> = {
  unvisited: 0,
  need_review: 1,
  mastered: 2,
};

function shouldPromptParentStatusUpdate(
  childStatus: string,
  parentStatus: string,
): boolean {
  return STATUS_PRIORITY[childStatus] > STATUS_PRIORITY[parentStatus];
}
```

**Paste 流程**：

```typescript
const handlePaste = useCallback(async (targetNodeId: string) => {
  if (!clipboard) return;
  const { mode, nodeId: sourceNodeId } = clipboard;

  try {
    // Move 场景：检查子 > 父状态不一致
    if (mode === 'cut') {
      const sourceNode = fullMapDataRef.current?.nodes[sourceNodeId];
      const targetNode = fullMapDataRef.current?.nodes[targetNodeId];
      if (sourceNode && targetNode && shouldPromptParentStatusUpdate(sourceNode.status, targetNode.status)) {
        // 弹确认提示（用 window.confirm 简化实现，后续可改为 Modal）
        const message = `「${sourceNode.label}」已${STATUS_LABEL[sourceNode.status]}，但「${targetNode.label}」${STATUS_LABEL[targetNode.status]}。\n是否将「${targetNode.label}」也标记为${STATUS_LABEL[sourceNode.status]}？\n\n确定 = 标记为${STATUS_LABEL[sourceNode.status]}，取消 = 保持原状态`;
        const upgradeParent = window.confirm(message);

        // 1. 执行 move
        await apiMoveNode(effectiveUserId, sourceNodeId, targetNodeId);
        setClipboard(null);

        // 2. 如果用户选择升级父节点
        if (upgradeParent) {
          await apiUpdateNodeStatus(effectiveUserId, targetNodeId, sourceNode.status);
        }
      } else {
        // 状态一致或子 ≤ 父：直接 move
        await apiMoveNode(effectiveUserId, sourceNodeId, targetNodeId);
        setClipboard(null);
      }
    } else {
      // Copy 场景：克隆新节点恒为 unvisited，不触发状态提示
      await apiCloneNode(effectiveUserId, sourceNodeId, targetNodeId);
    }

    // 刷新地图
    await loadData();

    // 高亮新节点
    const highlightId = mode === 'cut' ? sourceNodeId : /* clone 的根节点 ID 从 id_map 获取 */;
    setTimeout(() => applyHighlight([highlightId]), 200);
  } catch (err) {
    console.error('Paste failed:', err);
  }
}, [clipboard, effectiveUserId, loadData]);
```

**注意**：`apiUpdateNodeStatus` 已有对应的 `PUT /api/map/:userId/nodes/:nodeId` 路由（body: `{ status }`），但前端 `api.ts` 中无对应函数。需要新增或复用 `apiBatchDeleteNodes` 旁的 status 更新函数。

### Step 9：全量编译 + 全量测试

```bash
npm run build
cd packages/backend && npm run test:all
```

## 3. 关键文件清单

| 文件 | 改动类型 |
|---|---|
| `packages/backend/src/services/map-service.ts` | 新增 `moveNode` + `cloneSubtree` 方法 |
| `packages/backend/src/services/map-service.test.ts`（或新建 test 文件） | 新增 move/clone 测试 |
| `packages/backend/src/routes/map.ts` | 新增 move + clone 路由 |
| `packages/backend/src/agents/path-guard.ts` | 导出 `wouldCreateCycle`（如未导出） |
| `packages/frontend/src/services/api.ts` | 新增 `apiMoveNode` + `apiCloneNode` |
| `packages/frontend/src/components/KnowledgeMap/KnowledgeMap.tsx` | 剪切板状态 + 右键菜单扩展 + 视觉反馈 + Paste 逻辑 |

## 4. 可复用的已有代码

| 功能 | 已有实现 | 位置 |
|---|---|---|
| 循环检测 | `wouldCreateCycle()` | path-guard.ts |
| 子树 ID 收集 | `collectSubtreeIds()` | share-service.ts（私有函数，需复制或导出） |
| ID 冲突解决 | `resolveConflicts()` | share-service.ts（私有函数，需复制或导出） |
| HTML URL 重写 | `remapHtmlUrls()` | share-service.ts（私有函数，需复制或导出） |
| 拓扑排序 | `topologicalSort()` | share-service.ts（私有函数，需复制或导出） |
| move 逻辑（AI tool 版） | move_node execute | tools.ts:1460 |

**决策**：将 `collectSubtreeIds`、`resolveConflicts`（适配为 `resolveCloneIds`）、`remapHtmlUrls`、`topologicalSort` 这些纯函数提取到 `packages/shared/src/utils/` 或 `packages/backend/src/services/clone-utils.ts` 中，供 map-service 和 share-service 共用。这样避免代码重复，也便于测试。

## 5. 验证清单

| # | 验证项 | 方法 |
|---|---|---|
| 1 | moveNode 正确更新 parent/children | 后端单元测试 |
| 2 | moveNode 循环检测 | 后端单元测试 |
| 3 | cloneSubtree 深拷贝完整子树 | 后端单元测试 |
| 4 | cloneSubtree ID 冲突自动解决 | 后端单元测试 |
| 5 | cloneSubtree HTML 内容 URL 重映射 | 后端单元测试 |
| 6 | API 路由 move/clone 返回正确 | 手动 curl 或集成测试 |
| 7 | 前端右键菜单显示 Cut/Copy/Paste | 手动验证桌面端+移动端 |
| 8 | Cut 节点视觉变灰 | 手动验证 |
| 9 | Cut+Paste 执行移动+清空剪切板 | 手动验证 |
| 10 | Copy+Paste 执行克隆+保留剪切板 | 手动验证 |
| 11 | Paste 到后代节点被阻止 | 手动验证 |
| 12 | 地图数据刷新正确 | 手动验证 |
| 13 | 全量编译通过 | `npm run build` |
| 14 | 全量测试通过 | `cd packages/backend && npm run test:all` |
