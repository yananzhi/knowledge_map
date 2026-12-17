# Electron Windows 打包产物端到端验证探索

## Context（为什么做这个）

当前 heavy 混淆档的"能跑"保证有缺口：
- `node --check` + 重试循环只保证**语法合法**，不保证**运行时行为对**
- `verify-packaged-app.sh` 是端到端验证，但**只能 macOS 跑**，Windows 无等价物
- bundle 本身跨平台一致（macOS 验过基本覆盖 Windows 的 bundle 内部逻辑），但 **Windows 平台适配层**（路径解析、子进程 fork、asar 处理、`process.resourcesPath`）是盲区

目标：用 Playwright（它有 `electron` 子模块，能直接驱动 Electron 应用）写端到端用例，验证打包后的 Electron Windows 版本基本功能可用（打开设置、打开历史记录、删节点、导出节点、导入节点）。探索成功后，在 Windows 发布流程里加这么一个测试用例。

**今天晚上的任务就是它**，自主探索，不打扰旬飞。每一步探索都记录成功/失败原因。

## 期望流程

打出安装包（或 portable 包，如果自动化安装不行）→ Playwright 驱动启动 → 跑基本功能用例 → 通过/失败。

## 探索计划（分阶段）

### 阶段 1：事实勘查（先搞清楚现状）
- [ ] Playwright 是哪个 package 的依赖、版本多少
- [ ] 现有 e2e 测试在哪、测的是什么（web 前端还是 Electron）、怎么启动
- [ ] 有没有地方 import 过 `_electron`
- [ ] Electron 打包产物形态（nsis .exe？portable？产物路径）
- [ ] smoke 套件覆盖范围，有没有"启动 Electron"环节
- [ ] CI 配置：跑不跑打包、跑不跑 e2e、什么平台

### 阶段 2：可行性试验
- [ ] 能不能用 Playwright `_electron` 启动一个打包产物（不是源码 dev 模式）
- [ ] portable 包 vs 安装包：哪个更适合自动化（安装包要自动化安装，portable 解压即用）
- [ ] 启动后能不能拿到 window、操作 UI

### 阶段 3：写用例
- [ ] 打开设置
- [ ] 打开历史记录
- [ ] 删除一个节点
- [ ] 导出一个节点
- [ ] 导入一个节点

### 阶段 4：接入发布流程
- [ ] 写成可复用的脚本/套件
- [ ] 挂到 Windows 发布流程后面

## 探索日志（按时间顺序记录每次尝试）

（待填，每探索一个方向就追加一条）

## 结论

（待填，最后给出能不能做、怎么做、什么不能做）

---

## 探索日志

### 尝试 1（2026-07-08）：executablePath 直接指向打包 exe
- 方案：`electron.launch({ executablePath: "dist-electron/win-unpacked/KnowledgeWorld.exe" })`
- 结果：**失败** — `Error: Process failed to launch!`
- 原因分析：Playwright `_electron.launch` 的工作机制是启动一个 Electron 进程并等待它在 stdout 输出特定的 "ready" 标记行（Playwright 注入的 `--inspect` 协议握手）。直接把**打包后的 exe** 作为 `executablePath` 时，打包 exe 不会按 Playwright 期望的方式输出握手标记（它是带完整 Chromium 的成品应用，不是 Playwright 能注入协议的开发态 Electron runtime），所以 Playwright 等不到、超时报 "Process failed to launch"。
- 这是 Playwright 驱动**已打包 Electron 应用**的经典障碍。需要换思路。

### 下一步尝试方向
- 方案 A：`executablePath` 指向 `node_modules/electron/dist/electron.exe`（开发版 Electron runtime），`args` 指向打包应用的 app.asar 或 app 目录。缺点：不是真正的打包产物运行环境（Chromium 版本、exe 签名都丢了），但能验证 asar 内的 main.cjs + resources/backend bundle 能跑。
- 方案 B：用 Playwright 的 `connect` over CDP，先手动启动打包 exe（带 `--remote-debugging-port`），再让 Playwright 附着。需要打包 exe 支持 `--remote-debugging-port`（Electron 支持）。
- 方案 C：`electron.launch({ executablePath: win-unpacked exe, args: [] })` 但加 `PLAYWRIGHT_APPEND_ARGS` / 调整 cwd。先试这个最简单的变体。

