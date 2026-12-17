# Windows 发布前测试脚本（branch+tag 驱动，一键端到端）

## Context

release/1.0.0 发版前需要一套 Windows 发布前测试。现有脚本只覆盖单个环节（`release-update.bat` 发布、`test-update.bat` 服务端校验、`prepare-update-test.bat` 造双版本、`verify-differential-update.bat` 差分、`verify-packaged-app.sh` 运行时校验但只 mac），缺一条**从 branch+tag 一键到发版完成 + 真实安装测试 + 自动更新链路测试**的编排脚本，且 Windows 端完全没有"打包态运行时校验"（对应 mac 的 `verify-packaged-app.sh`）。

本计划只做 **Windows**（当前机器是 Windows，写完可立即验证）。Mac 以后另开。

## 用户确认的需求

- **参数**：脚本收 `<branch> <tag>`，按参数 checkout tag 取代码；版本号从 tag 解析并与 package.json 校验一致
- **升级测试**：`--test-upgrade on|off` 手动控制（首发 v1.0.0 用 off）。on 时：**本地 checkout 旧 tag 打旧版装上** → 打 tag 正式版上传真服务器 → 从旧版触发检查 → 升级到正式版 → 重启验证版本号
- **旧版来源**：本地 checkout 旧 tag 打包（不用服务器下载旧版安装包）。旧 tag = 比目标 tag 小的最近一个 git tag；没有旧 tag 时报错退出
- **清理**：跑完**保留安装供人看**；脚本开头**清理上一轮残留**（旧版安装、临时解压目录、userData/data 备份恢复、残留进程、pid 文件）——照搬 R8b 的看门狗自愈 + 备份恢复模式
- **当前状态**：仓库无任何 tag、无 release 分支，确属首发

## 范式参照

照搬 `packages/frontend/src/interactive/r8-render-perf.mjs`（R8b）的骨架：
- `spawnLongRunning`（Windows 用 `shell:true` + `taskkill /PID /T /F` 树形杀）
- `waitForUrl`（轮询 health）
- `ask`（stdin 半自动问答，支持 `PRESET_ANSWERS` 环境变量非交互重跑）
- `recoverIfCrashed` + pid 文件（看门狗自愈）
- `cleanupSync` / `cleanupAsync` + 模块级 `state` + 信号 handler
- `COLLECT_ONLY` 模式

复用现有脚本的逻辑（不重造轮子，直接 spawn 调用）：
- `release-update.bat` 的 bump+build+pack+upload 段 → 脚本内直接调 `scripts/release-update.bat <ver> --skip-test`（版本已由 tag 决定，bump 段会幂等；测试由本脚本统一跑）
- `test-update.bat` 的服务端+本地产物校验 → spawn `scripts/test-update.bat <ver>`
- `verify-differential-update.bat` 的差分校验 → spawn（升级测试 on 时）
- `verify-packaged-app.sh` 的运行时校验逻辑（`check_struct`/`check_http`/autoUpdater 35s 等待）→ **Windows 版没有，本脚本新增**（用 Node 实现，不依赖 bash）

## 流程（脚本主链路）

环境变量/参数：`node scripts/prerelease-test-win.mjs <branch> <tag> [--test-upgrade on|off]`
可选 env：`PRESET_ANSWERS=y,y,...`（非交互）、`COLLECT_ONLY=1`、`SKIP_UPLOAD=1`、`SKIP_INSTALL=1`

1. **解析参数 + 校验**
   - 解析 tag → 版本号（`v1.0.0` → `1.0.0`，也支持不带 v 前缀）
   - 校验 tag 格式 `v?X.Y.Z`
   - `--test-upgrade` 默认 off

2. **看门狗自愈 + 上一轮清理**（照搬 R8b `recoverIfCrashed`）
   - 清残留进程：`taskkill /F /IM KnowledgeWorld.exe`、按 pid 文件杀
   - 清临时目录：上一轮的 portable 解压目录、旧版安装目录（若存在）
   - 恢复 userData/data 备份（若 `KnowledgeWorld.data.pre-release-backup` 残留）
   - 清 pid 文件
   - 写本次 pid 文件

3. **checkout tag**
   - `git fetch --tags origin`
   - `git checkout <tag>`（detached HEAD）
   - 校验 5 个 package.json 的 version 全部 == tag 版本号（照搬 `prepare-update-test.bat` 的 `:check_versions`）；不一致则报错（要求 commit 里版本号已改对）

4. **跑测试**（mock，快）
   - `cd packages/backend && npm test`（照搬 release-update.bat Step 3）

5. **build + pack tag 正式版**
   - `npm run build` + `npx electron-builder --win nsis zip --x64`
   - 清旧 `dist-electron/` 先
   - 产物校验：`KnowledgeWorld-<ver>-setup.exe`、`-<ver>-win.zip`、`latest.yml`、`.blockmap` 存在；`latest.yml` 的 version == tag 版本号；SHA512 一致（照搬 test-update.bat Phase 2）

