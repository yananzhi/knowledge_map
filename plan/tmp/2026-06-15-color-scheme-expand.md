# 扩展配色方案：节点色 + 字体色 + 背景色

## Context

当前配色系统（`ColorSchemeContext.tsx`）只定义了节点的背景填充色（3 个状态），但 KnowledgeMap 中字体色、地图背景色、节点边框色、连线色等全部硬编码。用户希望三种配色方案同时影响：节点背景色、字体颜色、地图背景色。

## 颜色设计

### 默认（蓝底黑字白背景）— 保持现有外观

| 元素 | 值 |
|---|---|
| 节点：未访问 | `#1E88E5` |
| 节点：已掌握 | `#4CAF50` |
| 节点：待复习 | `#FF9800` |
| 字体 | `#333333` |
| 背景 | `#FFFFFF` |
| 边框 | `#FFFFFF` |
| 连线 | `#CCCCCC` |
| 图例文字 | `#666666` |
| 展开/导航按钮背景 | `#FFFFFF` / `#EEEEEE` |
| 展开/导航按钮边框 | `#BBBBBB` / `#DDDDDD` |
| 展开按钮文字 | `#666666` |
| 导航按钮文字 | `#CCCCCC` |

### 柔和/护眼（暖纸色背景，柔和节点色）

| 元素 | 值 |
|---|---|
| 节点：未访问 | `#6B9DBF` |
| 节点：已掌握 | `#7BAF7B` |
| 节点：待复习 | `#C49A5C` |
| 字体 | `#3D3228` |
| 背景 | `#F5F0E8` |
| 边框 | `#F5F0E8` |
| 连线 | `#C8BFB3` |
| 图例文字 | `#7A7062` |
| 展开按钮背景/边框/文字 | `#F5F0E8` / `#C8BFB3` / `#7A7062` |
| 导航按钮背景/边框/文字 | `#E8E0D4` / `#C8BFB3` / `#A09888` |

### 高对比（深色背景，高饱和节点，白字）

| 元素 | 值 |
|---|---|
| 节点：未访问 | `#2196F3` |
| 节点：已掌握 | `#4CAF50` |
| 节点：待复习 | `#FF9800` |
| 字体 | `#FFFFFF` |
| 背景 | `#1A1A2E` |
| 边框 | `#2A2A4A` |
| 连线 | `#4A4A6A` |
| 图例文字 | `#B0B0C8` |
| 展开按钮背景/边框/文字 | `#2A2A4A` / `#4A4A6A` / `#B0B0C8` |
| 导航按钮背景/边框/文字 | `#2A2A4A` / `#3A3A5A` / `#6A6A8A` |

## 实现步骤

### 1. 扩展 `ColorSchemeContext.tsx` 类型与预设

- 将 `StatusColors` 接口扩展为 `MapColorScheme`，新增 font/background/border/link/legendText/按钮色字段
- 保留 `StatusColors` 作为向后兼容别名（NodeSearch 只用 status 色）
- 更新 `COLOR_SCHEMES` 三个预设的值
- `useStatusColors()` 返回类型保持 `StatusColors`

### 2. KnowledgeMap 中替换硬编码颜色

约 15 处硬编码颜色替换为 scheme 驱动值。新增 SVG 背景矩形。

### 3. 扩展轻量级配色更新 effect

当前 effect 只更新 `.node-rect` fill。扩展为同时更新所有 scheme 驱动的 SVG 属性。

### 4. LeftSidebar 配色选择器适配

扩展色块展示，增加背景色和字体色预览。

### 5. 暂不处理

交互状态色（选中高亮、编辑标记、橡皮圈等）保持不变。

## 关键文件

1. `packages/frontend/src/contexts/ColorSchemeContext.tsx`
2. `packages/frontend/src/components/KnowledgeMap/KnowledgeMap.tsx`
3. `packages/frontend/src/components/LeftSidebar/LeftSidebar.tsx`

## 验证

1. `npm run build` 编译通过
2. 浏览器切换三种配色，确认所有颜色元素正确变化
3. 刷新后 localStorage 持久化
4. `cd packages/backend && npm test` 通过
