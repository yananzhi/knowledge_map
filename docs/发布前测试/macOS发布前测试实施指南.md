# macOS 发布前测试实施指南（含 Windows 经验沉淀）

> 本文档是 Windows 发布前测试脚本（`scripts/prerelease-test-win.mjs`）开发过程中积累的完整经验，
> 用于指导在 macOS 上实现同等的发布前测试脚本 `scripts/prerelease-test-mac.sh`。
>
> **用法**：在 Mac 上开发 Mac 版脚本时照着本文档做。每一步都标注了 Windows 上的对应物、踩过的坑、根因、修法。
>
> **原则**：不重复造轮子——复用 Windows 脚本的范式（R8b 骨架）和现有的单环节脚本。Mac 上有 `verify-packaged-app.sh`（运行时校验）和 `release-update-mac.sh`（发布流水线），比 Windows 起点高。

---

## 0. 一句话目标

给定一个 branch + tag，自动完成：checkout tag → 测试 → build → pack（dmg+zip）→ portable 运行时校验 → 安装版人眼验收 → 上传真服务器 → （可选）旧版→新版升级链路测试。

范式照搬 `packages/frontend/src/interactive/r8-render-perf.mjs`（R8b 半自动化测试）：看门狗自愈、userData 备份恢复、信号 handler 清理、`PRESET_ANSWERS`/`COLLECT_ONLY` 非交互重跑。

---

## 1. 现有资产（Mac 比 Windows 起点高）

| 已有脚本 | 作用 | Mac 版能不能复用 |
|---|---|---|
| `scripts/verify-packaged-app.sh` | mac 打包态运行时校验（DMG 挂载+结构+health+autoUpdater 35s） | **直接复用扩展**——Windows 版是从零写的，Mac 版有现成的 |
| `scripts/release-update-mac.sh` | bump+build+pack+scp 上传+服务端校验 | 参考其 upload 段，但**不要直接调**（版本冲突，见下文坑#6） |
| `scripts/test-update.sh` | 服务端+本地产物校验 | spawn 调用 |
| `packages/frontend/src/interactive/r8-render-perf.mjs` | R8b 半自动化测试范式骨架 | 照搬 spawnLongRunning/waitForUrl/ask/recoverIfCrashed/cleanup |

---

## 2. 流程主链路（Mac 版）

```
node scripts/prerelease-test-mac.sh <branch> <tag> [--test-upgrade on|off]
```

1. 解析参数 + 校验 tag 格式 → 版本号
2. 看门狗自愈 + 上一轮清理（杀残留进程、恢复 userData 备份、清 pid 文件）
3. checkout tag + 校验 5 个 package.json 版本号一致
4. 后端 mock 测试
5. build + pack（顺序照搬 `scripts/build_exe.sh` Step 2-7，见下文坑#1）
6. 产物校验（dmg/zip/latest-mac.yml/blockmap）
7. **portable 运行时校验**（在 `.app` 上跑，全自动，扩展 `verify-packaged-app.sh`）
8. **安装版 + 半自动人眼验收**（Playwright `_electron` 驱动真 `.app`，Q1）
9. 上传真服务器 + `test-update.sh` 服务端校验
10. （`--test-upgrade on`）旧版→新版升级链路测试（Q2-Q4）

---

## 3. Windows 踩过的坑（Mac 对照表）

### 坑 #1：根 package.json 没有 scripts 字段

**Windows 现象**：`npm run build`（裸跑，不带 -w）在根目录失败——根 package.json 只有 `workspaces`/`dependencies`/`main`，**没有 scripts**。

**根因**：monorepo 根 package.json 不含 build 脚本，必须用 `-w` 指定 workspace 包。

**修法**：build 链必须按 `scripts/build_exe.sh` Step 2-7 的权威顺序，每步带 `-w`：
```bash
npm run build:bundle -w packages/shared        # 2. shared (tsc + esbuild)
npm run build -w packages/backend              # 3. backend (tsc)
npm run build:bundle -w packages/backend       # 4. backend bundle (esbuild -> dist-bundle/backend.js)
npm run build -w packages/frontend             # 5. frontend (tsc -b + vite build)
npm run build:bundle -w packages/electron      # 6. electron bundle (esbuild -> dist/main.cjs + preload.js)
node scripts/check-obfuscation.mjs             # 6.5. obfuscation check
npx electron-builder --mac dmg zip --universal --config packages/electron/electron-builder.yml  # 7. pack
```

