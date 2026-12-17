# macOS 发布前测试指南

> 范式照搬 `packages/frontend/src/interactive/r8-render-perf.mjs`（R8b 半自动化测试）+
> `scripts/prerelease-test-win.mjs`（Windows 同构脚本）。本脚本不进 `npm test` /
> `test:all` / `scripts/test.mjs`，手动运行。

## 什么时候跑

发版前。给定一个 branch + tag，脚本自动完成：checkout tag → 测试 → build → pack →
打包态运行时校验（DMG 挂载安装到 /Applications）→ 安装版人眼验收 → 上传真服务器 →
（可选）旧版→新版升级链路测试。

## 前置条件

1. **macOS 原生机器**（DMG 只能 macOS 原生打，不能跨平台；universal 包需在本机合并 x64+arm64）
2. **Node.js 18+**、**npm**、**Git** 已安装并在 PATH
3. **项目已 `npm install`**（根 `node_modules` 含 playwright、electron-builder；chromium 已安装）
4. **SSH key 已配置**到 `root@180.76.60.240`（上传步骤用；`SKIP_UPLOAD=1` 可跳过）
5. **端口 3001 空闲**（打包态 backend 监听）
6. **目标 tag 已 push 到 origin**（脚本会 `git fetch --tags`）
7. **commit 里 5 个 package.json 的 version 已改为 tag 版本号**（脚本会校验一致性，不一致直接报错）
8. **`/Applications/KnowledgeWorld.app` 可被覆盖**（脚本会 `rm -rf` 旧版再 cp 新版；本机若有同名 app 会被替换）

> electron-builder 下载工具包默认走 GitHub，大陆超时。`scripts/build_mac.sh` 已设
> `ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/`
> 和 `ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/` 镜像，无需手动配。

### Mac 与 Windows 前置条件差异

| 项 | Windows | Mac |
|---|---|---|
| 开发者模式 | **必须**（rcedit 解压 winCodeSign 符号链接） | **不需要** |
| winCodeSign | 需要（代码签名工具） | **不需要**（Mac 用 codesign） |
| 原生机器 | 可跨平台打 | **必须 macOS 原生**（DMG/hdiutil/iconutil） |
| SSH key | 同 | 同（`root@180.76.60.240`） |

## 如何运行

```bash
# 基本用法（首发，跳过升级测试）
node scripts/prerelease-test-mac.mjs <branch> <tag> --test-upgrade off
# 例：
node scripts/prerelease-test-mac.mjs dev v1.0.1 --test-upgrade off

# 后续发版（服务器已有旧版），测升级链路
node scripts/prerelease-test-mac.mjs release/1.0 v1.0.2 --test-upgrade on

# 只跑升级段（服务器正式版已上传、旧版 tag 已造好）
SKIP_TO_UPGRADE=1 node scripts/prerelease-test-mac.mjs release/1.0 v1.0.2 --test-upgrade on
```

> `branch` 仅为记录/校验，实际 checkout 的是 tag（detached HEAD）。脚本退出时会
> 恢复原始 HEAD。

### 环境变量

| 变量 | 作用 |
|---|---|
| `SKIP_UPLOAD=1` | 跳过上传真服务器（首发 dry-run 用，不污染服务器） |
| `SKIP_INSTALL=1` | 跳过安装版 + 人眼验收（只跑到 portable 校验） |
| `SKIP_BUILD=1` | 跳过 build+pack，复用已有 `dist-electron/`（调试用） |
| `SKIP_TEST=1` | 跳过后端 mock 测试（dry-run 用） |
| `SKIP_DATA_RESET=1` | 跳过 userData/data 备份/清理/seed 校验（dry-run 不动用户真实数据） |
| `PRESET_ANSWERS=y,y,...` | 非交互重跑：按顺序消费答案，跳过 stdin |
| `COLLECT_ONLY=1` | 只跑全自动段，不问答 |
| `BACKEND_PORT` | 覆盖默认端口 3001 |
| `SKIP_TO_UPGRADE=1` | 跳过 step 3-8（已验证过），直接跑升级测试 |

## 自动 vs 半自动

### 全自动（脚本断言，不问人）

- **checkout tag + 版本号校验**：5 个 package.json 的 version 必须全 == tag 版本号
- **后端 mock 测试**：`cd packages/backend && npm test`
- **build + pack**：复用 `scripts/build_mac.sh universal`（= `build_exe.sh mac universal`，
  跑完整 shared→backend(+bundle)→frontend→electron(+bundle)→obfuscation check→
  `electron-builder --mac dmg zip --universal`）
- **产物校验**：universal.dmg / *-mac.zip / latest-mac.yml / blockmap 存在；
  latest-mac.yml version 正确
