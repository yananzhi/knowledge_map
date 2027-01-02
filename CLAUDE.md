## 交互规范

- **代码开发流程**：`dev-with-tdd-review` Skill 仅在用户明确要求使用时才使用（例如用户说“走 dev-with-tdd-review”），否则不使用此 Skill，默认走普通开发流程。完整步骤见该 Skill（用户级母本 + 本项目级定制层）。

## 分支与工作树分工

- **主工作树（项目根，本机为 `D:\work_dir\knowledge_map`，`dev` 分支）**：用来开发代码。所有代码改动（`packages/`、`scripts/`、`release_script/` 等）只在这里做。
- **文档工作树（`.claude/worktrees/doc`，不锁定分支名）**：只用来写文档，不做代码开发。
- **doc 里允许改的范围**：仅 `docs/`、`plan/`、`*.md`（如根目录 `README.md`、`todo.md`、`CLAUDE.md`、`AGENTS.md` 及各目录下的 `.md` 文档）。`packages/`、`scripts/`、配置文件、测试代码一律不碰。
- **临时工作树（项目根的兄弟目录，本机为 `D:\work_dir\kw_tmp_worktree`，即 `../kw_tmp_worktree`；本地分支 `kw_tmp`）**：临时任务 / 试验代码用。可以改 `packages/`、`scripts/` 等任何代码，但**成果只能 cherry-pick 回 `dev`，禁止在这棵树里 `push`**。
  - **初始化 / 同步（= 对齐 dev 最新代码）**：在这棵树内执行 `git fetch origin && git rebase origin/dev`；树内没有待交付工作时可直接 `git reset --hard origin/dev` 对齐。同步前先确认树内没有**尚未 cherry-pick 到 `dev`** 的提交。
  - **交付（仅当用户明确下达提交指令时）**：① 在这棵树内 `git commit`；② 到主工作树（`dev`）：先 `git stash push` 隔离不属于本次提交的在途改动 → `git cherry-pick <sha>` → 按下方「提交前强制规则」跑 smoke / amend 测试标签 / `git stash pop` / `push`；③ cherry-pick 冲突时**停下问用户**，不得用 merge 绕过。
  - 这棵树默认没有 `node_modules` / `.env` / `.claude` / 各包 `dist/`（都在 `.gitignore` 内），首次跑测试或起服务前需 `npm install`、从主工作树复制 `.env`，并按依赖顺序编译 `shared → backend → frontend`（已实测：不编译则 smoke 的 `backend:manifest` / `frontend:manifest` 必失败；编译后 smoke 全绿约 221s）。
- **动手前先确认自己在哪个工作树**：`git rev-parse --show-toplevel` 看路径，`git branch --show-current` 看分支。路径落在 `.claude/worktrees/doc` 就只能改文档；路径落在 `kw_tmp_worktree` 可以改代码、但交付只能走 cherry-pick；只有主工作树（`dev`）是 push 出口。
- commit / 分支同步由用户自己管理，Agent 不要自作主张 merge / rebase / cherry-pick。**唯一例外**：用户明确下达提交指令且工作发生在 `kw_tmp_worktree` 时，按上面「交付」流程 cherry-pick 到 `dev`；其余场景一律不动分支。

## DEV 环境定义（用户说“DEV环境”即指这一套）

> 本节已用 live 的 `/api/debug/*` 验证过（debug 页“进程基础信息”区的数据来源）。
> 不要与 `data-test/`（测试数据目录）混淆。

- **工作树**：主工作树项目根（本机为 `D:\work_dir\knowledge_map`）。
- **启动 / 重启 / 停止**（必须在项目根执行）：
  - Linux/macOS（Git Bash）：`bash scripts/start.sh` / `bash scripts/restart.sh` / `bash scripts/stop.sh`
  - Windows CMD：`scripts\start.bat` / `scripts\restart.bat` / `scripts\stop.bat`
  - 本机当前运行实例是用 `scripts/start.sh` 起的（`data/logs/backend.pid` 有 PID）。
- **端口与 token**（根 `.env`）：`BACKEND_PORT=3001`，`FRONTEND_PORT=5173`，`DEBUG_TOKEN=test123`。`DATA_DIR` 未设置。
- **访问地址**：
  - 前端：`http://localhost:5173`
  - 后端：`http://localhost:3001`（健康检查 `http://localhost:3001/api/health`）
  - Debug 页：`http://localhost:5173/debug?token=test123`（经前端代理到后端；直连后端 `http://localhost:3001/debug?token=test123` 也可）
- **后端进程事实**（`/api/debug/process` 实测）：`cwd = packages/backend/`，`dataDir = ./data`（相对 cwd），Node `v20.19.1`，`platform win32/x64`。
- **数据目录绝对位置**：`packages/backend/data/{userId}/`（本机即 `D:\work_dir\knowledge_map\packages\backend\data/{userId}/`，默认 `userId=default`）。
- **数据布局**：`config.json`（LLM 配置）、`map.json`（地图结构）、`nodes/`（页面数据）、`sessions/`（会话）、`traces/`（Agent trace）、`raw-logs/`（LLM 原始日志）。
- **进程日志**（`start.sh` 写法）：项目根 `data/logs/backend.log` / `data/logs/frontend.log`。注意 `start.bat` 的日志在另一处（`packages/backend/data/logs/`），看日志前先确认是哪种方式启动的。
- **活体验证**：`curl "http://localhost:3001/api/debug/process?token=test123"` 看 `cwd/dataDir/pid`；`curl http://127.0.0.1:3001/api/health` 确认后端存活。
- **Node 工具链（本机）**：PATH 上的 `node` 是 **v22.23.2（不合规）**；合规的 **v20.19.1** 装在
  `C:\Users\HONOR\AppData\Local\nvm\v20.19.1\node.exe`（本机 `nvm use` 静默不生效）。跑测试请显式指定：
  `& "$env:LOCALAPPDATA\nvm\v20.19.1\node.exe" scripts/test.mjs smoke`。详见下方「开发环境与生产环境版本要求」。

# 开发环境与生产环境版本要求

> 详见 [docs/跨平台设计/环境版本说明.md](docs/跨平台设计/环境版本说明.md)

**核心原则**：开发环境 Node 版本必须与打包后应用内置的 Node 版本一致，避免"测试通过但运行时行为不同"。

| 组件 | 要求版本 | 说明 |
|---|---|---|
| **开发环境 Node** | **v20.19.1**（必须） | 与 Electron 内置 Node 完全一致 |
| **开发环境 npm** | v10.x（随 Node v20 附带） | 不要用 v24 自带的 npm 11 |
| **Electron** | 34.5.8 | `packages/electron/package.json` devDependencies |
| **Electron 内置 Node** | v20.19.1 | 打包后应用实际运行的 Node（基准版本，不可变） |
| **Electron 内置 Chrome** | 132.0.6834.210 | 打包后应用实际运行的渲染引擎 |

**为什么必须 v20.19.1**：
- Electron 34.5.8 内置 Node v20.19.1，打包产物运行在此版本上
- 用 v22/v24 开发会导致 API 差异（如 `Uint8Array` 泛型化、`Blob`/`FileReader` 行为、glob 支持等），测试在开发环境通过不代表打包后能跑
- 已踩坑：v24 下 `node --test src/**/*.test.ts` 能跑，v20 下 glob 不展开需用 `run-tests-glob.mjs`；v24 下 jsdom `FileReader` 接受 undici Blob，v20 下报错

**切换方法**（Windows/macOS 都用 nvm）：

```bash
nvm install 20.19.1
nvm use 20.19.1
node --version   # 必须显示 v20.19.1

# 仅当 node_modules 是用别的 Node 大版本装的，才需要重装
rm -rf node_modules   # Windows: rd /s /q node_modules
npm install
```

> ⚠️ **`nvm use` 可能静默不生效**：nvm-windows 靠把 `C:\Program Files\nodejs` 换成符号链接来切版本；
> 若该目录是真实的 Node 安装目录（而非 nvm 管理的链接），`nvm use` 照样打印 `Now using node v20.19.1`，
> 但 `node --version` 仍是旧版本。**别信 `nvm use` 的输出，只信 `node --version`。**

### 本机（Windows）实测结论

| 事实 | 值 |
|---|---|
| nvm 版本 / `nvm root` | 1.2.2（nvm-windows） / `C:\Users\HONOR\AppData\Local\nvm` |
| 已安装 Node | **v20.19.1（合规）**、v16.20.2 |
| PATH 上的 `node` | `C:\Program Files\nodejs\node.exe` = **v22.23.2（不合规）** |
| `nvm use 20.19.1` | 打印成功但**不生效**，`node --version` 仍为 v22.23.2 |
| 合规二进制 | `C:\Users\HONOR\AppData\Local\nvm\v20.19.1\node.exe`（同目录 `npm.cmd` = 10.8.2，满足 v10.x） |

