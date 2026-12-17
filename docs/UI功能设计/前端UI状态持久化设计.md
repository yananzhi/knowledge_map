> **文档状态：✅ 全部已实现，1 处过时**（2026-06 审计）
> - Key 前缀已从 `study-ai:` 更新为 `knowledge-world:`（项目改名），文档需同步
> - `chatWidth` key 已升级为 `:v2` 后缀（配合宽度限制迁移逻辑）

# 前端 UI 状态持久化设计

## 背景

当前前端所有 UI 状态（除 `activeSessionId`）均为 React `useState` 内存态，页面刷新或跨标签页打开时全部丢失。用户对界面的调整（如折叠知识地图节点、调整面板宽度）无法保留。

## 目标

将用户偏好类 UI 状态持久化到 `localStorage`，并在跨标签页间实时同步。

## 需要持久化的状态

| # | 状态 | 来源组件 | localStorage key 模板 | 说明 |
|---|---|---|---|---|
| 1 | 聊天面板宽度 | Layout | `study-ai:ui:{userId}:chatWidth` | 默认 360，范围 200-600 |
| 2 | 聊天面板是否折叠 | Layout | `study-ai:ui:{userId}:chatCollapsed` | boolean |
| 3 | 当前选中节点 | Layout | `study-ai:map:{userId}:selectedNodeId` | 用户明确要求记录 |
| 4 | 已打开标签页 | Layout | `study-ai:ui:{userId}:tabs` | Tab[] |
| 5 | 当前活跃标签页 | Layout | `study-ai:ui:{userId}:activeTabId` | string |
| 6 | 焦点节点 ID | KnowledgeMap | `study-ai:map:{userId}:focusNodeId` | 双击设焦点后只显示子树 |
| 7 | 折叠节点列表 | KnowledgeMap | `study-ai:map:{userId}:collapsedNodeIds` | 从 D3 `_children` 模式提取的 nodeId[] |
| 8 | 缩放+平移位置 | KnowledgeMap | `study-ai:map:{userId}:zoomTransform` | `{x, y, k}` JSON |

### 不持久化的

| 状态 | 理由 |
|---|---|
| settingsOpen | 瞬态弹窗 |
| sessionListCollapsed | 纯交互偏好，影响小 |
| mapRefreshKey / highlightNodeIds / dragging / contextMenu | 瞬态 |
| loadingSession / streaming / status / input | 瞬态 |
| allMessages / sessions | 服务端数据 |
| treeData / error | 服务端数据 / 瞬态 |

## 核心机制

### 1. `usePersistedState` Hook

```typescript
function usePersistedState<T>(
  key: string,
  defaultValue: T,
  options?: { throttleMs?: number }
): [T, React.Dispatch<React.SetStateAction<T>>]
```

行为：
- **初始化**：从 `localStorage.getItem(key)` 读取，解析失败则回退到 `defaultValue`
- **写入**：state 变更时写入 localStorage，支持 `throttleMs` 节流（缩放/平移等高频变更需要）
- **跨标签页同步**：监听 `window` 的 `storage` 事件，当其他标签页修改同一 key 时自动更新本地 state

实现要点：
- `storage` 事件只在**其他**标签页触发（修改的标签页本身不触发），天然避免循环
- `storage` 事件的 `event.newValue` 为 null 时表示被删除，应回退到 `defaultValue`
- JSON 解析失败时静默回退，不清除 localStorage（兼容版本升级场景）

### 2. 跨标签页同步流程

```
标签页 A: 修改 chatWidth → setState → localStorage.setItem
                                          ↓
标签页 B:                     storage 事件触发 → 读取 newValue → setState
```

无需 WebSocket 或 BroadcastChannel，`storage` 事件天然满足需求。

### 3. Key 命名规范

```
study-ai:{scope}:{userId}:{entityId?}:{stateName}
```

| scope | 用途 | 示例 |
|---|---|---|
| `ui` | 全局 UI 偏好 | `study-ai:ui:user1:chatWidth` |
| `map` | 知识地图相关 | `study-ai:map:user1:focusNodeId` |

`userId` 目前为硬编码常量，后续接入真实用户系统后自动替换。

## 各状态持久化细节

### Layout 状态（5 项）

直接替换 `useState` 为 `usePersistedState`，改动最小：

```typescript
// 之前
const [chatWidth, setChatWidth] = useState(DEFAULT_WIDTH);
// 之后
const [chatWidth, setChatWidth] = usePersistedState(`study-ai:ui:${USER_ID}:chatWidth`, DEFAULT_WIDTH);
```

`tabs` 和 `activeTabId` 同理。`selectedNodeId` 用 `map` scope。

### KnowledgeMap 状态（3 项）

**焦点节点 `focusNodeId`**：直接替换 `useState` 为 `usePersistedState`。

**折叠节点列表**：当前折叠状态散布在 `treeData` 的 D3 `_children` 字段中，没有独立状态变量。需要：

1. **提取**：新增 `extractCollapsedNodeIds(root)` 函数，遍历 D3 层次结构，收集所有 `_children` 非空的节点 ID
2. **持久化**：在 `update()` 函数末尾（折叠/展开变更后）提取并写入 `usePersistedState`
3. **恢复**：树数据从 API 加载后，遍历树并将 persisted 列表中的节点折叠（将 `children` 移入 `_children`），然后调用 `update()` 渲染

**缩放+平移位置**：D3 zoom transform 存在 SVG 元素上，不在 React state 中。需要：

1. **保存**：在 zoom 事件回调中，节流读取 `d3.zoomTransform(svgElement)` 得到 `{x, y, k}`，写入 `usePersistedState`（throttle 300ms）
2. **恢复**：树首次渲染完成后（`initialZoomAppliedRef` 为 true 后），读取 persisted transform，调用 `zoom.transform(svg, d3.zoomIdentity.translate(x, y).scale(k))`

## 实现步骤

1. 创建 `usePersistedState` Hook（含 storage 事件监听）
2. Layout 中替换 5 个 `useState` → `usePersistedState`
3. KnowledgeMap 中替换 `focusNodeId` 的 `useState` → `usePersistedState`
4. KnowledgeMap 中新增 `collapsedNodeIds` 持久化（提取 + 恢复）
5. KnowledgeMap 中新增 `zoomTransform` 持久化（节流保存 + 恢复）