- **打包态运行时校验**（在 `/Applications/KnowledgeWorld.app` 上跑，覆盖 backend 层）：
  - DMG 挂载 + cp .app 到 /Applications + xattr 清隔离 + codesign ad-hoc 签名
  - 结构检查：`app.asar`、`backend/backend.js`（asar 外）、
    `app.asar.unpacked/.../frontend/dist/index.html`、`preload.js`、`app-update.yml`
  - `main.cjs` 在 asar 内（`npx asar list`）
  - binary 是 universal binary（`file` 含 "universal binary"）
  - backend `/api/health` 返回 `{"status":"ok"}`
  - 静态服务：`/` 返回 `<!DOCTYPE html>`、`/index.html`、SPA fallback、JS 资源可达
  - autoUpdater：等 35s 过 30s 启动检查，日志无 `autoUpdater is not defined`、有 `Checking for update`
  - seed 初始化：userData/data/default/ 下 map.json + nodes/ 非空（首次运行从 resources/seed 拷贝）
  - 应用存活 + 无 crash
- **上传 + Mac 服务端校验**（脚本内 curl 自实现，不调 test-update.sh）：
  - scp 4 文件到 `root@180.76.60.240:/var/www/kw-updates/mac/`
  - curl latest-mac.yml 可达 + version 正确
  - curl zip（latest-mac.yml `path:` 字段）可达
  - curl dmg（latest-mac.yml `files[].url`）可达

### 半自动（stdin 问答，支持 `PRESET_ANSWERS` 非交互重跑）

- **Q1（安装版人眼验收）**：Playwright `_electron` 驱动真 `.app` Electron 窗口，
  等地图节点渲染、截图存档，问「界面无白屏、窗口标题显示版本号，确认？(y/n)」
- **Q2-Q4（仅 `--test-upgrade on`）**：
  - Q2：UpdateDialog 弹出显示新版本？
  - Q3：点更新后**打开了浏览器到下载页**？（⚠️ Mac 是手动下载，不是下载进度条）
  - Q4：手动下载 zip 替换 .app 后，重启版本号正确？（⚠️ 无法全自动，需手动操作）

> **为什么 Q1 必须测 Electron 而非浏览器**：Electron renderer 层有浏览器没有的问题——
> preload IPC 桥接（`ipcRenderer.invoke` 真通道 vs 浏览器 mock）、contextIsolation/sandbox
> 渲染差异、`shell.openExternal`、autoUpdater IPC 推送（`update:available` 事件）。这些正是
> 「浏览器可以但 electron 不行」的中间层，必须人眼在真 Electron 窗口验收。Playwright 用
> `_electron.launch()` 直接驱动 `/Applications/KnowledgeWorld.app`，看到的就是用户真实窗口。

> **为什么先测打包态再测安装版**：Mac 的 "portable" 和 "安装版" 是同一份 `.app`（都从 DMG
> 拷到 /Applications），运行时行为一致，打包态测过覆盖 95% backend 层。安装版单独测一遍
> Playwright `_electron` 驱动，验 Electron renderer 层（preload/IPC/autoUpdater IPC 推送）。

> **为什么用 `ditto` 而非 `cp -R` 拷 .app**：electron-builder 的 DMG 内 framework 符号链接
> 是**绝对路径**（指向 `/Volumes/<vol>/KnowledgeWorld.app/.../Versions/A/Electron Framework`）。
> `cp -R`/`fs.cpSync` 原样保留这些绝对符号链接，DMG 一 detach 就断链 → `dyld` 加载
> `Electron Framework` 失败 → 应用静默崩溃（`dyld: Library not loaded`）。`ditto` 会解析成
> 正确的相对符号链接（`Versions/Current/Electron Framework`），detach 后仍有效。这是 macOS
> 拷贝 `.app` 的标准工具，脚本内 `copyApp()` 已封装。

### Mac 与 Windows 自动化段差异

| 段 | Windows | Mac |
|---|---|---|
| 安装方式 | NSIS `/S` 静默安装 | hdiutil 挂载 DMG + `ditto` 拷 .app 到 /Applications |
| 快捷方式校验 | 桌面/开始菜单 .lnk | N/A（Mac 拖到 /Applications 即安装） |
| 服务端校验 | spawn `test-update.bat` | 脚本内 curl 自实现（test-update.sh 是 Windows 专用） |
| 升级 Q3 | 下载进度条 + [安装并重启] | 打开浏览器到下载页（手动下载） |
| 升级 Q4 | 重启后版本号 | 手动替换 .app 后版本号（无法全自动） |
| 差分更新校验 | `verify-differential-update.bat` | N/A（Mac 全量下载，无 sha512 mismatch 退全量问题） |

## 清理策略

- **开头清上一轮残留**（看门狗 `recoverIfCrashed`）：残留 KnowledgeWorld.app 进程
  （`pkill -9 -f /Applications/KnowledgeWorld.app`）、userData/data 备份恢复、pid 文件
