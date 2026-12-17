# 2026-07-09 — 搜索文件内容功能 实现计划

> 方案与调研见同目录 [2026-07-09-search-content-plan.md](./2026-07-09-search-content-plan.md)、[2026-07-09-search-content-research.md](./2026-07-09-search-content-research.md)。本文件是可执行实现计划。

## Context

知识地图现有"搜索节点"只搜 map.json 的 title（纯前端 `NodeSearch.tsx`），搜不到节点正文内容。用户（小朋友/家长）想搜"哪一页讲过分数"。新增"搜索文件内容"：后端读 `nodes/**/*.html` 提取纯文本，minisearch 全文检索，每次搜索全量重建内存索引（最简、永远准、首期规模 900KB 纯文本秒级可接受）。复用现有 NodeSearch UI 框架，加正文命中片段高亮 + 友好布尔 UI（同时包含/任一/精确整句）。不落盘、不增量、不碰 git、不做语义搜索。

## 现有可复用资产（探索确认）

- **遍历所有节点**：`MapService.readFullMap(userId)` → 返回 `nodes: Record<nodeId, { ...node, html_files: string[] }>`，html_files 已从磁盘枚举。不用自己遍历目录。见 [map-service.ts:300](packages/backend/src/services/map-service.ts#L300)。
- **HTML 文件读取 + 路径防护**：照 [pages.ts](packages/backend/src/routes/pages.ts) 模式，用 `isValidUserId`/`isValidNodeId`/`validateSafePath` + `req.log.warn/error`。
- **双模式适配链**：前端 `api.ts` → `transport.request(channel, { _url, ... })`；HTTP 侧走 `_url`（Fastify route），IPC 侧走 `channel`。见 [api.ts:263](packages/frontend/src/services/api.ts#L263)、[ipc-channels.ts](packages/electron/src/ipc-channels.ts)。
- **desktop IPC 直接调 service**：`ipc-handlers.ts` 直接 import `@knowledge-world/backend/dist/...`，主进程内直接调用 service（如 `MAP_READ_FULL` → `mapService.readFullMap`），不走 HTTP。见 [ipc-handlers.ts:65](packages/electron/src/ipc-handlers.ts#L65)。→ search IPC handler 同样直接调 search service。
- **NodeSearch UI 框架**：弹层/键盘导航/面包屑/双端适配/选中后 `setHighlightNodeIds` zoom 高亮，全在 [NodeSearch.tsx](packages/frontend/src/components/NodeSearch/NodeSearch.tsx)，集成于 [Layout.tsx:833](packages/frontend/src/components/Layout/Layout.tsx#L833)。
- **测试模式**：`node:test` + `Fastify().inject()` + `removeDirWithRetry` + monkey-patch `config.dataDir`。见 [pages.test.ts](packages/backend/src/routes/pages.test.ts)。

## 改动清单

### 1. 新增文本提取纯函数（backend，可单测）

**新文件** `packages/backend/src/services/content-extract.ts`（~120 行）

- `extractSearchableText(html: string): { title: string; headings: string; body: string }`
  - 剥 `<script>...</script>`、`<style>...</style>`（含带属性）
  - 提取 `<title>` → title
  - 提取 `<h1>~<h3>` 文本 → headings（拼一句，供字段加权）
  - 剥剩余 HTML 标签 → body
  - 剥 LaTeX：`$$...$$` / `$...$` 整段去掉
  - 压缩空白
- 纯函数，无 IO，无依赖（纯正则，不引 cheerio/jsdom）。可独立单测。

### 2. 新增 search service（backend）

**新文件** `packages/backend/src/services/content-search-service.ts`（~180 行）

- 依赖 minisearch（**新增 backend 依赖，触发打包链验证**，见 F 组测试）。
  - **已确认 minisearch 形态**（`npm view minisearch`）：v7.2.0，`dependencies = {}`（零运行时依赖），纯 JS 无 native，`type: module` 同时提供 CJS+ESM 双产物。→ 被 backend esbuild 内联进 backend.js bundle，不进 external、不进 node_modules 白名单。前端不引 minisearch（搜索在后端跑）。
- `class ContentSearchService`
  - 构造注入 `MapService`（复用 readFullMap）
  - `async search(userId, query, mode): Promise<SearchResult[]>`
    1. `mapService.readFullMap(userId)` 拿 nodes + html_files
    2. 对每个有 html 的节点，`fse.readFile` + `extractSearchableText`
    3. 建 minisearch 实例（字段 title/headings/body，title/headings 加权），中文 2-gram `processTerm`
    4. 按 mode（all/any/exact）构造查询：all=空格分词后 AND、any=OR、exact=整句单 token
    5. 查询 → 取 Top 20 → 对每条命中生成 snippet（命中词前后 ~30 字 + 标记）
    6. 丢弃索引实例（全量重建语义）
  - 返回 `[{ nodeId, htmlFile, title, breadcrumb, snippet, score }]`，breadcrumb 复用 nodes 的 parent 链回溯（逻辑同 NodeSearch 的 buildBreadcrumb）
- `nodeDir`/读文件走 path.join + validateSafePath 防穿越

### 3. 新增 HTTP route（backend）

**新文件** `packages/backend/src/routes/search-routes.ts`（~60 行，照 pages.ts 模式）

- `GET /api/search/:userId/content?q=分数&mode=all`
- query 校验：q 非空、mode ∈ {all,any,exact}（默认 all）
- 调 `contentSearchService.search(userId, q, mode)`
- `req.log.warn/error` + `reply.code()` 错误处理
- 在 [server-main.ts](packages/backend/src/server-main.ts) 或 app 聚合处注册（查 readFullMap 所在的 app 注册点对齐）

### 4. 新增 IPC channel + handler（electron）

- [ipc-channels.ts](packages/electron/src/ipc-channels.ts) 加 `CONTENT_SEARCH: "content:search"`
- [ipc-handlers.ts](packages/electron/src/ipc-handlers.ts) 加 handler：直接 import `ContentSearchService`，`mapService` 注入，调 `.search(userId, q, mode)`（与 HTTP route 共用 service，薄适配）

### 5. 前端 api 函数（frontend）

[api.ts](packages/frontend/src/services/api.ts) 加 `apiSearchContent(userId, q, mode, transport)` → `transport.request("content:search", { _url: "/api/search/:userId/content", ... })`

### 6. 前端 UI 改造

[NodeSearch.tsx](packages/frontend/src/components/NodeSearch/NodeSearch.tsx) 扩展：

- Props 加 `onSearchContent?: (q, mode) => Promise<ContentResult[]>`（由 Layout 注入 apiSearchContent）
- 搜索框下方加三个 toggle 按钮「同时/任一/整句」（默认"同时"）
- 输入防抖后：**并行**跑现有 `searchNodes(nodes, q)`（title 命中）+ `onSearchContent(q, mode)`（内容命中）
- 结果分两区：上区"节点标题命中"（现有）、下区"正文命中"（新，带 snippet 高亮）
- 选中正文结果 → 同样 `onSelectNode(nodeId)`（复用 zoom 高亮流程）
- 移动端/桌面端双分支都要改（CLAUDE.md 双端 UI 红线）

## 测试用例设计（专门一章，按此实现）

### A. content-extract 纯函数单测 — `content-extract.test.ts`

1. 剥 `<script>`（含 `postToHost`/`checkAnswers` 函数体）→ body 不含 `postToHost`/`function`
2. 剥 `<style>`（含 `.chopstick-air` CSS）→ body 不含 `.chopstick-air`/`{`/`}`
3. 提取 `<title>古诗介绍</title>` → title = "古诗介绍"
4. 提取 `<h1>`/`<h2>` → headings 含各标题文本
5. 剥 LaTeX `$\frac{1}{2}$` / `$$E=mc^2$$` → body 不含 `frac`/`mc^2`/`$`
6. 压缩空白 → 连续空白变单空格
7. 真实 fixture 输入（取 data-test 的 math-fraction.html）→ title/body 非空、不含 CSS 选择器名

### B. content-search-service 单测 — `content-search-service.test.ts`

8. 建临时 user 目录 + 2 节点（math-fraction.html 讲"分数运算"、poetry.html 讲"古诗"）
9. 搜"分数" → 只命中 math-fraction 节点，返回 nodeId + snippet 含"分数"
10. 搜"古诗" → 只命中 poetry 节点
11. mode=all（"分数 运算"）→ 只命中同时含两词的节点
12. mode=any（"分数 古诗"）→ 两节点都命中
13. mode=exact（"分数运算"）→ 仅命中连续出现该整句的节点
14. 无命中 → 返回 `[]`，不报错
15. 空 query → 返回 `[]`（或 route 层挡）
16. snippet 命中词被高亮标记包裹（用固定标记符如 `{{hit}}...{{/hit}}`，前端再转高亮）
17. 中文长段落命中：节点正文 "我有一道关于分数的题目"，搜"分数" → 命中（验证 2-gram 切词对长段落生效，这是 minisearch 中文默认行为会漏的 bug）
18. 排序：标题命中节点 score 高于仅正文命中节点（字段加权生效）

### C. search HTTP route 集成测试 — `search-routes.test.ts`（照 pages.test.ts 模式）

19. `GET /api/search/:userId/content?q=分数&mode=all` → 200 + JSON 数组
20. 缺 q → 400
21. 非法 mode → 400
22. 非法 userId → 400
23. 无命中 → 200 + `[]`
24. 多 html_files 节点（一个节点多个 html 文件）→ 每个 html 文件作为独立条目返回

### D. 前端 NodeSearch 组件测试（若有前端测试基建）

25. 输入触发防抖后才调 onSearchContent
26. 友好布尔三按钮切换 mode 参数正确传递
27. title 命中区 + 正文命中区分区渲染
28. 选中正文结果触发 onSelectNode 正确 nodeId

### E. TDD bug 复现（CLAUDE.md Bug 修复 TDD Routine 约定）

29. `BUG: 中文段落搜不到` — 先写"长段落搜'分数'返回空"失败测试（复现 minisearch 默认中文不分词 bug），改 processTerm 2-gram 后转通过、去掉 BUG 前缀
30. `BUG: 搜索命中 CSS 选择器` — 先写"搜 .chopstick-air 噪音"命中测试（复现未剥 style），加提取后转通过、去掉 BUG 前缀

### F. 打包态测试（CLAUDE.md Electron 打包红线，新增 backend 依赖必跑）

> minisearch 被 esbuild 内联进 backend.js，但必须验证打包态（asar 内）运行时能正确加载、不报 bare specifier / module 解析错误。`packages/backend/scripts/build-bundle.ts` 属 CLAUDE.md「打包相关文件清单」。

31. **打包依赖一致性检查**：`node scripts/check-node-modules-consistency.mjs` — 确认 minisearch 不漏进 external、不进白名单（应被内联），无 dead weight 警告
32. **backend bundle 构建通过**：`npm run build -w packages/backend`（或全量 `npm run build`）— esbuild 能正确内联 minisearch，不报 bare specifier / ESM 解析错误
33. **打包产物 E2E（Windows）**：`node scripts/packaged-e2e/run.mjs`（需先 `build_exe.bat` 产出 win-unpacked）— 验证打包态 backend.js 含 minisearch，搜索功能在真实 exe 里跑通：
    - 至少新增/复用一个搜索用例，确认打包态搜索 API 返回结果（asar 内 backend 子进程能 require minisearch、读 nodes/ HTML、返回）
    - 若现有 6 个 packaged-e2e 用例无搜索覆盖，至少手动启动打包 app 跑一次 Ctrl+K 搜索验证
34. **release 套件（可选，发版前）**：`node scripts/test.mjs release` — 全量含 packaged-e2e（重新打包 + 打包产物 E2E），确认 minisearch 不破坏 release 流程
35. **注意 ELECTRON_RUN_AS_NODE**：手动启动打包 app 排查时取消 `ELECTRON_RUN_AS_NODE=1`，否则 backend 静默退出误判为打包坏了（CLAUDE.md 红线提示）

> macOS 等价验证用 `./scripts/verify-packaged-app.sh`（本项目当前 Windows 开发，以 packaged-e2e 为准）。

## 验证步骤

1. `cd packages/backend && npm test` — 新增 A/B/C 单测 + 集成测试全绿
2. `npm run build` — 全量编译（shared→backend→frontend+electron）通过，含 backend esbuild 内联 minisearch
3. `node scripts/test.mjs smoke` — 提交前 smoke 全绿（~90s，含 backend mock + frontend + electron + check-node-modules-consistency）
4. `node scripts/check-node-modules-consistency.mjs` — minisearch 依赖一致性（不漏进 external、无 dead weight）
5. **打包态验证（新增 backend 依赖必跑）**：`node scripts/packaged-e2e/run.mjs`（需先 `build_exe.bat` 产出 win-unpacked）— 验证打包态搜索功能跑通。发版前跑 `node scripts/test.mjs release` 全量含 packaged-e2e。
6. 手动验证（desktop + server 双模式）：
   - Ctrl/Cmd+K 唤搜索 → 输入"分数" → 正文命中区显示 snippet + 高亮
   - 切"任一"/"整句" mode → 结果变化
   - 选中正文命中 → 地图 zoom + 脉冲高亮
   - 移动端搜索图标 → 全屏搜索同样可用

## 关键文件清单

| 文件 | 改动 |
|---|---|
| `packages/backend/src/services/content-extract.ts` | **新建** 文本提取纯函数 |
| `packages/backend/src/services/content-extract.test.ts` | **新建** A 组测试 |
| `packages/backend/src/services/content-search-service.ts` | **新建** search service |
| `packages/backend/src/services/content-search-service.test.ts` | **新建** B 组测试 |
| `packages/backend/src/routes/search-routes.ts` | **新建** HTTP route |
| `packages/backend/src/routes/search-routes.test.ts` | **新建** C 组测试 |
| `packages/backend/src/server-main.ts`（或 app.ts） | 注册 searchRoutes |
| `packages/electron/src/ipc-channels.ts` | 加 CONTENT_SEARCH channel |
| `packages/electron/src/ipc-handlers.ts` | 加 content:search handler |
| `packages/frontend/src/services/api.ts` | 加 apiSearchContent |
| `packages/frontend/src/components/NodeSearch/NodeSearch.tsx` | 布尔 UI + 正文命中区 + 双端改造 |
| `packages/backend/package.json` + 根 lock | 新增 minisearch 依赖 |
