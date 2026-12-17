# 内容搜索「搜到 A 页、点开的是 B 页」——详细设计方案 + 测试用例清单

> **文档性质**：设计 + 测试设计，**本次不改任何源码/测试/配置**。
> **上游依据**：
> - [`plan/bug追踪/bug-update_node-隐式新建页面导致绑定漂移.md`](../bug追踪/bug-update_node-隐式新建页面导致绑定漂移.md) §2.8-A（消费面审计）、§2.2（显示页派生规则）、§2.8-C（归档细节）
> - [`plan/tmp/todo/2026-09-19-binding-drift-leftovers.md`](./todo/2026-09-19-binding-drift-leftovers.md) §6（"§2.8-A 的搜索体验 bug 仍然存在"）
> - 待决策项记录：bug md §9 第 8 条（"内容搜索的体验 bug 要不要一并修？→ 未做"）
> **代码基线**：分支 `dev`，`HEAD = fed4c36`（2026-09-19 核对）。所有 `file:line` 均按此基线逐一读代码确认。
> **结论一句话**：**后端早就把 `htmlFile` 返回了**（`ContentSearchResult.htmlFile`），缺口**100% 在前端**——`NodeSearch.tsx` 点击正文结果时把 `htmlFile` 丢掉了，只回传 `nodeId`。

---

## 0. TL;DR

1. **最重要的事实更正**：内容搜索的返回值**已经带文件名**。
   `ContentSearchService.ContentSearchResult` 含 `htmlFile`（`packages/backend/src/services/content-search-service.ts:24-33`，字段在 `:26`），
   前端类型也一模一样（`packages/frontend/src/services/api/search.ts:10-19`）。
   后端**不需要新增字段**，本设计**不改后端生产代码**。
2. 断点在两处，都是"把 `htmlFile` 丢掉"：
   - `packages/frontend/src/components/NodeSearch/NodeSearch.tsx:235`：`ContentResults` 的回调签名是 `onSelect: (nodeId: string) => void`；
   - `NodeSearch.tsx:253`：`onClick={() => onSelect(r.nodeId)}` —— **`r.htmlFile` 在这里被丢弃**。
3. 丢失后的落点是 `handleSearchSelect(nodeId)`（`packages/frontend/src/components/Layout/useLayoutState.ts:137-141`）：
   只 `setHighlightNodeIds([nodeId])` + 关面板 + 移动端切回地图，**不打开任何页面**。
   用户随后从地图打开节点时走的是**派生显示页**（`findPrimaryHtmlFile`，`packages/backend/src/services/map/html-files.ts:36-41`），
   多文件节点上就变成"搜到 `zz-extra.html`、看到 `{nodeId}.html`"。
4. **页面路由本来就支持按文件名打开**（`packages/backend/src/routes/pages.ts:76-83`），
   前端也已经有一条能打开**任意具体文件**的既有通路：聊天里的页面链接 →
   `ToolResultCard`/`MessageContent` → `onOpenPage(url, title)` → `openPageTab`（`useLayoutState.ts:452-463`）。
   本设计就是把内容搜索接到这条既有通路上。
5. 修法：`NodeSearch` 正文命中回调改为**回传整条结果**（含 `htmlFile`）→ `useLayoutState` 新增
   `handleSearchContentSelect(result)` → 打开 `/api/pages/{USER_ID}/{nodeId}/{htmlFile}` 的 tab，
   桌面端直接 `setActiveTabId`，移动端 `setMobileView("pages") + setMobileSelectedPageId(tabId)`。
6. **标题搜索保持原行为**（只高亮 + 回地图）：`TitleResult`（`NodeSearch.tsx:20-27`）里**根本没有 `htmlFile` 字段**，
   `searchNodes()`（`:34-87`）也不产出它；两者是不同意图，本设计不动它，并用两个测试锁死这条边界。
7. 降级：命中文件不可用时**退回显示页并提示**；判定逻辑抽成**纯函数**（新文件 `search-open-target.ts`）便于表驱动单测。
8. 无 schema 变更、无数据写入、无 migrator、**不 bump `CURRENT_DATA_VERSION`**；不涉及任何"打包相关文件"，
   因此**不需要** `verify-packaged-app.sh` / `packaged-e2e`。
9. 工作量约 **4–5 小时实现 + 1 小时验证**，可拆成 **6 个独立可提交步骤**（见 §9）。
10. **必须知情的一处跨文档更正**：并行文档 `plan/tmp/2026-09-19-html-archive-design.md` §4.6 声称归档方案会"**连带修掉**"本 bug
    —— **不成立**。本 bug 的根因在**点击路径**（`NodeSearch.tsx:253` 丢文件名），归档只改"哪些文件进索引"；
    而且该文档 §4.3（`update_node` 不自动归档换下的展示页）、§3.3（多页由 `combine_pages` / ZIP 导入天然产生、方案 B 只做提示词建议）
    都说明**多页节点会继续存在** ⇒ 同一 bug 原样复现。详见 **§9.5**（含判定 oracle 与归档 fallback 的对齐要求）。

---

## 1. 现状核实（逐环 `file:line`）

### 1.1 端到端数据流（现状）

| # | 环节 | 位置 | 事实（已读码确认） |
|---|---|---|---|
| 1 | 输入 + 防抖 | `NodeSearch.tsx:30`（`DEBOUNCE_MS = 150`）、`:335-339`（`handleInputChange`） | 输入 150ms 后才发起搜索 |
| 2 | 调内容搜索 | `NodeSearch.tsx:319-332`（`doSearch` 内） | `onSearchContent(q, m)`，用 `contentReqId` 递增防旧响应覆盖 |
| 3 | 回调注入 | `useLayoutState.ts:754` | `onSearchContent = (q, mode) => apiSearchContent(USER_ID, q, mode)` |
| 4 | API 层 | `packages/frontend/src/services/api/search.ts:21-33` | `transport.request("content:search", { _url: "/api/search/{userId}/content?q=&mode=" })` |
| 5 | 传输层 | `packages/frontend/src/services/api/transport.ts:24-29` + `packages/frontend/src/index.tsx:30,32` | **两种部署模式都用 `HttpTransport`**：desktop 传 `baseUrl=http://localhost:3001`，server 用相对路径。`content:search`（`packages/electron/src/ipc-channels.ts:58`）只是历史通道名，`ElectronTransport`（`ipc-transport.ts:25`）已 `@deprecated` 且未接线 |
| 6 | 后端路由 | `packages/backend/src/routes/search-routes.ts:19-50`，`:44-45` | `return results;` —— **结果数组原样返回，无包装、无字段裁剪** |
| 7 | 索引构建 | `content-search-service.ts:132-133`（`readFullMap`）→ `:137-140`（逐 `node.html_files` 文件） | **按文件建索引**：一个文件 = 一条 `IndexedDoc`，`id = ${nodeId}|${htmlFile}`（`:157`） |
| 8 | 文件读取 | `content-search-service.ts:141-154` | `validateSafePath` 拒绝 → `logWarn` 跳过；读失败 → `logWarn` 跳过 |
| 9 | 结果映射 | `content-search-service.ts:204-214` | 每条结果带 `nodeId / htmlFile / title / breadcrumb / snippet / score`，全局截断 `MAX_RESULTS = 20`（`:45`） |
| 10 | `html_files` 的来源 | `packages/backend/src/services/map-service.ts:313-318` | `readFullMap` 用**磁盘列举**覆盖 `html_files` 与 `html_file`（`findHtmlFiles` 非递归扫顶层 `*.html`，字母序，`html-files.ts:20-27`） |
| 11 | 前端类型 | `packages/frontend/src/services/api/search.ts:10-19` | **已有 `htmlFile: string`** |
| 12 | 结果落 store | `NodeSearch.tsx:286`（`contentResults` state）、`:322-325` | 直接 `setContentResults(res)`，**字段没丢** |
| 13 | **点击正文结果（断点）** | `NodeSearch.tsx:250-253` | `key={nodeId|htmlFile}` 还在（`:252`，说明作者知道有条目维度），但 **`onClick={() => onSelect(r.nodeId)}`（`:253`）把 `htmlFile` 丢了** |
| 14 | 回调签名（断点） | `NodeSearch.tsx:235` | `ContentResults({ results, onSelect }: { ...; onSelect: (nodeId: string) => void })` |
| 15 | 组件内转发 | `NodeSearch.tsx:396-398`（`handleSelect`）、`:519`（移动端）、`:640`（桌面端） | 两端共用同一个 `handleSelect`，只透传 `nodeId` |
| 16 | **最终处理（断点）** | `useLayoutState.ts:137-141` | `handleSearchSelect(nodeId)`：`setHighlightNodeIds([nodeId])` + `setSearchOpen(false)` + 移动端 `setMobileView("map")`；**不 openPageTab** |
| 17 | 后续打开页面 | `KnowledgeMap.tsx:1021`（📄 图标）→ `MobileLayout.tsx:118-132` / `DesktopLayout.tsx:173` → `useLayoutState.ts:550-566` | 用的是 `d.data.html_file`（**单数派生显示页**）→ 打开的是 A 页 |
| 18 | 派生规则 | `html-files.ts:36-41`（`pickPrimaryHtmlFile`） | `{nodeId}.html` 优先，否则字母序第一 |
| 19 | 页面路由（已支持按名打开） | `pages.ts:76-83`、`:29-32` | `GET /api/pages/:userId/:nodeId/:fileName`，`ROOT_FILE_NAME_REGEX = /^[a-zA-Z0-9_-]+\.[a-zA-Z0-9]+$/`（`:8`）；不含 `viz/` 时按根目录读 |
| 20 | 既有"按名打开"通路 | `MessageContent.tsx:28-42`（`appPagePathOf`）→ `ChatPanel` → `openPageTab`（`useLayoutState.ts:452-463`） | 聊天里的 `/api/pages/...` 链接**已经能打开任意具体文件**；本设计复用这条通路，不新增机制 |