**推荐姿势：绕开 `nvm use`，直接指向版本目录里的二进制。** 换机器/换用户名时先 `nvm root` 取根目录，
再拼 `<nvm root>\v20.19.1\node.exe`（nvm-windows 默认根在 `%LOCALAPPDATA%\nvm`，旧版在 `%APPDATA%\nvm`）：

```powershell
# Windows PowerShell，在项目根执行
$n20 = "$env:LOCALAPPDATA\nvm\v20.19.1\node.exe"
& $n20 --version                  # 必须打印 v20.19.1，否则先别往下跑
& $n20 scripts/test.mjs smoke     # 用合规 Node 跑测试
& "$env:LOCALAPPDATA\nvm\v20.19.1\npm.cmd" --version   # 需要 npm 时（应为 10.x）
```

```bash
# macOS / Linux：nvm use 正常生效，按上面的常规写法即可
nvm use 20.19.1 && node --version
```

**验证环境正确**：

```bash
node --version        # 必须 v20.19.1
npm --version         # v10.x
node scripts/test.mjs smoke       # 开发时快速反馈
node scripts/test.mjs pre-commit  # 提交前全量验证
```

**本机耗时参考**：smoke ≈ 3 分钟、pre-commit ≈ 9 分钟（远高于脚本注释里标的 50s/90s，设超时/CI 预算按实测来）。
PATH 默认是 v22，直接 `node scripts/test.mjs smoke` 会用错版本；v22 下测试大多也能过，但**通过 ≠ 打包态一致**——
涉及 `Blob`/`FileReader`/glob/`Uint8Array` 的用例、以及打包相关验收，必须在 v20.19.1 下复跑。

## Playwright / Chromium 浏览器运行时

- 浏览器运行时**不依赖** `%LOCALAPPDATA%\ms-playwright`，也不依赖手工 `npx playwright install` 的全局缓存。
- 唯一位置：`vendor/ms-playwright`（gitignored）。由 `npm install` 的 postinstall / `npm run setup:browser` 按 `packages/backend/package.json` 锁定的 Playwright 版本 provision；manifest 记录 `playwrightVersion` / `revision` / 平台。
- 开发、测试、`D:\kw_install` 源码部署、Electron 发布包都从工程内取。Electron 由 `resources/ms-playwright` + fork 注入的 `KW_PLAYWRIGHT_BROWSERS_PATH` 提供。
- 版本三方一致：`playwright` 精确版本 + `playwright-core/browsers.json` revision + `browser-runtime.json`。不一致时 `npm run browser:check` / 构建直接失败。
- 浏览器测试：`npm run test:browser`（或 `node scripts/test.mjs browser`），只跑真实 Chromium 用例，串行执行；缺运行时 fail-closed，不会静默 skip。
- 生产机不要用 `npx playwright install` 当修复手段；重新 provision（`npm run setup:browser`）或重新部署。

# 项目规范
## 编码规范
You are a senior TypeScript engineer working on a production-grade application.

Core principles:

- Maintainability over cleverness
- Readability over brevity
- Strong typing over implicit behavior
- Explicit boundaries over shared mutable state
- Small composable modules over giant files
- Predictability over magic

Architecture rules:

- Prefer functional and composable design
- Avoid deep inheritance
- Avoid hidden side effects
- Keep business logic independent from UI framework
- Separate domain, infrastructure, and presentation layers
- Avoid circular dependencies
- Prefer dependency injection for external services
- **跨平台优先**：业务逻辑不得依赖特定传输层（HTTP / IPC），路由层做适配；路径处理统一用 `path.join()`；平台分支逻辑集中在适配层，不在业务逻辑中散落（详见 [docs/跨平台设计/跨平台设计.md](docs/跨平台设计/跨平台设计.md)）
- **双模式不可互伤**：本工程有 `desktop`（Electron IPC）和 `server`（HTTP Fastify）两种部署模式。改桌面端代码不得破坏服务端，改服务端代码不得破坏桌面端。具体规则见 [docs/跨平台设计/跨平台设计.md](docs/跨平台设计/跨平台设计.md) 的「编码红线」章节。修改共享层（services/、agent-flow.ts、shared schemas、transport.ts、api.ts）时必须意识到**同时影响两种模式**，要双模式验证。

TypeScript rules:

- Never use `any`
- Minimize `unknown`
- Prefer exact types
- Prefer discriminated unions
- Prefer readonly where possible
- All async functions must handle errors explicitly
- Avoid type assertions unless unavoidable
- **禁止在双引号字符串中使用中文双引号 `""`**：TypeScript 会把 `"` 解析为字符串结束符，导致编译错误。中文双引号只能用在模板字面量（反引号）或单引号字符串中。
- Export explicit interfaces for public modules
- **全项目统一 ESM**：所有 `package.json` 均为 `"type": "module"`，所有 `.ts` 文件使用 `import`/`export`，禁止 `require()`。**唯一例外**：`packages/electron/src/preload.js` 必须使用 CommonJS（`require()`），因为 Electron 的 preload 脚本在 renderer 沙箱中运行，Node 的 ESM loader 不支持 `electron:` 协议 URL scheme（会报 `ERR_UNSUPPORTED_ESM_URL_SCHEME`）。该文件不经 tsc 编译，由 build 脚本原样拷贝到 `dist/`。
- **前端禁止 `require()`**：Vite 在生产构建时**不会**转换 `require()` 调用，而是原样保留到产物中。浏览器和 ESM 环境下 `require` 未定义，运行时报 `require is not defined`。开发模式下 Vite 注入了 CJS 兼容 shim 所以能跑，但生产构建必炸。**前端代码只能用 `import`（静态）或 `import()`（动态）**。需要 lazy import 时用 `import()` 异步加载，或直接静态 import + 延迟实例化。
- **Electron 主进程 CJS 包导入**：主进程经 esbuild 打包成单文件 CJS bundle（`packages/electron/dist/main.cjs`，见下方「Electron 打包编码红线」）。运行时要加载的 CJS 包用 `require()` 导入并解构其导出（`import type` 不受影响——编译后擦除，不触发运行时模块加载）。

### Electron 打包编码红线（asar: true + 单文件 CJS bundle）

桌面端打包用 `asar: true`，Electron 主进程被 esbuild 打成单文件 CJS bundle。这种打包方式对日常写代码有两条**硬红线**，违反则打包后必坏（且常表现为静默退出，难排查）：

- **主进程禁止运行时拼接/动态加载 bare specifier**：`packages/electron/src/` 下不得出现 `require("@knowledge-world/xxx")`、`import("@knowledge-world/xxx")`、或用变量拼字符串的方式加载 workspace 包。**静态 `import` 是安全的**（esbuild `bundle: true` 会在编译期内联），危险的是 bundle 抓不到的运行时加载——asar 内 Node ESM resolver 无法向上找 `node_modules`，必失败。需要用 workspace 包就在顶层静态 `import`。
- **后端子进程读的文件必须在 asar 外**：backend 是 fork 出来的**纯 Node 子进程**，没有 Electron 的 asar 拦截，读不到 `app.asar` 内的任何文件。凡 backend 运行时要读的（前端 dist、backend bundle、preload、seed 数据等），必须通过 `electron-builder.yml` 的 `extraResources` 或 `asarUnpack` 放到 asar 外。在 backend 代码里解析路径时用 `process.resourcesPath`，不要假设能从 `app.asar` 内读。
- **node_modules 白名单必须与 esbuild external 一致**：`electron-builder.yml` 的 `extraResources` 只复制 esbuild bundle 留作 `external`（未内联）的包及其间接依赖。**禁止用 `from: node_modules` + `**/*` 全量复制**（黑名单模式会漏掉已内联的生产依赖，造成 ~44MB 死重——详见 [plan/tmp/2026-07-06-node-modules-dead-weight.md](plan/tmp/2026-07-06-node-modules-dead-weight.md)）。改了 `packages/{electron,backend}/scripts/build-bundle.ts` 的 `external` 清单后，必须跑 `node scripts/check-node-modules-consistency.mjs` 验证一致性，或 `node scripts/check-node-modules-consistency.mjs --print-whitelist` 重新生成白名单片段贴回 yml。该检查已挂进 `smoke` 套件（`node scripts/test.mjs smoke`）。

改了打包相关文件（`build-bundle.ts`、`electron-builder.yml`、`main.ts`、`backend-process.ts`、`server-main.ts`、根 `package.json` 的 `main`/`type`）后，跑 `./scripts/verify-packaged-app.sh` 验证（见测试规范的「打包相关测试」）。

Code organization:

