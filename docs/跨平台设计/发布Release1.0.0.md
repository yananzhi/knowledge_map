# 发布 Release 1.0.0

> ⚠️ **本文件是 v1.0.0 首发的历史记录存档，不再维护。**
> 最新发布流程见 [Windows版本发布.md](Windows版本发布.md)（权威操作手册）和 [发布流程.md](发布流程.md)（通用规范）。
> 本文档保留作为 v1.0.0 首发过程的参考，其中部分细节（如 Task 6 清理命令未排除 test.txt）已在后续文档修正。
>
> 本文档是 KnowledgeWorld v1.0.0 正式发布的完整操作手册。
> 最后更新：2026-07-04

---

## 背景

- 当前代码版本：1.0.1（5 个 package.json 一致）
- 服务器上已有 v1.0.0 / v1.0.1 的实验产物，**全部清理**，以 v1.0.0 作为正式首发
- 服务器（`180.76.60.240`）不算生产环境，不搞 systemd 守护
- 真正的发布产物就两个：**Windows NSIS 安装包** + **Mac Universal DMG**
- `releases.json` 当前不存在，需从零创建

---

## 前置条件

| # | 条件 | 验证方式 |
|---|---|---|
| 1 | 当前在 `dev` 分支，代码已提交 | `git status --short` 无输出 |
| 2 | SSH key 已配置（免密登录服务器） | `ssh root@180.76.60.240 "echo ok"` |
| 3 | Node.js 18+ | `node --version` |
| 4 | Windows 开发者模式已开启（打包需要） | 设置 → 隐私和安全 → 开发者选项 |
| 5 | Mac 原生机器可用（打 DMG 必须在 macOS 上） | `uname -s` 输出 `Darwin` |

---

## 任务清单

### Task 1：版本号回退到 1.0.0

**谁做**：Claude

**操作**：将 5 个 package.json 的 `version` 从 `1.0.1` 改为 `1.0.0`

```bash
# 用 node 批量替换（避免 PowerShell 行尾符陷阱）
node -e "
const fs = require('fs');
const files = [
  'package.json',
  'packages/shared/package.json',
  'packages/backend/package.json',
  'packages/frontend/package.json',
  'packages/electron/package.json'
];
for (const f of files) {
  const s = fs.readFileSync(f, 'utf8');
  fs.writeFileSync(f, s.replace(/\"version\":\s*\"1\.0\.1\"/, '\"version\": \"1.0.0\"'));
}
"
```

**验证**：

```bash
grep -r '"version": "1.0.0"' package.json packages/shared/package.json packages/backend/package.json packages/frontend/package.json packages/electron/package.json
# 5 个文件都应匹配
```

---

### Task 2：跑 smoke 测试

**谁做**：Claude

**操作**：

```bash
node scripts/test.mjs smoke
```

**期望**：全部通过（约 90s）。如有失败先修复再继续。

---

### Task 3：全量编译

**谁做**：Claude

**操作**：

```bash
npm run build
```

**期望**：`shared → backend → frontend` 三步全部成功，无报错。

---

### Task 4：Windows 打包 + 发布前测试

**谁做**：旬飞（必须在 Windows 机器上操作）

**操作**：

```cmd
REM 全流程一键跑（全自动 + 半自动人眼验收）
node scripts/prerelease-test-win.mjs dev v1.0.0 --test-upgrade off
```

这个脚本自动完成：
1. checkout tag `v1.0.0`（detached HEAD）
2. 校验 5 个 package.json 版本号一致
3. 后端 mock 测试
4. build + pack（NSIS + ZIP）
5. 产物校验（setup.exe / blockmap / zip / latest.yml 存在且版本对）
6. portable 运行时校验（结构 / health / 静态服务 / autoUpdater / seed / 存活）
7. NSIS 静默安装 + 快捷方式校验
8. **Q1（人眼验收）**：Playwright 弹出真 Electron 窗口，确认：
   - 界面无白屏
   - 窗口标题显示版本号 1.0.0
   - 地图节点正常渲染

**注意事项**：
- Windows 开发者模式必须开（否则 rcedit 解压 winCodeSign 崩溃）
- 如想先 dry-run 不上传服务器：`set SKIP_UPLOAD=1`
- 如想跳过人眼验收只跑自动段：`set COLLECT_ONLY=1`