### 1.2 一句话根因

> 后端按文件出条目**并**带了文件名；前端在 `NodeSearch.tsx:253` 把文件名丢掉，退化成"只定位节点"，
> 于是必然落到"打开派生显示页"这条语义上。**这是纯前端的语义丢失，不是后端缺字段。**

### 1.3 顺带确认的边界事实（写测试要用）

| 事实 | 依据 |
|---|---|
| 索引只扫**顶层** `*.html`，`viz/*.html` **永不进索引** | `html-files.ts:20-27`（非递归）；bug md §2.8-B |
| `node.json` 里声明、**磁盘上不存在**的文件**不会**产出条目 | `map-service.ts:313-318` 用磁盘列表覆盖 `html_files` |
| 磁盘上存在、但**不在** `node.json` 的文件**会**被索引 | 同上（覆盖方向是"磁盘 → 字段"） |
| 双后缀文件名（如线上的 `stevenson-replace-sun.html.html`）**会进索引，但页面路由会 400** | `pages.ts:8` 的正则要求"恰好一个点"；leftovers §4 记录该文件确实在磁盘上 |
| 桌面端打开任意文件的链路已通 | `PageViewer.tsx:57-111`：先试 `page:read` IPC，**`packages/electron/src` 下没有 `page:read` handler**（只有 `desktop:*` / `update:*`，见 `desktop-ipc.ts:47-86`、`auto-updater.ts:218-273`），`ipcRenderer.invoke` 会 reject（`preload.js:26-27`）→ `.catch(() => loadViaHttp())` → HTTP 取 `/api/pages/...` |
| 打开的新 tab 会被内容新鲜度轮询覆盖 | `useLayoutState.ts:427-433` + `usePageVersionPoller.ts:60-89` + `pageFileUrl.ts:12-20`（根目录文件名可解析） |
| 同一节点可能同时有"显示页 tab"和"命中页 tab" | `openPageTab` 只按 **URL 精确去重**（`useLayoutState.ts:454`），URL 不同即两个 tab —— 这是**有意行为** |

---

## 2. 目标行为（规范）

### BE-1｜点击"正文命中"条目（`search.contentHits` 区）

1. 关闭搜索面板（与 `handleSearchSelect` 同口径，`useLayoutState.ts:139`）。
2. `setHighlightNodeIds([nodeId])` —— 保留"地图上还能定位到它"的既有体验。
3. 打开 **命中文件**（不是显示页）对应的 tab：
   `url = /api/pages/${USER_ID}/${nodeId}/${htmlFile}`，tab 标题 `result.title || node.label || t("layout.learningPage")`。
   - `ContentSearchResult.title` 是**命中页**的 `<title>`（`content-search-service.ts:155-160` 提取），语义上比节点标签更贴近"你搜到的那一页"。
4. 桌面端：`activeTabId` 切到该 tab（`openPageTab` 内部已 `setActiveTabId`，`useLayoutState.ts:460`）→ `DesktopLayout.tsx:189-199` 直接渲染 `PageViewer`。
5. 移动端：`setMobileView("pages")` + `setMobileSelectedPageId(tabId)` → `MobileLayout.tsx:177-194` 全屏渲染该页；返回后回到 tab 网格。
6. 命中文件不可用 → 按 **BE-2** 降级。

### BE-2｜降级判定（按顺序，纯函数 + 一次可选异步确认）

| # | 条件 | 行为 | 依据 |
|---|---|---|---|
| 1 | `htmlFile` 合法 且 在 `nodes[nodeId].html_files` 中 | **直接打开命中文件**（零网络开销） | 正常路径 |
| 2 | `htmlFile === nodes[nodeId].html_file`（恰是显示页） | 直接打开（不做"疑似漂移"判断，避免误报） | 显示页由磁盘派生，二者一致 |
| 3 | `htmlFile` 不在 `html_files`、或名字不合法（双后缀 / 含 `/` / 无扩展名）、或 `html_files` 字段缺失 | **异步确认一次**（oracle 选型见 §5.4 与 **§9.5.2**，默认 `apiGetPageVersions`；归档方案落地后改用**页面路由探测**） |
| 3a | 确认返回"存在" | 打开命中文件（浏览器侧地图快照陈旧，文件其实在） | |
| 3b | 确认返回"不存在" | 走 #4 | |
| 3c | 确认请求**失败/超时** | **fail-open**：打开命中文件（宁可看到 404，也不要打开错误的页） | |
| 4 | 文件确实不可用，但节点有显示页 `html_file` | 打开显示页 + 非阻塞提示：`「{requested}」已不存在或已归档，已为你打开该节点的显示页` | bug md §12.7 的归档方案落地后，本条是主要降级路径 |
| 5 | 文件确实不可用，且节点**无任何页面** | 不打开 tab，只高亮 + 提示"该节点暂无页面" | |
| 6 | 节点已从地图消失（`nodes[nodeId] === undefined`） | 不打开 tab + 提示"节点已不存在"，并 `refreshMap()` | 防止点了陈旧结果后界面卡在空白 |

> **已知残余**（建议接受，写进文档即可）：若"文件被删除"与"点击"之间的窗口内**浏览器地图快照也还没刷新**，
> 则 #1 判定通过 → 打开 → 服务端 404，`PageViewer` 的 iframe 显示后端 404 页。
> 这是"打开一个明确报错的页"，不是"打开错误的页"，可接受；若要根除，把确认步骤改成**每次点击都确认**（多 1 次请求，见 §5.4 方案 b）。

### BE-3｜"标题搜索"与"内容搜索"的行为差异（**必须保持**）

| 维度 | 标题搜索（`search.titleHits`） | 内容搜索（`search.contentHits`） |
|---|---|---|
| 数据源 | 前端内存里的节点数据（`getNodesForSearch()`） | 后端**按文件**全文索引 |
| 结果结构 | `TitleResult`（`NodeSearch.tsx:20-27`）—— **没有 `htmlFile`** | `ContentSearchResult` —— **有 `htmlFile`** |
| 结果粒度 | 一个节点一条 | **一个页面文件一条**（同节点多文件 = 多条） |
| 点击行为 | 高亮节点 + 关面板 + 移动端回地图（`useLayoutState.ts:137-141`）——**本次不改** | **打开该条命中所在的具体文件**（本次新增） |
| 回车键 | 只作用于标题结果（`NodeSearch.tsx:376-380`）——**本次不改** | 无（正文区不参与键盘高亮索引，见 `:368` 用的是 `results.length`） |

> 为什么标题搜索不一起改成"打开页面"：用户搜节点名的意图是"在地图上找到这个知识点"，
> 与"打开我搜到的那一段正文所在的页"是两类意图；一起改会让"回车只是定位"变成"回车跳走"，属于扩大改动面。
> 是否后续统一，见 §11 待确认-1。

---

## 3. 目标数据流（改动后）

```
用户点击正文命中条目
  │  NodeSearch.tsx:250-253  onSelect(r)                ← 改动点 F3（回传整条结果）
  ▼
NodeSearch.handleContentSelect(r)                        ← 新增 F4
  │  onSelectContent ? onSelectContent(r) : onSelectNode(r.nodeId)   ← 兼容回退
  ▼
useLayoutState.handleSearchContentSelect(r)              ← 新增 F6
  │  setHighlightNodeIds([r.nodeId]); setSearchOpen(false)
  ├─ resolveSearchOpenTarget({ node, htmlFile })          ← 新增纯函数 F5
  │     ├─ open-hit        → 直接开
  │     ├─ confirm-hit     → apiGetPageVersions(...) → applyConfirmResult(...)  ← 新增纯函数 F5
  │     ├─ fallback-display→ 开显示页 + notice
  │     └─ no-page         → 只高亮 + notice（节点消失时 refreshMap）
  ▼
openPageTab(`/api/pages/${USER_ID}/${nodeId}/${htmlFile}`, title) → 返回 tabId   ← 改动点 F7
  ├─ 桌面：setActiveTabId(tabId)  → DesktopLayout.tsx:189-199 渲染 PageViewer
  └─ 移动：setMobileView("pages") + setMobileSelectedPageId(tabId) → MobileLayout.tsx:177-194
  ▼
PageViewer 拉 /api/pages/{user}/{node}/{file}
  ├─ server 模式：iframe / fetch 相对路径
  └─ desktop 模式：page:read IPC 失败 → loadViaHttp()（PageViewer.tsx:85-104）→ 后端 pages.ts:76-83 读该文件
```