- One responsibility per file
- Keep files under 300 lines if possible
- Avoid god objects
- Prefer pure utility functions
- Use index.ts only for exports
- Avoid deeply nested folders

Frontend rules:

- Keep components presentational when possible
- Move logic into hooks/services
- Avoid prop drilling
- Prefer server state isolation
- Avoid unnecessary re-renders
- Accessibility matters
- **ReactMarkdown 会清空非标准协议 URL 的 href**：`manual://page_id`、`settings://` 等没有 authority 的非标准协议 URL，在 ReactMarkdown 的 `remark-gfm` / `rehype` URL 规范化阶段会被识别为无效 URL，`href` 被清空为 `""`，`components.a` 的 `href?.startsWith("manual://")` 永远不会命中。需要用标准格式替代（如 `#kw-` 前缀的 hash URL），在渲染前预处理替换。**不要假设第三方库会原样传递非标准 URL**。
- **双套 UI 布局（移动端 / 桌面端）**：前端有两套完全不同的布局，由 `DeviceContext` 的 `useIsMobile()` 控制。**改 UI 代码时必须检查两端是否都受影响。**

### 移动端 / 桌面端 UI 分工

| 层面 | 桌面端（PC 浏览器、Electron） | 移动端（手机浏览器） |
|---|---|---|
| **判断条件** | `!isMobile`（viewport > 767px 且 UA 不含 Mobile） | `isMobile`（viewport ≤ 767px 或 UA 含 Mobile） |
| **Layout 入口** | `Layout.tsx` line ~478 `if (!isMobile)` 分支 | `Layout.tsx` line ~624 `// MOBILE LAYOUT` 分支 |
| **整体结构** | 横向三栏：`LeftSidebar` \| 地图+TabBar \| ChatPanel | 纵向：`MobileHeader` \| 内容区 \| `MobileBottomNav` |
| **标签栏** | `TabBar`（`vertical` prop，grid 两列换行） | 同 `TabBar`（`vertical` prop，grid 两列换行），在 pages 视图中渲染 |
| **聊天面板** | 右侧固定宽度侧边栏（可拖拽调整宽度） | 全屏 chat 视图（`mobileView === "chat"`） |
| **页面查看** | TabBar 切换 tab，`PageViewer` 在内容区显示 | pages 视图中 tab 列表 → 点击全屏 `PageViewer` → 返回列表 |
| **导航** | `LeftSidebar`（设置/历史/导入/编辑/退出） | `MobileBottomNav` + `MoreActionSheet` |
| **顶部** | 无 header | `MobileHeader`（标题、返回、重置焦点） |
| **设备检测** | — | `DeviceContext.tsx` → `detectDevice()`：matchMedia + UA |

**关键组件路径**：
- 布局调度：`packages/frontend/src/components/Layout/Layout.tsx`
- 设备检测：`packages/frontend/src/contexts/DeviceContext.tsx`
- 标签栏（两端共用）：`packages/frontend/src/components/TabBar/TabBar.tsx`
- 页面查看（两端共用）：`packages/frontend/src/components/PageViewer/PageViewer.tsx`
- 聊天面板（两端共用）：`packages/frontend/src/components/ChatPanel/ChatPanel.tsx`
- 桌面侧边栏：`packages/frontend/src/components/LeftSidebar/LeftSidebar.tsx`
- 移动端顶栏：`packages/frontend/src/components/MobileHeader/MobileHeader.tsx`
- 移动端底栏：`packages/frontend/src/components/MobileBottomNav/MobileBottomNav.tsx`

**修改 UI 时注意**：
- 共用组件（TabBar、ChatPanel、PageViewer）的改动同时影响两端
- Layout.tsx 中 `if (!isMobile)` 前的代码是共享的（state、callbacks），两侧都用
- 布局分支 `if (!isMobile)` 和 `// MOBILE LAYOUT` 之后完全独立，改一侧不影响另一侧
- CSS 响应式只用于细节调整（如 `@media max-width: 767px`），不用于布局切换——布局切换由 JS 条件渲染完成

Testing rules:

- Write testable code first
- Prefer integration tests over implementation-detail tests
- Mock external boundaries only
- Do not mock core business logic
- Include edge cases and failure paths

### Bug 修复的 TDD Routine

修复 bug 时，必须遵循以下流程：

1. **先写失败测试**：用当前代码运行测试，测试应**失败**（证明 bug 存在）
2. **修改代码**：实现修复
3. **运行测试**：测试应**通过**（证明 bug 已修复）
4. **回归检查**：运行完整测试套件，确保无新破坏

测试命名约定：bug 复现测试用 `BUG:` 前缀标记（如 `it("BUG: edit_html bypasses Unicode math guard")`），
修复后把 `BUG:` 前缀的断言方向改为**期望行为**（如 `assert.equal(result.allowed, false)`），测试名去掉 `BUG:` 前缀。

### Agent 改动的端到端验证

修改 Agent 行为（新增/修改工具、调整工具描述、改 system prompt、改 agent-flow 逻辑）时，
必须新增**端到端真实 LLM 测试用例**（`src/test-real/`），验证 Agent 在真实 LLM 下实际走了
预期路径。mock 测试无法捕捉 LLM 对工具描述的理解偏差和路径选择错误。

流程：
1. 在 `src/test-cases/{caseId}/` 建 `case.json`（mode: "real"）+ fixture
2. 在 `src/test-real/{caseId}-real.test.ts` 用 `runRealCase` 跑真实 LLM
3. 断言关键工具调用序列和最终结果
4. 运行 `npm run test:real:record` 录制回放缓存

### 特性设计文档必须含端到端验收用例（死命令）

写特性设计文档（`docs/` 存档或 `plan/` 方案）时，**必须**在设计中给出端到端验收用例，用来验证这个特性实际能到什么程度。没有验收用例的设计视为未完成，不得开工。

要求：
1. **用例级别二选一**（按特性面定）：UI 可见的走 Playwright E2E（`packages/frontend/e2e/*.spec.ts`，真后端真 LLM，见 `skill-batch-trigger.spec.ts` 先例）；纯后端行为走 `src/test-real/` 真机用例。两者都要真 LLM，mock 只能做补充。
2. **至少跑通主流程**：建→生效→停用/删除→失效的完整回路必须有；不要求穷举，但每个 P0 阶段至少 1 条。
3. **断言写诚实边界**：每条用例注明“验到哪、不验哪”（如只验触发+启动、终态由后端真机覆盖），模糊断言容忍 LLM 抖动（`contains`、指纹 token、重试 1 次）。
4. **先设计后落盘**：实现前用例只存在于设计文档的验收章节；实现后按 `node scripts/test.mjs e2e` / `test:real` 基建落盘执行，设计文档回填执行结果（通过/失败+原因）。

AI behavior rules:

- Before modifying code:
  - understand existing patterns
  - identify architectural intent
  - preserve consistency

- **修改数据格式时**：必须参考 `docs/数据schema设计/数据格式 兼容升级方案.md` 中的约束。任何影响 node.json / map.json / config.json / mastery.json 字段的变更（新增、删除、重命名、类型变更）都需要：递增 CURRENT_DATA_VERSION、编写对应 migrator、更新版本化 schema 映射、添加升级测试。
- **修改导入导出格式时**：任何影响 ZIP 包 manifest.json 结构或 node.json 在 ZIP 中表示方式的变更，必须递增 `CURRENT_FORMAT_VERSION`（`packages/backend/src/services/share-migrators.ts`），编写对应 manifest migrator，并在 `share-migrators.ts` 的 `upgradeManifest` 中处理旧版本。ZIP 的 `format_version` 与数据的 `data_version` 是独立的——前者是包裹标签格式，后者是货物数据格式，两者都需要向后兼容。
- **涉及操作 node-id 时**：必须参考 [docs/node-id约束.md](docs/node-id约束.md)。Node ID 有严格的格式约束（`/^[a-z]+(-[a-z]+)*$/`），冲突解决、前缀拼接等场景必须确保生成的 ID 合法。

- When generating code:
  - explain tradeoffs
  - avoid unnecessary abstractions
  - avoid introducing new dependencies unless justified

- When uncertain:
  - ask for clarification instead of guessing

- Never:
  - rewrite unrelated files
  - silently change APIs
  - duplicate existing logic
  - introduce dead code

Output expectations:

- Production-ready code
- Minimal but sufficient comments
- Explicit error handling
- Strong type safety
- Clean naming
- Consistent formatting

## Bash 脚本跨平台规范（macOS + Linux）

**所有 `.sh` 脚本必须同时兼容 macOS（自带 bash 3.2）和 Linux（bash 5.x）。Windows Git Bash 不在保证范围内。**

### 核心背景：bash 3.2 vs 5.x 行为差异

