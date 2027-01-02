# 笔记独立浏览器页（方案 A）设计与验收

- 日期：2026-12-21
- 状态：已实现（执行结果见文末）
- 后续实现变化：本计划验收时独立页为只读快照；后续 `252aa8f5` 改为复用可编辑 `NoteViewer`。本计划只记录独立页入口、URL 路由和最初只读实现已完成；当前编辑能力以 `docs/UI功能设计/笔记编辑器设计.md` 与 `docs/用户手册/05-页面与笔记.md` 为准。
- 关联：TabBar「在浏览器中打开」对 note tab 置灰（`TabBar.browserUrlFor` 只认 `dependency-graph` 或 `tab.url`）

## 1. Context（为什么改）

知识地图的普通学习页是磁盘上的独立 HTML 文件，经 `GET /api/pages/:userId/:nodeId/:fileName`
直接返回 `text/html`，所以 `TabBar` 拼接 URL 后 `window.open` 即可用浏览器打开。

笔记不是 HTML：它是 `.kw-notes` 里的 Markdown 正文 + 图片资产，只经 JSON API
（`GET .../nodes/:nodeId/note?noteUid=...`、`/note/assets/:fileName`）暴露，由前端
`NoteViewer` + BlockNote 编辑器在客户端渲染。笔记 tab（`type: "note"`）只带
`noteScope / noteNodeId / noteUid`，没有 `url`，因此 `browserUrlFor()` 返回 `null`，
右键菜单项置灰。

目标：给笔记提供一个**只读、可单独在浏览器打开的页面**，复用现有前端 SPA 与后端 API，
不新增后端渲染管线（对比过的方案 B：后端服务端渲染 HTML，工作量大、双实现易漂移，暂不做）。

## 2. 目标 / 非目标

### 目标

- note tab 右键「在浏览器中打开」从置灰变为可用，点开后在新标签页（Electron 下由主进程转系统浏览器）加载独立页。
- 独立页按 URL 参数读取并渲染笔记：标题、只读标记、Markdown 正文（含 GFM 表格/列表、KaTeX 数学公式、笔记图片）。
- 服务端模式（浏览器访问）和桌面端模式（Electron，`file://` 加载前端）都能得到可被系统浏览器访问的 http(s) URL。
- 不新增后端路由、不改数据 schema / 存储 / 接口。

### 非目标

- 独立页不提供编辑、保存、草稿、历史、冲突处理、AI 选区提问等交互（纯只读快照）。
- 不做实时推送/轮询；独立页在打开或手动刷新时读取最新版本。
- 不保证与 BlockNote 编辑器全部私有块 100% 像素级一致；以标准 Markdown / GFM / KaTeX 渲染为准。
- 不处理错题本等其它无 URL 的 tab 类型。

## 3. 方案

### 3.1 URL 契约

```
/note?user=<userId>&map=<mapId>&node=<nodeId>&uid=<noteUid>
```

- `user`：必填，笔记 scope 的 `userId`；空/缺失视为无效链接。
- `map`：可选；`noteScope.mapId` 有值时携带，`null`（旧布局）时省略，解析为 `mapId: null`。
- `node`：必填，tab 的 `noteNodeId`（软链接引用节点也用它，后端会解析到目标笔记并返回只读标记）。
- `uid`：必填，`noteUid`（打开时固定笔记身份；后端 `expectedNoteUid` 校验不匹配返回 409）。

纯函数放在 `packages/frontend/src/utils/note-standalone-url.ts`：

- `NOTE_STANDALONE_PATH = "/note"`
- `buildNoteStandaloneQuery(scope, nodeId, noteUid)` / `buildNoteStandaloneUrl(scope, nodeId, noteUid, baseUrl)`
- `parseNoteStandaloneParams(search)` → `{ scope: { userId, mapId }, nodeId, noteUid } | null`

### 3.2 前端路由

`packages/frontend/src/index.tsx` 按现有 `/debug`、`/dependency-graph` 同款方式增加
`pathname.endsWith("/note")` 独立路由分支，直接渲染 `NoteStandalonePage`（不挂 Layout / Tab /
DeviceProvider / 登录页）。后端 `server-main.ts` 的 SPA fallback 已对非 `/api` 的 GET 返回
`index.html`；Vite dev server 自带 history fallback，二者都无需改动。`server-main.ts` 里的
SPA fallback 只在 Electron 捆绑的后端入口注册，standalone server 模式由 nginx/Vite 托管，同理可用。

### 3.3 独立页组件

新增 `packages/frontend/src/pages/NoteStandalonePage.tsx` + `NoteStandalonePage.css`：