---

## 4. 改动清单（`file:line` + 类型/函数 + 要点）

### 4.1 后端：**不改生产代码**

| # | 结论 | 依据 |
|---|---|---|
| B1 | `ContentSearchResult.htmlFile` **已存在**，无需新增字段 | `content-search-service.ts:24-33`（`htmlFile` 在 `:26`） |
| B2 | 路由**原样返回**，无需改 | `search-routes.ts:44-45` |
| B3 | 排序/去重语义 **保持现状**：一条结果 = 一个 `(nodeId, htmlFile)`；**不按节点去重**；`MAX_RESULTS = 20` 全局截断 | `content-search-service.ts:45`、`:204`。理由：多文件节点的两条命中正文不同，按节点去重会丢信息；多文件节点占用 2 个名额是可接受的代价 |
| B4 | 可选（**不建议**）：给结果加 `isDisplayPage` 字段 | 前端可用 `nodes[nodeId].html_file === htmlFile` 自算；加字段=改 API 形状，收益为零 |
| B5 | 仅**补测试**（见 §6.1） | |

> **明确不做**：不改 `readFullMap` 的派生规则、不改 `html_files` 语义、不 bump `CURRENT_DATA_VERSION`、不写 migrator —— 本设计不触碰任何持久化字段。

### 4.2 共享层（`packages/shared`）：**不改**

- `KnowledgeNodeSchema.html_files`（`packages/shared/src/schemas/map.ts:128`）已存在，前端 `FullMapData.nodes` 的
  `KnowledgeNode & { has_html, html_file? }`（`packages/frontend/src/services/api/types.ts:7-9`）**因此天然带 `html_files: string[]`**，
  降级判定所需的类型信息**不需要任何改动**即可用。

### 4.3 前端：改动清单

| # | 文件:行 | 类型/函数 | 要点 |
|---|---|---|---|
| F1 | `packages/frontend/src/components/NodeSearch/NodeSearch.tsx:11-18` | `NodeSearchProps` | 新增 `onSelectContent?: (r: ContentSearchResult) => void`；注释写明"不传时正文命中回退为 `onSelectNode(nodeId)`（向后兼容）" |
| F2 | `NodeSearch.tsx:235` | `ContentResults` props | `onSelect: (nodeId: string) => void` → `onSelect: (r: ContentSearchResult) => void`（把整条结果交给上层） |
| F3 | `NodeSearch.tsx:250-253` | `ContentResults` 渲染 | `onClick={() => onSelect(r)}`；`key` 保持 `${r.nodeId}\|${r.htmlFile}`（`:252` 不动） |
| F4 | `NodeSearch.tsx:396-398` + `:519` + `:640` | `handleContentSelect` | 新增：`const handleContentSelect = (r) => onSelectContent ? onSelectContent(r) : onSelectNode(r.nodeId);`，两处 `<ContentResults onSelect={handleContentSelect} />`（移动端 `:519`、桌面端 `:640` 同一函数，**天然双端一致**） |
| F5 | **新文件** `packages/frontend/src/components/Layout/search-open-target.ts` | `resolveSearchOpenTarget()` / `applyConfirmResult()` / `isValidRootPageFileName()` | 纯函数、无 React、无 IO。`isValidRootPageFileName` 镜像 `packages/backend/src/routes/pages.ts:8`，注释双向互指；`resolveSearchOpenTarget` 输出 BE-2 表的 #1/#2/#3/#4/#5/#6 判定 |
| F6 | `packages/frontend/src/components/Layout/useLayoutState.ts:137-141` 之后 | `handleSearchContentSelect(result)` | **新增**（不动 `handleSearchSelect`）：高亮 + 关面板 + 解析目标 + 打开 + 移动端切页 + 降级提示；`:137` 的 `handleSearchSelect` 保持给标题搜索用 |
| F7 | `useLayoutState.ts:452-463` | `openPageTab(url, title?): string` | **返回值改为 tabId**：把 `const newId = \`page-${Date.now()}\`` **移出 `setTabs` 的 updater**（当前它在 updater 内部生成，React 严格模式下 updater 可能被执行两次），去重语义不变（URL 精确匹配，`:454`） |
| F8 | `useLayoutState.ts:550-566` | `handleNodePageOpen(...): string \| null` | 返回 tabId（`openPageTab` 的返回值）；对 `KnowledgeMap` 的 `onNodePageOpen?: (…) => void`（`KnowledgeMap.tsx:39`）**类型兼容**（TS 允许 `() => string` 赋给 `() => void`） |
| F9 | `useLayoutState.ts` | `searchNotice` state | `useState<string \| null>(null)` + 4s 自动清除（仿 `KnowledgeMap.tsx:99,649-651` 的 toast 计时器写法）；文案走 i18n |
| F10 | `useLayoutState.ts:756-866`（return） | 返回值 | 新增 `handleSearchContentSelect`、`searchNotice`、`setSearchNotice`（`:830` 的 `handleSearchSelect` 保留） |
| F11 | `packages/frontend/src/components/Layout/types.ts:147` 附近 | `LayoutViewProps` | 新增 `handleSearchContentSelect: (r: ContentSearchResult) => void;`、`searchNotice: string \| null;`、`setSearchNotice: (v: string \| null) => void;`；`openPageTab`（`:166`）签名补返回 `string`、`handleNodePageOpen`（`:173`）补返回 `string \| null` |
| F12 | `packages/frontend/src/components/Layout/SharedOverlays.tsx:243-249` | `<NodeSearch ... />` | 追加 `onSelectContent={handleSearchContentSelect}`；并在 `:199-222`（revert warnings toast）之后**同款式**加一个 `searchNotice` toast（`data-testid="search-notice"` 便于测试） |
| F13 | `useLayoutState.ts`（F6 内） | 移动端分支 | `const tabId = handleNodePageOpen(nodeId, htmlFile, title); if (isMobile && tabId) { setMobileView("pages"); setMobileSelectedPageId(tabId); }` —— 与 `handlePlanGotoNode`（`:583-589`）同口径，但**用返回值而不是 `tabs.find(...)`**（后者在闭包里是陈旧值，见 R4） |
| F14 | `packages/frontend/src/i18n/zh-CN.json`（`search` 段，`:370-390`）、`zh-TW.json`（`contentHits` 在 `:370`）、`en-US.json`（`contentHits` 在 `:401`） | i18n | 三个 locale 各加 2 个键：`search.openFallbackNotice`（`{{file}}` 占位）、`search.noPageNotice`。**三语言必须齐全**，参照 `packages/frontend/src/i18n/i18n-ask-timeout.test.ts:1-30` 的 parity 写法补一条断言 |
| F15（可选） | `packages/frontend/src/hooks/pageFileUrl.ts` | `buildPageUrl(userId, nodeId, file)` | 收敛三处手写模板：`useLayoutState.ts:564`、`:586`、`MobileLayout.tsx:128`，避免本改动再添第四处 |
| F16（可选） | `packages/frontend/src/components/Layout/MobileLayout.tsx:118-132` | `onNodePageOpen` 包装 | 改用 `handleNodePageOpen` 的返回值替代 `tabs.find(...)`（`:124-131`），顺带修掉"首次开页时因闭包陈旧而选不中 tab"的既有小瑕疵 |

> **不新增依赖、不新增路由、不改 transport、不改 `TabBar`/`PageViewer` 的参数形状**。

---

## 5. 关键设计细节

### 5.1 `search-open-target.ts`（F5）签名

```ts
import type { ContentSearchResult } from "../../services/api/index.js";

/** 节点在"能不能打开某页"这件事上的最小视图（来自 getNodesForSearch 的地图快照）。 */
export interface SearchTargetNodeView {
  label?: string;
  html_file?: string;
  html_files?: string[];
}

/** 与 packages/backend/src/routes/pages.ts:8 的 ROOT_FILE_NAME_REGEX 保持一致。 */
export function isValidRootPageFileName(name: string): boolean;

export type SearchOpenDecision =
  | { kind: "open-hit"; htmlFile: string }
  | { kind: "confirm-hit"; htmlFile: string; reason: "not-in-snapshot" | "invalid-name" | "unknown-snapshot" }
  | { kind: "fallback-display"; displayFile: string; requested: string }
  | { kind: "no-page"; requested: string; nodeGone: boolean };

export function resolveSearchOpenTarget(input: {
  node: SearchTargetNodeView | undefined;
  htmlFile: string;
}): SearchOpenDecision;

/** 异步确认结果的纯函数化吸收（version: string | null；ok=false 表示请求失败）。 */
export function applyConfirmResult(
  decision: Extract<SearchOpenDecision, { kind: "confirm-hit" }>,
  confirm: { ok: boolean; version: string | null },
  node: SearchTargetNodeView | undefined,
): SearchOpenDecision;
```