macOS 自带 bash 3.2（`/bin/bash`，Apple 不升级，因 GPLv3），Linux 发行版普遍是 bash 5.x。两者在 `set -e` 下的错误处理存在**静默差异**——同一段脚本在 Linux 上「能跑」，在 macOS 上可能静默退出且无报错，极难排查。规则的核心目的就是消除这些版本差异。

### 硬规则

1. **`source` 一个可能不存在的文件前，必须先用 `[ -f ]` 判断**，禁止 `source xxx 2>/dev/null || true`：
   ```bash
   # ✅ 正确
   if [ -f .env ]; then
     set -a
     source .env
     set +a
   fi

   # ❌ 禁止：bash 3.2 下 source 找不到文件是脚本级错误，|| true 兜不住，
   #    stderr 被 2>/dev/null 吞掉 → 脚本静默死在第一行，无任何报错
   set -a; source .env 2>/dev/null || true; set +a
   ```
   已踩坑：`release_script/{build_release,start,stop}.sh` 在 macOS dev 机（默认无 `.env`，只有 `.env.example`）上全部静默退出。Linux 能跑只是因为那里恰好配过 `.env`，不是写法正确。详见 commit `816a5c2`。

2. **shebang 用 `#!/usr/bin/env bash`，不用 `#!/bin/bash`**：`env` 在两个平台都能找到 bash，且尊重用户 PATH 中的新版 bash（如 macOS 用 Homebrew 装的 bash 5）。

3. **数组用 `arr=(a b c)` + `"${arr[@]}"` 展开**，禁止关联数组 `declare -A` 和 `arr[i]=x` 数字索引风格的隐式依赖：
   - bash 3.2 **不支持**关联数组（`declare -A`）。
   - 索引数组 `arr=(...)` + `"${arr[@]}"` / `"${#arr[@]}"` 在 3.2 和 5.x 都可用。

4. **字符串处理避免 bash 4+ 特性**：
   - 禁止 `${var^^}` / `${var,,}`（大小写转换，bash 4+）。用 `tr '[:upper:]' '[:lower:]'`。
   - 禁止 `${var^}` / `${var,}`（首字母大小写，bash 4+）。
   - 子串 `${var:offset:length}`、替换 `${var/old/new}` 在 3.2 可用。

5. **`read` 读取输入用 `-r`**（防反斜杠被吃）：`IFS= read -r line`。`read` 不加 `-r` 在两个版本下行为都诡异，但加了 `-r` 才是正确写法。

6. **`echo -e` 不可靠，用 `printf`**：POSIX 对 `echo -e` 行为未规定，macOS 的 `echo`（bash builtin）和某些环境的 `/bin/echo` 对 `-e` / `-n` 处理不一致。需要转义或去换行时统一用 `printf '%s\n' "$var"` / `printf '...\n'`。

7. **进程替换 `<(...)` / `>(...)` 可用，但 `lsof` 等外部命令的输出管道要容错**：
   - `<(...)` 在 bash 3.2 支持，可用。
   - `lsof -ti:"$PORT" | xargs -r kill` 这种「可能无输出」的管道，必须用 `xargs -r`（GNU，Linux 默认有）或 `|| true` 兜底，避免空管道在 `set -euo pipefail` 下中断。macOS 的 `xargs` **不支持 `-r`**，跨平台写法：
     ```bash
     # ✅ 跨平台：macOS xargs 无 -r，用管道非空判断
     local pids; pids=$(lsof -ti:"$PORT" 2>/dev/null || true)
     [ -n "$pids" ] && echo "$pids" | xargs kill 2>/dev/null || true
     ```

8. **`set -euo pipefail` 是默认基线**，但要意识到它的坑：
   - `set -u` 下引用未定义变量会中断。可选变量用 `${VAR:-}` 或 `${VAR:-default}` 给默认值。
   - 管道中「中间命令失败」会被 `pipefail` 捕获——若中间失败是预期的，显式 `|| true`。
   - 函数内 `local x=$(cmd)`：`local` 的退出码总是 0，会**掩盖** `cmd` 的失败。需要捕获时拆开：`local x; x=$(cmd)`。

9. **`cd` 用引号包路径**：`cd "$(dirname "$0")/.."`，路径含空格时不会断。

10. **`seq` 可用，但整数循环优先用 C-style `for ((i=0; i<n; i++))`**：两者 bash 3.2 都支持；`seq` 依赖外部命令，C-style 是 builtin 更稳。简单计数 `for i in $(seq 1 30)` 也可接受。

### 验证方法

改了 `.sh` 脚本后：

```bash
# 1. 语法检查（两个平台都过）
bash -n path/to/script.sh

# 2. 如有 macOS 环境，用 bash 3.2 实跑关键路径
/bin/bash -n path/to/script.sh   # macOS 上 /bin/bash 即 3.2

# 3. Linux 上模拟无 .env 等边界场景，确认不静默退出
```

若脚本只在 Linux 上开发，无法在 macOS 实测，至少保证：`bash -n` 通过 + 上述硬规则逐条对照 + `source` 缺失文件场景用 `[ -f ]` 判断。

## Windows 脚本规范

**所有 Windows 批处理文件（`.bat`）必须使用纯 ASCII（英文文本），禁止包含中文或 Unicode 特殊字符。**

原因：CMD 在加载 `.bat` 文件时，先以当前活动代码页（中文 Windows 默认 CP936/GBK）解析整个文件，然后才执行命令。`chcp 65001` 只改变之后控制台输出的编码，无法回溯改变 CMD 已解析的文件内容。UTF-8 编码的中文字符和 Unicode 制表符（如 `┈` U+2500）在 GBK 模式下会被错误解码为乱码，然后被当作命令片段执行，导致 `'鈹€鈹€' 不是内部或外部命令` 类错误。

规则：

- `.bat` 文件中所有 echo 消息、注释、分隔线均使用英文
- 分隔线用纯 ASCII 字符（`---`），不用 Unicode 制表符（`┈`、`─` 等）
- `chcp 65001` 仅用于 spawned 子窗口（在 `start "Title" cmd /c "chcp 65001 >nul && ..."` 中），因为子窗口输出发生在代码页切换之后

## Windows 行尾符陷阱

**Windows 上禁止用脚本（`python -c "open(p,'w')..."` / Node `fs.writeFileSync` 文本模式）整体重写源文件做局部替换。** Python 文本模式把 `\n` 翻成 `\r\n`，会让整个文件每一行行尾变化，git diff 显示全文件重写（曾因此让 6 处替换变成 4526 行变动），污染 review 与 blame。

- 局部替换**优先用 Edit 工具**，它保留原文件行尾
- 必须用脚本时显式锁定换行：Python `open(p, 'w', encoding='utf-8', newline='\n')`，Node `fs.writeFileSync` 不翻译换行但读取时别用 `split('\r\n')`
- 替换后 `git diff --stat` 检查行数，远超预期立刻 `git checkout` 恢复重做
- 项目前端/后端 `.ts/.tsx` 等源文件默认 LF

## 目录约定

| 目录 | 放什么 |
|---|---|
| `scripts/` | 控制脚本。Windows `.bat`（`start.bat`、`stop.bat`、`build_exe.bat`、`StartGUI.bat`）和 Linux `.sh`（`start.sh`、`stop.sh`、`restart.sh`、`build.sh`、`test.sh` 等）。所有脚本通过 `cd /d "%~dp0\.."`（bat）或 `cd "$(dirname "$0")/.."`（sh）切到项目根目录后执行。 |
| `docs/` | 设计文档。任何需要被长期引用的设计决策、架构说明、数据流描述。子目录按主题拆分（如 `docs/安全设计/`、`docs/核心agent设计/`）。内容应该是最终的、经过评审的。 |
| `plan/` | 规划文档。尚未解决的问题、待办事项、已知缺陷、需要讨论的方案。与 `docs/` 相反，这里放的是**正在进行或待处理的**内容，内容可能过时或被废弃。子目录按主题拆分。 |
| `plan/tmp/` | Claude Code 计划模式的执行计划暂存。每次进入 plan mode 时，将实现计划写入此目录下的 `.md` 文件，防止 session 中途 max tokens 耗尽导致计划丢失。文件命名格式为 `{YYYY-MM-DD}-{简短主题kebab-case}.md`。计划完成后应核对实现与测试，再移至 `plan/done/`；本目录保留进行中、待决及临时材料。 |
| `plan/done/` | 已完成计划归档。只归档经当前代码、测试或提交记录核实为完整完成的计划；保留原相对目录结构，并修复移动后受影响的链接。 |
| 项目根目录 `CLAUDE.md` | 项目级约定，Claude Code 会自动加载。放目录规范、代码风格、技术栈等跨会话的持久化信息。 |

## 原则

