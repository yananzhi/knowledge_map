# Windows 发布前测试指南

> 范式照搬 `packages/frontend/src/interactive/r8-render-perf.mjs`（R8b 半自动化测试）。
> 本脚本不进 `npm test` / `test:all` / `scripts/test.mjs`，手动运行。

## 什么时候跑

发版前。给定一个 branch + tag，脚本自动完成：checkout tag → 测试 → build → pack → 打包态运行时校验（portable）→ NSIS 安装版人眼验收 → 上传真服务器 → （可选）旧版→新版升级链路测试。

## 前置条件

1. **Node.js 18+**、**npm**、**Git** 已安装并在 PATH
2. **项目已 `npm install`**（根 `node_modules` 含 playwright、electron-builder；chromium 已安装）
3. **Windows 开发者模式已启用**（必须）：electron-builder 打包时 rcedit 下载的 `winCodeSign-2.6.0.7z` 含 macOS 符号链接，7za 解压需要开发者模式权限，否则打包在 `signApp` 阶段崩溃。启用：设置 → 隐私和安全 → 开发者选项 → 打开「开发人员模式」。脚本会自动检测，未启用直接报错。
4. **SSH key 已配置**到 `root@180.76.60.240`（上传步骤用；`SKIP_UPLOAD=1` 可跳过）
5. **端口 3001 空闲**（打包态 backend 监听）
6. **目标 tag 已 push 到 origin**（脚本会 `git fetch --tags`）
7. **commit 里 5 个 package.json 的 version 已改为 tag 版本号**（脚本会校验一致性，不一致直接报错）

> electron-builder 下载 `winCodeSign`/`nsis` 等工具包默认走 GitHub，大陆超时。脚本自动用 `npmmirror.com` 镜像（`ELECTRON_BUILDER_BINARIES_MIRROR` env），无需手动配。

## 如何运行

```bash
# 基本用法（首发，跳过升级测试）
node scripts/prerelease-test-win.mjs <branch> <tag> --test-upgrade off
# 例：
node scripts/prerelease-test-win.mjs main v1.0.0 --test-upgrade off

# 双击启动器等价：
scripts\prerelease-test-win.bat main v1.0.0 --test-upgrade off

# 后续发版（服务器已有旧版），测升级链路
node scripts/prerelease-test-win.mjs release/1.0 v1.0.1 --test-upgrade on
```

### 环境变量

| 变量 | 作用 |
|---|---|
| `SKIP_UPLOAD=1` | 跳过上传真服务器（首发 dry-run 用，不污染服务器） |
| `SKIP_INSTALL=1` | 跳过 NSIS 安装版 + 人眼验收（只跑到 portable 校验） |
| `SKIP_BUILD=1` | 跳过 build+pack，复用已有 `dist-electron/`（调试用） |
| `SKIP_DATA_RESET=1` | 跳过 userData/data 备份/清理/seed 校验（dry-run 不动用户真实数据） |
| `SKIP_DEV_MODE_CHECK=1` | 跳过 Windows 开发者模式检测（不推荐，会崩在打包 rcedit 阶段） |
| `PRESET_ANSWERS=y,y,...` | 非交互重跑：按顺序消费答案，跳过 stdin |
| `COLLECT_ONLY=1` | 只跑全自动段，不问答 |
| `BACKEND_PORT` | 覆盖默认端口 3001 |

## 自动 vs 半自动

### 全自动（脚本断言，不问人）

- **checkout tag + 版本号校验**：5 个 package.json 的 version 必须全 == tag 版本号
- **后端 mock 测试**：`cd packages/backend && npm test`
- **build + pack**：shared→backend→frontend→electron bundle + `electron-builder --win nsis zip`
- **产物校验**：setup.exe / win.zip / latest.yml / blockmap 存在；latest.yml version 正确
- **portable 运行时校验**（在 `win-unpacked/` 上跑，覆盖 backend 层）：
  - 结构检查：`app.asar`、`resources/backend/backend.js`（asar 外）、`resources/app.asar.unpacked/packages/frontend/dist/index.html`、`resources/preload.js`、`resources/app-update.yml`
  - `main.cjs` 在 asar 内（`npx asar list`）
  - backend `/api/health` 返回 `{"status":"ok"}`
  - 静态服务：`/` 返回 `<!DOCTYPE html>`、`/index.html`、SPA fallback、JS 资源可达
  - autoUpdater：等 35s 过 30s 启动检查，日志无 `autoUpdater is not defined`、有 `Checking for update`
  - seed 初始化：userData/data 下 map.json + nodes/ 非空（首次运行从 resources/seed 拷贝）
  - 应用存活 + 无 crash
- **NSIS 静默安装 + 快捷方式校验**
- **上传 + 服务端校验**（复用 `scripts/test-update.bat`）
- **差分更新可行性校验**（复用 `scripts/verify-differential-update.bat`，仅 `--test-upgrade on`）

### 半自动（stdin 问答，支持 `PRESET_ANSWERS` 非交互重跑）

- **Q1（安装版人眼验收）**：Playwright `_electron` 驱动真 NSIS 安装版 Electron 窗口，等地图节点渲染、截图存档，问「界面无白屏、窗口标题显示版本号，确认？(y/n)」
- **Q2-Q4（仅 `--test-upgrade on`）**：旧版启动后 autoUpdater 检查 → UpdateDialog 弹出？(Q2) → 下载进度正常、出现[安装并重启]？(Q3) → 重启后版本号正确？(Q4)