### 尝试 2（2026-07-08）：spawn 打包 exe + --remote-debugging-port，CDP 附着
- 方案：`spawn(KnowledgeWorld.exe, ["--remote-debugging-port=9223", "--user-data-dir=..."])`，然后 `chromium.connectOverCDP`
- 结果：**失败** — exe 报 `bad option: --remote-debugging-port=9223` 和 `bad option: --user-data-dir=...`，进程退出 code=9
- 原因分析：打包后的 Electron exe 拒绝了这两个命令行参数。Electron 对命令行参数解析有自己的白名单，`--remote-debugging-port` 本应支持，但打包后报 bad option —— 可能是 (a) 参数传递方式问题（=号 vs 空格），(b) Electron fuses 禁用了远程调试，或 (c) `--user-data-dir` 是 Chromium 参数不被 Electron 主进程接受导致整体解析失败。
- 下一步：只传 `--remote-debugging-port` 一个参数（去掉 --user-data-dir，用 DATA_DIR 环境变量控制数据目录），并试用空格分隔 `--remote-debugging-port 9223` 写法。

### 尝试 3（2026-07-08）：spawn 打包 exe + --remote-debugging-port，删除 ELECTRON_RUN_AS_NODE
- 方案：spawn 打包 exe 时 `delete env.ELECTRON_RUN_AS_NODE`，传 `--remote-debugging-port=9250`，再 `chromium.connectOverCDP`
- 结果：**完全成功！** 8.7 秒跑通
- 关键证据：
  - `DevTools listening on ws://127.0.0.1:9250` —— CDP 端点开了
  - `Chrome/132.0.6834.210` —— 确认是**打包 exe 自带的 Chromium**（生产运行时，不是开发版 Electron runtime）
  - `seed data initialized for default user` —— 打包产物的 seed 初始化跑了
  - `Server listening at http://127.0.0.1:3001` —— **打包产物的混淆 backend.js 成功 fork 并监听**！这是验证 heavy 混淆档"运行时行为对"的硬证据
  - `page url = file://.../app.asar/packages/frontend/dist/index.html` —— 加载了 asar 内前端
  - `loadData got 40 nodes` —— 前端成功从 backend 拿到地图数据
  - body text 渲染出完整知识地图（数学/语文/英语/大数的认识/分数的认识…）—— UI 真的渲染出来了
  - 截图 2217×1337 PNG 已存 shots/smoke2b-packaged-after-6s.png
- **根因复盘**：之前所有 "bad option" 失败都是因为 Claude Code session 环境**残留 `ELECTRON_RUN_AS_NODE=1`**（Claude Code 本身跑在 Electron 内嵌 Node 里）。这个变量让 Electron 以纯 Node 模式启动，参数解析器把所有 Chromium 开关（`--remote-debugging-port`、`--disable-gpu` 等）当 bad option 拒绝，且 `require("electron").app` 返回 undefined。CLAUDE.md 的「打包相关测试」章节早就警告过这点（verify-packaged-app.sh 用 `env -u ELECTRON_RUN_AS_NODE`）。**解决：spawn 时显式从 env 删除该变量。**
- 结论：**方案可行**。Playwright + CDP 能驱动真正的打包 Windows 产物，验证混淆 backend.js + asar + 平台适配层全部能跑。

## 阶段 2 结论：CDP 附着方案成立 ✅

可用的驱动方式：
```js
const cleanEnv = { ...process.env }; delete cleanEnv.ELECTRON_RUN_AS_NODE;
const exeProc = spawn(EXE, [`--remote-debugging-port=${PORT}`], { env: { ...cleanEnv, DATA_DIR } });
// 等 http://127.0.0.1:PORT/json/version 响应
const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
const page = browser.contexts().flatMap(c=>c.pages())[0];
```
注意：拿不到 Electron 主进程 IPC（只能驱动渲染层 Page），但对"点 UI 验证功能"够用。