6. **打包态运行时校验（全自动）**——在 **portable `win-unpacked/KnowledgeWorld.exe`** 上跑（快、覆盖 backend 层）
   - 结构检查：`app.asar`、`resources/backend/backend.js`（asar 外）、`resources/app.asar.unpacked/packages/frontend/dist/index.html`、`resources/preload.js`、`resources/app-update.yml`、exe 可执行
   - `main.cjs` 在 asar 内（`npx asar list`）
   - 清 userData/data → 启动 `win-unpacked/KnowledgeWorld.exe`（spawn 时不继承 `ELECTRON_RUN_AS_NODE`）
   - 轮询 `http://127.0.0.1:3001/api/health` == `{"status":"ok"}`
   - 静态服务：`/` 返回 `<!DOCTYPE html>`、`/index.html`、SPA fallback、JS 资源可拉
   - autoUpdater：等 35s 过 30s 启动检查，日志无 `autoUpdater is not defined`、有 `Checking for update`
   - seed 初始化：userData/data 下 map.json + nodes/ 非空（首次运行从 resources/seed 拷贝）
   - 应用存活 + 无 crash
   - 关掉这个 portable 实例（不能留着占用端口/锁文件）

   **为什么先测 portable**：portable 与 NSIS 安装版应用本体完全一样（同一份 bundle + asar + resources），运行时行为（asar/子进程/preload/autoUpdater/seed）两者一致，portable 测过覆盖 95% backend 层。但安装版多两层不确定性：NSIS 安装器本身、安装后路径（`%LOCALAPPDATA%`）下的 resources 解析——所以第 7 步单独测安装版。

