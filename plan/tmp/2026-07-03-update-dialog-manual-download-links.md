# 更新弹窗增加常驻手动下载链接

## Context（为什么改）

Electron 桌面端的「检查更新」弹窗目前只在**自动更新失败（error 态）**时给一个手动下载入口（还是不可点的纯文本 URL + 一个「打开下载页面」按钮）。用户需求：万一自动更新失败，或用户不想走自动更新，应能随时手动下载。

因此在弹窗里**常驻显示两个可点击的下载地址**，任何状态都可见、可点：

- **地址1（GitHub Releases）**：`https://github.com/yananzhi/knowledge_map_release/releases`（跨平台同一地址）
- **地址2（官方服务器目录页，按平台区分）**：
  - Windows：`https://aiguard.site/kw-updates/windows/`
  - macOS：`https://aiguard.site/kw-updates/mac/`

地址2 的平台区分**已由现有 IPC `update:getDownloadUrl` 解决**——主进程按 `process.platform` 返回对应 URL，前端 `fallbackDownloadUrl` state 已持有该值，直接复用即可。

## 关键发现（决定方案最小化）

[main.ts:121-128](packages/electron/src/main.ts#L121-L128) 已注册 `setWindowOpenHandler`：拦截 renderer 里 `target="_blank"` 的链接点击，对外部 `http(s)` URL 调 `shell.openExternal(url)` 在系统浏览器打开，并 `deny` 新窗口。

⇒ 前端用普通 `<a href={url} target="_blank" rel="noopener noreferrer">` 即可被主进程拦截并在系统浏览器打开，**无需新增 IPC / 改 preload / 改主进程**。改动收敛在前端 3 个文件。

## 改动清单

### 1. `packages/frontend/src/components/UpdateDialog/UpdateDialog.tsx`

- 顶部新增常量：
  ```ts
  /** GitHub Releases 手动下载页（跨平台同一地址） */
  const GITHUB_RELEASES_URL = "https://github.com/yananzhi/knowledge_map_release/releases";
  ```

- 在 `update-dialog-content` 容器末尾（所有 state 分支 body 之后）新增**常驻**「手动下载」section，`open` 为真时始终渲染：
  ```tsx
  <div className="update-dialog-manual-links">
    <div className="update-dialog-manual-links-title">如自动更新失败，可手动下载：</div>
    <a className="update-dialog-manual-link" href={GITHUB_RELEASES_URL} target="_blank" rel="noopener noreferrer">
      GitHub Releases：{GITHUB_RELEASES_URL}
    </a>
    <a className="update-dialog-manual-link" href={fallbackDownloadUrl} target="_blank" rel="noopener noreferrer">
      官方下载服务器：{fallbackDownloadUrl}
    </a>
  </div>
  ```
  - 地址2 直接用已有的 `fallbackDownloadUrl`（初始默认 Windows URL，IPC 返回后更新为当前平台正确值）。

- **Error 态去重**：当前 error 态有一行不可点的纯文本 `errorData.manualDownloadUrl`（[UpdateDialog.tsx:381-383](packages/frontend/src/components/UpdateDialog/UpdateDialog.tsx#L381-L383)）。常驻 section 已提供可点版本，这行纯文本变冗余，**删除该 `<div className="update-dialog-manual-url">` 块**。保留 error 提示文字、错误详情、「打开下载页面」按钮、「关闭」按钮。
  - 「打开下载页面」按钮保留：它是 error 场景下的醒目 CTA（按钮比小字链接更突出），与常驻链接并存可接受。

### 2. `packages/frontend/src/components/UpdateDialog/UpdateDialog.css`

新增样式（沿用现有 `#4a90d9` 主题色、`system-ui` 字体族）：

- `.update-dialog-manual-links`：上边框分隔（`border-top: 1px solid #eee; margin-top: 16px; padding-top: 12px;`），纵向 `gap: 6px`。
- `.update-dialog-manual-links-title`：`font-size: 12px; color: #999;`。
- `.update-dialog-manual-link`：`font-size: 12px; color: #4a90d9; word-break: break-all; text-decoration: none;`，`:hover` 加 `text-decoration: underline;`。
- 删除原 `.update-dialog-manual-url` 样式（已无元素引用）——若其他地方未引用则删，否则保留无妨（查一下引用）。

### 3. `packages/frontend/src/components/UpdateDialog/UpdateDialog.test.tsx`

- 新增测试组 `UpdateDialog manual download links`：
  - 「常驻显示两个手动下载链接」：render 后（checking 态）断言两个链接都存在，href 分别为 GitHub URL 与 mock 返回的 windows 服务器 URL。用 `screen.getByRole("link", { name: /.../ })` 或 `container.querySelector('a[href="..."]')`。
  - 「available 态也显示手动下载链接」：触发 `updateAvailableCallback` 后断言链接仍在。
- 调整 error 态测试：原 `expect(screen.getByText(/aiguard\.site/)).toBeTruthy()` 仍成立（常驻链接含该文本），但改为更精确的链接断言。原「打开下载页面」按钮断言保留。

## 不改的部分（明确边界）

- **不改主进程 / preload / IPC**：复用 `setWindowOpenHandler` + 已有 `update:getDownloadUrl`。
- **不动 `auto-updater.ts`**：地址2 的平台区分逻辑已存在。
- **不碰 server 模式**：UpdateDialog 设计为桌面端专用；server 模式下 `getUpdateAPI()` 返回 null，IPC 不调用，`fallbackDownloadUrl` 保持默认 windows 值（server 模式本不展示该弹窗，不影响）。`<a target="_blank">` 在浏览器里就是普通新标签页打开，天然兼容，**双模式不可互伤**。
- **移动端**：UpdateDialog 不在移动端布局渲染（无「检查更新」入口），不受影响。

## 验证步骤

1. 编译：项目根 `npm run build`（含 shared→backend→frontend）。
2. **跑 mock 用例**（必须通过）：
   - 优先 `node scripts/test.mjs frontend`（含 UpdateDialog.test.tsx，最快验证改动点）。
   - 再跑 `node scripts/test.mjs smoke`（提交前强制，覆盖 shared + backend mock + frontend + electron，~90s）。
3. **编译 Windows 安装版**：`scripts/build_exe.bat`（产出 `dist-electron/KnowledgeWorld Setup X.Y.Z.exe` + ZIP + latest.yml）。
   - 注意：脚本内多处 `pause`（末尾 + 各错误分支）在非交互下会卡住。运行时把 stdin 接 `/dev/null`：`cmd //c scripts/build_exe.bat < /dev/null`，使 `pause` 读到 EOF 立即返回。
   - 耗时长（数分钟，含 electron-builder 打包 + 可能下载 Electron 二进制），用长超时（600000ms）或后台运行。
4. 手动验证（⚠️ 功能改动，需手动验证后再 push）：
   - 安装编译出的 exe → 打开「检查更新」弹窗 → 任一状态（checking / available / error / up-to-date）底部都显示两个可点链接。
   - 点 GitHub 链接 → 系统浏览器打开 releases 页。
   - 点官方服务器链接 → 系统浏览器打开 Windows 目录页 `https://aiguard.site/kw-updates/windows/`。
   - error 态不再有不可点的纯文本 URL，「打开下载页面」按钮仍可用。

## 风险

- 低。改动纯前端，复用既有外链拦截机制与既有平台 URL IPC。
- 唯一行为变化：error 态去掉一行冗余纯文本 URL（可点版本已在常驻区）。