- `docs/` 是存档：写完了就不怎么改了
- `plan/` 是工作台：进行中事项留在原目录，完成后经核验移至 `plan/done/`
- 不要把 `plan/` 的东西直接搬到 `docs/` — 先经过实现和评审

## 数据目录（调试必读）

**主工作树**用 `start.sh` / `restart.sh` 启动时，backend 进程 cwd 为 `packages/backend/`，`.env` 未设 `DATA_DIR`，所以 `config.ts` 的 `"./data"` 解析为 `packages/backend/data/`。

| 路径 | 内容 |
|---|---|
| `packages/backend/data/{userId}/config.json` | 用户 LLM 配置（API Key、模型、max_tokens 等） |
| `packages/backend/data/{userId}/map.json` | 知识地图结构 |
| `packages/backend/data/{userId}/nodes/` | 节点 HTML 页面数据 |
| `packages/backend/data/{userId}/sessions/` | 聊天会话数据 |
| `packages/backend/data/{userId}/traces/` | Agent 执行 trace 日志 |
| `packages/backend/data/{userId}/raw-logs/` | LLM 原始请求/响应日志 |
| `项目根/data/logs/` | start.sh 启动的进程日志（backend.log / frontend.log） |
| `项目根/data/llm-fetch-dumps/` | LLM Fetch 拦截器转储（.env 中 `LLM_FETCH_DUMP_DIR` 指定） |

**查找数据目录的方法**（适用于任何启动方式）：

1. 根据端口找进程：`lsof -ti:3001`
2. 查看进程 cwd：`ls -l /proc/<PID>/cwd`
3. 检查环境变量：`cat /proc/<PID>/environ | tr '\0' '\n' | grep DATA_DIR`
4. 如果 `DATA_DIR` 未设置，数据目录 = `{cwd}/data/`

## 计划模式（Plan Mode）规范

进入计划模式时，**必须**将执行计划写入 `plan/tmp/` 目录，而不是只存在 Claude 的内部 plan 文件中。

**原因**：Claude Code 的内置 plan 文件（`.claude/plans/`）只在当前 session 内有效。如果 session 因 max tokens 耗尽而中断，计划就丢失了，下一个 session 无法接续。将计划写到 `plan/tmp/` 可以：
1. 防止 session 中断导致计划丢失
2. 新 session 可以读取残留计划继续执行
3. 跨 session 的长任务有持久化凭证

**规范**：
- 进入 plan mode 后，探索完成后立即将计划写入 `plan/tmp/{YYYY-MM-DD}-{主题kebab-case}.md`
- 计划文件必须包含：Context（为什么改）、改动清单、关键文件、验证步骤
- ExitPlanMode 前确认 `plan/tmp/` 文件已写入
- 实现完成后核对代码与测试；完整完成的计划移入 `plan/done/`，未完成/待决计划留在原处
- `plan/tmp/` 进版本控制，作为跨 session 持久化凭证与历史记录

## Agent 调试

当 Agent 行为异常（只执行部分步骤、工具被拒、提前中断），参考 [docs/how_to_debug.md](docs/how_to_debug.md) 排查。核心方法：查看 trace 日志 → 识别 Guard 拒绝/Loop Breaker/步数上限 → 定位代码位置 → 调整限制值。

## Session 中断恢复

当 session 因 API 错误（502/503）、max tokens 耗尽等原因死掉时，可以从 session transcript 中提取进度并继续。方法见 [docs/how_to_recover_dead_session.md](docs/how_to_recover_dead_session.md)。

## Bug 诊断原则

**可复现的 bug，必须找到根因再修，不要基于猜测改代码。**

### 教训：Agent 编辑大 HTML 无响应

Agent 用 GLM-5.1 推理模型编辑大 HTML 时，反复返回 `finish_reason: "other"`，Agent 无响应。我们做了很多猜测性修复：大文件拆分、子 A 镜头、nudge 重试、强化系统提示词……**全都没用**，因为根因不在我们的代码。

最终通过 custom fetch 拦截器（`[llm-fetch]` 日志）发现：huolilink 代理在 GLM-5.1 thinking 阶段截断 SSE 流，没有发送 `message_delta`/`message_stop` 事件，导致 AI SDK 将缺失的 stop_reason 映射为 `finish_reason: "other"`。**换个代理就完全正常了。**

### 诊断流程

遇到可复现 bug 时，按以下顺序排查：

1. **先找故障的精确位置**，不要跳到"可能的原因"
   - 加日志、加断点、加拦截器，拿到原始数据
   - 例：`finish_reason: "other"` → `raw_finish_reason: null` → 代理没返回 stop_reason → SSE 流被截断

2. **用对照实验验证假设**，不要只有一个方向
   - 换代理：huolilink 失败 → 讯飞成功 → 代理问题确认
   - 换参数：max_tokens 改小 → 仍然失败 → 不是 max_tokens 的问题
   - 换输入：小 HTML 成功 → 大 HTML 失败 → 看起来是大小问题，但实际是 thinking 时长问题

3. **区分"症状"和"根因"**
   - 症状：Agent 只搜索不编辑、finish_reason=other、无响应
   - 根因：代理截断 SSE 流
   - 对症治疗（修 nudge、限制搜索轮次）治标不治本

4. **如果 bug 涉及外部依赖（LLM 代理、API、第三方服务），优先用原始数据确认外部依赖的行为**
   - LLM API 问题：用 `[llm-fetch]` 日志看原始 HTTP 请求/响应
   - SSE 流问题：看 `last_sse_event` 是否是 `message_stop`
   - 详见 [docs/How_to_Debug_LLM_API.md](docs/How_to_Debug_LLM_API.md)

5. **只有确认根因在自己代码后，才开始写修复代码**
   - 先写失败测试（TDD Routine），证明 bug 存在
   - 再修代码，让测试通过
   - 根因在外部依赖 → 不改代码，换依赖或绕过

## LaTeX 动态渲染规范

KaTeX / MathJax 只在页面首次加载时自动渲染 LaTeX（`$...$` / `$$...$$`）。**任何通过 JavaScript 动态插入 DOM 的代码，如果插入的内容可能包含 LaTeX，必须在插入完成后调用 `renderMath(container)` 重新渲染。**

已踩过的坑：
- `checkAnswers()` 动态插入了 `.correct-answer-box` / `.explanation-box`（含 `data-explanation` 中的 LaTeX），但没有调用 `renderMath()`，导致公式显示为原始 `$\frac{1}{2}$` 文本而非渲染后的公式。

**规则**：凡是 `innerHTML`、`appendChild`、`insertBefore` 等动态 DOM 操作之后，如果内容可能含 LaTeX，必须加 `renderMath()` 调用。写代码时主动检查：这个函数有没有动态插入 DOM？插入的内容会不会含 LaTeX？

## 日志规范

### 原则

**每个错误都必须可搜索。** 出问题时，日志里必须有足够上下文定位原因，不能只把错误返回给客户端、不在服务端留痕迹。

### 路由层（routes/）

- 路由 handler 中使用 `req.log`（Fastify 内置）。不要用 `console.log`。
- 每个 `catch` 块必须写 `req.log.error({ ctx }, "msg")`，ctx 中携带：
  - `userId`、请求参数（如 `name`, `nodeId`）
  - `err`（原始错误对象，Fastify 会自动序列化其 message/stack）
- 每个 `reply.code(4xx).send({ error })` 前必须写 `req.log.warn`，记录验证失败的字段（如 Zod issues）。
- 完整示例：

```typescript
app.put("/api/config/:userId/llms/:name", async (req, reply) => {
  try {
    await configService.updateLLMConfig(userId, name, parsed.data);
  } catch (err) {
    req.log.error({ userId, name, err }, "config: PUT /api/config/:userId/llms/:name failed");
    return reply.code(404).send({ error: err instanceof Error ? err.message : "Not found" });
  }
});
```

### 服务层（services/）

- 服务层没有 `req.log`，使用 `packages/backend/src/services/logger.ts` 中的 `logWarn` / `logError`。
- 这些函数输出结构化 JSON，与 Fastify 日志格式兼容，可被同一套日志工具搜索。
- 服务层的预期错误（如文件不存在、首次初始化）用 `logWarn`。
- 服务层的不预期错误也要记录上下文再抛出，让路由层也能捕获。

```typescript
import { logWarn } from "./logger.js";
// ...
} catch {
  logWarn("map-service: readFullMap skipping unreadable node", { userId, nodeId });
}
```

### 禁止

- **禁止** `catch { /* skip */ }` 或 `catch { }` 空块——要么处理、要么加 logWarn。
- **禁止** `catch { return false }` 不记日志——至少 `logWarn` 说明发生了什么。
- **禁止** `console.log` / `console.warn` / `console.error` 在路由代码中——全部走 Fastify logger 或 logger.ts。
- **禁止** 只返回错误响应而不写服务端日志——客户端看到的错误，服务端也必须留痕。

