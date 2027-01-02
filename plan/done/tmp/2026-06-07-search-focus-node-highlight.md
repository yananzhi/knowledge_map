# 修复：搜索节点选择时，焦点模式下地图不响应

## Context

当知识地图聚焦到某个节点（`focusNodeId` 非 null）时，`update()` 中 `effectiveRoot = focusNode`（line 411），D3 只渲染焦点节点的后代到 DOM。此时搜索选择一个不在焦点子树中的节点，`zoomToNode()` 在 DOM 中找不到 `[data-node-id="..."]`，地图无反应。

用户期望：搜索选中节点应尽量展开到可见，不过度展开。

## 改动方案

### 核心思路

1. highlight effect 中检测搜索节点是否在焦点子树外
2. 若在子树外：展开搜索节点折叠祖先 → 清除焦点 → 等 update() 用完整树重渲染 → zoom + highlight
3. 用 `pendingHighlightRef` 保存待处理节点，在 update effect 中消费

### 文件：[KnowledgeMap.tsx](../../../packages/frontend/src/components/KnowledgeMap/KnowledgeMap.tsx)

#### 改动1：新增 ref（line ~200 附近）

```ts
const pendingHighlightRef = useRef<string[] | null>(null);
```

#### 改动2：新增 `isInFocusSubtree` 辅助函数（line ~842，ensureNodeVisible 旁边）

```ts
function isInFocusSubtree(nodeId: string, focusId: string, nodesMap: Record<string, KnowledgeNode & { has_html: boolean; html_file?: string }>): boolean {
  let current: string | undefined = nodeId;
  while (current) {
    if (current === focusId) return true;
    const node = nodesMap[current];
    if (!node?.parent) return false;
    current = node.parent;
  }
  return false;
}
```

利用 `fullMapDataRef.current.nodes` 中节点的 `parent` 字段，沿 parent 链向上判断。

#### 改动3：提取 `applyHighlight` 为组件级函数（从 line 820 移出）

将 `applyHighlight` 从 highlight effect 内部移至组件函数体（与 ensureNodeVisible 同级），使其可在 update effect 中调用。

#### 改动4：修改 highlight effect（line ~761-818）

在 setTimeout 回调中，existing `ensureNodeVisible` 调用之前，加入焦点子树检测：

```ts
const currentFocus = focusNodeIdRef.current;
if (currentFocus && fullMapDataRef.current) {
  const nodesMap = fullMapDataRef.current.nodes;
  const outsideFocus = nodesToHighlight.some(id => !isInFocusSubtree(id, currentFocus, nodesMap));
  if (outsideFocus) {
    if (rootRef.current) {
      for (const nodeId of nodesToHighlight) {
        ensureNodeVisible(nodeId, rootRef.current);
      }
    }
    if (treeData) {
      setCollapsedNodeIds(extractCollapsedNodeIds(treeData));
    }
    setFocusNodeId(null);
    pendingHighlightRef.current = nodesToHighlight;
    return;
  }
}
```

#### 改动5：在 update effect 中处理 pending highlight（line ~692 附近）

在焦点 zoom 代码之后添加：

```ts
if (!focusNodeId) {
  const pending = pendingHighlightRef.current;
  if (pending) {
    pendingHighlightRef.current = null;
    setTimeout(() => {
      zoomToNode(pending[0]);
      applyHighlight(pending);
    }, 100);
  }
}
```

## 验证步骤

1. `npm run build` 编译通过
2. 在应用中验证搜索+焦点组合场景
3. `cd packages/backend && npm test` 测试通过
