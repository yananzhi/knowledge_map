# macOS 发布前测试脚本 + 使用文档（对标 Windows 完整闭环）

> ✅ **已完成并真跑通**（2026-07-03）：脚本 38 PASS / 0 FAIL，含真 build + Q1 Playwright + 真上传。
> code-review（10 角度 + verify + sweep，15 CONFIRMED）发现的 10 项 bug 全修并验证不回归。
> smoke 失败为 pre-existing（GitStateService master 分支 + cross-func-m1 Uint8Array/jsdom），非本次引入。

## Context

Windows 端已有一条完整的发布前测试链路：脚本 `scripts/prerelease-test-win.mjs`（1209 行）+
使用文档 `docs/发布前测试/Windows发布前测试指南.md` + 经验文档 `docs/发布前测试/macOS发布前测试实施指南.md`
（commit b85bbd3，12 个 Windows 坑 + Mac 对照差异，为写 Mac 脚本积累的经验）。

Mac 端**缺脚本 + 缺使用文档**：只有 `verify-packaged-app.sh`（单环节运行时校验，版本硬编码 1.0.1，
无 branch/tag/build/upload/升级/seed 校验）。本次补齐 Mac 的完整闭环，与 Windows 对称：
1. 写 `scripts/prerelease-test-mac.mjs`（照搬 Win 骨架，平台分支改 Mac）
2. 写 `docs/发布前测试/macOS发布前测试指南.md`（对标 Windows 指南）
3. **真跑通**：造 v1.0.1 本地 tag → 真 build + 真上传服务器

## 决策（用户已拍板）

- 脚本形态：**Node .mjs 照搬 Win 骨架**（复用 spawnLongRunning/ask/cleanup/信号 handler 现成范式，
  与 `prerelease-test-win.mjs` 对称维护）。不扩展 bash verify-packaged-app.sh。
- 服务端校验：**Mac 脚本内自己实现**（不动 test-update.sh，它是 Windows 专用）。
- 跑通范围：**真 build + 真上传**。造 v1.0.1 本地 tag，跑完删。SSH key 先试，不通在上传段停下报告。

## 关键事实（探索已确认）

- root package.json `name: "knowledge-world"`（无 productName 字段）→ Mac userData 实测落在
  `~/Library/Application Support/knowledge-world/data/default/`（用 name，与 Windows 一致，坑#4 有答案）
- Mac target：`dmg` + `zip` 都是 `universal`（electron-builder.yml）
- build 链：`scripts/build_mac.sh universal` = `exec build_exe.sh mac universal`（Step 2-7 权威顺序，
  已设 ELECTRON_MIRROR + ELECTRON_BUILDER_BINARIES_MIRROR 镜像）
- 产物：`dist-electron/KnowledgeWorld-<ver>-universal.dmg` + `KnowledgeWorld-<ver>-universal-mac.zip`
  + `latest-mac.yml` + `*.blockmap`
- autoUpdater Mac 分支：`DOWNLOAD_UPDATE` → `shell.openExternal(MANUAL_DOWNLOAD_URL)` 返回
  `opened_browser`（不原地升级）；`INSTALL_UPDATE` Mac 直接 return（auto-updater.ts line 233-251）
- 升级测试 Q3/Q4 必须改：Mac 没有下载进度条/重启，是打开浏览器手动下载（坑#10）
- `app-update.yml` 写死 windows URL，但代码 `setFeedURL` 覆盖走 mac/，Mac 脚本不用管
- seed：`packages/backend/data/seed/`（42 nodes，无 userId 层）→ 打包态 `resources/seed/`
  → 运行时初始化到 `userData/data/default/{map.json,nodes/,chat-sessions/}`
- bash 3.2（macOS 自带）—— 但本脚本是 .mjs 不受此限；spawn 调 .sh 时注意
- upload 目标：`root@180.76.60.240:/var/www/kw-updates/mac/`，传 latest-mac.yml + *-mac.zip + *.dmg + *.blockmap
- playwright 已装；当前 dev 分支 b85bbd3，版本 1.0.1，无 git tag，dist-electron 已有 1.0.1 产物
- ELECTRON_RUN_AS_NODE 必须清除（env -u），否则 Electron 纯 Node 模式静默退出 0（已写入 memory）