- 解析 URL 参数；无效 → 显示 `note.standaloneInvalidLink` 错误块（`data-testid="note-standalone-invalid"`）。
- 调 `apiReadNote(scope, nodeId, noteUid)` 拉取 `NoteSnapshot`；有 loading / error+重试 / ready 三态。
- ready 后：`document.title = snapshot.label`；渲染标题、只读徽标（复用 `note.readOnly` /
  `note.readOnlyReference`）、`ReactMarkdown` 正文。
- 渲染管线：`react-markdown` + `remark-gfm` + `remark-math` + `rehype-katex`，直接
  `import "katex/dist/katex.min.css"`（独立路由不加载 NoteEditorView 的懒加载 chunk，样式必须自己引）。
- 图片：`./assets/<file>` 通过 `apiReadNoteAsset(scope, nodeId, noteUid, file)` 读取 blob →
  `URL.createObjectURL`，按文件名缓存；失败保留 alt 兜底。外链/其它 URL 原样使用。
- 不渲染任何编辑/保存控件；无 `contenteditable`。

### 3.4 TabBar 拼 URL 与桌面端 base

`packages/frontend/src/components/TabBar/TabBar.tsx` 的 `browserUrlFor()`：

- 新增 `tab.type === "note"` 分支：`noteScope && noteNodeId && noteUid` 齐全时用
  `buildNoteStandaloneUrl(...)` 生成 URL，否则返回 `null`（置灰）。
- base URL 统一用 `getDefaultBaseUrl() || window.location.origin`：
  - 服务端模式 `getDefaultBaseUrl()` 为空 → 当前 origin；
  - 桌面端 `getDefaultBaseUrl()` 为 `http://localhost:3001` → 系统浏览器可达的地址。
  - 现有 `dependency-graph` / 相对 `tab.url` 也改用同一 base，修正 Electron 生产
    `loadFile()`（`file://`）下 `window.location.origin` 不是 http origin 导致
    `setWindowOpenHandler` 丢弃非 http(s) URL 的问题。

### 3.5 i18n

`note.standaloneInvalidLink` 三语同提交：`zh-CN.json` / `zh-TW.json` / `en-US.json`，并加
key parity 单测。其余文案复用已有 `note.loading` / `note.loadFailed` / `note.retry` / `note.badge` /
`note.readOnly` / `note.readOnlyReference`。

### 3.6 边界 / 已知限制

- **鉴权**：`/api/pages/*` 免 cookie，但笔记 API 走 session cookie。服务端模式新标签同源自动带
  cookie；桌面端若启用登录，系统浏览器里需先登录网页版（与侧边栏「在浏览器中打开（网页版）」一致）。
  独立页对 401 走通用错误态展示后端消息。
- **软链接笔记**：传给独立页的 `nodeId` 是引用节点，后端 `resolveNoteTarget` 解析目标并返回
  `canWrite=false` / `linkSourceId`，独立页只读展示并显示「只读（引用）」。
- **旧布局**（`mapId: null`）：URL 不带 `map` 参数，API 走 `/api/map/:user/...`。
- **失效回路**：笔记/节点被删除、`noteUid` 变化或参数缺失时独立页显示错误/无效链接，不崩溃。
- **图片**：对象 URL 不做卸载 revoke（页面关闭即释放，量级与 NoteViewer 现有做法一致）。

## 4. 改动清单

| 文件 | 改动 |
|---|---|
| `packages/frontend/src/utils/note-standalone-url.ts` | 新增：URL 构造/解析纯函数 |
| `packages/frontend/src/pages/NoteStandalonePage.tsx` / `.css` | 新增：只读独立页 |
| `packages/frontend/src/index.tsx` | 新增 `/note` 独立路由分支 |
| `packages/frontend/src/components/TabBar/TabBar.tsx` | note tab URL 分支 + 统一 base URL |
| `packages/frontend/src/i18n/{zh-CN,zh-TW,en-US}.json` | 新增 `note.standaloneInvalidLink` |
| `packages/frontend/src/utils/note-standalone-url.test.ts` | 新增单测 |
| `packages/frontend/src/pages/NoteStandalonePage.test.tsx` | 新增单测 |
| `packages/frontend/src/components/TabBar/TabBar.test.tsx` | 补 note tab / desktop base 单测 |
| `packages/frontend/src/i18n/i18n-note-standalone-keys.test.ts` | 新增三语 parity 单测 |
| `packages/frontend/e2e/note-open-in-browser.spec.ts` | 新增 E2E 验收用例 |
| `scripts/smoke.manifest.json` | 新单测加入 frontend smoke 清单 |