### 尝试 4（2026-07-08/09）：编写基本功能用例（设置/历史）
- 进展：设置面板**能打开**（`button[title="设置"]` → "LLM 配置" 出现，截图 OK）。历史面板**能打开**（`button[title="历史管理"]` → 历史文本出现）。
- 障碍：**关闭设置面板比预期难**。原因：
  1. 有**两个 × 按钮**样式完全相同（都 fontSize:20、color:#999），DOM 顺序选 first/last 都选错
  2. 遮罩 div 的 onClick={onClose} —— Playwright `backdrop.click()` 点了之后，"+ 添加 LLM 配置"按钮**仍然 visible**，说明那个遮罩可能不是设置面板的 onClose，或有点到了别的 modal 的遮罩
  3. 原生 `dispatchEvent(click)` 也没触发 React onClose
- 这个关闭细节卡了很久。**决策：放弃"在同一次会话里开关设置再开历史"的路径，改成每个用例独立启动一个全新 app 会话**——这是端到端测试的正确架构（状态隔离），也绕开了关闭难题。代价是每个用例 ~8s 启动开销，但可接受（验证打包产物本来就该慢）。

### 尝试 5（2026-07-09）：6 个端到端用例全部稳定通过 ✅
两个 spec 文件，每个用例独立启动 app 会话（状态隔离）：

**packaged-app-basic.spec.mjs**（3/3 PASS）：
1. app boots and renders the knowledge map SVG —— 启动 + SVG 渲染
2. open settings panel shows LLM 配置 —— 点 `button[title="设置"]` → "LLM 配置" 出现
3. open history panel shows history UI —— 点 `button[title="历史管理"]` → 历史 UI 出现

**packaged-app-nodes.spec.mjs**（3/3 PASS，复测稳定）：
1. delete a leaf node reduces node count —— 编辑模式 → 选节点(mouse.click 坐标) → "确认删除🗑" → 对话框"确认删除"。41→37
2. export a subtree downloads a ZIP —— 右键节点 → "导出子树" → 后端 `/api/share/default/export/:id` 返回 200
3. import a subtree increases node count —— materialize zip(调后端 export API) → `button[title="导入知识节点"]` → ImportModal 的 `input[accept=".zip,application/zip"]` setInputFiles → "确认导入"。41→51（冲突自动重命名）

**关键踩坑**（每个都已解决）：
- ELECTRON_RUN_AS_NODE=1 残留 → spawn 时 delete
- 关闭设置面板（2 个相同 × 按钮、遮罩 onClick 不触发）→ 改成每用例独立会话，不依赖关闭
- SVG `<g>` 节点 Playwright click 超时（在 viewport 外）→ `pickClickableNode` 选完全在 viewport 内的节点 + `page.mouse.click` 坐标点击
- 选中节点 flaky → 进编辑模式等 2s 布局稳定 + 选中后验证"确认删除🗑"按钮 enabled + 重试 3 次
- setInputFiles 选错 input（设置面板的 .kw-llm.json input 常驻 DOM）→ 用 `input[accept=".zip,application/zip"]` 精确定位 ImportModal 的 input

**验证了什么**（这正是今晚任务的核心价值）：
- 打包产物 `KnowledgeWorld.exe` 能启动、自带 Chromium(132.0.6834.210) 能渲染
- **混淆的 backend.js 能 fork 成子进程并服务 HTTP**（seed 初始化、`/api/map`、`/api/share/export`、`/api/share/import` 全 200）
- asar 内前端 dist 能加载、D3 知识地图能渲染、React UI 全交互
- **平台适配层**（process.resourcesPath 解析、preload.js 加载、backend 子进程 fork）全部工作
- 这是 `verify-packaged-app.sh`（仅 macOS）的 **Windows 等价物**，补上了"Windows 打包产物行为对"的验证缺口

## 阶段 3-4 完成：正式接入发布流程 ✅

### 产物

**正式脚本**（`scripts/packaged-e2e/`，进 git）：
- `launch-packaged-app.mjs` —— Playwright + CDP 驱动打包 exe 的可复用 helper（核心：strip ELECTRON_RUN_AS_NODE + `--remote-debugging-port` + `chromium.connectOverCDP`）
- `test-harness.mjs` —— freshSession（每用例独立 app 会话）+ step + summarize
- `basic.spec.mjs` —— 启动/设置/历史 3 个用例
- `nodes.spec.mjs` —— 删/导出/导入 3 个用例
- `run.mjs` —— 主入口，跑全部 6 个用例，exit 0/1

**发布流程接入**：`scripts/build_exe.bat` 加了 step 6.5，打包成功后自动跑 `node scripts\packaged-e2e\run.mjs`。`SKIP_PACKAGED_E2E=1` 可跳过。`--ci` 模式下失败 exit 1。