**期望产出**（在 `dist-electron/` 下）：

| 文件 | 说明 |
|---|---|
| `KnowledgeWorld-1.0.0-setup.exe` | NSIS 安装包（~95MB） |
| `KnowledgeWorld-1.0.0-setup.exe.blockmap` | 增量更新 blockmap |
| `KnowledgeWorld-1.0.0-win.zip` | ZIP 便携版（~130MB） |
| `latest.yml` | 版本元数据 |

---

### Task 5：Mac 打包 + 发布前测试

**谁做**：旬飞（必须在 macOS 机器上操作）

**操作**：

```bash
# 全流程一键跑（全自动 + 半自动人眼验收）
node scripts/prerelease-test-mac.mjs dev v1.0.0 --test-upgrade off
```

这个脚本自动完成：
1. checkout tag `v1.0.0`
2. 校验 5 个 package.json 版本号一致
3. 后端 mock 测试
4. build + pack（`scripts/build_mac.sh universal`）
5. 产物校验（dmg / mac.zip / latest-mac.yml 存在且版本对）
6. DMG 挂载 + ditto 拷贝 .app 到 /Applications + 清隔离
7. 运行时校验（结构 / health / 静态服务 / autoUpdater / seed / 存活 / universal binary）
8. **Q1（人眼验收）**：Playwright 弹出真 .app 窗口，确认：
   - 界面无白屏
   - 窗口标题显示版本号 1.0.0
   - 地图节点正常渲染

**注意事项**：
- DMG 只能在 macOS 原生打，不能跨平台
- Mac 应用未签名，首次打开需右键 → Open 绕过 Gatekeeper
- 脚本会用 `xattr -cr` 自动清隔离 + `codesign --force --sign -` ad-hoc 签名

**期望产出**（在 `dist-electron/` 下）：

| 文件 | 说明 |
|---|---|
| `KnowledgeWorld-1.0.0-universal.dmg` | Universal DMG 安装镜像（~200MB） |
| `KnowledgeWorld-1.0.0-universal-mac.zip` | Universal 全量更新包（~195MB） |
| `KnowledgeWorld-1.0.0-universal-mac.zip.blockmap` | 块映射（可选） |
| `latest-mac.yml` | Mac 版本元数据 |

---

### Task 6：清理服务器旧产物

**谁做**：Claude

**操作**：

```bash
ssh root@180.76.60.240 "rm -f /var/www/kw-updates/windows/*"
ssh root@180.76.60.240 "rm -f /var/www/kw-updates/mac/*"
```

**验证**：

```bash
ssh root@180.76.60.240 "ls -la /var/www/kw-updates/windows/ /var/www/kw-updates/mac/"
# 应只有 . 和 .. 两个目录项
```

> 注意保留 `/var/www/kw-updates/test.txt`（测试用文件，不删）

---

### Task 7：上传 Windows 安装包到服务器

**谁做**：Claude（前提：Task 4 完成，`dist-electron/` 下有产物）

**操作**：

```bash
REMOTE="root@180.76.60.240"
WIN_DIR="/var/www/kw-updates/windows"

scp dist-electron/latest.yml "${REMOTE}:${WIN_DIR}/"
scp dist-electron/KnowledgeWorld-1.0.0-setup.exe "${REMOTE}:${WIN_DIR}/"
scp dist-electron/KnowledgeWorld-1.0.0-setup.exe.blockmap "${REMOTE}:${WIN_DIR}/"
scp dist-electron/KnowledgeWorld-1.0.0-win.zip "${REMOTE}:${WIN_DIR}/"
```

**验证**：

```bash
scripts/test-update.bat 1.0.0
# 全部 [PASS]，无 [FAIL]
```

或手动验证：

```bash
curl -sI https://aiguard.site/kw-updates/windows/latest.yml
# 应返回 HTTP 200

curl -sI https://aiguard.site/kw-updates/windows/KnowledgeWorld-1.0.0-setup.exe
# 应返回 HTTP 200

curl -sI https://aiguard.site/kw-updates/windows/KnowledgeWorld-1.0.0-setup.exe.blockmap
# 应返回 HTTP 200

curl -sI https://aiguard.site/kw-updates/windows/KnowledgeWorld-1.0.0-win.zip
# 应返回 HTTP 200
```