**Mac 注意**：Mac 用 `--mac dmg zip --universal`（不是 Windows 的 `--win nsis zip`）。

---

### 坑 #2：frontend `tsc -b` 被测试文件类型错误阻塞（发版硬阻塞）

**Windows 现象**：`npm run build -w packages/frontend`（即 `tsc -b && vite build`）在 `tsc -b` 阶段退出 1，打包中断。

**根因**：`packages/frontend/tsconfig.json` 的 `include: ["src"]` **没排除 `*.test.*`**，所以 `tsc -b` 会类型检查整个 src 下的测试文件。新增的 cross-func 测试在 **TypeScript 5.9 + `@types/node` 22** 下有类型错误：
- `transport.cross-func-m1-binary-parity.test.ts`：`Uint8Array<ArrayBufferLike>` 不能赋给 `BodyInit`/`BlobPart`（TS 5.7 把 Uint8Array 泛型化的破坏性变更）
- `cross-func-r8a-large-map-render.test.tsx`：`Event.changedTouches` 不存在
- `cross-func-m3-...test.tsx`：`Mock.mock` 属性不存在

**为什么 CI 没抓到**：`scripts/test.mjs` smoke 测试跑 `npm test`（vitest），**不跑 `tsc -b`**。`test:all` 也不跑前端 tsc。所以测试类型错误一直没被发现，直到打包时 `tsc -b` 才暴露。

**修法**（Windows 已修，commit `002227b`）：
```jsonc
// packages/frontend/tsconfig.json
"include": ["src"],
"exclude": [
  "**/*.test.ts",
  "**/*.test.tsx",
  "**/*.spec.ts",
  "**/*.spec.tsx"
],
```

**Mac 检查**：这个修复已在 dev 分支，Mac 上 checkout 后应该已有。**确认 tsconfig.json 有 exclude**，没有就加上。

**验证**：
```bash
cd packages/frontend && npx tsc -b && echo "tsc OK"   # 应 exit 0
npx vitest run --reporter=dot | tail -3               # 应 558 passed（测试不受影响）
```

---

### 坑 #3：electron-builder 打包崩溃——winCodeSign 下载 + 解压

**Windows 现象**：`npx electron-builder --win nsis zip` 在 `WinPackager.signApp` 阶段崩：`app-builder.exe process failed ERR_ELECTRON_BUILDER_CANNOT_EXECUTE`。win-unpacked 已生成，但 NSIS setup.exe / zip / latest.yml 没生成。

**根因（两层）**：
1. **下载失败**：app-builder 从 GitHub 下载 `winCodeSign-2.6.0.7z`，GitHub 在大陆超时（`dial tcp 20.205.243.166:443: 超时`）
2. **解压失败**：`winCodeSign-2.6.0.7z` 含 macOS 的 `darwin/10.12/lib/libcrypto.dylib` 符号链接，7za 在 Windows 创建符号链接需要**开发者模式权限**，否则 exit 非 0 → app-builder 判失败 → 重试 3 次后放弃

**修法**：
1. **镜像**：设 `ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/` 和 `ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/`（`build_exe.sh` 默认值，但要显式 export）
2. **开发者模式**：Windows 启用开发者模式（设置 → 隐私和安全 → 开发者选项 → 开发人员模式）

**Mac 对照**：
- Mac **不需要** winCodeSign（那是 Windows 代码签名工具）——Mac 打包用 `rcedit`/`codesign`，不下载 winCodeSign
- 但 Mac 打包可能下载 **其他工具包**（如 `nsis` 不需要，但 mac 打包可能要别的）——同样设 `ELECTRON_BUILDER_BINARIES_MIRROR` 镜像避免 GitHub 超时
- Mac **不需要开发者模式**（符号链接是 Unix 原生支持）
- **Mac 特有坑**：DMG 打包需要 `hdiutil`、`iconutil` 等 macOS 原生工具，且 DMG **只能在 macOS 上打**（不能跨平台，`build_exe.sh` 明确说了）

**脚本前置检测**（Windows 实现，Mac 参考）：
```bash
# Windows 检测开发者模式（试创建符号链接）
# Mac 不需要这个检测，跳过
```

**验证打包成功**：
```bash
ls -la dist-electron/*.dmg dist-electron/*-mac.zip dist-electron/latest-mac.yml dist-electron/*.blockmap
# mac 产物：KnowledgeWorld-X.Y.Z-universal.dmg + KnowledgeWorld-X.Y.Z-mac.zip + latest-mac.yml
```

---

