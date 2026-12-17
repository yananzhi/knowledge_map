# 活跃页面上下文注入 — 正交场景设计

## 背景
当前 `AgentContext` 仅注入 `selected_node_id` 对应的选中节点详情与地图概览。用户在聊天时正在 `PageViewer` 中浏览的 `activeTab`（ singular）未传递给 LLM，导致 LLM 无法感知用户视线所在页面。

目标：`LLM` 在每次 `POST /api/chat/:userId` 收到 **当前活跃页面**（active page）描述，格式与 `selected_node` 同级注入到 `## 当前上下文`。

## 口径定义
- **活跃页面（active page）**：前端 `Layout.useLayoutState` 中的 `activeTab = tabs.find(t => t.id === activeTabId)`。若 `mobileSelectedPageId` 非空且处于 `mobileView === "pages"` 展开态，仍以 `activeTab` 为准（`activeTabId` 与 tab state 同步，mobile 仅增加筛选层，不另起口径）。`id === "map"` 视为“知识地图页”。
- **非目标**：不注入全部 `tabs` 列表、不注入页面 HTML 正文（过大且含用户生成内容）、不注入 `selectedNodeIds`（批量编辑态）。
- **单一性**：每轮请求仅注入一个 `active_page`，与 `selected_node` 并存、互不覆盖。

## 架构改动点
1. `packages/shared`（可选）：定义 `ActivePage` schema / type，供前端构造、后端校验。
2. `packages/frontend/src/services/api/chat.ts`：`apiSendMessage` 新增 `activePage` 参数，`transport.stream("chat:send", {active_page})`。
3. `packages/frontend/src/components/ChatPanel/ChatPanel.tsx`：接收 `activeTab` prop，调用时传入。
4. `packages/frontend/src/components/Layout/useLayoutState.ts` + `DesktopLayout/MobileLayout`：将 `activeTab` 透传给 `ChatPanel`。
5. `packages/backend/src/routes/chat-send-routes.ts`：解析 `active_page`，写入 `AgentFlowInput`。
6. `packages/backend/src/agents/context.ts`：`AgentContext.active_page`、`buildAgentContext`/`buildSystemPrompt` 增加活跃页面段；`refreshAgentContext` 保持原值（瞬时 UI 状态不随地图脏刷新）。
7. `packages/backend/src/agents/agent-flow.ts`：`AgentFlowInput.activePage` -> `buildAgentContext`。

## 正交维度

### D1 Tab 类型
| 取值 | 描述 | 预期注入 |
|---|---|---|
| `map` | `id === "map"`，无 url | `**用户当前浏览的页面**：知识地图` |
| `page` | 普通学习页 `url=/api/pages/:userId/:nodeId/:htmlFile` | `学习页面：title（节点 nodeId，文件 htmlFile）` + 节点存在性可选 |
| `help` | 帮助手册 `url=/manual/.../*.html` | `帮助手册：title（path）` |
| `wrongbook` | 错题本 `type=wrongbook` | `错题本：title（节点 nodeId）` |
| `preview` | 历史预览 | `历史预览：title` |
| `unknown/type缺省` | 兜底 | 按 `title + url` 原样展示 |

### D2 字段完整度
- title 空 / 非空
- url 空 / 合法页 url / 含 `viz/` 前缀的子路径 `/api/pages/.../viz/file.html`
- nodeId/htmlFile 可解析 vs 无法解析（url 异常）
- 特殊字符：title 含 `、` `"` `<script>` 等需原样文本注入不转义为 HTML

### D3 与 selected_node 的组合
- 仅 active_page，无 selected_node
- 仅 selected_node，无 active_page（兼容旧客户端）
- 两者俱全（同节点 vs 不同节点）
- 两者皆空（新用户，仅地图）

### D4 客户端兼容/空值
- 旧前端不发 `active_page` -> 后端 `null`，注入 `**用户当前未浏览页面/在地图页**` 的降级文案（与 D1 map 区分：map 是显式地图页，未传参视为未知，不抛错）
- 显式传 `null` / `undefined`
- 传非法结构（非对象、缺 title、type 非法枚举）-> 容错：按 D1 unknown 兜底，不抛 500

### D5 移动端适配
- `isMobile=true` + `activeTabId` 指向 page tab（通过 Mobile 页列表点击进入全屏）-> 同桌面注入
- `isMobile=true` + `mobileView="map"/"chat"` 且 `activeTabId` 仍为 map/page -> 以 `activeTabId` 为准，不以 `mobileView` 覆盖

### D6 多步刷新语义
- 首轮注入后，`prepareStep` 地图脏刷新不应覆盖 `active_page`（UI瞬时状态，非持久数据）
- 工具修改了 active_page 指向的节点（`update_node`/`delete_node`），`active_page` 标题是否刷新？—— 不刷新，保持请求时刻快照（避免步间不一致）

### D7 传输层双模式
- `server` 模式：HTTP `POST /api/chat/:userId` JSON body `active_page`
- `desktop` 模式：Electron `transport.request("chat:send", {active_page})` 经 IPC 转发，同样结构

### D8 安全性/注入风险
- title 含敏感词/超长（>200 字符） -> 截断或原样？系统 prompt 已有 guard 针对工具参数，此处为只读展示，截断到 100 字符防止 prompt 膨胀
- 空对象 `{}` 不崩

## 测试用例映射（按维度覆盖，非按数量堆砌）
> 用例数自适应，硬门槛：每个维度 ≥1 用例，高风险维度（D2边界、D4容错、D5移动、D6刷新、D7双模式）各 ≥1 边界/非法用例。

| # | 维度 | 用例 | 断言 |
|---|---|---|---|
| 1 | D1 | map tab | prompt 含 `知识地图` |
| 2 | D1 | page tab 正常 | prompt 含 `title + nodeId + htmlFile` |
| 3 | D1 | page tab 带 viz 前缀 | 能解析 `viz/intro.html` |
| 4 | D1 | help tab | 含 `帮助手册` |
| 5 | D1 | wrongbook tab | 含 `错题本` |
| 6 | D1 | preview tab | 含 `历史预览` |
| 7 | D2 | title 缺失/空 | 降级用 `未命名页面` 不崩 |
| 8 | D2 | title 含特殊字符/HTML标签 | 原样文本注入 |
| 9 | D2 | url 无法解析 | 仅展示 title+url |
| 10 | D3 | active_page 与 selected_node 同节点 | 两段同时出现且一致 |
| 11 | D3 | 两者不同节点 | 各自独立展示 |
| 12 | D4 | 旧客户端不传参 | 不抛错，prompt 含兜底文案 |
| 13 | D4 | 非法结构 | 不抛错，降级展示 |
| 14 | D5 | isMobile 下 page active | 同桌面表现 |
| 15 | D6 | 多步中 active_page 不被 refresh 覆盖 | 第二步 prompt 仍为初始快照 |
| 16 | D7 | desktop IPC 路径携带 active_page | 后端正确接收（复用 D2/D3 用例走 transport 适配） |
| 17 | D8 | 超长 title 截断 | >100 字符截断且带 `...` |

## 实现注意事项
- `buildSystemPrompt` 新增段落在 `## 当前上下文` 内，位置在 `selected_node` 之后、`map_summary` 之前，保持与其它段一致的 `**加粗标题**：` 风格。
- 不引入新依赖，复用 `path`/`URL` 解析，`truncate` 自实现。
- 保持 ESM、`readonly`、`exact types`。
- 前端 `ChatPanel` 无条件接收 `activeTab`，`apiSendMessage` 的 `activePage` 为可选，最后一个可选参 + `signal` 兼容需处理重载。