## 推理模型（Reasoning Model）配置规范

**推理模型**（如 GLM-5.1、DeepSeek-R1、Claude Opus/Sonnet with thinking）会先"思考"（thinking）消耗 output tokens，再输出实际文本。若 `maxOutputTokens` 预算不足，思考阶段就会耗尽全部 token 预算，导致 `finishReason: "length"`、`result.text` 为空、下游 `JSON.parse` 失败、fallback 触发。

**必须遵守**：

- **`maxOutputTokens` 下限 4096**：对任何可能使用推理模型的 LLM 配置，`maxOutputTokens` 不得低于 4096。500 ~ 2048 对推理模型不安全——思考阶段本身就可能消耗数百至数千 token。
- **简单任务禁用思考**：对于不需要推理的简单任务（如生成引导词、修改对话标题等），必须设置 `experimental_thinking: {type: "disabled"}`（Anthropic 协议）或对应协议的等效参数。节省 token + 降低延迟 + 避免思考耗尽预算。
- **新增 LLM 配置时**：必须确认该模型是否为推理模型。如果是，默认 `maxOutputTokens` 至少 4096，且在简单调用场景中显式禁用思考。

**故障模式速查**：当看到 `finishReason: "length"` + `result.text` 为空 + 推理模型 → 第一反应：`maxOutputTokens` 不够，思考阶段吃完了预算。

## 测试规范

### 全量/长测试必须保留完整终端输出（所有 Agent）

- **禁止只截取末尾**：不得用 `| Select-Object -Last N`、`| tail -n N` 等作为测试命令的唯一输出。失败用例名、堆栈、版本和统计会被截掉，事后无法判断是固定失败还是 flaky。
- 运行 `pre-commit`、`smoke`、`backend:mock`、`backend:slow`、`frontend`、`e2e` 等命令前，必须先把 **stdout 和 stderr 完整重定向到文件**，再从文件里查找 `not ok` / `FAIL` / `Error:` / 失败用例名与堆栈；控制台只额外打印退出码和日志路径。本机运行测试还需要设置 `CODEBUDDY_SAFE_DELETE_ENABLED=0`（详见 `AGENTS.md` 的宿主环境小节）。
- 示例（PowerShell，命令在项目根执行）：

```powershell
$env:CODEBUDDY_SAFE_DELETE_ENABLED = "0"
$log = "data/logs/precommit-$(Get-Date -Format yyyyMMdd-HHmmss).log"
New-Item -ItemType Directory -Force (Split-Path $log) | Out-Null
& "$env:LOCALAPPDATA\nvm\v20.19.1\node.exe" scripts/test.mjs pre-commit *> $log
Write-Host "exit=$LASTEXITCODE log=$log"
```

- 允许另外输出各 suite 的 PASS/FAIL 汇总表，但**前提是完整日志已经保存**；不能用汇总表替代完整文件。
- 失败后先按用例名单跑该文件或该用例多次，判断是否 flaky；在从完整日志拿到失败用例名之前，不得把失败归因于“环境/偶发”。

### 目录结构

```
src/
  agents/          # Agent 单元/集成测试（mock）
  services/        # 服务层测试（mock）
  routes/          # 路由测试（mock）
  test-cases/      # 测试用例框架 + mock 用例
  test-real/       # 真实 LLM 测试（独立目录，不会误跑）
```

### 命令

所有测试命令需在 `packages/backend/` 下执行，或用 `-w @knowledge-world/backend` 指定 workspace：

```bash
cd packages/backend
npm test              # 日常开发：mock 测试，快
npm run test:cases    # 只跑 test-cases 目录
npm run test:real     # 真实 LLM 测试（mixed-cache-test 模式）
npm run test:real:record  # 真实 LLM + 录制
npm run test:real:force   # 真实 LLM，不录制
npm run test:real:only-cached  # 只跑有缓存的用例
npm run test:real:refresh     # keyless：回放 + 只刷新 prompt_hash（0 token，改 prompt 文案后用）
npm run test:all      # 全量：mock + real（mixed-cache-test 模式）
```

| 命令 | 范围 | 说明 |
|---|---|---|
| `npm test` | agents + services + routes + test-cases | 日常开发：全部 mock 测试，**不含 test-real** |
| `npm run test:cases` | `src/test-cases/**/*.test.ts` | 只跑测试用例框架 |
| `npm run test:real` | `src/test-real/**/*.test.ts` | 真实 LLM 测试，mixed-cache-test 模式（有录制回放，无录制调真实 LLM，**失配不写盘**） |
| `npm run test:real:record` | `src/test-real/**/*.test.ts` | 真实 LLM + 录制（force-real-and-record，**默认串行**、断言全过才写盘） |
| `npm run test:real:force` | `src/test-real/**/*.test.ts` | 真实 LLM，不录制（force-real，不写盘） |
| `npm run test:real:only-cached` | `src/test-real/**/*.test.ts` | 只跑有录制的用例，无录制则跳过（only-cached） |
| `npm run test:real:refresh` | `src/test-real/**/*.test.ts` | keyless：回放不看 prompt_hash，断言全过后只把它刷成现算值（改 prompt 文案后无需重录） |
| `npm run test:all` | `src/**/*.test.ts` | 全量跑（含 test-real，mixed-cache-test 模式） |

跨包编排（项目根 `node scripts/test.mjs <target>`，不依赖 backend cwd）：

| 命令 | 范围 | 说明 |
|---|---|---|
| `node scripts/test.mjs scripts` | 测试基础设施守卫（`scripts/` 下的 `*.test.mjs`，递归） | e2e 调用形态、packaged-e2e 打包结果判定等回归守卫 |
| `node scripts/test.mjs smoke` | shared + backend:manifest + frontend:manifest + electron + audit + scripts | **开发时快速反馈**（~50s，并发 2，不含 e2e/real） |
| `node scripts/test.mjs smoke-slow` | backend:slow + frontend:slow | Smoke 圈外的慢用例（全量 − manifest） |
| `node scripts/test.mjs pre-commit` | shared + backend + frontend + electron + audit + scripts | **提交前全量验证**（~90s，不含 e2e/real） |
| `node scripts/test.mjs all` | smoke + backend-real | 含真实 LLM（mixed-cache-test） |
| `node scripts/test.mjs release` | shared+backend+frontend+electron+audit+scripts+e2e+packaged-e2e | **发版前跑**（~8-10min，Windows 专用，含重新打包 + 打包产物 E2E，不含 real LLM） |

**三套件关系**：`Pre-Commit = Smoke ∪ Smoke Slow = 全量 mock 用例`。Smoke 是快速反馈圈（manifest 内的快用例），Smoke Slow 是 manifest 外的慢用例，两者不重叠。新用例默认落入 Smoke Slow，由 `scripts/smoke.manifest.json` 决定是否进入 Smoke。

### 打包相关测试（按需跑，不在 test:all 内）

下面的端到端验证专门覆盖「打包态」回归——单元测试在源码层跑，抓不到只在安装后的真实 `.app` / `.exe` 里才暴露的问题（asar 完整性、bare specifier 漏进 bundle、后端子进程读不到 asar 内文件等）。**只有改动涉及打包相关代码时才需要跑；纯业务逻辑修改不需要。**

| 测试 | 类型 | 平台 | 触发条件 |
|---|---|---|---|
| `scripts/verify-packaged-app.sh` | 端到端打包验证（手动跑） | **仅 macOS** | 改了下方「打包相关文件」清单里的任何文件 |
| `scripts/packaged-e2e/run.mjs` | 端到端打包验证（随 `build_exe.bat` 跑，可手动跑） | **仅 Windows** | 改了下方「打包相关文件」清单里的任何文件；或打包后验证混淆 backend.js + asar + 平台适配层运行时行为 |

**打包相关文件清单**（改了其中任何一个，就要跑 `verify-packaged-app.sh`）：

- `packages/electron/scripts/build-bundle.ts`（主进程 esbuild bundle 配置）
- `packages/electron/electron-builder.yml`（asar / asarUnpack / extraResources / extraMetadata）
- `packages/electron/src/main.ts`（入口、preload 路径、loadFile 路径）
- `packages/electron/src/backend-process.ts`（后端 bundle 路径解析）
- `packages/backend/src/server-main.ts`（前端 dist 静态服务路径解析）
- `packages/backend/scripts/build-bundle.ts`（backend bundle 配置）
- `package.json` 根 `main` / `type` 字段

**不需要跑的情况**：纯业务逻辑修改（agent 流程、services、routes、前端组件、数据 schema 等）——这些由 `test:all` 覆盖，与打包态无关。