### 坑 #4：userData 路径探测错（`knowledge-world` 不是 `KnowledgeWorld`）

**Windows 现象**：脚本探测 `%LOCALAPPDATA%\KnowledgeWorld\data` 找不到数据，但 backend 明明在服务数据。

**根因**：Electron 的 `app.getPath("userData")` 在 Windows 上基于 package.json 的 **`name` 字段**（`knowledge-world`，小写带连字符），**不是 `productName`**（`KnowledgeWorld`）。实测数据落在 `C:\Users\zhiya\AppData\Roaming\knowledge-world\data\default\`。

**Mac 对照**：Mac 上 `app.getPath("userData")` 落在 `~/Library/Application Support/<name>/`。**`<name>` 是 `knowledge-world`（package.json name）还是 `KnowledgeWorld`（productName）需要在 Mac 上实测确认**——Mac 的 Electron userData 路径规则跟 Windows 可能不同（Mac 用 productName 的概率更高）。

**Mac 验证方法**：打一个包，启动，然后：
```bash
find ~/Library/Application\ Support -name "map.json" -path "*KnowledgeWorld*" 2>/dev/null
find ~/Library/Application\ Support -name "map.json" -path "*knowledge-world*" 2>/dev/null
# 看数据实际落在哪个目录
```

**seed 数据结构**（两端一致）：数据在 `userData/data/<userId>/`，userId=default。所以查 `userData/data/default/map.json` + `userData/data/default/nodes/`。**不是** `userData/data/map.json`（少了 userId 子目录——Windows 踩过的坑）。

**修法**（Windows 实现）：探测多个候选目录，备份/恢复只操作实际存在的那个，记录路径供恢复用。

---

### 坑 #5：应用存活检查不可靠（tasklist 查 pid）

**Windows 现象**：用 `tasklist /FI "PID eq <pid>"` 查进程是否存活，判 FAIL，但应用实际活着。

**根因**：Electron 是多进程架构（主进程 + renderer + GPU + backend fork），`spawn` 返回的 `child.pid` 可能是中间父进程，taskkill /T 树形杀后查那个 pid 已不在。且 tasklist 输出格式不可靠。

**修法**：改用 **health 探测**——`curl /api/health` 能通 = backend 活着 = 应用没崩。简单可靠。

**Mac 对照**：Mac 上同样用 health 探测，不要用 `ps`/`pgrep` 查 pid。

---

### 坑 #6：不要直接调 `release-update-mac.sh`（版本冲突）

**Windows 现象**：想复用 `release-update.bat` 的 build+pack+upload，但它内部要求 `current < target`，checkout tag 后版本已一致，会报 "already is" 退出。

**根因**：`release-update-*.bat/.sh` 内部有版本 bump 段，会校验当前版本 < 目标版本。但发布前测试脚本是 checkout tag（版本已对），bump 段冲突。

**修法**：**不调** `release-update-mac.sh`，自己实现 build+pack+upload 段（照搬其 Step 4-8 逻辑）。但**复用** `test-update.sh`（服务端校验）和差分相关脚本。

---

### 坑 #7：scp 上传文件名错（Windows 路径反斜杠）

**Windows 现象**：`spawn("scp", [p, "remote:dir/"])` 在 `shell:true` + Windows 路径下，scp 把 `p`（`E:\workdir\...\setup.exe`）整个路径字符串当成远程文件名，传成了 `E:\workdir\...\KnowledgeWorld-1.0.1-setup.exe` 错名孤儿文件，原文件没覆盖。

**根因**：scp 不会自动取 basename，`shell:true` 下 Windows 反斜杠路径被当文件名。

**修法**：显式传纯 basename 到远程：
```javascript
spawnSync("scp", [p, `${REMOTE}:${DIR}/${basename}`])  // 不用 shell:true
```

**Mac 对照**：Mac 上路径是正斜杠，scp 不会把路径当文件名，**但仍然要传 basename**（否则远程文件名会是完整路径）。统一用 `${REMOTE}:${DIR}/${f}`（f 是纯文件名）。

---

### 坑 #8：spawn 调 .bat/.sh 的 exit code 传递问题

**Windows 现象**：`runLogged`（`shell:true`）调 `scripts/test-update.bat`，拿到 exit 1，但手动跑实际 14 passed 0 failed（exit 0）。日志文件还空（stdout 没捕获）。

**根因**：`shell:true` 调 `.bat` 时，cmd.exe 的 exit code 传递不准，且 stdout 易丢。调 `verify-differential-update.bat` 还报 `'scripts' 不是内部命令`。

**修法**：用 `spawnSync + cmd.exe /c` 同步跑，继承 stdio：
```javascript
spawnSync("cmd.exe", ["/c", "scripts\\test-update.bat", ver], { stdio: "inherit" })
```

**Mac 对照**：Mac 调 `.sh` 脚本，直接 `spawnSync("bash", ["scripts/test-update.sh", ver], {stdio:"inherit"})` 或 `spawnSync("scripts/test-update.sh", [ver], {stdio:"inherit"})`。Mac 的 bash exit code 传递可靠，**不需要** cmd /c 那套。但**仍建议用 spawnSync + stdio:inherit**（能看到输出，exit code 准）。

---

### 坑 #9：autoUpdater 检测关键字不匹配

**Windows 现象**：升级测试里查日志 `update-available`/`Update available`，FAIL。但旧版日志实际是 `Found version 1.0.1`。

**根因**：electron-updater 内部日志用 `Found version <ver>`，不是事件名 `update-available`。

**修法**：宽松匹配：
```javascript
const hasUpdateAvailable =
  oldLog.includes(`Found version ${ver}`) ||
  oldLog.includes("update-available") ||
  oldLog.includes("Update available");