要点：
- 判定顺序严格按 BE-2 表：先看是不是显示页（`htmlFile === node.html_file`），再查 `html_files`，再查名字合法性，最后才 `confirm-hit`。
- `node.html_files` **不是数组**（旧载荷 / 历史预览树）→ `confirm-hit{reason:"unknown-snapshot"}`（不轻易降级）。
- `applyConfirmResult`：`ok === false` → `open-hit`（fail-open）；`ok && version !== null` → `open-hit`；`ok && version === null` → 有显示页则 `fallback-display`，否则 `no-page`。

### 5.2 `handleSearchContentSelect`（F6）骨架

```ts
const handleSearchContentSelect = useCallback((r: ContentSearchResult) => {
  setHighlightNodeIds([r.nodeId]);
  setSearchOpen(false);

  const nodes = knowledgeMapRef.current?.getNodesForSearch() ?? {};
  const node = nodes[r.nodeId];
  const decision = resolveSearchOpenTarget({ node, htmlFile: r.htmlFile });

  const openHit = (file: string) => {
    const tabId = handleNodePageOpen(r.nodeId, file, r.title || node?.label);
    if (isMobile && tabId) { setMobileView("pages"); setMobileSelectedPageId(tabId); }
  };

  switch (decision.kind) {
    case "open-hit": return openHit(decision.htmlFile);
    case "fallback-display":
      openHit(decision.displayFile);
      setSearchNotice(t("search.openFallbackNotice", { file: decision.requested }));
      return;
    case "no-page":
      if (decision.nodeGone) refreshMap();
      setSearchNotice(t("search.noPageNotice"));
      return;
    case "confirm-hit":
      void applyConfirm(decision);   // 异步：apiGetPageVersions 一次 → applyConfirmResult → 同一套 openHit / 提示
  }
}, [isMobile, handleNodePageOpen, refreshMap, t]);
```

`applyConfirm` 在 `useLayoutState` 内实现（不纯的那一半），失败时走 `applyConfirmResult({ ok: false, ... })` 的 fail-open 分支。

### 5.3 双端覆盖对照（CLAUDE.md「双套 UI 布局」）

| 层 | 桌面 | 移动 |
|---|---|---|
| 搜索组件 | `NodeSearch.tsx:526-657` 桌面分支用 `ContentResults`（`:640`） | `NodeSearch.tsx:401-523` 移动分支用同一个 `ContentResults`（`:519`）——**改一处两端生效** |
| 打开页面 | F6 里 `openPageTab` → `setActiveTabId` → `DesktopLayout.tsx:189-199` 渲染 `PageViewer` | F6 里额外 `setMobileView("pages")` + `setMobileSelectedPageId(tabId)` → `MobileLayout.tsx:177-194` |
| 降级提示 | `SharedOverlays.tsx` 的 toast（两端共用组件） | 同左（`isMobile` 时 `left:16; right:16`，仿 `:205-207`） |
| 需要测试的 | §6.2 的集成用例 1、2、6 | §6.2 的集成用例 3、4、5 |

### 5.4 三个可选加固（默认推荐 (a)，归档落地前先按 §9.5.2 复核）

- **(a) 同步判定 + 可疑时才确认**（默认推荐）：正常路径零网络开销；残余见 BE-2 的"已知残余"。
- **(b) 每次点击都确认**：把确认请求提到 `resolveSearchOpenTarget` 之前无条件调用。
  语义最简（服务端是唯一真相），代价是每次点击多 1 次请求（本地 <30ms，移动端差网络下更明显），
  且离线/后端抖动时必须 fail-open。**待确认-2**。
- **(c) 用"页面路由探测"当 oracle**（**归档方案并行时的正确解**，见 §9.5.2）：
  快路命中 `html_files` 就直接开；疑似时 `fetch(pageUrl, { method: "HEAD" })` 探测**同一条路由**（它带 archive fallback）。
  归档前后语义都正确，代价与 (b) 相近但只在疑似分支发生。

---

## 6. 测试用例清单（可直接落地）

> 命名遵循仓库既有风格（中文 `it(...)` 描述；bug 复现用 `BUG:` 前缀，修好后去掉）。
> 落地顺序按 CLAUDE.md 的 TDD Routine：先写这些用例 → 确认 RED（内容搜索相关的新用例会因"没有 onSelectContent / 打不开指定文件"而失败）→ 再改生产代码。

### 6.1 后端（**结论：后端不缺能力，测试用于锁死"按文件出条目 + htmlFile 正确"这个前提**）

**文件 A：`packages/backend/src/services/content-search-service.test.ts`**

前置重构（测试内）：把现有 `writeNode`（`:14-36`）抽出单文件版，新增多文件 helper：
`writeNodeWithFiles(nodeId, label, files: Record<string, string>, parent?)` —— 写多个 html + `html_files` 列出全部。

| # | `it(...)` | 断言要点 |
|---|---|---|
| B-1 | `it("多文件节点的每条结果带各自的 htmlFile，且不是显示页")` | 节点 `multi` 有 `multi.html`（正文含"第一页关键词"）与 `zz-extra.html`（正文含"第二页关键词"）；搜"关键词" → `results.length === 2`；`results.map(r => r.htmlFile).sort()` 深等于 `["multi.html","zz-extra.html"]`；两条的 `nodeId` 都是 `"multi"` |
| B-2 | `it("node.json 声明但磁盘不存在的文件不产出条目")` | 磁盘只写 `real.html`，`node.json.html_files = ["real.html","ghost.html"]` → 搜 `real.html` 里的词，结果 1 条且 `htmlFile === "real.html"`（锁死"索引跟随磁盘"这一事实，防止未来改动把 ghost 条目放出来） |
| B-3 | `it("非规范文件名（≠ {nodeId}.html）的结果仍带真实文件名")` | 节点 `poetry` 只有 `tang-poems.html` → 结果的 `htmlFile === "tang-poems.html"`（这就是"点开 B 页"的根因面） |
| B-4 | `it("同节点两条命中的 snippet 分别来自各自文件")` | 两个文件的正文放**不同的**特征句；断言两条结果的 `snippet` 各自含自己文件里的那句话（防正文串页） |
| B-5 | `it("内容搜索不返回 viz/ 子目录页面")` | 额外写 `nodes/multi/viz/demo.html`（含特征词）→ 结果里没有 `htmlFile` 含 `viz` 的条目（锁定 `html-files.ts:20-27` 的非递归行为） |

**文件 B：`packages/backend/src/routes/search-routes.test.ts`**（在现有 setup 里补 `import { pageRoutes } from "./pages.js"` 并 `await app.register(pageRoutes)`；`config.dataDir` 的 monkey-patch 对 `pages.ts:37` 同样生效，已确认 `pages.ts` 是延迟读 `config.dataDir`）

| # | `it(...)` | 断言要点 |
|---|---|---|
| B-6 | `it("搜索结果的 htmlFile 能拼出可访问的页面 URL（搜索→打开闭环）")` | `GET /api/search/.../content?q=特征词` → 取 `body[0]` → 用 `body[0].nodeId` + `body[0].htmlFile` 拼 `GET /api/pages/${USER_ID}/${nodeId}/${htmlFile}` → `statusCode === 200`，响应体含该文件独有的特征串 |
| B-7 | `it("多文件节点：非显示页条目也能 200，且内容是那一页（不是显示页）")` | 对 B-1 的双文件节点，取 `htmlFile !== \`${nodeId}.html\`` 的那条 → 拼 URL → 200 且响应体含"第二页关键词"、不含"第一页关键词" |
| B-8 | `it("双后缀文件名走页面路由 400 —— 前端必须预先降级")` | `GET /api/pages/${USER_ID}/n/stevenson-replace-sun.html.html` → `statusCode === 400`（锁死 `pages.ts:8,30-32`；这正是 BE-2 需要 `isValidRootPageFileName` 的理由） |
| B-9 | `it("文件名不在磁盘时页面路由 404")` | `.../multi/missing.html` → 404（降级确认分支依赖这条语义） |

> 现有 `search-routes.test.ts:125`（`多 html_files 节点 → 每个文件独立条目`）与
> `content-search-service.test.ts:63-190` 的既有用例**保留不动**，作为回归。

### 6.2 前端

**文件 C（新）：`packages/frontend/src/components/Layout/search-open-target.test.ts`**（纯函数，表驱动，最快最稳）

