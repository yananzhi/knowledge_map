# Todo — 待办与已知缺陷

> 与 `plan/` 的区别：这里放**确定要做但还没做**的事项，以及**已知但不阻塞**的缺陷。每条注明来源/日期，做完即删。

---

## 左侧抽屉宽度支持拖拽调整（所有左侧面板，2026-12-18，暂不实现）

**需求**：设置页以及所有左侧抽屉面板的宽度当前固定，无法拖拽调整；要求支持拖动右边缘改变宽度（左右大小可拉）。

**范围**：不是只改设置页，而是所有左侧面板：设置（SettingsPanel）、历史（HistoryPanel）、个人（ProfilePanel）、学习计划（LearningPlanPanel）、Skills（SkillsPanel）。

**现状**：
- `SettingsPanel.tsx` 的抽屉内联样式写死 `width: 380`（`position: fixed; left: 48`）。
- `DesktopLayout.tsx` 的 `dockedLeftWidth` 写死：pinned 时设置/历史/个人/Skills 占位 380，学习计划 400；占位宽度决定中间内容区被推开的距离。
- 聊天面板拖拽已有实现可参考：`useLayoutState.ts` 的 `handleMouseDown/Move/Up` 与 `DesktopLayout.tsx` 的分隔拖拽条。

**待办**：
- [ ] 所有左侧面板右边缘加拖拽手柄（桌面端；移动端保持全宽不参与）。
- [ ] 拖拽时抽屉宽度与 pinned 占位宽度同步变化；unpinned 浮层模式只改抽屉自身宽度。
- [ ] 统一/合理的最小最大宽度限制，并持久化各面板宽度。
- [ ] 确认各面板内容在宽度变化时布局自适应（尤其 LLM 配置卡片）。

---

## 既有测试失败（非本次改动引入，2026-06-30 mock 全量测试发现）

以下 2 个用例在 `cd packages/backend && npm test` 中失败，经核查均为**既有问题**，与 asar 打包迁移 / autoUpdater 修复无关（`git diff --stat` 对应文件为空）。暂不修复，留待后续处理。

### 1. GitStateService > `branch operations work correctly`

- **文件**：`packages/backend/src/services/git-state-service.test.ts`（约 line 109-127）
- **失败原因**：测试硬编码 `await service.checkoutBranch(userId, "master")`，但本机 git 默认分支是 `main`（`git init` 不再默认 master），导致 `error: pathspec 'master' did not match any file(s) known to git`。
- **服务层其实已处理**：`git-state-service.ts` 有 `getMainBranchName()`（line 224-229）能智能识别 `main`/`master`，但测试用例没用它，直接写了 `"master"`。
- **修复方向**：把测试里的硬编码 `"master"` 换成调用 `service.getMainBranchName(userId)`（或在测试里用变量捕获主分支名）。
- **影响**：在默认分支为 `main` 的开发机上 `npm test` 必挂；CI 环境若配置 `main` 同样挂。
- **单独复现**：`cd packages/backend && node --import tsx --test src/services/git-state-service.test.ts` → 27/28 pass，`branch operations work correctly` fail。

### 2. createLoggingFetch > `streaming response non-blocking`（subtest: `loggingFetch should return response before SSE body is fully consumed`）

- **文件**：`packages/backend/src/services/llm-logging-fetch.test.ts`
- **失败原因**：SSE 流"响应在 body 完全消费前返回"的时序断言，在全量并发跑（套件间资源竞争）时偶发失败。
- **性质**：**Flaky**。单独跑稳定通过（连跑 3 次 4/4 全过），只在全量并发时挂。
- **修复方向**：需排查 `createLoggingFetch` 的 SSE 非阻塞返回逻辑在并发/调度压力下的时序保证，可能要调整断言的容忍度或 mock 的 flush 时机。不在 asar/autoUpdater 改动范围。
- **单独复现**：`cd packages/backend && node --import tsx --test src/services/llm-logging-fetch.test.ts` → 4/4 pass（单独跑不挂）。

---

## Windows 打包验证（asar 迁移后，需在 Windows 机器上验证，2026-06-30）

### 背景

本次 asar 打包迁移（`asar: false` → `asar: true` + esbuild 单文件 CJS bundle）改的是**全局配置**——`electron-builder.yml` 的 `asar` / `asarUnpack` / `files` / `extraResources` 对所有平台生效，**Windows 同样受影响**。Mac 端已实测通过（`verify-packaged-app.sh` 17/17），但 **Windows 端未实测**。