- **跑完保留正式版安装**供人看（不卸载）；新一轮开头再清
- 升级测试装的旧版会被升级覆盖成正式版
- **信号处理**：SIGINT/SIGTERM/exit handler，Ctrl+C 时走 cleanupSync。
  **Mac 优势**：SIGTERM 可靠（Windows 外部 `taskkill /F` 不触发信号 handler，只能靠看门狗下次自愈）

## 退化策略

- 若 Playwright `_electron` 驱动失败（找不到窗口、节点不渲染），Q1 判 FAIL，截图已存档供排查
- 升级测试若 autoUpdater 在自动化里难以精确触发，脚本启动旧版后等人手动点 LeftSidebar
  刷新图标触发检查，人眼看 UpdateDialog（Q2-Q4）
- Q4（手动替换后版本号）无法全自动：脚本只提示用户手动下载 zip、替换 .app、重启后确认

## 日志位置

| 文件 | 内容 |
|---|---|
| `data/logs/prerelease-mac.pid` | 看门狗 pid 文件 |
| `data/logs/pre-mac-backend-test.log` | 后端测试输出 |
| `data/logs/pre-mac-build.log` | build + pack 输出（build_mac.sh universal） |
| `data/logs/pre-mac-portable.log` | 打包态实例运行时日志（autoUpdater / health 等） |
| `data/logs/pre-mac-installed-<ver>.png` | 安装版窗口截图 |
| `data/logs/pre-mac-old-pack.log` | 升级测试旧版打包输出 |
| `data/logs/pre-mac-old-runtime.log` | 升级测试旧版运行时日志 |
| `data/logs/knowledge-world.data.pre-release-backup` | userData/data 备份（看门狗恢复用） |

## userData 路径

Mac 实测落在 `~/Library/Application Support/knowledge-world/data/default/`。

- Electron 的 `app.getPath("userData")` 基于 package.json 的 **`name` 字段**
  （`knowledge-world`，小写带连字符），**不是 `productName`**（`KnowledgeWorld`）
- 与 Windows 一致（Windows 也是用 name 字段）
- seed 数据在 `userData/data/default/{map.json, nodes/, chat-sessions/}`（userId=default）

## 不做 / 边界

- **不测 LLM 对话、导入导出、节点编辑**——cross-func 全量测试已覆盖，且需 API Key 配置
- **不改打包配置、不改源码、不改现有脚本**——纯增量编排脚本
- **不进全量测试套件**——手动运行
- **首发 dry-run 用 `SKIP_UPLOAD=1` + 本地造 tag**，不真污染服务器
- **不做差分更新校验**——Mac 全量下载（electron-updater Mac 增量支持有限，且本项目 Mac 更新是手动下载）

## 首发验证步骤（当前仓库无 tag 时的自测）

```bash
# 1. 本地造一个 tag（验证后可删；当前版本已是 1.0.1）
git tag v1.0.1

# 2. 跑全流程，不上传、非交互（dry-run）
SKIP_UPLOAD=1 PRESET_ANSWERS=y node scripts/prerelease-test-mac.mjs dev v1.0.1 --test-upgrade off

# 3. 看门狗自愈验证：跑中途另开终端 kill -9 <pid>（pid 在 data/logs/prerelease-mac.pid），
#    再跑一次，确认开头自愈后正常

# 4. 跑完检查：dist-electron/ 有产物、/Applications/KnowledgeWorld.app 已装、
#    userData/data 已恢复

# 5. 清理临时 tag
git tag -d v1.0.1
```

## 相关脚本（复用，不重复造轮子）

- `scripts/build_mac.sh universal` — Mac 权威 build 入口（= `build_exe.sh mac universal`），
  本脚本 spawn 调用跑完整 build 链 + pack
- `scripts/verify-packaged-app.sh` — Mac 打包态运行时校验（单环节，版本硬编码 1.0.1）。
  本脚本的运行时校验段参考其逻辑（DMG 挂载/结构检查/`env -u ELECTRON_RUN_AS_NODE`/
  autoUpdater 35s 等待），但扩展为 branch+tag 驱动 + 全流程编排
- `scripts/release-update-mac.sh` — Mac 单环节发布脚本（bump+build+pack+upload）。
  本脚本**不调**（其内部要求 `current < target`，checkout tag 后版本已一致会冲突），
  但参考其 upload 目标（`root@180.76.60.240:/var/www/kw-updates/mac/`）和文件清单
- `scripts/test-update.sh` — Windows 专用服务端校验（写死 `windows/latest.yml/-setup.exe/
  -win.zip`）。Mac 版**不调**，本脚本内用 curl 自实现 Mac 服务端校验
- `packages/frontend/src/interactive/r8-render-perf.mjs` — R8b 半自动化测试范式骨架
  （spawnLongRunning/waitForUrl/ask/recoverIfCrashed/cleanup/信号 handler/PRESET_ANSWERS/COLLECT_ONLY）
- `scripts/prerelease-test-win.mjs` — Windows 同构脚本，本脚本与之对称维护