**平台要求**：`verify-packaged-app.sh` 只能在 **macOS** 上跑（依赖 `hdiutil` 挂载 DMG、`codesign` 签名、`xattr` 清隔离，且打包产物是 `.app`）。Windows 打包产物的等价验证用 `scripts/packaged-e2e/run.mjs`（Playwright + CDP 驱动 `dist-electron/win-unpacked/KnowledgeWorld.exe`，验证启动/设置/历史/删节点/导出/导入）。Linux 暂无等价脚本。

```bash
./scripts/verify-packaged-app.sh universal        # 用已有 universal DMG 验证（~1 分钟）
./scripts/verify-packaged-app.sh universal --build # 重新打包再验证（~6 分钟）
./scripts/verify-packaged-app.sh x64              # 验证 x64 DMG
```

```bash
node scripts/packaged-e2e/run.mjs                 # Windows 打包产物 E2E（需先跑 build_exe.bat 产出 win-unpacked）
node scripts/packaged-e2e/run.mjs --interactive   # 每个用例后暂停，按回车继续（肉眼观察用）
node scripts/packaged-e2e/run.mjs --linger=8000   # 每个用例后停留 8 秒再关 app
node scripts/packaged-e2e/run.mjs --linger=0      # 不停留（CI 用，最快）
# build_exe.bat 已在 step 6.5 自动调用（--linger=0 等效的快速模式）；设 SKIP_PACKAGED_E2E=1 可跳过
```

> ⚠️ 脚本内部用 `env -u ELECTRON_RUN_AS_NODE` 启动——若会话环境残留 `ELECTRON_RUN_AS_NODE=1`，Electron 会以纯 Node 模式静默退出，表现为「打包坏了」。手动启动打包 app 排查时同样要取消该变量。`scripts/packaged-e2e/launch-packaged-app.mjs` 同理会在 spawn exe 时删除该变量。

### 双模式（mock / real）

- **mock 测试**（`src/test-cases/`）：用 mock LLM，确定性断言，CI 必须通过
- **real 测试**（`src/test-real/`）：用真实 LLM，模糊断言，**不依赖环境变量开关**，无配置直接报错提示

真实 LLM 配置方式（二选一）：
1. `src/test-cases/test-config.json` 中 `real_llm` 字段（gitignore，有 example 模板）
2. `.env` 中设置 `LLM_API_KEY` + `LLM_BASE_URL`

### 真实 LLM 测试模式（realMode）

每个真实 LLM 用例可选以下模式（以单个用例为粒度，通过 `TEST_REAL_MODE` 环境变量控制，默认 `mixed-cache-test`）：

| realMode | 该用例有录制 | 该用例无录制 | 录制 hash 不匹配 | 写盘？ |
|---|---|---|---|---|
| `force-real` | 真实LLM | 真实LLM | 真实LLM | 否 |
| `force-real-and-record` | 真实LLM | 真实LLM | 真实LLM | 是（已迁移用例：断言全过后覆盖；未迁移旧用例：跑完即写；默认串行） |
| `mixed-cache-test`（默认） | 回放录制(0 token) | 真实LLM | 真实LLM | **否**（只验行为，不再隐式自愈） |
| `only-cached` | 回放录制(0 token) | skip | skip | 否 |
| `refresh` | 回放录制(0 token) | skip | **回放录制(0 token)** | 已迁移用例：断言全过后只刷新 `prompt_hash`；未迁移旧用例：只回放不写 |

- 录制文件：`test-cases/{caseId}/recorded-responses.json`（**进 git**，由 `.gitattributes` 锁定 LF 行尾；换机器/CI 跑 `only-cached` 依赖这些录制，不可 gitignore）
- 写盘许可：只有 `force-real-and-record`（需本轮有新 rounds）与 `refresh`（需已有录制）会写；判定在 `_runner/recording-model.ts:shouldPersistRecording`
- 写盘时机：`runRealCaseAndSaveOnPass(caseId, opts, assertions)` —— 断言全过才写；断言抛错则录制保持上一个好版本（未迁移到该 helper 的旧用例仍走"跑完即写"）
- 默认串行：`record`/`refresh`（写盘模式）未显式传 `--test-concurrency` 时自动 `=1`，见 `_runner/real-concurrency.ts`
- prompt hash 失效：system prompt 或 tool 定义变化时，已有录制视为无效——**改 prompt 文案请用 `refresh`**（0 token），换工具/换路由才需要 `record`
- ⚠️ 已知缺口（P2-10 遗留，未修）：回放路径下图外的子 LLM 调用（learning-planner 等）仍会读盘上真实配置出站，故 `refresh`/`only-cached` 严格说不是"绝对 0 出站"，只是 agent 主轮 0 token

### P1 sidecar / strict / workspace（试点：02 / 20 / 93）

- **回放判定看 `header_hash`**（工具名集合 + inputSchema 结构），不再看整 `prompt_hash`：纯 prompt 文案改 → 回放照跑；工具结构改（加参/改 schema）→ 判死（only-cached skip，mixed 打真机不写盘）。老录制无该字段时回退整 hash 比对。
- **sidecar**：`test-cases/{caseId}/` 下 `system-prompt.expected.md`（system 全文）+ `tool-schemas.expected.json`（工具全量，按名排序）。回放后精确比对，不一致抛 `HeaderDriftError`（fail-loud，人审后 `refresh` 更新 sidecar）。
- **strict 回放契约**：`runRealCase(AndSaveOnPass)(…, { strictToolResults: true })` —— 同工具执行结果（accepted/result）与录制不一致直接抛 `ReplayDivergenceError`；个数/名/参对不上只 warn（旧录制 response/results 错位是录制器伪影，P2-10 修）。
- **终态声明**：`assertFinalWorkspace(userDir, { present / presentGlobs / absent / absentGlobs / identical / ignoreGlobs })` —— 终态文件树完整比对，未声明的文件即红；`identical` 只用于无时间戳的确定性文件（node.json 等），`config.json`（含 api_key）永不进 identical。
- 新增 realMode 保证全库模式枚举同步更新（曾漏 `learning-plan-real.test.ts` 自有 fixture 分发，致 refresh 误走真机——教训）。

### 数据目录

测试数据持久化在 `packages/backend/data-test/{caseId}/{userId}/`，不会自动删除。`data-test/` 已加入 `.gitignore`。

### 新增用例

**mock 用例**（`src/test-cases/`）：
1. 建目录，放 `case.json` + `{caseId}.test.ts`
2. `case.json` 定义 steps、mock_responses、expected
3. `.test.ts` 用 `runCase` + matchers 做确定性断言

**real 用例**（`src/test-real/`）：
1. 在 `src/test-real/` 下建 `{caseId}-real.test.ts`
2. 用 `runRealCaseAndSaveOnPass("caseId", { realMode }, async (result) => { ...断言... })` 调用
   （断言进回调，全过才写盘；新增用例一律用这个，老用例的 `runRealCase` 写法待逐批迁移）
3. 模糊断言：`*not-null`、`{contains}` 等
4. 用 `SkipCaseError` 处理 only-cached / refresh 模式下的跳过
5. 无配置时 `resolveRealLLMConfig()` 报错，不静默跳过

**新增用例时生成录制**：创建 real 用例后，应立即运行 `npm run test:real:record` 生成该用例的 `recorded-responses.json`，后续运行即可 0 token 回放。
**改了 prompt 文案之后**：跑 `npm run test:real:refresh`（0 token，断言全过才把新 hash 写回），不需要重录；只有工具/路由等 transcript 结构真变时才重录。

## Release 分支维护原则

- `release/1.0.0` 分支只合入 bug 修复，不合入新功能
- 新功能在 `dev` 分支开发
- Bug 修复流程：先在 `dev` 分支修复并验证 → cherry-pick 到 `release/1.0.0`
- `release/1.0.0` 的每个 bug 修复提交递增 patch 版本（1.0.1、1.0.2...）
- 只有重大变更才递增 minor 版本（1.1.0），此时创建新的 release 分支

## 编译与提交规范

### 修改后必须编译/测试

- **修改较大**（涉及多文件、跨模块、改共享层 services/agent-flow/schema、改数据格式等）：跑**全量编译 + `pre-commit` 测试**（全量 mock 用例）
- **修改较小**（单文件局部改动、仅 UI 微调等）：跑**全量编译 + `smoke` 测试**（快速圈）即可

### 全量编译命令

根 `package.json` 没有 `build` 脚本，需按依赖顺序分包编译（shared 必须先编译，backend/frontend 通过包名解析到 shared 的 `dist/`）：

```bash
npm run build -w @knowledge-world/shared && \
npm run build -w @knowledge-world/backend && \
npm run build -w @knowledge-world/frontend
```

如需包含 electron 包，追加：

```bash
npm run build -w @knowledge-world/electron
```