Windows 打包产出 **NSIS 安装包 + Portable ZIP** 两种（与 Mac 的 DMG+ZIP 对应）。

### 受影响、需在 Windows 验证的点

1. **打包本身不报错**：`npx electron-builder --win nsis zip --x64 --config packages/electron/electron-builder.yml` 能跑通（Mac 上未交叉验证）。
2. **app.asar 生成 + 入口能加载**：Windows 打包后 `app.asar` 存在，`main.cjs` 能被求值（对应 Mac 上「main.cjs 在 asar 内、Electron 能加载」）。
3. **前端 dist 解包可被 backend 读**：`app.asar.unpacked/packages/frontend/dist/index.html` 存在，浏览器访问 `http://localhost:3001/` 返回 200（backend 子进程读 asar 外 dist，平台无关逻辑，但需 Windows 实测确认路径解析）。
4. **autoUpdater 不报 `autoUpdater is not defined`**：启动 30s 后日志无该错误，且有 `Checking for update`（autoUpdater 作用域修复平台无关，但 Windows 走 NSIS 更新路径，需确认 `quitAndInstall` 流程）。
5. **asar integrity**：Windows 的 asar integrity 校验由 fuse `EnableEmbeddedAsarIntegrityValidation` 控制（Mac 上该 fuse 为 Disabled，Windows 同版本 Electron 应同样 Disabled → 不校验）。删 extraMetadata 后 hash 自然正确，理论上 Windows 也安全，但需实测确认启动不因 integrity 失败。

### 验证方法（在 Windows 上）

1. 拉最新代码，`npm install`，`npm run build`（shared → backend → frontend），`npm run build:bundle -w packages/electron` + `npm run build:bundle -w packages/backend`。
2. `npx electron-builder --win nsis zip --x64 --config packages/electron/electron-builder.yml` 打包。
3. 安装 NSIS 或解压 ZIP，启动 `KnowledgeWorld.exe`。
4. 浏览器访问 `http://localhost:3001/` → 应返回前端页面（200）。
5. 等待 35s，检查日志无 `autoUpdater is not defined`。
6. （可选）触发一次手动更新检查，确认 autoUpdater 流程正常。

### 备注

- Mac 的 `verify-packaged-app.sh` 仅 macOS 可用（依赖 hdiutil/codesign）。**Windows 没有等价的自动化验证脚本**，本次为手动验证。如需长期保障，可后续补一个 Windows 版 `verify-packaged-app.ps1`。
- 本次改动对 Windows 的预期影响是**正向**的（asar 让 Windows 包也更小、启动路径更干净，autoUpdater 修复同样生效），但「未实测」就是风险，需确认。

---

## 长程任务生成页面的跨节点按钮失效（2026-07-31）

### 问题

长程任务（orchestrator 批量 dispatch page-gen 子任务）生成的介绍页里，LLM 自加了"上一颗/下一颗"导航按钮，但点击全部无效。例如行星页 mercury/venus/earth/mars/jupiter 互相链接。

LLM 写的是裸 hash：`<a href="#venus">下一颗金星</a>`（直接拿节点 id 当 anchor）。

### 根因

1. 节点 HTML 在 iframe 沙箱里渲染（`PageViewer.tsx`），iframe 与父窗口唯一通道是 postMessage，只定义了 `open_help_page`/`navigate_back`/`submit_answers`/`evaluate_answers` 四个 action——**没有"跳转到另一个知识节点"的 action**。
2. 裸 `#venus` 点击只改 iframe 内部 hash，父窗口无感知，PageViewer 不拦截 hash/`<a>` 点击。
3. `open_help_page` 也开不了知识节点：`handleOpenHelp`（`useLayoutState.ts:463`）路径写死 `/manual/{lang}/{page}.html`，只开帮助手册。打开知识节点的正确入口 `handleNodePageOpen`（`useLayoutState.ts:520`）只由地图点击触发，没暴露给 iframe。
4. LLM 之所以写 hash，是因为 `PAGE_GEN_SYSTEM_PROMPT`（`page-gen-spec.ts:68`）**完全没告诉它页面间互链该用什么 URL**。`manual://` 是帮助手册专用协议（page_id=quick-start/faq 等），跟知识节点 id（mercury/venus）是两套体系，帮不上忙。

### 临时止血（已做，2026-07-31）