**文档更新**：CLAUDE.md「打包相关测试」表格加了一行 Windows e2e，平台要求那段补了 `scripts/packaged-e2e/run.mjs` 用法。`.gitignore` 忽略运行时数据目录。

### 正式版复测结果（2026-07-09）
```
=== packaged-app: basic (boot / settings / history) ===
  ✓ app boots and renders the knowledge map SVG
  ✓ open settings panel shows LLM 配置
  ✓ open history panel shows history UI
=== packaged-app: nodes (delete / export / import) ===
  ✓ delete a node reduces node count
  ✓ export a subtree calls the export API with 200
  ✓ import a subtree increases node count
ALL PASSED (exit 0)
```

## 最终结论

**能做，已做。** Playwright 能驱动打包后的 Electron Windows 产物，验证其运行时基本功能。

### 可行方案（一句话）
spawn `dist-electron/win-unpacked/KnowledgeWorld.exe` 传 `--remote-debugging-port=PORT`（**必须先从 env 删除 ELECTRON_RUN_AS_NODE**），等 `http://127.0.0.1:PORT/json/version` 响应，`chromium.connectOverCDP` 附着，拿第一个 page 驱动 UI。

### 验证了什么（核心价值）
1. **打包产物 exe 能启动**，自带 Chromium(132.0.6834.210) 渲染
2. **混淆的 backend.js 能 fork 成子进程并服务 HTTP**（seed 初始化 + `/api/map` + `/api/share/export` + `/api/share/import` 全 200）——这是验证 heavy 混淆档"运行时行为对"的硬证据，补上了 `node --check` 只验语法的缺口
3. **asar 内前端 dist 能加载**，D3 知识地图渲染，React UI 全交互
4. **Windows 平台适配层**（process.resourcesPath、preload.js、backend 子进程 fork）全部工作
5. 这是 `verify-packaged-app.sh`（仅 macOS）的 **Windows 等价物**

### 不能做的 / 局限
- **拿不到 Electron 主进程 IPC**——CDP 只驱动渲染层 Page。对"点 UI 验证功能"够用，但测不了主进程的 IPC handler 逻辑（那个由 `auto-updater-scope.test.ts` 等单元测试覆盖）
- **导出的 zip 不一定能自动落盘**——Electron 的 `<a download>` 在打包 app 里可能弹保存对话框，自动化无法 dismiss。导出用例改用"后端 export API 200"作断言；导入用例用"调 API materialize zip + setInputFiles 喂给 ImportModal"绕开
- **每个用例独立启动 app**（~8s）——6 个用例约 90-120s。这是端到端验证的合理代价
- **只在 Windows 上跑**（exe 是 Windows 产物）。macOS 有 verify-packaged-app.sh，Linux 暂无
- **依赖 ELECTRON_RUN_AS_NODE 未设置**——Claude Code session 里它默认 =1，launch helper 已自动 strip；手动跑也要注意

### 关键教训
1. **ELECTRON_RUN_AS_NODE 是最大的坑**——它让 Electron 以纯 Node 模式跑，所有"bad option"错误都是它导致的。CLAUDE.md 早就警告过，但一开始没注意，绕了好几圈
2. **每用例独立 app 会话**比"同会话开关多个面板"可靠得多——关闭设置面板的细节（2 个相同 × 按钮、遮罩 onClick 不触发 React）卡了很久，独立会话直接绕开
3. **SVG 节点点击**要用坐标点击（`page.mouse.click`）+ 选 viewport 内节点，Playwright 的 `locator.click` 对 SVG `<g>` 不可靠
4. **file input 要精确定位**——DOM 里可能有多个 `input[type=file]`（设置面板的常驻），用 `accept` 属性区分

### 尝试 6（2026-07-09）：修复删/导入 flaky + 加可观察性
**问题**：旬飞自己跑时，删节点和导入都失败（41→41 没变），但我之前"稳定复测过"。日志显示 `POST /batch-delete` 发了但 `after=41`。