## 5. 测试方案

### 5.1 单元测试（Vitest，jsdom）

1. `note-standalone-url.test.ts`
   - 构造：带 mapId 时含 `map=`，`mapId: null` 时不含；参数做 URL 编码；`baseUrl` 为空得相对路径、有值得绝对 URL；去尾斜杠。
   - 解析：round-trip；缺 `map` → `mapId: null`；缺 `user/node/uid` 或全空白 → `null`。
2. `TabBar.test.tsx`
   - note tab 菜单项可点，`window.open` 收到 `/note?user=...&map=...&node=...&uid=...`（`_blank`）；
   - 缺 `noteScope` 等字段的异常 note tab 置灰；
   - `getDefaultBaseUrl()` 非空（模拟桌面端）时 URL 用该 base，不再是 `window.location.origin`。
3. `NoteStandalonePage.test.tsx`（mock `apiReadNote` / `apiReadNoteAsset`）
   - 有效参数：以正确 scope/nodeId/noteUid 调 `apiReadNote`，渲染标题、只读徽标、正文、GFM 表格、KaTeX 公式、`document.title`；无编辑控件。
   - 图片：`./assets/x.png` 调 `apiReadNoteAsset` 后 `img.src` 为 object URL；资产失败显示 alt 兜底。
   - 缺参数：显示无效链接提示且不调 API。
   - 接口失败：显示错误文案；点重试后成功渲染。
4. `i18n-note-standalone-keys.test.ts`：三语 `note.standaloneInvalidLink` 均为非空字符串。

### 5.2 E2E 验收用例（`packages/frontend/e2e/note-open-in-browser.spec.ts`）

真后端 + 真前端（`node scripts/test.mjs e2e` 基建），不依赖 LLM（本特性与模型无关，数据用真实接口/UI 建）。
用户 `e2enoteopenbrowser`，每轮 API 建/删种子笔记。

- **P0-1 主流程：建 → tab 菜单可点 → 独立页渲染**
  - 走真实 UI：地图根节点右键「新建笔记…」→ 创建并打开；等笔记保存成功；用真实 API 写入含唯一文本、GFM 表格、`$x^2$` 公式的正文。
  - 笔记 tab 右键：`在浏览器中打开` 不再置灰；点击后捕获新页面 `popup`。
  - 验到：popup URL pathname 为 `/note`，`user/node/uid` 与创建结果一致（有 `mapId` 则带 `map`）；popup 显示笔记标题、只读徽标、唯一文本、表格、`.katex`；popup 内无 `contenteditable` / 编辑器。
  - 不验：BlockNote 私有块/自定义样式与编辑器像素级一致；Electron 打包壳内系统浏览器跳转（由单测 desktop base + 现有 Electron `setWindowOpenHandler` 行为覆盖）。
- **P0-2 更新生效：外部修改 → 独立页刷新显示最新**
  - 经 API `PUT` 保存新正文；`popup.reload()` 后显示新文本、不再显示旧文本。
  - 验到：独立页每次加载读取服务端最新快照。不验：无需刷新自动推送（非目标）。
- **P0-3 失效回路：删除笔记 → 独立页报错**
  - API 批量删除该节点；`popup.reload()` 后显示「笔记打开失败」错误态（role=alert）。
  - 验到：笔记删除后独立页明确失败而不是空白/崩溃。不验：删除后原 tab 的提示（已有 NoteViewer 行为）。
- **P0-4 无效链接：缺少参数**
  - 直接打开 `/note?user=<user>&node=<node>`（缺 `uid`）→ 显示无效链接提示（`note-standalone-invalid`），不显示空白页。
- **P0-5 软链接只读（可选，若实现顺带覆盖）**：通过单测或 API 覆盖 link 节点返回 `linkSourceId` 时显示「只读（引用）」。

诚实边界：E2E 不覆盖真实图片上传链路（由 `NoteStandalonePage.test.tsx` 的 mock 资产用例 + 现有笔记图片接口测试覆盖）；E2E 在服务端浏览器模式运行，不驱动真实 Electron 窗口。

### 5.3 验证步骤

1. 定向单测：新增/修改的 4 个 test 文件（Node v20.19.1）。
2. 全量编译：`shared → backend → frontend`（如后端无改动至少 `frontend` + `shared` 构建；按规范跑三段）。
3. `scripts/test.mjs smoke`（若时间允许；至少定向 + `frontend:manifest`）。
4. 定向 E2E：启动后端后 `npx playwright test e2e/note-open-in-browser.spec.ts`（`vendor/ms-playwright`）。

