# 修复 ChatPanel 重渲染时消息丢失

## Context

ChatPanel 的所有状态（草稿、消息列表、streaming 状态等）都存在组件内部的 `useState` 中。当组件因以下原因卸载再挂载时，所有状态丢失：

1. **桌面端折叠/展开聊天面板**：Layout.tsx 用条件渲染（ternary），collapsed=true 时 ChatPanel 完全卸载
2. **桌面端↔移动端切换**：Layout.tsx 用 early return 切换两套完全不同的 JSX 树，ChatPanel 被卸载再挂载
3. **认证状态切换**：App.tsx 中 Layout 整体卸载

移动端是安全的（用 `display:none` 隐藏，不卸载）。

两个 bug：
- Bug1：输入框草稿在重渲染后丢失
- Bug2：正在 streaming 的消息在重渲染后丢失（后端还在执行，但前端看不到）

## 方案：两层防御

### 第一层：防止卸载（CSS 隐藏代替条件渲染）— 修复最常见触发

**文件**：`packages/frontend/src/components/Layout/Layout.tsx`（lines 816-841）

将桌面端 collapsed 的条件渲染改为 CSS `display:none` 隐藏，与移动端保持一致：

```tsx
// 之前：{collapsed ? <collapseIndicator/> : <ChatPanel/>}
// 之后：两者都渲染，用 display 控制可见性

{/* 折叠指示器 — 始终渲染，展开时隐藏 */}
<div
  onClick={() => setCollapsed(false)}
  style={{
    padding: "8px 0", cursor: "pointer", textAlign: "center",
    fontSize: 18, userSelect: "none", color: "#999",
    display: collapsed ? undefined : "none",
  }}
>
  ‹
</div>
{/* ChatPanel — 始终挂载，折叠时隐藏 */}
<div style={{
  ...(collapsed ? { display: "none" } : { display: "flex", flex: 1, minHeight: 0, flexDirection: "column" }),
}}>
  <ChatPanel ... />
</div>
```

**效果**：折叠/展开不再卸载 ChatPanel，草稿和 streaming 状态完整保留。这是最高优先级改动。

### 第二层：模块级缓存 + 草稿 localStorage 持久化 — 防御设备切换等不可预防的卸载

**文件**：`packages/frontend/src/components/ChatPanel/ChatPanel.tsx`

#### 2a. 草稿 localStorage 持久化

- 每个会话独立草稿 key：`knowledge-world:chat:{userId}:draft:{sessionId}`
- `useState` 初始化时从 localStorage 读取
- `useEffect` 防抖 300ms 写入 localStorage
- 发送消息后清除对应草稿 key
- 切换会话时加载新会话的草稿
- 删除会话时清除对应草稿 key

#### 2b. 模块级重挂载缓存

模块级变量 `_remountCache` 在组件卸载时保存关键状态，重挂载时恢复：

```ts
// 模块级缓存（同页面生命周期内有效，不跨页面刷新）
let _remountCache: {
  activeSessionId: string | null;
  allMessages: ChatMessage[];
  streaming: boolean;
  input: string;
  streamingSessionId: string | null;
} | null = null;
```

- 组件内用 `remountCacheRef` 在每次渲染后同步最新状态
- 卸载时 cleanup effect 将 ref 内容写入 `_remountCache`
- `useState` 初始化时优先从 `_remountCache` 读取，无缓存则走原逻辑
- 挂载 effect 中：有缓存 → 跳过 `loadSession`，只刷新 session list；无缓存 → 走原逻辑

#### 2c. Streaming 中断后的重连

如果卸载时正在 streaming，SSE 连接已断开，后端仍在执行。恢复策略：

1. 从缓存恢复消息和 streaming 状态
2. 显示 "重新连接中..." 状态
3. 每 2 秒轮询 `apiGetSession`，直到后端消息数 > 缓存消息数（说明后端处理完成）
4. 完成后用后端消息替换本地消息，清除 streaming 状态
5. 用户主动操作（发消息、切换会话）时取消轮询

## 改动清单

| 文件 | 改动 |
|---|---|
| `Layout.tsx` | 桌面端 collapsed 改为 CSS 隐藏 |
| `ChatPanel.tsx` | 添加 `_remountCache` + `getDraftKey`；修改 `input` useState 初始化；添加草稿同步 effect；添加会话切换草稿加载 effect；添加卸载缓存 effect；修改挂载 effect 支持缓存恢复；添加 streaming 轮询重连逻辑；`handleSendWithMessage` 中清除草稿 key；`handleDeleteSession` 中清除草稿 key |

## 验证步骤

1. **桌面端折叠/展开**：输入草稿 → 折叠面板 → 展开面板 → 草稿仍在
2. **桌面端折叠/展开 streaming**：发送消息 → AI 正在回复 → 折叠面板 → 展开面板 → 消息和 streaming 状态仍在
3. **浏览器窗口跨 768px 切换**：输入草稿 → 缩小窗口到移动端 → 放大回桌面端 → 草稿仍在
4. **Streaming 中设备切换**：发送消息 → AI 正在回复 → 缩小窗口 → 看到"重新连接中..." → 等待后端完成 → 消息完整显示
5. **草稿跨会话**：会话 A 输入草稿 → 切换到会话 B → 切回会话 A → 草稿恢复
6. **发送后草稿清除**：输入消息 → 发送 → 草稿清空 → 刷新页面 → 草稿仍为空
7. **删除会话草稿清除**：有草稿的会话 → 删除该会话 → localStorage 中对应 key 已清除
8. **全量编译**：`npm run build`
9. **全量测试**：`cd packages/backend && npm run test:all`