## 文件产出

| 文件 | 动作 |
|---|---|
| `scripts/prerelease-test-mac.mjs` | 新建（~700 行，照搬 prerelease-test-win.mjs 骨架，平台分支改 Mac） |
| `docs/发布前测试/macOS发布前测试指南.md` | 新建（对标 Windows发布前测试指南.md） |

**不动任何源码、不动 electron-builder.yml、不动现有脚本（verify-packaged-app.sh / build_exe.sh /
release-update-mac.sh / test-update.sh 都不改）。** 纯增量。

## prerelease-test-mac.mjs 实现要点（照搬 Win 骨架，差异点标注）

### 常量（与 Win 的差异）
- `PRODUCT_NAME = "KnowledgeWorld"`
- `APP_PATH = "/Applications/${PRODUCT_NAME}.app"`（安装位置：DMG 拖到 /Applications）
- `BINARY = "${APP_PATH}/Contents/MacOS/${PRODUCT_NAME}"`（启动二进制）
- `UPDATE_REMOTE_DIR = "/var/www/kw-updates/mac"`（不是 windows）
- `UPDATE_BASE_URL = "https://aiguard.site/kw-updates/mac"`
- `USER_DATA_DATA_DIR = "~/Library/Application Support/knowledge-world/data"`（实测确认，单路径不需多候选）
- 产物文件名：`*-universal.dmg` / `*-universal-mac.zip` / `latest-mac.yml`（不是 latest.yml）
- PORT 3001、health URL、PKG_FILES（5 个 package.json）同 Win
- LOG_DIR = `data/logs/`，日志前缀改 `pre-mac-*.log`

### 工具函数（照搬，差异点）
- `spawnElectron`：删 `ELECTRON_RUN_AS_NODE`，`spawn(binary, [], {env})`。**杀进程用 `pkill -9 -f APP_PATH`
  + kill child.pid**（不是 taskkill /T /F）。stdio pipe 到日志文件。
- `waitForUrl` / `httpContains` / `runLogged` / `runSync`：照搬，`shell: false`（Mac 不需 shell:true）
- `ask` / `PRESET_ANSWERS`：照搬
- `check` / `PASS`/`FAIL`/`results`：照搬
- `checkDevMode`：**删除**（Mac 不需要开发者模式，坑#3）
- `userDataDataDirs`：简化为单路径 `USER_DATA_DATA_DIR`（实测确认）

### 看门狗 + 清理（照搬，差异点）
- `killStrayProcesses`：`pkill -9 -f "/Applications/KnowledgeWorld.app"` + 按 pid 文件 kill
- `backupUserData` / `restoreUserDataBackup`：单路径，cpSync 备份到
  `data/logs/knowledge-world.data.pre-release-backup`
- `recoverIfCrashed` / `writePidFile` / `clearPidFile`：照搬
- 信号 handler：SIGINT/SIGTERM/exit（Mac 上 SIGTERM 可靠，坑#8）

### 主流程步骤（与 Win 的差异）

**Step 1 解析参数**：同 Win。`<branch> <tag> [--test-upgrade on|off]`，tag 解析版本号。

**Step 2 看门狗自愈**：照搬。

**Step 3 checkout tag + 5 package.json 版本校验**：照搬（PK_FILES 同）。

**Step 4 后端 mock 测试**：照搬（`cd packages/backend && npm test`）。SKIP_TEST=1 跳过。

**Step 5 build + pack**：
- 不检测开发者模式
- 复用 `scripts/build_mac.sh universal`（spawnSync, stdio inherit）——它内部跑完整 Step 2-7
  + 镜像 env。或自己 spawn `npm run build:bundle -w packages/shared` ... `npx electron-builder --mac dmg zip --universal`
  （照搬 Win 的逐步 runLogged，Mac 用 `--mac dmg zip --universal`）。
  **决策：直接 spawn `scripts/build_mac.sh universal`**（一行搞定，复用权威流程，与 release-update-mac.sh 一致）。