> **为什么 Q1 必须测 Electron 而非浏览器**：Electron renderer 层有浏览器没有的问题——preload IPC 桥接（`ipcRenderer.invoke` 真通道 vs 浏览器 mock）、contextIsolation/sandbox 渲染差异、`shell.openExternal`、autoUpdater IPC 推送（`update:available` 事件）。这些正是「浏览器可以但 electron 不行」的中间层，必须人眼在真 Electron 窗口验收。Playwright 用 `_electron.launch()` 直接驱动打包出来的 exe，看到的就是用户真实窗口。

> **为什么先测 portable 再测安装版**：portable 与 NSIS 安装版应用本体完全一样（同一份 bundle + asar + resources），运行时行为一致，portable 测过覆盖 95% backend 层。但安装版多两层不确定性：NSIS 安装器本身、安装后路径（`%LOCALAPPDATA%`）下的 resources 解析——所以单独测安装版。

## 清理策略

- **开头清上一轮残留**（看门狗 `recoverIfCrashed`）：残留 KnowledgeWorld.exe 进程、临时目录、旧版安装、userData/data 备份恢复、pid 文件
- **跑完保留正式版安装**供人看（不卸载）；新一轮开头再清
- 升级测试装的旧版会被升级覆盖成正式版
- **信号处理**：SIGINT/SIGTERM/exit handler，Ctrl+C 时走 cleanupSync。**Windows 限制**：外部 `taskkill /F` 强杀不触发信号 handler——看门狗下次启动自愈

## 退化策略

- 若 Playwright `_electron` 驱动失败（找不到窗口、节点不渲染），Q1 判 FAIL，截图已存档供排查
- 升级测试若 autoUpdater 在自动化里难以精确触发，脚本启动旧版后等人手动点 LeftSidebar 刷新图标触发检查，人眼看 UpdateDialog（Q2-Q4）

## 日志位置

| 文件 | 内容 |
|---|---|
| `data/logs/prerelease-win.pid` | 看门狗 pid 文件 |
| `data/logs/pre-win-backend-test.log` | 后端测试输出 |
| `data/logs/pre-win-build.log` / `pre-win-pack.log` | build + pack 输出 |
| `data/logs/pre-win-portable.log` | portable 实例运行时日志（autoUpdater / health 等） |
| `data/logs/pre-win-installed-<ver>.png` | 安装版窗口截图 |
| `data/logs/pre-win-old-runtime.log` | 升级测试旧版运行时日志 |
| `data/logs/pre-win-test-update.log` | test-update.bat 输出 |

## 不做 / 边界

- **不测 LLM 对话、导入导出、节点编辑**——cross-func 全量测试已覆盖，且需 API Key 配置
- **不改打包配置、不改源码、不改现有脚本**——纯增量编排脚本
- **不进全量测试套件**——手动运行
- **首发 dry-run 用 `SKIP_UPLOAD=1` + 本地造 tag**，不真污染服务器

## 已知注意事项

### scp 大文件断线

脚本上传步骤用 scp 传 4 个产物到服务器。已加 `-C -o ServerAliveInterval=15 -o ServerAliveCountMax=6`，但大文件（setup.exe ~100MB / zip ~130MB）仍可能 `lost connection`。

脚本上传后跑的 `test-update.bat` 只看 HTTP 200 + 文件大小，**不校验内容**，会"假绿"。**脚本跑完必须用 sha512 校验服务器文件完整性**：

```bash
ssh root@180.76.60.240 "cd /var/www/kw-updates/windows && sha512sum KnowledgeWorld-1.0.0-setup.exe KnowledgeWorld-1.0.0-win.zip"
sha512sum dist-electron/KnowledgeWorld-1.0.0-setup.exe dist-electron/KnowledgeWorld-1.0.0-win.zip
# 两边必须一致，不一致则手动补传（见 Windows版本发布.md 踩坑记录 5.1）
```

### test-update.sh 不适用 MINGW64

`test-update.sh`（bash 版）在 MINGW64 / Git Bash 下有 bug：`http_status` 函数输出 `200000`（200+000 拼接），且依赖 `bc` 命令（MINGW64 未安装）。**MINGW64 下不要用它做最终验证**，改用 `test-update.bat`（cmd 下正常）或直接用 `curl -s -o /dev/null -w '%{http_code}'` + `sha512sum` 手动验证。

### 安装检查 FAIL 后脚本仍继续上传

脚本逻辑：Q1/安装目录检查 FAIL 不阻塞上传步骤（`q1Ok` 返回值未用于门控）。所以即使 Q1 没跑或安装版检查失败，脚本仍会上传产物。**必须人眼确认 Q1 通过**，不能只看脚本是否跑完。

## 首发验证步骤（当前仓库无 tag 时的自测）

```bash
# 1. 本地造一个 tag（验证后可删）
git tag v1.0.0

# 2. 跑全流程，不上传、非交互
SKIP_UPLOAD=1 PRESET_ANSWERS=y node scripts/prerelease-test-win.mjs main v1.0.0 --test-upgrade off

# 3. 看门狗自愈验证：跑中途另开终端 taskkill /F 杀脚本，再跑一次，确认开头自愈后正常

# 4. 跑完检查：dist-electron/ 有产物、%LOCALAPPDATA%\KnowledgeWorld\ 有正式版安装、userData/data 已恢复
```

## 相关脚本（复用，不重复造轮子）

- `scripts/test-update.bat` — 服务端 + 本地产物校验（本脚本 spawn 调用）
- `scripts/verify-differential-update.bat` — 差分更新可行性（本脚本 `--test-upgrade on` 时调用）
- `scripts/release-update.bat` / `scripts/release-update-mac.sh` — 单环节发布脚本（本脚本不调，自己实现 build+pack+upload，避免其"current < target"版本冲突）
- `scripts/verify-packaged-app.sh` — mac 打包态运行时校验（Windows 版的等价逻辑由本脚本 portable 校验段实现）