| # | `it(...)` | 断言要点 |
|---|---|---|
| F-1 | `it("命中文件仍在 html_files 中 → open-hit")` | `{ kind:"open-hit", htmlFile }` |
| F-2 | `it("命中文件不在 html_files 中 → confirm-hit(not-in-snapshot)")` | |
| F-3 | `it("文件名不合法（双后缀 / 含斜杠 / 无扩展名）→ confirm-hit(invalid-name)")` | 三个 case 用 `it.each` 或三次断言：`a.html.html`、`viz/x.html`、`plainname` |
| F-4 | `it("html_files 字段缺失（旧载荷）→ confirm-hit(unknown-snapshot)")` | |
| F-5 | `it("命中文件恰为显示页 → open-hit（不做误报）")` | `html_file === htmlFile`，且 `html_files` 里不含它（模拟陈旧快照）→ 仍 `open-hit` |
| F-6 | `it("节点已不存在 → no-page(nodeGone=true)")` | |
| F-7 | `it("节点无任何页面 → no-page(nodeGone=false)")` | |
| F-8 | `it("确认返回 null 且有显示页 → fallback-display")` | `applyConfirmResult(confirm-hit, { ok:true, version:null }, node)` → `fallback-display{displayFile, requested}` |
| F-9 | `it("确认返回 null 且无显示页 → no-page")` | |
| F-10 | `it("确认请求失败 → open-hit（fail-open，不退化成打开别的页）")` | `{ ok:false }` → `open-hit` |
| F-11 | `it("确认返回非 null → open-hit（快照陈旧，文件其实在）")` | `{ ok:true, version:"123-456" }` |

**文件 D（扩展）：`packages/frontend/src/components/NodeSearch/NodeSearch.test.tsx`**

复用现有脚手架：`mobile` 开关（`:23-26`）、`onSearchContent` mock 返回带 `htmlFile` 的结果（`:54-56` 已具备）、`DEBOUNCE_MS=150` → `waitFor(..., { timeout: 1000 })`。

| # | `it(...)` | 断言要点 |
|---|---|---|
| F-12 | `it("桌面端：点击正文命中 → onSelectContent 收到整条结果（含 htmlFile）")` | 结果 `{nodeId:"multi", htmlFile:"zz-extra.html", ...}`；`expect(onSelectContent).toHaveBeenCalledWith(expect.objectContaining({ nodeId:"multi", htmlFile:"zz-extra.html" }))`；`expect(onSelectNode).not.toHaveBeenCalled()` |
| F-13 | `it("移动端：点击正文命中 → onSelectContent 收到整条结果（含 htmlFile）")` | `mobile = true` 后同上（覆盖 `:401-523` 分支） |
| F-14 | `it("未传 onSelectContent → 正文命中回退 onSelectNode(nodeId)（向后兼容）")` | 不传 `onSelectContent`，点击正文标题 → `onSelectNode` 收到 `"math-fragment"`（**这就是现有 `:152-175` 用例的语义**，保留并改名即可，见 §6.4） |
| F-15 | `it("标题命中只走 onSelectNode，不触发 onSelectContent")` | 输入命中节点 label 的词 → 点标题行（`data-search-item`）→ `onSelectNode` 收到 nodeId；`onSelectContent` **未被调用** |
| F-16 | `it("回车选中标题结果只走 onSelectNode")` | `fireEvent.keyDown(window, { key:"Enter" })`（`:376-380` 路径）→ 同上（可选，但能锁死"Enter 不被正文结果劫持"） |

**文件 E（新）：`packages/frontend/src/components/Layout/Layout.search-open.test.tsx`**（布局级集成；照抄 `Layout.mobile.test.tsx` 的 mock 策略）

必须的脚手架差异（否则用例无效）：
1. `vi.mock("../../services/api/index.js", ...)` 里**必须补** `apiSearchContent: vi.fn()` 与 `apiGetPageVersions: vi.fn()`（现有 `Layout.mobile.test.tsx:108-133` 的 api mock **没有** `apiSearchContent`）；同时 `refreshMap` 相关依赖 `apiGetMapRevision` 已在 mock 中。
2. `KnowledgeMap` 的 stub **必须通过 `useImperativeHandle` 暴露 `getNodesForSearch()`**（现有 `createStub`（`:33-42`）丢弃 ref，`knowledgeMapRef.current` 为 null → 降级判定会永远走 `no-page`，用例会假绿/假红）。新文件里自建：
   ```tsx
   const FAKE_NODES = {
     multi: { id:"multi", label:"多页", parent:"root", html_files:["multi.html","zz-extra.html"], html_file:"multi.html", has_html:true, /* … */ },
   };
   vi.mock("../KnowledgeMap/KnowledgeMap.js", () => ({
     KnowledgeMap: React.forwardRef(function Stub(props, ref) {
       mockProps["KnowledgeMap"] = props;
       React.useImperativeHandle(ref, () => ({
         getNodesForSearch: () => FAKE_NODES,
         zoomToNode: vi.fn(), getLocalGuidance: () => null, updateNodeGuidance: vi.fn(),
       }));
       return React.createElement("div", { "data-testid": "KnowledgeMap" });
     }),
   }));
   ```
3. 打开搜索面板的方式：`act(() => { fireEvent.keyDown(window, { key:"k", ctrlKey:true }); })`（`useLayoutState.ts:150-160` 的 Ctrl/Cmd+K）。
4. 断言目标：`mockProps["PageViewer"].url`（范式见 `Layout.mobile.test.tsx:609-613`）、`mockProps["TabBar"].tabs`。

| # | `it(...)` | 断言要点 |
|---|---|---|
| F-17 | `it("桌面端：点击正文命中 → 打开命中文件的 PageViewer，而不是显示页")` | 输入 → 等 `apiSearchContent` 被调用 → 点正文结果 → `mockProps.PageViewer.url === "/api/pages/test-user/multi/zz-extra.html"`（**关键：不是 `multi.html`**）；`mockProps.TabBar.tabs` 含该 url；地图容器 `display === "none"`（`DesktopLayout.tsx:167`） |
| F-18 | `it("桌面端：命中文件恰为显示页 → 打开该文件，不出现降级提示")` | 结果 `htmlFile = "multi.html"` → `PageViewer.url` 是 `multi.html`；`screen.queryByTestId("search-notice")` 为 null |
| F-19 | `it("移动端：点击正文命中 → 切到 pages 视图并全屏打开命中文件")` | `device:"mobile"`，同 F-17 的点击 → 地图容器 `display === "none"`；`mockProps.PageViewer.url === ".../zz-extra.html"`；此时 `TabBar` 不渲染（`MobileLayout.tsx:177-208` 的互斥） |
| F-20 | `it("移动端：命中文件已不可用 → 打开显示页并给出提示")` | `FAKE_NODES` 的 `html_files` **不含**该文件 + `apiGetPageVersions` mock 返回 `{ "multi/zz-extra.html": null }` → `PageViewer.url === ".../multi.html"`；`screen.getByTestId("search-notice")` 文本匹配 i18n 文案；`setSearchNotice` 4s 后自动清除（可选，用 fake timers） |
| F-21 | `it("移动端：确认请求失败 → 仍尝试打开命中文件（fail-open）")` | `apiGetPageVersions` mock reject → `PageViewer.url === ".../zz-extra.html"`，且无降级提示 |
| F-22 | `it("重复点击同一条命中 → 复用既有 tab，不新增")` | 连点两次 → `mockProps.TabBar.tabs` 长度不变、目标 url 只出现一次（锁 `useLayoutState.ts:454` 的 URL 去重） |
| F-23 | `it("标题结果点击行为不变：只高亮、开面板关闭、不打开 tab")` | 点标题行 → `mockProps.PageViewer` 未定义/未渲染；`mockProps.KnowledgeMap.highlightNodeIds` 含该 nodeId |

**文件 F（可选，新）：`packages/frontend/src/i18n/i18n-search-keys.test.ts`**

| # | `it(...)` | 断言要点 |
|---|---|---|
| F-24 | `it("search 新增文案三语言齐全")` | 遍历 `zh-CN / zh-TW / en-US` 的 `search.openFallbackNotice`、`search.noPageNotice` 均非空（写法照抄 `i18n-ask-timeout.test.ts:9-30`，否则某语言会显示原始 key） |

**若采用"页面路由探测"当 oracle（§9.5.2 方案 c，归档方案并行时的推荐解）**

把"确认"这一步做成可注入的函数（`type PageProbe = (url: string) => Promise<"ok" | "missing" | "error">`），
默认实现走 `fetch(pageUrl, { method:"HEAD" })`，测试注入假实现。F-20/F-21 的 mock 对象随之从 `apiGetPageVersions` 换成该 probe：

| # | `it(...)` | 断言要点 |
|---|---|---|
| F-25 | `it("探测返回 ok → 打开命中文件（含已归档但仍可访问的页）")` | probe → `"ok"` ⇒ `PageViewer.url` 是命中文件，且无降级提示（这是归档方案落地后的**主路径**，见 §9.5.2） |
| F-26 | `it("探测返回 missing → 降级到显示页并提示")` | probe → `"missing"` ⇒ 显示页 + notice |
| F-27 | `it("探测返回 error（网络失败）→ fail-open 打开命中文件")` | probe → `"error"` ⇒ `PageViewer.url` 是命中文件（不退化成打开别的页） |
| F-28 | `it("快路命中 html_files 时不发起探测请求")` | probe 是 `vi.fn()`，文件在 `html_files` 中 ⇒ `expect(probe).not.toHaveBeenCalled()`（锁"正常路径零额外请求"） |

