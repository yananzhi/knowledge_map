# 添加 NSIS 安装包支持以启用增量更新

## Context

当前打包格式是 ZIP 便携版（`--win zip`），electron-updater 不支持 ZIP 格式的增量更新（blockmap differential），每次更新都是全量下载（80+ MB）。

electron-updater 的 `isSuitableWindowsTarget()` 只认 `nsis/nsis-*` 目标：
- 不为 ZIP 生成 `latest.yml`（需手动生成）
- 不为 ZIP 生成 `.blockmap` 文件
- `NsisUpdater` 用 `findFile(..., "exe")` 从 `latest.yml` 的 `files` 数组中选 EXE 做差量下载

**目标**：同时输出 ZIP（便携版）+ NSIS（安装包 + 增量更新），NSIS 优先用于自动更新。

## 改动清单

### 1. `packages/electron/electron-builder.yml`

- `win.target`: 添加 `nsis` 目标（排在 zip 前面）
- 取消注释 `nsis:` 配置块，调整选项：
  - `oneClick: true` — 一键安装
  - `perMachine: false` — 用户级安装，不需要管理员权限
  - `allowToChangeInstallationDirectory: true` — 可选安装目录
  - `createDesktopShortcut: true` — 桌面快捷方式
  - `createStartMenuShortcut: true` — 开始菜单
  - `shortcutName: "KnowledgeWorld"` — 快捷方式名称

### 2. `scripts/build_exe.bat`

- 第 165 行：`--win zip` → `--win zip nsis`
- 更新输出展示部分，显示 NSIS installer + blockmap + ZIP
- 更新文件头注释

### 3. `scripts/prepare-update-test.bat`

- 第 54、118 行：`--win zip` → `--win zip nsis`
- **删除 `:generate_latest_yml` 子程序及其所有调用**（第 62-67、126-131、287-324 行）
- **更新上传逻辑**（第 134-180 行）：上传 EXE + blockmap + ZIP + latest.yml
- **更新文件检测**：同时处理 EXE 和 ZIP

### 4. `packages/electron/src/auto-updater.ts`

- 添加 `autoUpdater.disableWebInstaller = true;`

### 5. `packages/electron/build/app-update.yml`（已存在）

- 不修改。NSIS 目标下 electron-builder 自动生成 `app-update.yml`，手动文件作为冗余保障。

## 不需要修改的文件

- auto-updater.ts 的 IPC 流程
- 前端 UpdateDialog
- main.ts 集成代码

## 验证步骤

1. 运行 `build_exe.bat`，确认产出 EXE + blockmap + ZIP + latest.yml
2. 检查 latest.yml 含 EXE 条目（带 blockMapSize）
3. NSIS 安装测试
4. 增量更新测试：prepare-update-test.bat → 触发更新 → 确认下载量小于全量
5. ZIP 便携版仍可用

## 注意事项

- 旧版 blockmap 保留在服务器上
- Nginx 默认支持 range request
- ZIP 用户首次更新是全量下载
