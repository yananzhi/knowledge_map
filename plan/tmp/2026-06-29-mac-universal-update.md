# Mac Universal 通用包发布方案

（与 ~/.claude/plans/golden-coalescing-wren.md 同步，此份为 plan/tmp 持久化备份，防 session 中断丢失）

## Context（为什么改）

当前 mac 自动更新 404 的根因已定位：服务器 `/var/www/kw-updates/mac/` 只有 `KnowledgeWorld-1.0.0-mac.zip`，缺 `latest-mac.yml` 和 `.dmg`。已写好 `scripts/release-update-mac.sh` 补全打包→上传→校验流程。

mac 有 x64（Intel）和 arm64（Apple Silicon）两种架构。经源码核实与用户确认，**采用 Universal 通用包方案**：

- 一次构建产出同时支持 x64+arm64 的通用二进制（electron-builder 用 `@electron/universal` 的 `makeUniversalApp` 合并，见 `node_modules/app-builder-lib/out/macPackager.js:93-127`）
- 产物只有一个 zip + 一个 dmg，文件名不含 arch 字样（`platformPackager.js:465`：默认 arch 时 archName 传 null）
- `latest-mac.yml` 的 `files[]` 只有一个条目，零架构歧义

**选 Universal 而非双架构合并 yml 的原因**：项目 mac 更新走手动下载流程（`auto-updater.ts:108-115` 的 `shell.openExternal` 打开 autoindex 页面让用户挑文件下载），Universal 让用户在一个页面只看到一个包，不可能拉错架构。代价是包体翻倍（~200-250MB），但流程极简、零歧义。

electron-updater 的架构过滤逻辑（`MacUpdater.js:30` 的 `filterFilesForArch`，靠文件名含 `arm64` 区分）只在 `downloadUpdate()` 自动下载路径生效，手动下载路径不经过它——Universal 方案完全不依赖该过滤，更稳妥。

## 改动清单

### 1. `scripts/build_exe.sh` — 支持传 `universal` arch

现状：`ARCH="${2:-x64}"`，mac 分支 `npx electron-builder --mac dmg zip --"${arch}"`。arch 直接拼成 `--${arch}`，传 `universal` 天然变成 `--universal`，**命令行无需改**。仅改文档注释 + 可选 mac 分支注释。

### 2. `scripts/build_mac.sh` — 透传 universal（无需改）

`exec scripts/build_exe.sh mac "$@"` 透传所有参数。`./scripts/build_mac.sh universal` 即可。**无需改动**。

### 3. `scripts/release-update-mac.sh` — 默认改用 universal

- 默认 `ARCH` 从 `x64` 改为 `universal`
- arch 校验 `case` 增加 `universal)` 分支
- 头部文档说明默认打 universal 通用包
- Step 5 产物校验、Step 7 服务器校验逻辑不变（universal 产物文件名/yml 结构与单架构一致）

### 4. 不改 `electron-builder.yml`

mac 段不设 `artifactName`，universal 产物默认文件名 `KnowledgeWorld-{version}.dmg` / `-mac.zip`，不含 arch，符合预期。

## 关键文件

| 文件 | 改动 |
|---|---|
| `scripts/build_exe.sh` | 文档注释补充 universal 说明 |
| `scripts/release-update-mac.sh` | 默认 ARCH=universal + arch 校验加 universal 分支 + 文档 |

## 验证步骤

1. 本地构建：`scripts/build_mac.sh universal` → 确认 `dist-electron/` 有 latest-mac.yml + 1 个 dmg + 1 个 zip，文件名不含 arch
2. `lipo -info` 确认 universal binary 含 x86_64 + arm64
3. 发布：`scripts/release-update-mac.sh 1.0.1 --skip-test --skip-upload` 先验产物，再 `--skip-test` 正式上传
4. 端到端：旧版 1.0.0 检查更新 → 不再 404 → 弹"发现 1.0.1" → 打开 autoindex 页 → 下载替换 → 启动验证

## 实施

1. 改 `build_exe.sh` 注释
2. 改 `release-update-mac.sh`：默认 universal + 校验分支 + 文档
3. `bash -n` 语法检查
4. 交用户执行 `scripts/release-update-mac.sh 1.0.1 --skip-test` 完整发布