```

**Mac 对照**：Mac 的 autoUpdater 日志关键字一致（同一个 electron-updater 库）。但 **Mac 更新流程不同**（见坑#10）。

---

### 坑 #10：Mac 的 autoUpdater 不做原地升级

**关键差异**：Windows（NSIS）支持原地下载+安装+重启（`quitAndInstall()`）。**Mac 不行**——`quitAndInstall()` 不能替换 .app，Mac 的更新流程是：autoUpdater 检测到新版本 → 用户点"更新" → **打开浏览器到 nginx autoindex 页面手动下载 zip/dmg**（`shell.openExternal(MANUAL_DOWNLOAD_URL)`）。

**Mac 升级测试 Q2-Q4 要调整**：
- Q2：UpdateDialog 弹出显示新版本？（同 Windows）
- Q3：点更新后**打开浏览器到下载页**？（不是下载进度条！Mac 没有原地下载）
- Q4：用户手动下载 zip 替换 .app 后，版本号正确？（这个无法自动化，只能提示用户手动操作）

**Mac 升级测试更适合 COLLECT_ONLY**（只验 autoUpdater 检测到新版本 + UpdateDialog 弹出，不验下载/安装——因为 Mac 是手动的）。

参考 `packages/electron/src/auto-updater.ts` 的 `DOWNLOAD_UPDATE` handler：
```typescript
if (IS_MAC) {
  await shell.openExternal(MANUAL_DOWNLOAD_URL);  // 打开浏览器，不是下载
  return { status: "opened_browser" };
}
```

---

### 坑 #11：升级测试的"旧版"怎么造

**Windows 做法**：本地 checkout 旧 tag → 打旧版 → 静默装旧版 → 启动 → autoUpdater 拉服务器正式版。

**Mac 做法**：
- 旧版来源：本地 checkout 旧 tag 打包（同 Windows），或从服务器下载旧 dmg
- 装旧版：Mac 没有 NSIS 静默安装。**把旧 `.app` 从 DMG 拖到 `/Applications/`**（`verify-packaged-app.sh` 有 DMG 挂载+cp 逻辑可参考）：
  ```bash
  hdiutil attach <old.dmg> -nobrowse -quiet
  cp -R "/Volumes/<App>/<App>.app" /Applications/
  hdiutil detach "/Volumes/<App>" -force
  ```
- 启动旧版：`open /Applications/<App>.app` 或直接跑二进制

**首发（v1.0.0）无旧 tag**：用 `--test-upgrade off`。脚本用 `findOldTag(ver)` 找比目标版本小的 git tag，找不到报错退出。

---

### 坑 #12：升级测试 sha512 mismatch 退全量——符合预期

**Windows 现象**：增量下载启动（`Full: 95MB, To download: 684KB (1%)`，Range 206），但 sha512 校验失败 → 退全量。

**根因**：服务器上旧版 blockmap 对应的是**服务器历史的真旧版**，但本地装的是**临时打的旧版**（代码不同），blockmap 跟本地 setup.exe 不配套 → sha512 mismatch。

**结论**：**符合预期，真发版不会这样**。真旧版就是服务器上那个，blockmap 配套，sha512 匹配，增量下载能成功。退全量机制本身也是对的（mismatch 时退全量保证更新能完成）。

**Mac 对照**：Mac 用全量下载（zip），**不做增量**（electron-updater 的 Mac 增量支持有限，且本项目 Mac 更新是手动下载）。所以 Mac 升级测试**不会遇到 sha512 mismatch 退全量**这个问题——Mac 本来就是全量。

---

## 4. portable 运行时校验（扩展 `verify-packaged-app.sh`）

Mac 有现成的 `verify-packaged-app.sh`，**直接扩展**，不用从零写（Windows 是从零写的）。它已有：
- DMG 挂载 + cp 到 /Applications
- 结构检查（`check_struct`：app.asar / backend.js asar 外 / unpacked frontend dist / preload.js / app-update.yml / binary 架构）
- `main.cjs` 在 asar 内（`npx asar list`）
- 启动 + health 轮询（`env -u ELECTRON_RUN_AS_NODE`）
- 静态服务（`/` / `/index.html` / SPA fallback / JS 资源）
- autoUpdater 35s 等待 + 日志检查
- 应用存活 + 无 crash

**需要新增**：
- seed 初始化校验（清 userData/data → 启动 → 验 `userData/data/default/map.json` + `nodes/` 非空）
- universal 架构校验（`file` 含 "universal binary"）

**Mac 启动命令**：
```bash
env -u ELECTRON_RUN_AS_NODE "/Applications/${APP_NAME}.app/Contents/MacOS/${APP_NAME}" > "$LOG_FILE" 2>&1 &
```
**关键**：`env -u ELECTRON_RUN_AS_NODE` 必须有，否则 Electron 以纯 Node 模式静默退出 0（exe 被当 JS 解析，MZ 头语法错误——Windows 踩过的大坑，Mac 同样适用）。

---

## 5. 安装版 + Playwright `_electron` 人眼验收

**Windows 做法**：NSIS 静默安装 → Playwright `_electron.launch({executablePath})` 驱动真 exe → Q1。

**Mac 做法**：
- "安装"= 从 DMG cp `.app` 到 /Applications（`verify-packaged-app.sh` 已有）
- Playwright `_electron` 驱动：`_electron.launch({ executablePath: "/Applications/<App>.app/Contents/MacOS/<App>" })`
- 等 `svg g[data-node-id]` 渲染 → 截图 → Q1

**为什么必须测 Electron 而非浏览器**（两端一致）：Electron renderer 层有浏览器没有的问题——preload IPC 桥接、contextIsolation/sandbox、`shell.openExternal`、autoUpdater IPC 推送。这些是"浏览器可以但 electron 不行"的中间层。

---

## 6. 上传 + 服务端校验

**Mac 上传目标**：`root@180.76.60.240:/var/www/kw-updates/mac/`（不是 windows 目录）。

**上传文件**（参考 `release-update-mac.sh`）：
- `latest-mac.yml`（不是 `latest.yml`！Mac 用 `latest-mac.yml`）
- `KnowledgeWorld-<ver>-mac.zip`（autoUpdater 引用的全量包）
- `KnowledgeWorld-<ver>-universal.dmg`（安装镜像）
- `*.blockmap`（Mac 全量下载用不到，但有就传）

**服务端校验**：spawn `scripts/test-update.sh`（Mac 版，不是 .bat）。

**scp basename 修复**（坑#7）：传纯文件名 `${REMOTE}:${DIR}/${f}`，不要传完整路径。

---

## 7. 清理策略（照搬 R8b）

- **开头清上一轮残留**（`recoverIfCrashed`）：杀残留进程、恢复 userData/data 备份、清 pid 文件
- **跑完保留正式版安装**供人看（不卸载）；新一轮开头再清
- **信号处理**：SIGINT/SIGTERM/exit handler。Mac 上 SIGTERM 可靠（Windows 不可靠，只能 Ctrl+C）
- **看门狗自愈**：启动时检测 pid 文件残留 = 上次非正常退出，自动恢复

---

## 8. 验证步骤（Mac 上开发完怎么自测）

1. **语法**：`bash -n scripts/prerelease-test-mac.sh`
2. **首发 dry-run**（无旧 tag）：
   ```bash
   git tag v1.0.0   # 临时造 tag
   SKIP_UPLOAD=1 PRESET_ANSWERS=y ./scripts/prerelease-test-mac.sh main v1.0.0 --test-upgrade off
   git tag -d v1.0.0
   ```
3. **看门狗自愈**：`kill -9` 杀脚本，再跑，确认开头自愈
4. **真上传**（SSH key 配好）：去掉 `SKIP_UPLOAD=1`
5. **升级测试**（第二个版本起）：造 v1.0.0 + v1.0.1 两个 tag，`--test-upgrade on`，`SKIP_TO_UPGRADE=1` 只跑升级段

---

## 9. Windows 已 commit 的修复（Mac 上应已有）

| commit | 修复 | Mac 是否需要 |
|---|---|---|
| `002227b` fix(frontend): tsconfig 排除测试文件 | tsc -b 解封 | ✅ 需要（跨平台共享 frontend 包） |
| `7fbe6d5` test(prerelease): Windows 发布前测试脚本 | Windows 脚本（含所有 bug 修复） | Mac 新写 `prerelease-test-mac.sh`，参考其实现 |

---

## 10. Mac 版脚本骨架建议

直接扩展 `scripts/verify-packaged-app.sh`（bash），不要用 Node .mjs（Windows 用 .mjs 是因为复用 R8b 的 Node 骨架；Mac 有现成 bash 脚本，扩展更自然）。

**保留**：`check_struct` / `check_http` / `cleanup` / DMG 挂载 / `env -u ELECTRON_RUN_AS_NODE` / autoUpdater 35s 等待。

**新增**：
- branch+tag 参数解析 + checkout tag + 版本号校验
- build+pack 段（照搬 `build_exe.sh` Step 2-7，Mac 用 `--mac dmg zip --universal`）
- 镜像 env（`ELECTRON_BUILDER_BINARIES_MIRROR`）
- userData/data 备份恢复 + seed 校验（**先在 Mac 实测 userData 路径**，见坑#4）
- 上传段（scp basename，见坑#7）
- 升级测试段（Mac 是手动下载，Q3 调整，见坑#10）
- `SKIP_TO_UPGRADE` / `PRESET_ANSWERS` / `COLLECT_ONLY` 环境变量
- 看门狗自愈 + pid 文件

---

## 11. 快速参考：Windows 验证过的 PASS 清单（Mac 对照）

| 检查项 | Windows 结果 | Mac 预期 |
|---|---|---|
| 5 个 package.json 版本号一致 | ✅ | 同 |
| build 链全过 | ✅（tsconfig 修复后） | 同（tsconfig 已修） |
| electron-builder pack | ✅（镜像+开发者模式后） | ✅（镜像后，不需开发者模式） |
| 产物：dmg/zip/yml/blockmap | ✅ nsis/zip | ✅ dmg/zip/latest-mac.yml |
| 结构：app.asar/backend.js/preload.js/app-update.yml/main.cjs | ✅ | 同 |
| health /api/health | ✅ | 同 |
| 静态服务 / index.html / SPA fallback / JS 资源 | ✅ | 同 |
| autoUpdater `Checking for update` + 无 `is not defined` | ✅ | 同 |
| seed 初始化 map.json + nodes | ✅ 43 节点 | 同（路径先实测） |
| 应用存活（health 探测） | ✅ | 同 |
| 安装版启动 + Playwright _electron Q1 | ✅ | 同（DMG cp 替代 NSIS） |
| 上传 4 文件 scp | ✅（basename 修复后） | 同 |
| test-update 服务端校验 | ✅ 14 passed | 同 |
| 升级测试 autoUpdater 检测新版本 | ✅ Found version | 同 |
| 升级测试 UpdateDialog 弹出 | ✅ | 同 |
| 增量下载 | ✅ 206 Range 1%（退全量因测试数据） | N/A（Mac 全量） |

---

## 12. 常用调试命令

```bash
# 看打包日志
tail -f data/logs/pre-win-pack.log

# 看 portable 运行时日志（autoUpdater / health）
tail -f data/logs/pre-win-portable.log

# 看旧版运行时日志（升级测试）
grep -iE "Found version|update|download|sha512|fallback" data/logs/pre-win-old-runtime.log

# 服务器访问日志（看 Range 206 = 增量，200 = 全量）
ssh root@180.76.60.240 "tail -30 /var/log/nginx/access.log | grep kw-updates"

# 服务器当前 latest.yml
ssh root@180.76.60.240 "cat /var/www/kw-updates/mac/latest-mac.yml"

# 手动启动应用（验 ELECTRON_RUN_AS_NODE 坑）
env -u ELECTRON_RUN_AS_NODE "/Applications/<App>.app/Contents/MacOS/<App>"

# 清 userData（验 seed）
rm -rf ~/Library/Application\ Support/<name>/data
```