---

### Task 8：上传 Mac 安装包到服务器

**谁做**：Claude（前提：Task 5 完成，`dist-electron/` 下有产物）

**操作**：

```bash
REMOTE="root@180.76.60.240"
MAC_DIR="/var/www/kw-updates/mac"

scp dist-electron/latest-mac.yml "${REMOTE}:${MAC_DIR}/"
scp dist-electron/KnowledgeWorld-1.0.0-universal.dmg "${REMOTE}:${MAC_DIR}/"
scp dist-electron/KnowledgeWorld-1.0.0-universal-mac.zip "${REMOTE}:${MAC_DIR}/"
scp dist-electron/KnowledgeWorld-1.0.0-universal-mac.zip.blockmap "${REMOTE}:${MAC_DIR}/" 2>/dev/null || true
```

**验证**：

```bash
# latest-mac.yml 可达且版本正确
curl -s https://aiguard.site/kw-updates/mac/latest-mac.yml | head -3
# 预期：version: 1.0.0

# zip 可达（electron-updater 下载目标）
curl -sI https://aiguard.site/kw-updates/mac/KnowledgeWorld-1.0.0-universal-mac.zip
# 应返回 HTTP 200

# dmg 可达（手动下载安装镜像）
curl -sI https://aiguard.site/kw-updates/mac/KnowledgeWorld-1.0.0-universal.dmg
# 应返回 HTTP 200
```

> ⚠️ Mac 更新依赖三个文件同时存在：`latest-mac.yml` + `.dmg` + `-mac.zip`，缺任何一个都会导致更新失败（原始 404 bug）。

---

### Task 9：创建 releases.json 并上传

**谁做**：Claude

**操作**：

1. 计算各文件 SHA512（base64 格式，与 latest.yml 一致）：

```bash
# Windows NSIS installer
powershell -NoProfile -Command "[Convert]::ToBase64String([System.Security.Cryptography.SHA512]::Create().ComputeHash([IO.File]::ReadAllBytes('dist-electron\KnowledgeWorld-1.0.0-setup.exe')))"

# Windows blockmap
powershell -NoProfile -Command "[Convert]::ToBase64String([System.Security.Cryptography.SHA512]::Create().ComputeHash([IO.File]::ReadAllBytes('dist-electron\KnowledgeWorld-1.0.0-setup.exe.blockmap')))"

# Windows ZIP
powershell -NoProfile -Command "[Convert]::ToBase64String([System.Security.Cryptography.SHA512]::Create().ComputeHash([IO.File]::ReadAllBytes('dist-electron\KnowledgeWorld-1.0.0-win.zip')))"
```

> 提示：latest.yml 里已有 setup.exe 和 blockmap 的 sha512（base64），可直接读取，不用重新算。ZIP 的 sha512 需单独算。

2. 创建 `releases.json`：

```json
{
  "formatVersion": 1,
  "versions": [
    {
      "version": "1.0.0",
      "releaseDate": "2026-07-04",
      "files": {
        "nsis": {
          "url": "KnowledgeWorld-1.0.0-setup.exe",
          "size": 97893556,
          "sha512": "<from latest.yml>"
        },
        "blockmap": {
          "url": "KnowledgeWorld-1.0.0-setup.exe.blockmap",
          "size": 103398,
          "sha512": "<from latest.yml>"
        },
        "zip": {
          "url": "KnowledgeWorld-1.0.0-win.zip",
          "size": 130070708,
          "sha512": "<computed>"
        }
      },
      "releaseNotes": "Initial release"
    }
  ]
}
```

3. 上传：

```bash
scp releases.json root@180.76.60.240:/var/www/kw-updates/windows/
```

4. 验证：

```bash
curl -s https://aiguard.site/kw-updates/windows/releases.json | python3 -m json.tool
# 应返回有效 JSON
```

---

### Task 10：差分更新验证（Windows）

**谁做**：Claude

**操作**：

> 首发无旧版本，此 Task 在 v1.0.0 → v1.0.1 时才有意义。首发跳过，标记 N/A。

**后续版本发布时**：