在 `PAGE_GEN_SYSTEM_PROMPT` 加规则：禁止生成跨节点跳转的 `<a href="#xxx">` / `http://` / `localhost` 链接按钮（点了打不开）。详见 commit。

### 待办（正式实现，需走 dev-with-tdd-review）

要真正支持"页面间跳转"得动两层：
- **前端**：给 iframe 加 `open_node` postMessage 通道（复用 `html-templates.ts:106` 的 `postToHost` 脚手架 + `handleNodePageOpen` 入口），可能要补按 nodeId 查 htmlFile/label 的轻量查询。
- **Prompt**：告诉 LLM 用 `<button onclick="openNode(...)">` 而非 `<a href>`。

实现前需定交互形态：原位翻页（当前 PageViewer 换页）vs 新开 tab（复用 openPageTab，与地图点击一致）。

完整调研存档：[plan/tmp/2026-07-31-long-task-page-cross-node-button.md](plan/tmp/2026-07-31-long-task-page-cross-node-button.md)

---

## BatchProgressPanel 位置优化（2026-07-30）

### 问题

- BatchProgressPanel 当前放在 TabBar 下方、知识地图上方（`DesktopLayout.tsx` line 97），在地图区域顶部挤出一块区域，视觉上很突兀
- 移动端放在 chat 视图顶部（`MobileLayout.tsx` line 153），同样体验不佳
- 批次进度是聊天对话的一部分，放在地图区域割裂了交互流

### 优化方向

- 方案 A：移到聊天面板内，作为聊天消息的一部分显示（类似工具调用卡片，跟随对话流滚动）
- 方案 B：在 ChatPanel 顶部（输入框上方）显示一个可折叠的进度条/摘要，不占地图空间
- 方案 C：保持现状但优化样式，使其更紧凑不突兀

### 相关文件

- `packages/frontend/src/components/Layout/DesktopLayout.tsx` — desktop 布局中 `<BatchProgressPanel>` 位置
- `packages/frontend/src/components/Layout/MobileLayout.tsx` — mobile 布局中 `<BatchProgressPanel>` 位置
- `packages/frontend/src/components/BatchProgressPanel/BatchProgressPanel.tsx` — 面板组件本身
- `packages/frontend/src/components/ChatPanel/batch-progress-reducer.ts` — 进度状态 reducer

---

## LLM 交互并行度限制（2026-07-23）

### 问题

- toolQueue（`packages/backend/src/agents/tool-queue.ts`）已串行 tool execute（concurrency=1），但 **LLM 交互本身**（主 agent streamText + title generation fire-and-forget + guidance + 子代理 streamText + plan_intro_page + quiz-evaluate + guard relevance check）可能同时调 LLM API
- 方舟等 LLM API 不支持大并行，多请求同时会排队/报错（rate limit / 首字节延迟）
- 实测：review_animation 子代理 step 出现 `connect=199s` 首字节延迟（疑似 API 排队）；线上 review_animation `#4=650s` / `#5=537s` 同类（connect vs recv 分解后高度怀疑是代理首字节延迟）

### 现状（修复前）

- toolQueue 只串行 tool execute，不限 LLM HTTP 请求并行度
- `createModel`（`llm.ts`）是所有 LLM 调用的入口，fetch 链 `createRetryingFetch(createLoggingFetch())` 无并发限制
- `guard.config.ini [agent_flow]` 只有 `max_steps` / `max_tool_calls` / `default_timeout_seconds`，无 LLM 并行度配置

### 方案（已实现 2026-07-23）

- 在 `createModel` 的 fetch 链最外层加 `createConcurrencyLimitedFetch`（semaphore），限制同时进行的 LLM HTTP 请求数
- 配置 `max_parallel_llm_calls`（`guard.config.ini [agent_flow]`，默认 **1 = 所有 LLM 调用串行**）
- 全局共享 limiter（per process，`llm-concurrency.ts` `getLlmLimiter`）
- mock 测试用 `modelOverride` 绕过 `createModel`，不受限（不破坏现有测试）

### 遗留

- `max=1` 串行会让 title generation / guidance 排队等主 agent LLM，增加 turn 总时长。如确认方舟 API 支持多并行，可调大 `max_parallel_llm_calls`
- semaphore 的 waiters 不响应 abort signal：abort 的请求会排队等前一个释放后才抛 abort，增加 abort 延迟（串行场景可接受；如需更精细可在 `runExclusive` 里检查 `init.signal`）