- 清旧 dist-electron 先
- SKIP_BUILD=1 跳过，复用已有产物

**Step 5b 产物校验**（Mac 版）：
- `latest-mac.yml` 存在 + version == tag 版本号
- `KnowledgeWorld-<ver>-universal.dmg` 存在
- `KnowledgeWorld-<ver>-universal-mac.zip` 存在
- `*.blockmap` 存在（有就传，Mac 全量下载用不到但有）

**Step 6 portable 运行时校验**（在 `/Applications/KnowledgeWorld.app` 上跑，全自动）：
- **安装**：hdiutil attach dmg -nobrowse → cp -R .app 到 /Applications → xattr -cr → codesign --force --deep --sign -
  （照搬 verify-packaged-app.sh line 148-163）
- **结构检查**（Mac 路径）：
  - `${APP_PATH}/Contents/Resources/app.asar` 存在
  - `${RESOURCES}/backend/backend.js`（asar 外）存在
  - `${RESOURCES}/app.asar.unpacked/packages/frontend/dist/index.html` 存在
  - `${RESOURCES}/preload.js` 存在
  - `${RESOURCES}/app-update.yml` 存在
  - `${BINARY}` 可执行
  - `file $BINARY` 含 "universal binary"（universal 架构校验，新增）
  - `npx asar list app.asar` 含 `main.cjs`
- **清 userData/data** → backupUserData（SKIP_DATA_RESET=1 跳过）
- **启动**：`env -u ELECTRON_RUN_AS_NODE "$BINARY" > log 2>&1 &`
- **health** 轮询 `/api/health` == `{"status":"ok"}`
- **静态服务**：`/` / `/index.html` / SPA fallback / JS 资源（照搬 Win）
- **autoUpdater**：等 35s，日志无 `autoUpdater is not defined` + 有 `Checking for update`
- **seed 初始化**：`userData/data/default/{map.json, nodes/}` 非空（42 nodes）
- **应用存活**：health 仍可达
- 关掉实例（pkill + kill pid）

**Step 7 安装版 + Playwright _electron Q1**：
- 安装 = Step 6 已 cp 到 /Applications（不再装一次）
- `_electron.launch({ executablePath: BINARY, env: {.., ELECTRON_RUN_AS_NODE: undefined} })`
- 等 `svg g[data-node-id]` 渲染 → 截图 `pre-mac-installed-<ver>.png` → Q1 ask
- COLLECT_ONLY=1 跳过 Q1
- SKIP_INSTALL=1 跳过整步

**Step 8 上传真服务器 + Mac 服务端校验**（自己实现，不调 test-update.sh）：
- SKIP_UPLOAD=1 跳过
- scp 4 个文件到 `root@180.76.60.240:/var/www/kw-updates/mac/`（传纯 basename）：
  `latest-mac.yml` + `KnowledgeWorld-<ver>-universal-mac.zip` +
  `KnowledgeWorld-<ver>-universal.dmg` + `*.blockmap`
- **Mac 服务端校验**（spawnSync curl，不调 test-update.sh）：
  - `curl -s -o /dev/null -w '%{http_code}' https://aiguard.site/kw-updates/mac/latest-mac.yml` == 200
  - 拉 latest-mac.yml 的 version == tag 版本号
  - 拉 latest-mac.yml 的 `path:` 字段 → curl zip URL == 200
  - curl dmg URL == 200（latest-mac.yml files[] 第二条 url）

**Step 9 升级测试**（`--test-upgrade on`，首发用 off）：
- `findOldTag(ver)`：照搬（git tag --list，取 < target 的最大者）。首发无旧 tag → 报错退出
- Mac 升级流程（坑#10/11/12）：
  - checkout 旧 tag → build_mac.sh universal 打旧 dmg → hdiutil 挂载旧 dmg → cp 旧 .app 到 /Applications（覆盖正式版）
  - checkout 回正式版 tag
  - 启动旧版 → 等 autoUpdater 35s → 日志查 `Found version <ver>` / `update-available`
  - **Q2**：UpdateDialog 弹出显示新版本？（同 Win）
  - **Q3 改**：点更新后**打开浏览器到下载页**？（不是下载进度条！Mac 手动下载）
  - **Q4**：用户手动下载 zip 替换 .app 后版本号正确？（**无法自动化**，只提示用户手动操作，COLLECT_ONLY 跳过）
