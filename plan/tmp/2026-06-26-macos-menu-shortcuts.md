# 修复 macOS 快捷键失效问题

## Context

macOS 上 Electron 应用的 Cmd+C/V/X/Z/A 等基础快捷键完全失效，第三方输入法快捷键也无法触发。根因：当前菜单模板只有一个"帮助"菜单，没有 Edit 菜单。macOS 的快捷键机制是菜单驱动的——系统级快捷键必须有关联的菜单项 + role 才能生效。没有 Edit 菜单 = 没有 Cmd+V 粘贴。

## 改动

### 修改文件：`packages/electron/src/main.ts`

将 `createWindow()` 中的菜单构建逻辑（line 121-135）替换为平台感知的菜单模板：

**macOS (`process.platform === 'darwin'`)**：
- 应用菜单（app menu）：关于、隐藏、退出等，使用 `role: 'about'`/`'hide'`/`'quit'`
- 编辑菜单（Edit）：撤销、重做、剪切、复制、粘贴、全选，全部使用原生 role
- 帮助菜单（Help）：保留现有的"使用说明书" + F1

**Windows / Linux**：
- 也加 Edit 菜单（含 role），因为自定义菜单替换了 Electron 默认菜单，默认菜单本来有 Edit，替换后 Ctrl+C/V 也会失效
- 不加 app 菜单（那是 macOS 专属的）

### 具体菜单模板

```typescript
const isMac = process.platform === "darwin";

const template: Electron.MenuItemConstructorOptions[] = [
  // macOS 专属应用菜单
  ...(isMac
    ? [{
        label: app.name,
        submenu: [
          { role: "about" },
          { type: "separator" },
          { role: "hide" },
          { role: "hideOthers" },
          { role: "unhide" },
          { type: "separator" },
          { role: "quit" },
        ],
      }]
    : []),
  // 编辑菜单 — 所有平台都需要，恢复 Cmd/Ctrl + C/V/X/Z/A
  {
    label: "编辑",
    submenu: [
      { role: "undo", label: "撤销" },
      { role: "redo", label: "重做" },
      { type: "separator" },
      { role: "cut", label: "剪切" },
      { role: "copy", label: "复制" },
      { role: "paste", label: "粘贴" },
      { type: "separator" },
      { role: "selectAll", label: "全选" },
    ],
  },
  // 帮助菜单
  {
    label: "帮助",
    submenu: [
      {
        label: "使用说明书",
        accelerator: "F1",
        click: () => {
          mainWindow?.webContents.send("menu:open-help");
        },
      },
    ],
  },
];
```

### 不需要改的文件

- `preload.js` — 无需改动，现有 `onMenuOpenHelp` 不受影响
- `desktop-ipc.ts` — 无菜单相关逻辑
- 前端 — 无需改动

## 验证

1. `npm run build -w packages/electron` 编译通过
2. macOS 上运行：Cmd+C/V/X/Z/A 生效，第三方输入法快捷键恢复
3. Windows/Linux 上运行：Ctrl+C/V/X/Z/A 生效
4. F1 帮助菜单仍然正常工作