7. **NSIS 安装版 + 半自动人眼验收**（覆盖 Electron renderer 层 + 安装器）
   - 静默安装 `dist-electron/KnowledgeWorld-<ver>-setup.exe /S`（装到 `%LOCALAPPDATA%\KnowledgeWorld\`）
   - 校验快捷方式：桌面 `KnowledgeWorld.lnk`、开始菜单（全自动）
   - **Playwright `_electron` 驱动安装版 exe**（`const e = await _electron.launch({ executablePath: '<安装路径>\KnowledgeWorld.exe', env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined } })`；`const win = await e.firstWindow()`）——看到的就是用户真实窗口，不是 chromium 访 backend
   - 等 `win.locator('svg g[data-node-id]')` 出现 → 截图存档
   - Q1（stdin ask）：「地图节点已渲染、界面无白屏、窗口标题显示 <ver>，确认？(y/n)」
   - **为什么必须测 Electron 而非浏览器**：Electron renderer 层有浏览器没有的问题——preload IPC 桥接（`ipcRenderer.invoke` 真通道 vs 浏览器 mock）、contextIsolation/sandbox 渲染差异、`shell.openExternal`、autoUpdater IPC 推送（`update:available` 事件）。这些正是"浏览器可以但 electron 不行"的中间层，必须人眼在真 Electron 窗口验收。
   - 不测 LLM 对话/导入导出/编辑（cross-func 已覆盖，且需 API Key）
   - 关掉安装版实例（要装旧版测升级时不能留着）

8. **上传真服务器**（`SKIP_UPLOAD=1` 跳过）
   - spawn `scp dist-electron/latest.yml`、setup.exe、.blockmap、win.zip → `root@180.76.60.240:/var/www/kw-updates/windows/`
   - spawn `scripts/test-update.bat <ver>` 验证服务端可达 + 版本号正确

9. **升级测试**（仅 `--test-upgrade on`）
   - 找旧 tag：`git tag --list | sort -V`，取 < 目标 tag 的最大者；无则报错退出（提示"首发无旧 tag，用 --test-upgrade off"）
   - **stash 当前改动** → `git checkout <旧tag>` → build+pack 旧版 → **NSIS 静默装旧版**（`/S`，装到 `%LOCALAPPDATA%\KnowledgeWorld\`，会覆盖第 7 步的正式版安装——这就是"新一轮清理上一轮"的一部分）→ `git checkout <tag>` 回正式版代码
   - 启动旧版 → 等待/触发 autoUpdater 检查（30s 或点刷新）→ 验证日志/IPC 报 `update-available` 版本号 == 正式版
   - **半自动**：Q2「UpdateDialog 弹出显示新版本 <ver>？(y/n)」→ 点更新 → Q3「下载进度条正常、下载完成出现[安装并重启]？(y/n)」→ 点安装重启 → Q4「重启后窗口标题/设置页脚显示 <ver>？(y/n)」
   - 退化：若 autoUpdater 链路在自动化里难以精确触发，脚本启动旧版后用 Playwright 点 LeftSidebar 刷新图标触发检查，人眼看 UpdateDialog

10. **保留安装 + 汇总**
    - 跑完**不卸载**正式版（供人看）；升级测试的旧版已被升级覆盖成正式版，无需单独清
    - 输出 PASS/FAIL 汇总 + 各 Q 答案
    - `cleanupAsync`：关 Playwright、杀残留 exe 树（但**不卸载**）、恢复 userData/data 备份、清 pid 文件

## 文件产出

| 文件 | 动作 |
|---|---|
| `scripts/prerelease-test-win.mjs` | 新建（主脚本，Node ESM，~500 行，照搬 R8b 骨架 + 新增 Windows 运行时校验） |
| `scripts/prerelease-test-win.bat` | 新建（纯 ASCII 启动器，`cd /d "%~dp0\.."` + `node scripts/prerelease-test-win.mjs %*`，给双击用） |
| `docs/发布前测试/Windows发布前测试指南.md` | 新建（使用文档，照搬 R8b 脚本头注释结构） |

**不动任何源码、不动 electron-builder.yml、不动现有脚本、不动测试。** 纯增量。

## 关键复用（直接 spawn 调用，不复制逻辑）

- `scripts/release-update.bat <ver> --skip-test`：bump+build+pack+upload（版本已对，跳过它内部测试由本脚本统一跑）—— 注意：release-update.bat 内部会 bump 版本号，但我们的版本号已由 tag checkout 决定且校验过一致，bump 段幂等（它检测 already-at-version 会跳过）。**风险**：release-update.bat 要求 current < target，若 tag 版本 == package.json 版本（已 checkout tag，版本一致）会报 "already is" 退出。**对策**：不调 release-update.bat，本脚本自己实现 build+pack+upload（照搬其 Step 4-8 逻辑，用 Node spawn），避免版本冲突。
- `scripts/test-update.bat <ver>`：服务端+产物校验 → 直接 spawn 调用
- `scripts/verify-differential-update.bat <oldver> <newver>`：差分校验 → 升级测试 on 时 spawn 调用
- `packages/frontend/src/interactive/r8-render-perf.mjs`：骨架照搬（spawnLongRunning/waitForUrl/ask/recoverIfCrashed/cleanup/state/信号 handler/PRESET_ANSWERS/COLLECT_ONLY）

## Windows 特有坑（脚本注释写明）

- `spawn` 的 npm/exe 用 `shell: true`；杀进程 `taskkill /PID xxx /T /F` 树形杀（R8b 已验证）
- NSIS 静默安装 `/S`（大小写敏感），`perMachine:false` 装到 `%LOCALAPPDATA%\KnowledgeWorld\`
- `ELECTRON_RUN_AS_NODE` 必须清除（spawn 时不继承，或显式 `env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined }`）
- userData 路径：`%APPDATA%\KnowledgeWorld\data`（perMachine:false 实际是 `%LOCALAPPDATA%`，脚本探测两处）
- `.mjs` 可含中文注释（`.bat` 启动器才必须纯 ASCII）
- git checkout 切 tag 是 detached HEAD，升级测试切旧 tag 再切回要 stash 未提交改动（脚本不改源码，理论上无改动，但 dist-electron/ 等未跟踪文件不影响 checkout）

## 验证步骤（脚本写完如何在当前 Windows 机器自测）

1. **语法**：`node --check scripts/prerelease-test-win.mjs`
2. **首发 dry-run**（当前无 tag，无法真跑 tag 流程，但可验证脚本骨架）：
   - 先手动 `git tag v1.0.0` 造一个本地 tag（验证后可删）
   - `node scripts/prerelease-test-win.mjs main v1.0.0 --test-upgrade off` —— 跑全流程（checkout tag→测试→build→pack→运行时校验→半自动 Q1→`SKIP_UPLOAD=1` 不上传）
   - 设 `SKIP_UPLOAD=1` 避免真上传（首发前不想污染服务器）
   - 设 `PRESET_ANSWERS=y` 验证非交互重跑
3. **看门狗自愈**：制造残留（跑中途 `taskkill /F` 杀脚本），再跑一次，确认开头自愈清理后正常跑完
4. **清理验证**：跑完检查 `dist-electron/`、`%LOCALAPPDATA%\KnowledgeWorld\`、userData/data 状态符合预期（正式版保留）
5. 不进 `npm test` / `test:all` / `scripts/test.mjs`（手动运行，同 R8b）

## 不做 / 边界

- 不做 Mac（当前 Windows，以后另开）
- 不测 LLM 对话、导入导出、节点编辑（cross-func 已覆盖）
- 不改打包配置、不改源码、不改现有脚本
- 不进全量测试套件
- 首发验证用本地造 tag + `SKIP_UPLOAD=1`，不真污染服务器
