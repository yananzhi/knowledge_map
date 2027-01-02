# 知识节点展开/收缩交互改造计划

> 日期：2026-06-07
> 设计文档：[docs/UI功能设计/知识节点展开收缩交互设计.md](../../../docs/UI功能设计/知识节点展开收缩交互设计.md)

## Context

当前知识地图的 +/- 按钮位于节点正上方，仅控制子节点的展开/收起。用户缺少直观的"向上导航"方式。本次改动：

1. 将现有 collapse-btn 从节点**上方**迁移到**右侧**（rename `expand-btn`），功能不变
2. 在节点**左侧**新增 `navigate-up-btn`，点击后焦点上移到父节点，并强制重置展开状态
3. 连接线端点需要偏移以避开左右按钮

## 改动清单

### 1. KnowledgeMap.tsx — 常量与布局间距

- 新增常量 `BTN_OFFSET = 10`（按钮中心到 rect 边缘的距离）
- 新增常量 `BTN_RADIUS_DESKTOP = 8`、`BTN_RADIUS_MOBILE = 12`
- `computeNodeSize()` 中 `horizGap` 增加左右按钮突出量：`+ 2 * (BTN_OFFSET + BTN_RADIUS_MOBILE)` ≈ 44px

### 2. KnowledgeMap.tsx — 移除旧 collapse-btn，创建右侧 expand-btn

**nodeEnter 阶段**（原 lines 462-498）：

- 删除整个 `nodeEnter.each(function() { ... collapse-btn ... })` 块
- 替换为新的 `expand-btn` 创建块，class 从 `collapse-btn` 改为 `expand-btn`
- 点击 handler 逻辑完全不变（toggle children/_children + ancestor-of-focus 保护）
- 按钮半径改用常量 `BTN_RADIUS_DESKTOP` / `BTN_RADIUS_MOBILE`

### 3. KnowledgeMap.tsx — 新增左侧 navigate-up-btn

**nodeEnter 阶段**，紧跟 expand-btn 之后：

- 创建 `navigate-up-btn` <g> 元素，含 <circle> + <text "+">
- 点击 handler：
  1. 检查 `focusNodeIdRef.current === d.data.id`（仅焦点节点可点击）
  2. 通过 `d.parent?.data` 获取父节点（D3 hierarchy 保留了完整 parent 链，因为 `d3.hierarchy` 从完整 treeData 构建）
  3. `setFocusNodeId(parentNode.id)` — 焦点上移
  4. 强制重置展开状态：
     - 父节点的 `_children` → `children`（展开父节点的直接子节点）
     - 父节点每个直接子节点的 `children` → `_children`（收起所有更深层子树）
  5. `setCollapsedNodeIds(extractCollapsedNodeIds(treeData!))`
  6. `updateFnRef.current?.()`

### 4. KnowledgeMap.tsx — nodeMerge 更新阶段

替换原 lines 669-675 的 collapse-btn 更新：

```ts
// 右侧按钮定位
sel.select(".expand-btn")
  .style("display", (d.data.children || d.data._children) ? "" : "none")
  .attr("transform", `translate(${width / 2 + BTN_OFFSET}, 0)`);
sel.select(".expand-btn text")
  .text(d.data._children ? "+" : "−");

// 左侧按钮定位 + 可用/灰色状态
const isFocusNode = focusNodeIdRef.current === d.data.id;
const isTreeRoot = !d.parent;  // D3 hierarchy 中根节点 parent === null
const isActive = isFocusNode && !isTreeRoot;

sel.select(".navigate-up-btn")
  .style("display", "")  // 始终可见
  .attr("transform", `translate(${-width / 2 - BTN_OFFSET}, 0)`);
sel.select(".navigate-up-btn circle")
  .attr("fill", isActive ? "#fff" : "#eee")
  .attr("stroke", isActive ? "#bbb" : "#ddd")
  .attr("cursor", isActive ? "pointer" : "default");
sel.select(".navigate-up-btn text")
  .attr("fill", isActive ? "#666" : "#ccc");
```

### 5. KnowledgeMap.tsx — 连接线端点偏移

原 lines 679-689，source 从 rect 右边缘开始、target 在 rect 左边缘结束。改为从按钮外边缘开始/结束：

```ts
const btnRadius = isMobile ? BTN_RADIUS_MOBILE : BTN_RADIUS_DESKTOP;
const btnProtrusion = BTN_OFFSET + btnRadius;

const sx = (d.source.y ?? 0) + src.width / 2 + btnProtrusion;
const tx = (d.target.y ?? 0) - tgt.width / 2 - btnProtrusion;
```

### 6. KnowledgeMap.test.tsx — 更新现有测试

- 所有 `.collapse-btn` 选择器 → `.expand-btn`（7 处：lines 309, 315, 325, 340, 575, 851, 863）
- 按钮 click 事件相关断言逻辑不变

### 7. KnowledgeMap.test.tsx — 新增 navigate-up-btn 测试

- 左侧按钮在所有节点上可见
- 焦点节点左侧按钮为可用状态（白底），非焦点节点为灰色
- 点击焦点节点左侧按钮 → 焦点上移到父节点
- 点击后展开策略：父节点直接子节点展开，更深层全收起
- 点击非焦点节点左侧按钮 → 无效果
- 移动端按钮半径 r=12，桌面端 r=8

## 关键文件

| 文件 | 改动 |
|---|---|
| [KnowledgeMap.tsx](../../../packages/frontend/src/components/KnowledgeMap/KnowledgeMap.tsx) | 主要改动：常量、按钮创建、定位、点击handler、连接线端点 |
| [KnowledgeMap.test.tsx](../../../packages/frontend/src/components/KnowledgeMap/KnowledgeMap.test.tsx) | 选择器更新 + 新测试 |
| [知识节点展开收缩交互设计.md](../../../docs/UI功能设计/知识节点展开收缩交互设计.md) | 已完成 |

## 关键技术细节

1. **D3 hierarchy 的 parent 引用**：`d3.hierarchy(treeData, d => d.children)` 从完整树构建，所以焦点节点的 `d.parent` 始终可用（即使焦点节点是 effectiveRoot），不需要单独写 `findParentInTree` 辅助函数

2. **isTreeRoot 判断**：在 nodeMerge 的 `each(function(d))` 回调中，`d` 是 `d3.HierarchyNode<TreeNode>`，`d.parent === null` 表示整棵树的根节点

3. **按钮始终可见**：左侧 navigate-up-btn 在所有节点上都渲染（`display: ""`），通过 fill/stroke/cursor 区分可用/灰色状态，而非 `display:none`

## 验证步骤

1. `npm run build` — 全量编译通过
2. `cd packages/backend && npm test` — 后端测试不受影响
3. `cd packages/frontend && npx vitest run src/components/KnowledgeMap/KnowledgeMap.test.tsx` — 前端 KnowledgeMap 测试通过
4. 浏览器手动验证：
   - 右侧 +/- 按钮在节点右边，展开/收缩子节点正常
   - 左侧 + 按钮在节点左边
   - 全景模式：所有左侧按钮灰色
   - 双击设焦点后：焦点节点左侧按钮变白/可用
   - 点击左侧按钮：焦点上移，同级展开，深层全收
   - 根节点左侧按钮灰色
   - 连接线不与按钮重叠
   - 移动端按钮更大