## 6. 执行结果（实现后回填）

> 环境说明：本机 PATH 默认只有 Node v24.16.0；已临时下载 portable Node v20.19.1 到
> `%TEMP%/opencode/node-v20.19.1` 并用于最终编译与完整 pre-commit（符合项目 Node 基准版本）。
> `node_modules/@playwright/test` 原为 1.66.1（lockfile 为 1.60.0），已用
> `npm install --no-save --no-package-lock` 临时对齐到 1.60.0（package.json / lockfile 未改）。

### 定向单元测试 — 通过

命令：`node ../../node_modules/vitest/vitest.mjs run src/utils/note-standalone-url.test.ts
src/pages/NoteStandalonePage.test.tsx src/components/TabBar/TabBar.test.tsx
src/i18n/i18n-note-standalone-keys.test.ts`（cwd=`packages/frontend`）

结果：4 个文件 / 35 个用例全部通过（TabBar 21、NoteStandalonePage 7、url 6、i18n 1）。

### 全量编译 — 通过

`npm run build -w @knowledge-world/shared`、`.../backend`、`.../frontend` 均 exit 0。

### 定向 E2E — 通过

命令：`node node_modules/@playwright/test/cli.js test e2e/note-open-in-browser.spec.ts --reporter=list`
（cwd=`packages/frontend`，手动起后端 3001 + Vite 5173，`PLAYWRIGHT_BROWSERS_PATH=vendor/ms-playwright`）

结果：2 passed（10.7s），含 `retries: 1` 未触发重试。

| 验收用例 | 结果 | 说明 |
|---|---|---|
| P0-1 主流程：创建笔记 → 菜单可点 → 新标签独立页渲染（标题/只读/正文/表格/KaTeX/无编辑器） | 通过 | `note-open-in-browser.spec.ts` 用例 1 前半段 |
| P0-2 更新生效：API 外部更新 → 独立页刷新显示最新 | 通过 | 同用例 1 中段 |
| P0-3 失效回路：删除笔记 → 独立页 `笔记打开失败` 错误态 | 通过 | 同用例 1 末段 |
| P0-4 无效链接：缺参数 `/note` → 无效链接提示 | 通过 | `note-open-in-browser.spec.ts` 用例 2 |
| P0-5 软链接只读标记（只读（引用）） | 单测通过 | `NoteStandalonePage.test.tsx` 覆盖 `linkSourceId` → 「只读（引用）」；E2E 未单独建软链接 |

### 完整 pre-commit（Node v20.19.1）— 最终全绿

命令：`node scripts/test.mjs pre-commit`；日志 `data/logs/precommit-20261221-174200.out.log`。

最终结果（exit 0，日志 `not ok` 0 条）：

- PASS browser:preflight (121ms)
- PASS shared (3.2s)
- PASS backend (2096.4s)
- PASS frontend (334.1s)
- PASS electron (896ms)
- PASS audit (103ms)
- PASS scripts (5.4s)

为保证 pre-commit 全绿，额外修复了 3 个与本特性无直接关系的基线/测试问题：

1. `GitStateService.readBufferAtCommit`（Windows 长路径）：`git show <commit>:<path>` 在
   cwd + 参数 > MAX_PATH 时报 `Filename too long`（`note-proposal.test.ts` 的带图片新建笔记用例
   因此 503 HISTORY_UNAVAILABLE）。改为 `--literal-pathspecs ls-tree -z` 解析 blob hash 后
   `git cat-file blob <hash>` 读取；新增长路径回归测试（`git-state-service.test.ts`）。
2. `workspace-expectation.test.ts` 清理临时目录偶发 `ENOTEMPTY`（Windows flake）：改用项目已有的
   `removeDirWithRetry`。
3. `NoteStandalonePage.test.tsx` 第一例在并发负载下断言 `document.title` 早于 React effect flush：
   改为 `waitFor` 等待标题落到 `面积课笔记`。

### 已知未覆盖 / 后续

- 真实图片上传链路仅由 `NoteStandalonePage.test.tsx` 的 mock 资产用例覆盖，未进 E2E。
- 真实 Electron 打包壳内的「系统浏览器打开」未跑 packaged-e2e；桌面端 base URL 由 TabBar 单测覆盖。
- 视觉审核真实 Chromium 测试（`visual-review/pipeline/integration.test.ts` 等）在前一次 pre-commit
  中出现过一次 Chromium 启动偶发挂起（与本次改动无关，重跑前已确认恢复）；若后续 CI 再遇长时间无输出，
  优先排查该慢测。