```cmd
scripts\verify-differential-update.bat 1.0.0 1.0.1
```

---

### Task 11：浏览器端到端验证

**谁做**：旬飞

**操作**：

1. 浏览器打开 https://aiguard.site/kw-updates/windows/ — 确认能看到 4 个文件（latest.yml + setup.exe + blockmap + zip）
2. 浏览器打开 https://aiguard.site/kw-updates/mac/ — 确认能看到 4 个文件（latest-mac.yml + dmg + mac.zip + blockmap）
3. 下载 Windows setup.exe 到本地，双击安装，确认能正常启动
4. 下载 Mac dmg（如 Mac 机器在），拖入 Applications，确认能正常启动

---

### Task 12：Git commit + tag + push

**谁做**：Claude

**操作**：

```bash
git add -A
git commit -m "release: v1.0.0 [smoke:passed]"
git tag -a v1.0.0 -m "Release 1.0.0"
git push origin dev --tags
```

> ⚠️ commit 前必须跑 smoke 测试。commit message 末尾标注测试状态。

---

## 执行时间线

```
Task 1-3  ：Claude 完成（代码准备）
    ↓
Task 4    ：旬飞在 Windows 机器操作（打包 + 人眼验收）  ← 阻塞项
    ↓
Task 5    ：旬飞在 Mac 机器操作（打包 + 人眼验收）     ← 阻塞项
    ↓
Task 6-9  ：Claude 完成（上传 + 验证 + releases.json）
    ↓
Task 10   ：N/A（首发无旧版本）
    ↓
Task 11   ：旬飞浏览器验证
    ↓
Task 12   ：Claude Git 收尾
```

---

## 文件清单汇总

发布完成后，服务器上应有：

### Windows (`/var/www/kw-updates/windows/`)

| 文件 | 大小（约） | 用途 |
|---|---|---|
| `latest.yml` | ~350B | electron-updater 版本元数据 |
| `KnowledgeWorld-1.0.0-setup.exe` | ~95MB | NSIS 安装包 |
| `KnowledgeWorld-1.0.0-setup.exe.blockmap` | ~100KB | 增量更新 blockmap |
| `KnowledgeWorld-1.0.0-win.zip` | ~125MB | ZIP 便携版 |
| `releases.json` | ~500B | 版本审计注册表 |

### Mac (`/var/www/kw-updates/mac/`)

| 文件 | 大小（约） | 用途 |
|---|---|---|
| `latest-mac.yml` | ~500B | electron-updater Mac 版本元数据 |
| `KnowledgeWorld-1.0.0-universal.dmg` | ~195MB | Universal DMG 安装镜像 |
| `KnowledgeWorld-1.0.0-universal-mac.zip` | ~190MB | Universal 全量更新包 |
| `KnowledgeWorld-1.0.0-universal-mac.zip.blockmap` | ~200KB | 块映射（可选） |

---

## 紧急回滚

如果发布后发现严重问题：

```bash
# 1. SSH 到服务器，删除新版本文件
ssh root@180.76.60.240 "rm /var/www/kw-updates/windows/KnowledgeWorld-1.0.0*"
ssh root@180.76.60.240 "rm /var/www/kw-updates/mac/KnowledgeWorld-1.0.0*"

# 2. 删除 git tag
git tag -d v1.0.0
git push origin :refs/tags/v1.0.0
```

> 回滚只影响尚未更新的用户。已安装 1.0.0 的用户需手动卸载。
> 优先发布修复版本 v1.0.1 而非回滚。

---

## 参考文档

- [docs/跨平台设计/发布流程.md](../docs/跨平台设计/发布流程.md) — 版本号规范、Checklist
- [docs/发布前测试/Windows发布前测试指南.md](../docs/发布前测试/Windows发布前测试指南.md)
- [docs/发布前测试/macOS发布前测试指南.md](../docs/发布前测试/macOS发布前测试指南.md)
- [docs/发布前测试/macOS发布前测试实施指南.md](../docs/发布前测试/macOS发布前测试实施指南.md) — Windows 踩坑记录 + Mac 对照
- [docs/跨平台设计/更新服务器运维手册.md](../docs/跨平台设计/更新服务器运维手册.md) — 服务器信息、Nginx 配置