### 6.3 是否需要 e2e / 打包态测试

| 类型 | 结论 | 理由 |
|---|---|---|
| 单元 + 集成（§6.1/§6.2） | **必需** | 逻辑全在纯函数 + 两个组件 + 一个 hook 返回值，测试成本最低、覆盖最实 |
| `packages/frontend/e2e/`（Playwright） | **不要求**（可选加固） | 该流程已被 D/E 两组覆盖（E 组断言了真实 Controller→tab→PageViewer 的 url）。若要做，新增 `packages/frontend/e2e/search-open-hit-file.spec.ts`：需要预置一个双文件节点 + 真后端，性价比低。**建议不做** |
| 打包态（`scripts/packaged-e2e/run.mjs` / `verify-packaged-app.sh`） | **不需要** | 未触碰任何"打包相关文件"（`build-bundle.ts` / `electron-builder.yml` / `main.ts` / `backend-process.ts` / `auto-updater.ts` / `server-main.ts` / 根 `package.json`）。**但要在 DEV 手工验证桌面模式**：desktop 打开任意文件的链路已核实为 HTTP 回落（§1.3），若将来有人补上 `page:read` IPC handler，需回归 `PageViewer.tsx:85-100` 这条分支 |

### 6.4 需要**修改**的既有测试（重要）

| 文件:行 | 现状 | 处理 |
|---|---|---|
| `NodeSearch.test.tsx:152-175`（`选中正文结果触发 onSelectNode 正确 nodeId`） | 断言点击正文结果 → `onSelectNode("math-fraction")` | **两种走法二选一**：① 走本设计的**兼容回退**（不传 `onSelectContent` 时行为不变）→ 该用例**保持绿色**，仅把名字改成"未传 onSelectContent → 正文命中回退 onSelectNode(nodeId)（向后兼容）"；② 若坚持正文命中一律不调 `onSelectNode` → 该用例必须改写为断言 `onSelectContent`。**推荐 ①**（把"改坏既有消费者"的风险降到零） |
| `Layout.mobile.test.tsx:108-133`（api mock） | 无 `apiSearchContent` / `apiGetPageVersions` | 若在该文件里加用例则必须补；**推荐新建 E 文件**（不动既有 750 行大文件） |
| `DesktopLayout.pin-docked.test.tsx:97,131` | `handleSearchSelect: () => {}` / `onSearchContent: async () => []` 桩 | 往 `LayoutViewProps` 加字段后，**该 props 工厂会因缺字段而 TS 报错** → 需补 `handleSearchContentSelect: () => {}`、`searchNotice: null`、`setSearchNotice: () => {}`（`makeProps` 在 `:30-135`） |

### 6.5 Smoke manifest 注意（易踩的静默坑）

- `scripts/smoke.manifest.json` 的 **frontend 数组（`:201-235`）里没有** `NodeSearch.test.tsx`、也没有 `Layout.mobile.test.tsx`
  → 它们当前落在 **smoke-slow**（`smoke-slow = 全量 − manifest`）。
- 新增文件（C/E，以及可选的 F）默认同样落 smoke-slow，**这是可接受的默认**。
- ⚠️ 若要把新文件加进 manifest：`scripts/test.mjs:98-102` 的 frontend 侧只做**字符串补集**，
  **没有像 backend 那样的存在性校验**（backend 的校验在 `packages/backend/scripts/run-tests.ts:147-169`）。
  也就是说 manifest 里写错路径**不会报错**，该文件会**既不在 smoke 也不在 smoke-slow 里跑**（静默漏测）。
  → 若新增 manifest 条目，务必同时跑一次 `node scripts/test.mjs smoke` 与 `smoke-slow` 确认它真的被执行。

---

## 7. 验证命令

> 本机 PATH 上的 `node` 是 v22.23.2（不合规），合规二进制：
> `C:\Users\HONOR\AppData\Local\nvm\v20.19.1\node.exe`。

### 7.1 本地（v20.19.1）

```powershell
# 0) 先确认版本（必须打印 v20.19.1）
$n20 = "$env:LOCALAPPDATA\nvm\v20.19.1\node.exe"
& $n20 --version

# 1) 单文件快速反馈（backend：node --test + tsx loader，与 run-tests.ts 的 spawn 形式一致）
cd D:\work_dir\knowledge_map\packages\backend
& $n20 --import tsx --test src/services/content-search-service.test.ts src/routes/search-routes.test.ts

# 2) 单文件快速反馈（frontend：vitest 必须用 v20 跑；root node_modules 里有 vitest.mjs）
cd D:\work_dir\knowledge_map\packages\frontend
& $n20 ..\..\node_modules\vitest\vitest.mjs run src/components/NodeSearch/NodeSearch.test.tsx
& $n20 ..\..\node_modules\vitest\vitest.mjs run src/components/Layout/search-open-target.test.ts src/components/Layout/Layout.search-open.test.tsx

# 3) 全量编译（shared 先，否则 backend/frontend 引用旧 dist）
cd D:\work_dir\knowledge_map
& $n20 node_modules\typescript\bin\tsc -b packages\shared
& $n20 node_modules\typescript\bin\tsc -b packages\frontend --force   # 或用各包 npm run build
npm run build -w @knowledge-world/shared
npm run build -w @knowledge-world/frontend

# 4) 项目级套件（CLAUDE.md 规定姿势；实测 smoke ≈ 3 分钟、pre-commit ≈ 9 分钟）
& $n20 scripts/test.mjs smoke
& $n20 scripts/test.mjs pre-commit
```

> 单文件命令的取舍说明：`scripts/test.mjs` 只接受 target（`scripts/test.mjs:63-65`），不支持文件过滤；
> `packages/backend/scripts/run-tests.ts` 同样没有文件参数（只有 `--scope` / `--real-mode` / `--test-concurrency`，`:40-51`）。
> 因此上面用"显式 v20 二进制 + 直接调测试框架"的方式做单文件反馈。

### 7.2 DEV 环境手工验证（构造一个双文件节点）

按 CLAUDE.md 的 DEV 定义：项目根执行 `bash scripts/start.sh`（Windows CMD：`scripts\start.bat`），
前端 `http://localhost:5173`，后端 `http://localhost:3001`，数据目录 `packages/backend/data/default/`。

**步骤 1：造数据（最小、不消耗 LLM）**

```powershell
$root = "D:\work_dir\knowledge_map\packages\backend\data\default"
$dir  = Join-Path $root "nodes\dev-multipage-demo"
New-Item -ItemType Directory -Force $dir | Out-Null
New-Item -ItemType Directory -Force (Join-Path $dir "viz") | Out-Null

# ① 显示页（规范名）
'<html><head><title>DEMO 显示页</title></head><body><p>KWSEARCH1234 出现在显示页</p></body></html>' |
  Set-Content -Encoding UTF8 (Join-Path $dir "dev-multipage-demo.html")
# ② 非显示页（字母序在规范名之后，天然不抢绑定）
'<html><head><title>DEMO 第二页</title></head><body><p>KWSEARCH1234 出现在第二页，这一页才是重点</p></body></html>' |
  Set-Content -Encoding UTF8 (Join-Path $dir "zz-extra.html")
# ③ viz 页（验证"不进索引"）
'<html><body><p>KWSEARCH1234 viz</p></body></html>' |
  Set-Content -Encoding UTF8 (Join-Path $dir "viz\demo.html")
```

`node.json`（`html_files` 列全；注意 `readFullMap` 会用磁盘列举覆盖它，所以两个文件只要在磁盘上就会被索引）：

```json
{ "id": "dev-multipage-demo", "label": "双文件演示", "parent": "root",
  "status": "unvisited", "children": [], "relations": [], "level": "general",
  "tags": [], "node_type": "knowledge",
  "html_files": ["dev-multipage-demo.html", "zz-extra.html"] }
```

并把该节点登记进 `map.json` 的 `root.children`（`[{ "id": "dev-multipage-demo", "label": "双文件演示", "ref": "nodes/dev-multipage-demo/node.json" }]`）
—— 否则 `readFullMap` 遍历不到它（`map-service.ts:328-330`）。

> 备选（用产品自身路径造数据，消耗 LLM）：让 agent `create_node` 建节点，再
> `update_node(html=..., html_filename="zz-extra")` 造第二个文件。注意 `update_node` 的缺省文件名已改为"复用当前主文件"，
> 显式传新名字时若会抢走显示页会被 guard 拦（需要 `switch_display_page: true` 或取字母序靠后的名字）——
> 手工造数据更可控，推荐。

**步骤 2：核心链路（桌面端）**

1. 刷新 `http://localhost:5173`（或侧边栏"手动刷新"）。
2. `Ctrl+K` 打开搜索 → 输入 `KWSEARCH1234` → 确认"正文搜索"勾选。
3. 期望：正文命中区出现 **2 条**（`multi.html` / `zz-extra.html` 对应两页），**不含 viz 那条**。
4. 点**第二条**（第二页）：
   - 期望：新开 tab 且**立即显示第二页**内容（页面标题 `DEMO 第二页`）；
   - 用 DevTools Elements 核对 `iframe` 的 `src`（或 tab 的 URL）是
     `/api/pages/default/dev-multipage-demo/zz-extra.html`，**不是** `dev-multipage-demo.html`。