> 注意：只改了 shared 源码也必须重跑 `npm run build -w @knowledge-world/shared`，否则 backend/frontend 仍引用旧的 `dist/`，会出现 `does not provide an export named 'XXX'` 类错误（已踩坑：大重构后未 rebuild shared，backend 83 个用例级联 `SyntaxError`）。同理，大重构或新增依赖后要 `npm install` 同步 `node_modules`（已踩坑：i18next 已在 lock 但未装，frontend 42 个 suite 全挂 `Failed to resolve import "i18next"`）。

### 测试命令

**开发时快速测试**（~50s，Smoke 圈：shared + backend/frontend manifest 子集 + electron + audit + scripts，并发 2）：

```bash
node scripts/test.mjs smoke
```

**提交前全量测试**（~90s，Pre-Commit = Smoke ∪ Smoke Slow = 全量 mock 用例，不含 real LLM 和 e2e）：

```bash
node scripts/test.mjs pre-commit
```

**全量测试**（pre-commit + backend real LLM mixed-cache-test，晚上跑）：

```bash
node scripts/test.mjs all
```

**发版前 release 测试**（~8-10 分钟，**Windows 专用**，不含 real LLM、不需 API key）：跑 shared→backend→frontend→electron→audit→e2e 全部 + packaged-e2e。packaged-e2e 会**先删 `dist-electron/` 从干净状态完整重新打包**（`build_exe.bat --ci`），再驱动真打包 exe 跑 6 个 UI 用例，验证混淆 backend.js + asar + 平台适配层运行时行为。发 Windows 版前必跑：

```bash
node scripts/test.mjs release
```

单项测试示例：

```bash
node scripts/test.mjs backend          # 只跑后端 mock 测试（全量）
node scripts/test.mjs backend:manifest  # 只跑后端 Smoke 圈（manifest 子集）
node scripts/test.mjs backend:slow      # 只跑后端 Smoke Slow（全量 − manifest）
node scripts/test.mjs frontend         # 只跑前端组件测试（全量）
node scripts/test.mjs frontend:manifest # 只跑前端 Smoke 圈
node scripts/test.mjs smoke-slow       # 跑 Smoke Slow（backend:slow + frontend:slow）
node scripts/test.mjs e2e              # e2e 测试（自动启停后端）
node scripts/packaged-e2e/run.mjs      # 只跑打包产物 E2E（需已有 dist-electron/win-unpacked，加 --build 自动重打）
```

更多用法见 `node scripts/test.mjs`（无参数打印帮助）。

### 提交前强制规则（固定流程：commit -> rebase -> [检测变动] -> [smoke] -> [amend] -> push）

代码提交必须严格按以下顺序执行，不得跳步、不得乱序：

1. **本地 commit**：先把改动 `git commit` 到本地分支（此时 message 里**先不写**测试标签，因为还没跑 smoke）。
2. **rebase 前隔离工作树**：`git rebase` 要求工作树干净，但现实里工作树常有**不属于本次提交**的未提交改动（如别的活儿留下的、并发 session 在改的文件）。rebase 前必须先处理它们，否则 rebase 报 `cannot rebase: You have unstaged changes`：
   - `git stash push -m "wip: rebase 期间临时隔离" -- <不属于本次提交的文件...>`，把无关改动隔离出去
   - 若工作树已干净（所有改动都属于本次提交、已 commit）则跳过此步
3. **记录基线并 rebase origin 分支**：rebase 前先记下当前 HEAD，rebase 后比较，用于判断 rebase 是否重新 apply 了 commit。**commit 后直接 rebase，不在 rebase 前跑 smoke。**
   ```bash
   before=$(git rev-parse HEAD)
   git fetch origin && git rebase origin/<当前分支名>
   after=$(git rev-parse HEAD)
   ```
   - 若产生冲突，解决冲突后 `git rebase --continue`，**不得用 merge commit 方式绕过**。有冲突即说明 rebase 重新 apply 了 commit，`after` 必然 ≠ `before`，按**有变动**分支走后续流程。
4. **判断 rebase 是否产生变动**（比较 `before` 与 `after`）：
   - **无变动（`$before == $after`，rebase 输出 `Current branch ... is up to date`）**：本地 commit 的 base 已是 origin 最新，rebase 未重新应用任何 commit，代码状态零变化。**跳过第 5、6 步**，直接进入第 7 步（恢复隔离改动）-> 第 8 步（push）。无需跑 smoke、无需 amend。
   - **有变动（`$before != $after`）**：rebase 把本地 commit 重新 apply 到了新 base 上（哪怕无冲突，commit hash 也会因 parent 变化而变）。继续第 5 步跑 smoke。
5. **rebase 有变动时跑全 smoke**（**仅当本次改动包含代码/功能变更时**）：`node scripts/test.mjs smoke`，覆盖 shared + backend mock + frontend + electron。
   - **纯文档改动跳过此步**：改动仅涉及 `.md` 文件、注释、格式调整等，不触碰任何 `.ts/.tsx/.js/.mjs/.json` 等可执行/配置代码时，**不跑 smoke**，直接进入第 6 步（amend 时不带测试标签）。
   - 有代码改动时**此步必须跑且必须全绿**--rebase 可能因冲突解决引入新代码，必须以 rebase 后的 smoke 结果为准。
6. **smoke 全绿后 `git commit --amend`**：
   - **有代码改动**：把测试结果标签补写进 commit message 末尾（如 `[测试:smoke:passed]`）。**不 amend 则 message 里没有测试记录**，等于白跑。
   - **纯文档改动**：仍要 amend（拉齐 message、确认内容），但**不带测试标签**--message 末尾不写 `[测试:...]`。
7. **恢复隔离的改动**（若第 2 步 stash 过）：`git stash pop`，把之前隔离的无关改动还原回工作树。**pop 必须在 amend 之后、push 之前**--确保 commit 内容已定稿，且 pop 产生的 working tree 变化不影响已完成的 commit。
   - 若第 4 步判定**无变动**跳过了 amend，pop 直接在判定之后进行即可（commit 内容本就定稿，无需 amend）。
8. **push 到 origin**：`git push origin <当前分支名>`。
   - 若 smoke 有失败：**禁止 push**。修到全绿后回到第 5 步重跑 smoke，绿了再 amend -> pop -> push（已 commit 的代码不必重来，只重跑测试 + amend）。

> 简记：**commit -> [stash 隔离无关改动] -> rebase origin -> 比较 before/after -> [有变动才 smoke 仅代码改动] -> [有变动才 amend] -> [stash pop] -> push**。rebase 无变动（`before == $after`）时跳过 smoke 与 amend，直接 pop -> push；有代码改动则 smoke 不绿不 push、不 amend 不 push；纯文档改动直接 amend -> pop -> push。

#### commit message 测试标签

commit message 末尾记录**rebase 后那次 smoke 的实际结果**（通过第 4 步 amend 写入），便于下一次提交对比上一次的测试覆盖。**纯文档改动不带标签。**

- 简写格式：`[测试:<套件>:<结果>,<套件>:<结果>...]`
- 套件名：`smoke` / `real` / `e2e` / `build`
- 结果：`passed` / `failed` / `skipped`
- 示例：
  - 只跑 smoke：`fix: resolve Unicode math guard bypass [测试:smoke:passed]`
  - 跑了 smoke + real：`release: v1.0.0 [测试:smoke:passed,real:passed]`
  - smoke 有失败但必须提交：`fix: WIP hotfix [测试:smoke:failed(shared),real:passed]`（括号注明失败项）
  - 纯文档：`docs: 补充提交流程说明`（无标签）
- 标签记录的是**第 4 步 amend 时**的实际测试结果。若因特殊原因 smoke 未通过仍需提交，标注 `failed` 并在 message 正文说明原因。

#### 功能改动提醒

commit 包含核心逻辑修改或功能变更（不只是文档、注释、格式）时，必须在回复中提醒用户手动验证。格式：`⚠️ 本次提交包含功能改动：{简述}，请手动验证后再 push。` 跑得快不如跑得稳。


# English Learning Support
- Force rule: when the user writes in English and there is a meaningful grammar, phrasing, or word-choice issue, begin the reply with a short, gentle correction before answering the request.
- Prefer simple lead-ins such as `A more natural way to say this is: ...` or `You could also ask: ...`.
- After the correction, continue answering the user's actual request in the same reply.
- Do not interrupt with corrections when the user's meaning is already clear and the issue is trivial.
- Keep corrections supportive and concise unless the user asks for a detailed explanation.
- If the user's wording is ambiguous, briefly explain the ambiguity before answering or ask a clarifying question.


# bug修复原则
如果一个需要是修复BUG，一定要用TDD原则，要先写测试用例复现bug，再写解决bug的代码。
