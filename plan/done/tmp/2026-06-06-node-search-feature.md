# 知识地图节点搜索功能

## Context

知识地图节点数量增多后，用户难以快速定位目标节点。需要添加搜索功能：输入关键词 → 实时联想 → 选中节点 → 自动展开折叠的祖先节点并聚焦到该节点。

前端已有所有节点元数据（`FullMapData.nodes`），无需后端改动。KnowledgeMap 组件内部的 `ensureNodeVisible()` 已实现自动展开折叠祖先的逻辑，`highlightNodeIds` prop 已实现完整的「展开→zoom→脉冲高亮→清除」流程，可以直接复用。

## 改动清单

### 1. 扩展 `KnowledgeMapHandle` — 暴露节点数据供搜索

**文件**: [KnowledgeMap.tsx](../../../packages/frontend/src/components/KnowledgeMap/KnowledgeMap.tsx)

- 新增 `fullMapDataRef = useRef<FullMapData | null>(null)`
- 在 `loadData` 中设置 `fullMapDataRef.current = data`
- 扩展 `KnowledgeMapHandle` 接口：

```ts
export interface KnowledgeMapHandle {
  zoomToNode: (nodeId: string) => void;
  getNodesForSearch: () => Record<string, KnowledgeNode & { has_html: boolean; html_file?: string }>;
}
```

- 更新 `useImperativeHandle`：

```ts
useImperativeHandle(ref, () => ({
  zoomToNode,
  getNodesForSearch: () => fullMapDataRef.current?.nodes ?? {},
}), [zoomToNode]);
```

### 2. 新建 `NodeSearch` 组件

**新文件**: `packages/frontend/src/components/NodeSearch/NodeSearch.tsx`（~200行）

**Props**:
```ts
interface NodeSearchProps {
  open: boolean;
  onClose: () => void;
  getNodesForSearch: () => Record<string, KnowledgeNode & { has_html: boolean; html_file?: string }>;
  onSelectNode: (nodeId: string) => void;
}
```

**核心功能**:
- 搜索算法：纯客户端过滤 `nodes`，`label.toLowerCase().includes(query)`，按匹配度排序（精确匹配>前缀匹配>子串匹配），最多返回 20 条
- 面包屑路径：沿 `parent` 引用向上回溯，构建如 "数学 > 代数 > 一元二次方程" 的路径
- 键盘导航：↑↓ 选择结果、Enter 确认、Escape 关闭
- 搜索输入 150ms 防抖

**双端渲染**（`useIsMobile()`）:
- **桌面端**: 居中弹出面板（宽 480px，maxHeight 400px），半透明背景遮罩，点击遮罩或 Escape 关闭
- **移动端**: 全屏覆盖层（100dvh），顶部搜索输入+关闭按钮，下方结果列表，点击结果选中

**结果项渲染**:
- label（匹配部分加粗）
- 面包屑路径（灰色小字）
- 状态色点（未访问=蓝、已掌握=绿、待复习=橙）

### 3. 改动 `Layout.tsx` — 接入搜索状态和键盘快捷键

**文件**: [Layout.tsx](../../../packages/frontend/src/components/Layout/Layout.tsx)

新增状态和引用:
```ts
const [searchOpen, setSearchOpen] = useState(false);
const knowledgeMapRef = useRef<KnowledgeMapHandle>(null);
```

键盘快捷键（`useEffect`）:
```ts
useEffect(() => {
  const handler = (e: KeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && e.key === "k") {
      e.preventDefault();
      setSearchOpen((prev) => !prev);
    }
  };
  window.addEventListener("keydown", handler);
  return () => window.removeEventListener("keydown", handler);
}, []);
```

搜索选中回调:
```ts
const handleSearchSelect = useCallback((nodeId: string) => {
  setHighlightNodeIds([nodeId]);  // 触发 KnowledgeMap 自动展开+zoom+脉冲高亮
  setSearchOpen(false);
  if (isMobile) setMobileView("map");  // 移动端切回地图视图
}, [isMobile]);
```