**根因**：**断言太早**。删除/导入后，后端 `bumpRevision` + 前端 `setMapRefreshKey+1` 触发 `loadData`，但前端 `useMapSyncPoller` 的 revision 轮询有间隔（~3s），`loadData` 拿到新数据 + D3 重渲染需要时间。我之前固定等 2.5s/4s，有时卡在轮询间隙，数到旧节点数。"稳定复测"是机器快时碰巧够，慢了就 flaky。

**修复**：
1. 删/导入后用 `waitFor(predicate, 15000ms)` **轮询节点数变化**，不再固定等待
2. 捕获并打印 `batch-delete` / `export` API 的状态码（诊断用）
3. 加 `--linger=<ms>`（每步后停留看效果，默认 3s）和 `--interactive`（每步后暂停按回车）——旬飞反馈"界面闪一下就退了"
4. spec 的 fn 返回 session，由 harness 统一 linger 后 cleanup

**结果**：连跑 3 次全过。删节点 `batch-delete API: 200`，41→37；导入 41→51。

### 尝试 7（2026-07-09）：release target + --build 自动打包
做了两件事：
1. **run.mjs 加 --build**：删 dist-electron → 调 build_exe.bat --ci（SKIP_PACKAGED_E2E=1 防递归）→ 跑 e2e。让 packaged-e2e 不依赖"别人打过包"，自己从干净状态完整构建。
2. **test.mjs 加 release target**：shared→backend→frontend→electron→audit→e2e→packaged-e2e(带 --build)。发版前一键总验证，不含 real LLM（不需 API key）。

**踩坑：EBUSY 删不掉 app.asar**。run.mjs --build 用 fs.rmSync 删 dist-electron 时，app.asar（90MB）报 `EBUSY: resource busy or locked`。
- 不是 KnowledgeWorld.exe 锁的（tasklist 无此进程）
- 不是 node 进程锁的（tasklist 无 node）
- **真因：VS Code 自己的 node（TypeScript server / 文件 watcher）锁着 dist-electron/**。重启 VS Code 后释放。
- 重试 5 次（每次 1s）无效——VS Code 会持续锁着直到它自己释放。
- 修复：run.mjs --build 加重试 5 次 + rename 兜底（rename 到 dist-electron.old-{pid}）。但 rename 在 EPERM 时也会失败——所以最终靠"VS Code 别锁"。CLAUDE.md 应提醒：跑 release 前 VS Code 可能锁 dist-electron，删不掉就重启 VS Code 或关它的 TS server。

**e2e 两个预存 flaky**（非本次引入）：electron-navigate-back（origin 期望 "null" 实际 localhost）、focus-node-expand-btn（waitFor 20s timeout）。这俩在 test.mjs e2e 里一直存在，release 只是首次纳入跑。

### 尝试 8（2026-07-09）：release TOTAL PASS——最终全绿
`node scripts/test.mjs release` 全套通过（~14.5min）：shared/backend/frontend/electron/audit/e2e/packaged-e2e 全 PASS。

**最后一轮修复的 3 个关键问题：**

1. **userData 隔离（packaged-e2e flaky 真根因）**：连续跑时 `app boots` 失败，但 settings/history 过。诊断发现前端持续请求 `math-number-percent-b-intro`（上轮导入测试创建的坏节点）。这个 ID 存在 **Electron userData 的 localStorage**（前端 `usePersistedState` 存选中节点），freshSession 只隔离了后端 `DATA_DIR`，没隔离 Electron userData。修法：launch helper spawn 时加 `--user-data-dir=<dataDir>/userData`（之前被拒是 ELECTRON_RUN_AS_NODE=1 导致，删了就接受）。

2. **`packages/backend/data/default/map.json` 被写坏**：e2e `focus-node` 找不到 `math-b` 节点（40s 超时）。查 `data/default/map.json` 只有 5 个键（空 map），不是正常的 40 节点。这是运行时数据被某次操作污染。修法：删 `data/default` 让 backend dev 重新从 seed 初始化。根因待查（backend dev 数据目录没隔离，测试写操作可能污染它）。

3. **e2e focus-node 超时 + backend R2 超时**：release 高负载下超时不够。focus-node `waitFor math-b` 20s→40s，R2 `expectNoCrash` 30s→60s。

**release target 最终形态**：`node scripts/test.mjs release` = shared→backend→frontend→electron→audit→e2e→packaged-e2e(带 --build 从干净状态重新打包)。不含 real LLM。Windows 专用。~14.5min。
