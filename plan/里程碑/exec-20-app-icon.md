# #20 应用图标 — 执行计划

## 目标

为 Electron 应用设置正式图标，替换默认的 Electron 图标。

## 执行步骤

### Step 1：放置图标源文件

将 1024x1024 的 PNG 图标放到：

```
packages/electron/build/icon.png
```

`build/` 是 electron-builder 的 `buildResources` 目录（`electron-builder.yml` 已配置 `buildResources: build`）。

### Step 2：electron-builder 配置

修改 `packages/electron/electron-builder.yml`：

```yaml
win:
  target:
    - target: nsis    # 配合 #4 安装包任务
      arch: [x64]
  icon: build/icon.png    # electron-builder 自动从 PNG 生成 .ico
  signAndEditExecutable: false

mac:
  icon: build/icon.png    # electron-builder 自动从 PNG 生成 .icns
```

electron-builder 内置 `electron-icon-builder`，会自动从 PNG 生成所有尺寸的 .ico（Windows）和 .icns（Mac），无需手动转换。

### Step 3：验证

1. `npm run pack -w packages/electron` — 打包成功
2. Windows：查看生成的 .exe / 安装包，图标显示正确
3. Mac：查看生成的 .dmg / .app，图标显示正确
4. 运行时：标题栏图标、任务栏/Dock 图标显示正确

## 前置条件

- 图标 PNG 文件已由用户提供（1024x1024）
- #4 安装包任务确定 target 格式后一起改配置

## 改动文件

| 文件 | 改动 |
|---|---|
| `packages/electron/build/icon.png` | 新增（用户提供） |
| `packages/electron/electron-builder.yml` | 取消 icon 注释，指向 `build/icon.png` |