5. 点第一条（显示页）→ 期望：新开第二个 tab，指向 `dev-multipage-demo.html`（同节点两 tab 并存是**有意行为**）。
6. 再点一次第二条 → 期望：**不新增 tab**，直接切回那个既有 tab（URL 去重）。

**步骤 3：移动端**

1. DevTools 设备模拟（viewport ≤ 767px 或 UA 含 `Mobile`）刷新。
2. `Ctrl+K`（或顶栏搜索图标）→ 搜 `KWSEARCH1234` → 点第二页那条。
3. 期望：**自动切到 pages 视图并全屏展示第二页**（不是停在 tab 网格、也不是回地图）。
4. 点返回 → 期望：tab 网格里能看到"DEMO 第二页"这个 tab，可再次进入。

**步骤 4：降级路径（关键）**

1. 搜索并保持结果面板**不关闭**。
2. 删除磁盘上的 `zz-extra.html`。
3. 等地图轮询刷新一次（`useMapSyncPoller`，约数秒）或在侧边栏点"手动刷新"——
   **这一步是必须的**：降级判定读的是浏览器里的地图快照 `html_files`，快照没刷新就仍会尝试打开（见 BE-2"已知残余"）。
4. 点那条**陈旧**的第二页结果 → 期望：打开**显示页**（`dev-multipage-demo.html`）+ 底部出现提示 toast（含文件名与"已不存在/已归档"字样）。
5. 再搜一次 `KWSEARCH1234` → 期望：条目只剩 1 条（索引每次重建，读磁盘）。

**步骤 5：回归（标题搜索行为不变）**

1. 搜"双文件演示" → 出现"节点标题"命中。
2. 点它（以及按回车）→ 期望：**只高亮节点 + 面板关闭 + 回到地图**，不打开任何 tab（与本改动前一致）。

**步骤 6：日志与网络核对**

- `data/logs/backend.log`（`start.sh` 启动时）不应出现新增的
  `content-search: path guard rejected` / `content-search: skipping unreadable html`（`content-search-service.ts:144,152`）。
- Network 面板：点击正文结果**正常路径**不应产生 `/api/pages/{user}/versions` 请求（只有可疑分支才确认）。

---

## 8. 风险与回滚

| # | 风险 | 影响 | 缓解 |
|---|---|---|---|
| R1 | 改到既有消费者：`handleSearchSelect` 还被"标题搜索"使用（`SharedOverlays.tsx:247`） | 可能改坏标题搜索 | **新增独立回调** `handleSearchContentSelect`，`handleSearchSelect` 一行不改；正文命中回调采用"不传 `onSelectContent` 即回退 `onSelectNode`"的兼容签名；F-15/F-16/F-23 三个用例锁死 |
| R2 | 降级误判（地图快照比磁盘旧）→ 把能打开的页降级成显示页 | 体验回退（打开的不是命中页） | 可疑分支先做一次服务端确认（BE-2 #3）；确认请求失败时 **fail-open**；F-11/F-9/F-10 覆盖 |
| R3 | 与 §12.7 / `2026-09-19-html-archive-design.md` 的归档方案冲突：归档后文件**不在** `html_files`（`/versions` 也返回 `null`）但**仍可经路由 fallback 打开** | 归档落地后本降级会误判为"不可用" | **见 §9.5.2**：确定 oracle = **页面路由本身**（`html_files` 只作快路提示），并要求归档方案把 `/versions` 做 fallback-aware（待确认-9）。判定仍收敛在 `resolveSearchOpenTarget` / `applyConfirmResult` 两个纯函数里，切换 oracle 只改一处 |
| R4 | 移动端"打开后选不中 tab"：`handlePlanGotoNode`（`useLayoutState.ts:583-589`）用 `tabs.find(...)` 读的是陈旧闭包，首次开页会落空 → 用户停在 tab 网格 | 移动端"点了像没反应" | F6 用 `openPageTab` 的**返回值**（F7/F8）而非 `tabs.find`；F-19/F-22 覆盖；F16 顺手把 `MobileLayout.tsx:124-131` 也改成返回值 |
| R5 | `openPageTab` 的 `page-${Date.now()}` 在 `setTabs` 的 updater **内部**生成（`:459`），React 严格模式下 updater 可能被重复执行 | tab id 与 `activeTabId` 不一致的边缘情况 | F7 把 id 生成移到 updater 之外，并在 updater 内保留"URL 已存在则不改"的守卫 |
| R6 | 同一节点两个 tab（显示页 + 命中页）同时存在 | 用户可能困惑 | **有意行为**：URL 才是 tab 的身份；不引入"按节点去重"（否则打开命中页会被显示页 tab 顶掉，等于 bug 复现）。写进文档 + F-22 只锁"同 URL 去重" |
| R7 | 双后缀等非法名（线上存量 `stevenson-replace-sun.html.html`） | 点开会 400 | `isValidRootPageFileName` 前置判定 → 降级到显示页；B-8 锁死后端 400 语义；真正的清理见 leftovers §4（不在本次范围） |
| R8 | 前端重复实现后端正则，未来漂移 | 前端误判 | `isValidRootPageFileName` 注释双向指向 `pages.ts:8`；可选：把它挪进 `packages/shared`（**待确认-4**）或干脆只用服务端确认（方案 b） |

**回滚**：本改动**纯前端**、不写任何数据、不改 schema、不改路由。
回滚 = `git revert <commit>`（或逐个 revert §9 的步骤提交），无需数据回滚、无需重启数据迁移。
新增 i18n 键与新增纯函数文件在回滚后成为死代码，无副作用。

---

## 9. 工作量估算与优先级（拆成可独立提交的步骤）

| 步 | 内容 | 交付 | 依赖 | 估时 | 优先级 |
|---|---|---|---|---|---|
| S1 | 新增 `search-open-target.ts` + `search-open-target.test.ts`（F-1 ~ F-11） | 纯函数 + 单测，**零行为变化** | — | 0.5h | P0 |
| S2 | `openPageTab` 返回 tabId、`handleNodePageOpen` 返回 tabId、`types.ts` 签名同步、`DesktopLayout.pin-docked.test.tsx:30-135` 的 props 工厂补齐 | 重构，**行为不变** | — | 0.5h | P0 |
| S3 | `NodeSearch.tsx` 新增 `onSelectContent`（F1~F4）+ `NodeSearch.test.tsx` 新增 F-12/F-13/F-15（F-14 由既有用例改名） | 组件层打通，**Layout 尚未接线**，兼容回退保证旧行为 | — | 1h | P0 |
| S4 | `useLayoutState` 的 `handleSearchContentSelect` + `searchNotice` + `types.ts` + `SharedOverlays.tsx` 接线与 toast + 3 语言 i18n（F6~F14） | **用户可见的修复** | S1,S2,S3 | 1h | P0 |
| S5 | 布局集成测试 `Layout.search-open.test.tsx`（F-17 ~ F-23） | 双端 + 降级 + 复用 tab 的端到端断言 | S4 | 1h | P1 |
| S6 | 后端补测试 B-1 ~ B-9（含 `pageRoutes` 注册的搜索→打开闭环） | 锁死"按文件出条目 + htmlFile 正确 + 非法名 400" | — | 0.5h | P1 |
| S7 | （可选）`MobileLayout.tsx:118-132` 改用返回值（F16） | 顺手修陈旧闭包 | S2 | 0.25h | P2 |
| S8 | （可选）`buildPageUrl` 收敛三处手写 URL（F15） | 减少模板重复 | — | 0.25h | P2 |
| S9 | 验证（本地 smoke + pre-commit + DEV 手工 6 步）+ 文档回写 bug md §9 第 8 条 | 证据 | S4,S5,S6 | 1h | P0 |
| S10 | （条件性，见 §9.5.2 / 待确认-9）把确认 oracle 从 `apiGetPageVersions` 换成**页面路由探测**（可注入 `PageProbe`），补 F-25~F-28 | 归档方案并行时的正确解 | S4 | 0.5h | P1（若归档同期落地则升为 P0） |

**合计**：核心 4–5h（S1–S6）+ 验证 1h；可选项 0.5h（S7/S8）+ 条件项 0.5h（S10）。
**提交建议**：S1/S2/S3/S4 各一个 commit（S4 为"用户可见修复"），S5/S6 一个 commit（测试补强），S7/S8 可各自独立或丢弃。

---

## 9.5 与并行文档 `2026-09-19-html-archive-design.md` 的关系（**重要更正**）

工作区里已有一份同日、同主题邻域的未跟踪文档 `plan/tmp/2026-09-19-html-archive-design.md`
（HTML 归档方案，bug md §2.8-C）。它与本设计**互补**，但其中**一处结论是错的**，实施前必须知情：

### 9.5.1 归档方案**不会**"顺带修掉"本 bug