给两端的 `<KnowledgeMap>` 添加 `ref={knowledgeMapRef}`（仅主地图实例，不含 preview tab 实例）

在 `sharedOverlays` 中渲染:
```tsx
<NodeSearch
  open={searchOpen}
  onClose={() => setSearchOpen(false)}
  getNodesForSearch={() => knowledgeMapRef.current?.getNodesForSearch() ?? {}}
  onSelectNode={handleSearchSelect}
/>
```

### 4. 改动 `LeftSidebar.tsx` — 添加搜索图标按钮

**文件**: [LeftSidebar.tsx](../../../packages/frontend/src/components/LeftSidebar/LeftSidebar.tsx)

- Props 新增 `onSearchClick?: () => void`
- 侧边栏布局改为：顶部放搜索图标（放大镜 SVG），中间用 `flex: 1` 占位，底部放原有按钮（导入/编辑/历史/设置/登出）
- Layout 传入 `onSearchClick={() => setSearchOpen(true)}`

### 5. 改动 `MobileHeader.tsx` — 添加搜索图标按钮

**文件**: [MobileHeader.tsx](../../../packages/frontend/src/components/MobileHeader/MobileHeader.tsx)

- Props 新增 `onSearchClick?: () => void`
- 在 `case "map"` 分支中，标题右侧添加搜索图标按钮（位于重置焦点按钮之前）
- Layout 传入 `onSearchClick={() => setSearchOpen(true)}`

## 关键文件

| 文件 | 改动类型 |
|---|---|
| `packages/frontend/src/components/KnowledgeMap/KnowledgeMap.tsx` | 扩展 `KnowledgeMapHandle`，新增 `fullMapDataRef` |
| `packages/frontend/src/components/NodeSearch/NodeSearch.tsx` | **新建** — 搜索组件 |
| `packages/frontend/src/components/Layout/Layout.tsx` | 搜索状态、knowledgeMapRef、快捷键、渲染 NodeSearch |
| `packages/frontend/src/components/LeftSidebar/LeftSidebar.tsx` | 添加搜索图标按钮 |
| `packages/frontend/src/components/MobileHeader/MobileHeader.tsx` | 添加搜索图标按钮 |

## 选中节点后的交互流程

1. 用户点击搜索结果
2. `onSelectNode(nodeId)` → Layout 调用 `setHighlightNodeIds([nodeId])` + `setSearchOpen(false)`
3. KnowledgeMap 的 `highlightNodeIds` useEffect 触发（300ms 去抖）
4. `ensureNodeVisible(nodeId, root)` 在原始 TreeNode 数据中搜索目标节点，自动展开折叠的祖先节点
5. 检查节点是否在视口外 → 若是，调用 `zoomToNode()` 居中（500ms 平滑过渡）
6. 添加 CSS `.node-highlight` 脉冲动画（橙色描边，3 次闪烁）
7. 1100ms 后清除高亮，调用 `onHighlightConsumed`

## 验证步骤

1. `npm run build` — 全量编译通过
2. 桌面端验证：
   - 点击 LeftSidebar 搜索图标 → 搜索面板弹出
   - Ctrl/Cmd+K 也能唤起搜索
   - 输入文字 → 实时联想结果出现
   - 选中一个**已展开**的节点 → 地图 zoom + 高亮闪烁
   - 选中一个**在折叠子树中**的节点 → 折叠祖先自动展开 + zoom + 高亮
   - Escape / 点击遮罩 → 搜索关闭
3. 移动端验证：
   - MobileHeader 搜索图标 → 全屏搜索覆盖层
   - 输入联想 + 选中节点 → 切回地图视图 + zoom + 高亮
   - 返回按钮 → 搜索关闭
4. 边界情况：
   - 空输入 → 无结果
   - 匹配结果超过 20 条 → 只显示前 20
   - 节点 parent 不存在 → 面包屑只显示到能找到的层级
   - 数据未加载时点击搜索 → 显示空结果（`getNodesForSearch()` 返回 `{}`）