- Mac 不做差分校验（坑#12：Mac 全量，无 sha512 mismatch 退全量问题）
- SKIP_TO_UPGRADE=1：跳过 step 3-8 直接跑升级段

### 汇总
照搬 Win：PASS/FAIL 计数 + 失败项列表 + exitCode。

## macOS发布前测试指南.md 结构（对标 Windows 指南）

- 什么时候跑
- 前置条件（Node 18+/npm/Git、项目已 npm install、**SSH key 配到 root@180.76.60.240**、
  端口 3001 空闲、tag 已 push、5 个 package.json version 已改、**macOS 原生机器**——DMG 不能跨平台打）
  - **Mac 不需要**：开发者模式、winCodeSign
- 如何运行（`node scripts/prerelease-test-mac.mjs <branch> <tag> --test-upgrade off`）
- 环境变量表（SKIP_UPLOAD/SKIP_INSTALL/SKIP_BUILD/SKIP_TEST/SKIP_DATA_RESET/PRESET_ANSWERS/COLLECT_ONLY/BACKEND_PORT/SKIP_TO_UPGRADE）
- 自动 vs 半自动（全自动段清单 + Q1-Q4，Q3/Q4 标注 Mac 手动下载差异）
- 清理策略
- 退化策略
- 日志位置表（pre-mac-*.log）
- 不做/边界
- 首发验证步骤（造 v1.0.1 本地 tag + SKIP_UPLOAD=1 dry-run）
- 相关脚本（build_mac.sh / verify-packaged-app.sh / release-update-mac.sh 参考/不调 / test-update.sh Windows专用不调）

## 验证步骤（真跑通）

1. **语法**：`node --check scripts/prerelease-test-mac.mjs`
2. **造本地 tag**：`git tag v1.0.1`（当前 b85bbd3，版本已是 1.0.1）
3. **SSH key 探测**：`ssh -o BatchMode=yes -o ConnectTimeout=5 root@180.76.60.240 echo ok`
   - 通 → 真上传；不通 → SKIP_UPLOAD=1 跑，在上传段报告用户
4. **真跑全流程**：
   ```bash
   node scripts/prerelease-test-mac.mjs dev v1.0.1 --test-upgrade off
   ```
   （dev 是当前分支；--test-upgrade off 因为首发无旧 tag）
   - 真 build（~6 分钟，复用 build_mac.sh universal）
   - portable 运行时校验（结构+health+静态+autoUpdater+seed+存活）
   - 安装版 Playwright Q1（PRESET_ANSWERS=y 非交互，或人眼看）
   - 真上传 4 文件到服务器 mac/
   - Mac 服务端校验（curl latest-mac.yml + zip + dmg）
5. **看门狗自愈**：跑中途另开终端 `kill -9 <pid>`，再跑一次，确认开头自愈后正常
6. **清理**：`git tag -d v1.0.1`
7. **smoke 测试**：commit 前跑 `node scripts/test.mjs smoke`，commit message 标 `[smoke:passed]`

## 风险 / 注意

- **build 约 6 分钟**：universal 包 ~190MB×2，esbuild + electron-builder 全程
- **真上传覆盖服务器 1.0.1**：内容一样（同 commit），覆盖无害
- **userData 备份/恢复必须可靠**：当前机器有真实 config.json/llm-raw-logs/traces，备份恢复失败会丢配置。
  cleanup 的 finally 段保证恢复；SIGINT/SIGTERM/exit handler 都调 restoreUserDataBackup
- **/Applications/KnowledgeWorld.app 会覆盖**：本机若已装同名 app 会被覆盖（rm -rf + cp）
- **Playwright _electron 驱动 universal .app**：需确认能 launch（Win 已验证，Mac 同 API）
- **不进全量测试套件**：手动运行，同 Win