该文档 §4.6 的表格里写：

> 内容搜索（正文）｜归档页**不再出条目**（…`content-search-service.ts:139`）。**连带修掉**"搜到 A 页、点开 B 页"的错配…｜不改代码

**这个"连带修掉"不成立**，理由三条（都可直接引它自己的章节反驳）：

1. 本 bug 的根因是**点击行为**（`NodeSearch.tsx:253` 丢掉 `htmlFile` → `useLayoutState.ts:137-141` 只高亮，**压根不打开任何页**），
   与"哪些文件被索引"无关。归档只改**索引输入**，一行都不碰点击路径 ⇒ 只要还有任何一个多页节点，**同一个 bug 原样复现**。
2. 多页节点**会继续存在**，这是该文档自己拍板的结果：
   - §4.3 明确 `update_node` **不自动归档**被换下的展示页（走 `switch_display_page: true` 换页后，旧页仍留在顶层）；
   - §3.3 明确"新增页面=新建节点"（方案 B）**只作为提示词建议**，因为 `combine_pages`（M3 刚落地）与 ZIP 导入保真**天然产生多页**；
   - §4.6 也承认归档是**逐节点、待用户确认**的存量清理（leftovers §4 的删除清单至今未执行）。
3. 归档的收益是**缩小**该 bug 的暴露面（少一类"非显示页还在索引里"的形态），**不是消除**它。两者是"数据整洁"与"交互正确"两件事，必须各自独立修。

> **因此**：本设计（前端点击开指定文件）应当**独立于**归档方案排期；不要因为"归档会修掉它"而把它挂在归档后面。
> 反过来，本设计**也修不掉**归档要解决的问题（多页数据整洁、老链接存活）——两者都要做。

### 9.5.2 本设计的"文件是否可用"判定要与归档方案对齐（会影响 §5.4 的选型）

归档方案 §3.1 定的机制是 **`nodes/{id}/archive/x.html` + 页面路由 fallback**：归档页**移出顶层但老 URL 仍 200**。
这带来一个必须提前处理的交互（**待确认-9**）：

| 事实（依据该文档） | 对本设计的影响 |
|---|---|
| 归档页仍可按规定名打开（§3.1 路由 fallback） | 只按"是否在 `html_files`"判定**会把仍能打开的归档页误判为不可用** |
| 该文档 §4.1.3 说"归档页 tab 版本恒 `null`" | 即 `POST /api/pages/:userId/versions`（`packages/frontend/src/services/api/pages.ts:16-35`）对归档页**返回 null** ⇒ 用它做 oracle 在归档落地后**会误降级** |
| 页面路由本身才带 fallback（§4.1） | **正确的 oracle 是页面路由本身** |

**修订后的推荐判定顺序**（比 §5.4 的 (a)/(b) 更稳，归档前后都正确）：

1. **快路**：`htmlFile` 合法 **且** 在 `nodes[nodeId].html_files` 中 → 直接打开（不发额外请求，覆盖 99% 场景；`htmlFile === node.html_file` 同样直接打开）。
2. **疑似**：不在 `html_files` / 名字非法 / `html_files` 缺失 → 用**同一路由**做一次探测：
   `fetch(pageUrl, { method: "HEAD" })`（Fastify 默认 `exposeHeadRoutes` 会为 GET 路由注册 HEAD，**待确认-9 需实测一次**；
   若不可用则退化为 GET + 丢弃 body，或读 `Content-Length`）。
   - `res.ok` → 打开命中文件（无论是"快照陈旧"还是"文件已归档但仍可访问"）；
   - `404/400` → 降级到显示页 + 提示；
   - 探测本身抛错 → **fail-open** 打开命中文件。
3. `POST .../versions` 仍可用于**其他**用途（tab 新鲜度轮询），但**不再作为本设计的可用性 oracle**。

> 若归档方案**先落地**且同时把 `/versions` 做成 fallback-aware（该文档 §4.1.3 的 P2 项），
> 那么 (2) 也可改用 `apiGetPageVersions`；但从"单一事实来源"角度，**页面路由探测**始终更正确（它测的就是"点下去会怎样"）。

---

## 10. 明确"不做"的事（防止扩大改动面）

1. 不改后端 `content-search-service.ts` / `search-routes.ts` 的**任何生产代码**（只加测试）。
2. 不改内容搜索的**排序 / 去重 / 截断**语义（不按节点去重、`MAX_RESULTS` 保持 20）。
3. 不改标题搜索的点击与回车行为。
4. 不给 `TabBar` / `PageViewer` 加"文件选择器"（多页导航入口的产品决策不在本设计内）。
5. 不做 §12.7 的归档方案（`nodes/{id}/archive/` + 路由 fallback）——但本设计的判定入口为它预留了单点修改位（R3）。
6. 不删线上存量多页文件、不清理 `stevenson-replace-sun.html.html`（leftovers §4/§5 单独排期）。
7. 不加全局通知系统（只在 `SharedOverlays` 加一个与既有 toast 同款式的小提示）。

---

## 11. 待确认

1. **标题搜索是否也要"打开页面"**？（若统一，`TitleResult` 需带 `html_file`，并把 `onSelectNode` 改为"高亮 + 打开显示页"。默认：不改。）
2. **降级确认的调用频率**：默认"仅可疑时确认一次"（`apiGetPageVersions`，正常路径零开销）；备选"每次点击都确认"（语义最简、每次多 1 次请求）。选哪个？
3. **与 §12.7 归档方案的接口**：归档后文件仍可经路由 fallback 打开（`2026-09-19-html-archive-design.md` §3.1），
   但 `/versions` 对它返回 `null`（同文档 §4.1.3）⇒ `apiGetPageVersions` 不能当 oracle。
   选：(i) 改用**页面路由探测**（推荐，见 §9.5.2 方案 c，归档前后都对）；(ii) 推动归档方案把 `/versions` 做成 fallback-aware 后再用 `apiGetPageVersions`；(iii) 让后端直接暴露"可打开文件清单"。选哪个？
4. **`isValidRootPageFileName` 的归属**：前端镜像一份（默认，改动最小）vs 挪进 `packages/shared` 双端共用（更彻底，但要动后端导入）。
5. **提示样式**：新加 `searchNotice` toast（默认，非阻塞）vs 直接用 `alert()`（与 `handleBatchDelete` 的写法一致，但打断体验）。
6. **tab 标题用哪一层**：命中页 `<title>`（`result.title`，默认）vs 节点 label（`node.label`）vs 两者拼接（如 `知识点名 · 第二页`）？
7. **`NodeSearch.test.tsx:152-175` 的处置**：走兼容回退保留（推荐）vs 改写为断言 `onSelectContent`。
8. **是否把新测试加入 `scripts/smoke.manifest.json`**（加进去要注意 §6.5 的静默漏测陷阱，且 frontend 侧无路径校验）。
9. **判定 oracle 的最终选型**（与归档方案耦合）：`apiGetPageVersions`（今天正确、归档后失效）vs **页面路由探测**（归档前后都正确，但需实测 Fastify 是否对 `GET /api/pages/...` 暴露 HEAD，`packages/backend/src/routes/pages.ts:76-83`）。
   建议：**先实测 HEAD**，可用就按 §9.5.2 的方案 (c) 实现；不可用则用 GET 探测（丢弃 body）或推动归档方案把 `/versions` 做成 fallback-aware。

---

## 附：核验用到的关键代码坐标（供 review 直接跳转）

```
后端
  packages/backend/src/services/content-search-service.ts:24-33   ContentSearchResult（含 htmlFile）
  packages/backend/src/services/content-search-service.ts:137-140 逐文件建索引
  packages/backend/src/services/content-search-service.ts:204-214 Top20 → 结果条目
  packages/backend/src/routes/search-routes.ts:44-45              原样返回
  packages/backend/src/routes/pages.ts:8,29-32,76-83              文件名正则 + 按名打开路由
  packages/backend/src/services/map/html-files.ts:20-27,36-41     非递归扫描 + 显示页派生
  packages/backend/src/services/map-service.ts:313-318            磁盘列表覆盖 html_files/html_file

前端（缺口）
  packages/frontend/src/components/NodeSearch/NodeSearch.tsx:235   ContentResults 回调签名
  packages/frontend/src/components/NodeSearch/NodeSearch.tsx:253   onClick 丢掉 htmlFile
  packages/frontend/src/components/Layout/useLayoutState.ts:137-141 handleSearchSelect 只高亮

前端（可复用的既有能力）
  packages/frontend/src/components/Layout/useLayoutState.ts:452-463 openPageTab（按 URL 去重）
  packages/frontend/src/components/Layout/useLayoutState.ts:550-566 handleNodePageOpen（按文件名开）
  packages/frontend/src/services/api/search.ts:10-19                前端类型已含 htmlFile
  packages/frontend/src/services/api/pages.ts:16-35                 apiGetPageVersions（存在性确认）
  packages/frontend/src/components/ChatPanel/MessageContent.tsx:28-42 appPagePathOf（既有按名打开先例）
```
