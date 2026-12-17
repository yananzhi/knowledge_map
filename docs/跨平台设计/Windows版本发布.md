# Windows 版本发布

> Windows NSIS 安装包 + ZIP 便携版的发布操作手册。
> 从代码 commit 到用户收到更新，照着做即可，不需要每次重新探测工程。
> 最后更新：2026-07-05

---

## 1. 发布目标

每次发布要达成以下结果：

| # | 目标 | 说明 |
|---|---|---|
| 1 | **tag 对应产物** | git tag `v{ver}` 指向一个代码 commit，该 commit 打包出来的二进制就是发布给用户的产物 |
| 2 | **服务器产物完整** | `/var/www/kw-updates/windows/` 下有 4 个文件：`latest.yml` + `setup.exe` + `setup.exe.blockmap` + `win.zip` |
| 3 | **产物指纹可审计** | `releases.json` 记录每个版本的 sha512/size，用于验证产物未被篡改 |
| 4 | **用户能收到更新** | electron-updater 读 `latest.yml` 发现新版本，下载安装 |
| 5 | **人眼验收通过** | 安装版启动无白屏、窗口标题显示版本号、地图节点正常渲染 |

### 核心概念：tag == 产物，不是 commit == 产物

```
代码 commit (868d025) ─── tag v1.0.0 ─── 打包 ─── 服务器产物
                                          │
                                          └── releases.json 记录指纹（审计用）
```

- **代码来源**：由 tag 指向的 commit 决定
- **产物指纹**：由 `releases.json` 记录（sha512/size），用于验证产物没被篡改
- `releases.json` 是版本审计日志（定位类似 CHANGELOG），留在 git，不追求它所在的 commit 对应某个产物

### releases.json 是什么

- **代码里没有任何地方读它**（electron-updater 走 `latest.yml`，不读 releases.json）
- 它是**自跟踪用的版本审计日志**，没有运行时实际用途
- 真实用途只有两个：
  1. `verify-differential-update.bat` 验证脚本用它检查旧版文件是否还在服务器
  2. 人类可读的版本审计日志，记录每个版本的 sha512/size/releaseDate
- 所以它留在 git，作为运维元数据，不需要追求 commit==产物

---

## 2. 前置条件

| # | 条件 | 验证方式 |
|---|---|---|
| 1 | 在 `pre_release1.0.0`（或对应发布分支），代码已提交 | `git status --short` 无输出 |
| 2 | 5 个 package.json 的 `version` 一致且 == 要发的版本号 | `grep '"version"' package.json packages/*/package.json` |
| 3 | SSH key 已配置（免密登录服务器） | `ssh root@180.76.60.240 "echo ok"` |
| 4 | Node.js v20.19.1（与 Electron 内置 Node 一致） | `node --version` 必须是 v20.19.1 |
| 5 | Windows 开发者模式已开启 | 设置 → 隐私和安全 → 开发者选项（rcedit 解压 winCodeSign 必需，不开会崩在打包 signApp 阶段） |
| 6 | 端口 3001 空闲 | 打包态 backend 监听此端口 |
| 7 | 目标 tag 已 push 到 origin | `git ls-remote --tags origin v{ver}` |
| 8 | 工程内浏览器运行时已 provision | `npm run browser:check` 通过；`vendor/ms-playwright/browser-runtime.json` 的 revision = 1223 |

> **环境版本红线**：开发环境 Node 必须是 v20.19.1，与 Electron 34.5.8 内置 Node 一致。
> 用 v22/v24 开发会导致 API 差异，测试通过不代表打包后能跑。详见 [环境版本说明.md](环境版本说明.md)。
>
> **浏览器运行时**：安装包会带 `resources/ms-playwright`（Chromium headless shell，解压约 270MB）
> 和 `resources/node_modules/playwright*`。实测 `setup.exe` 从 ~94MB 增至 **~174MB**（+80MB），
> ZIP 约 234MB。`build_exe.bat` 会在打包前自动 provision；不要依赖构建机的 `%LOCALAPPDATA%\ms-playwright`。

---

## 3. 发布步骤

### 场景 A：首发 / 同版本号重打（覆盖）

> 适用：版本号不变，重新打包覆盖服务器旧产物（如修了 bug 后重发）。
> 这是 v1.0.0 重发用的场景。

#### Step 1：确认代码基线

```bash
# 确认当前 HEAD == tag 指向的 commit
git rev-parse HEAD
git rev-list -n 1 v{ver}
# 两者必须一致

# 确认 tag 上 5 个 package.json 版本号正确
for f in package.json packages/shared/package.json packages/backend/package.json packages/frontend/package.json packages/electron/package.json; do
  echo -n "$f: "; git show v{ver}:$f | grep '"version"'
done
```

#### Step 2：清理服务器旧产物

```bash
ssh root@180.76.60.240 "cd /var/www/kw-updates/windows && ls -A | grep -v '^test.txt$' | xargs -r rm -f"
```

> 给重打腾出干净环境。`test.txt` 是测试文件，保留。

#### Step 3：跑发布前测试脚本（打包 + 上传 + 验证）

```bash
node scripts/prerelease-test-win.mjs pre_release1.0.0 v{ver} --test-upgrade off
```

这个脚本自动完成：
1. checkout tag `v{ver}`（detached HEAD）
2. 校验 5 个 package.json 版本号一致
3. 后端 mock 测试
4. build + pack（NSIS + ZIP）
5. 产物校验（setup.exe / blockmap / zip / latest.yml 存在且版本对）
6. portable 运行时校验（结构 / health / 静态服务 / autoUpdater / seed / 存活）
7. NSIS 静默安装 + 快捷方式校验
8. **Q1 人眼验收**：Playwright 弹出真 Electron 窗口，确认无白屏 / 标题显示版本号 / 地图渲染
9. 上传 4 个文件到服务器
10. 跑 `test-update.bat` 验证服务端

#### Step 4：手动补传大文件（如果脚本 scp 断线）

> ⚠️ **已知坑**：脚本默认用 scp 上传，大文件（setup.exe ~100MB / zip ~130MB）经常 `lost connection` 断线。
> 脚本里 test-update 只看 HTTP 200 + 文件大小，不校验内容，会"假绿"。
> 脚本跑完**必须**手动校验服务器文件大小和 sha512（见 Step 5）。

如果发现服务器文件大小和本地不一致（断线残缺），手动重传：

```bash
cd dist-electron

# 带压缩 + keepalive，一个一个传（不要并发，降低单次时长）
scp -C -o ServerAliveInterval=15 -o ServerAliveCountMax=6 KnowledgeWorld-1.0.0-setup.exe root@180.76.60.240:/var/www/kw-updates/windows/
scp -C -o ServerAliveInterval=15 -o ServerAliveCountMax=6 KnowledgeWorld-1.0.0-setup.exe.blockmap root@180.76.60.240:/var/www/kw-updates/windows/
scp -C -o ServerAliveInterval=15 -o ServerAliveCountMax=6 KnowledgeWorld-1.0.0-win.zip root@180.76.60.240:/var/www/kw-updates/windows/
```

#### Step 5：更新 releases.json（审计日志）

> ⚠️ 脚本不管 releases.json，必须手动维护。

`releases.json` 在仓库根目录，记录每个版本的 sha512/size。重打后 sha512 变了，要更新。

**5.1 算三个文件的 sha512（base64 格式，与 latest.yml 一致）**：

```bash
cd dist-electron

# nsis 和 blockmap 的 sha512 直接从 latest.yml 读（脚本已生成）
grep sha512 latest.yml
# 第一行是 files[].sha512 (setup.exe)，第二行是顶层 sha512 (setup.exe，同值)

# blockmap 的 sha512 需单独算（latest.yml 里没有）
sha512sum KnowledgeWorld-1.0.0-setup.exe.blockmap | cut -d' ' -f1 | xxd -r -p | base64 -w0

# zip 的 sha512 需单独算
sha512sum KnowledgeWorld-1.0.0-win.zip | cut -d' ' -f1 | xxd -r -p | base64 -w0
```

**5.2 编辑根目录 `releases.json`**，更新对应版本条目的 `size` / `sha512` / `releaseDate`。

格式：

```json
{
  "formatVersion": 1,
  "versions": [
    {
      "version": "1.0.0",
      "releaseDate": "2026-07-05",
      "files": {
        "nsis": {
          "url": "KnowledgeWorld-1.0.0-setup.exe",
          "size": 100675836,
          "sha512": "<base64-sha512-of-setup.exe>"
        },
        "blockmap": {
          "url": "KnowledgeWorld-1.0.0-setup.exe.blockmap",
          "size": 105804,
          "sha512": "<base64-sha512-of-blockmap>"
        },
        "zip": {
          "url": "KnowledgeWorld-1.0.0-win.zip",
          "size": 132903789,
          "sha512": "<base64-sha512-of-zip>"
        }
      },
      "releaseNotes": "Initial release"
    }
  ]
}
```

**5.3 上传到服务器**：

```bash
cd /d/work_dir/knowledge_map
scp -C -o ServerAliveInterval=15 releases.json root@180.76.60.240:/var/www/kw-updates/windows/
```

#### Step 6：git commit + push（releases.json 审计记录）

```bash
git add releases.json
git commit -m "release: v{ver} ... [测试:smoke:passed]"
git push origin pre_release1.0.0
```

> tag 不动（场景 A 是同版本号重打，tag 已存在）。releases.json 的更新进 git，作为审计记录。
> commit message 末尾按规范标注测试状态，格式见 [CLAUDE.md 编译与提交规范](../../CLAUDE.md)。

#### Step 7：手动上传发布包到 GitHub Release

> 主仓库 `yananzhi/knowledge_map` 是闭源的，发布包不能传到它的 Release。
> 用户下载入口在公开仓库 **`yananzhi/knowledge_world_release`**（https://github.com/yananzhi/knowledge_world_release）。

**谁做**：旬飞手动操作（GitHub 网页上传，不进任何自动化脚本）。

**操作**：

1. 打开 https://github.com/yananzhi/knowledge_world_release/releases/new
2. 选 tag `v{ver}`（如该公开仓库没有这个 tag，先在网页上创建，或用 `git push` 推一个空 tag 过去）
3. Release 标题：`v{ver}`（如 `v1.0.0`）
4. 上传附件：`dist-electron/` 下的发布产物
   - `KnowledgeWorld-{ver}-setup.exe`（NSIS 安装包）
   - `KnowledgeWorld-{ver}-win.zip`（ZIP 便携版）
   - 可选：`KnowledgeWorld-{ver}-setup.exe.blockmap`（增量更新用，用户从应用内更新走服务器，不一定要放 GitHub）
5. 填写 Release notes（简短说明本次发布/修复内容）
6. 发布

> 这一步是**用户公开下载的入口**，服务器 `/var/www/kw-updates/windows/` 是应用内 autoUpdater 的入口，两者并行。

---

### 场景 B：发新版本（bump 版本号）

> 适用：1.0.0 → 1.0.1 这种 patch/minor 升级。
> **不要用 `release-update.bat`**——它要求 current≠target 且会自动 bump 版本号，与已打 tag 冲突。统一用 `prerelease-test-win.mjs`。

#### Step 1：bump 版本号

5 个 package.json 的 `version` 从 `{OLD}` 改为 `{NEW}`：

```bash
node -e "
const fs = require('fs');
const files = ['package.json','packages/shared/package.json','packages/backend/package.json','packages/frontend/package.json','packages/electron/package.json'];
for (const f of files) {
  const s = fs.readFileSync(f, 'utf8');
  fs.writeFileSync(f, s.replace(/\"version\":\s*\"1\.0\.0\"/, '\"version\": \"1.0.1\"'));
}
"
```

> 用 node 替换避免 PowerShell 行尾符陷阱（会把 LF 翻成 CRLF，污染 diff）。

#### Step 2：commit + tag

```bash
git add -A
git commit -m "release: v{NEW} [测试:smoke:passed]"
git tag -a v{NEW} -m "Release {NEW}"
git push origin pre_release1.0.0 --tags
```

#### Step 3：跑发布前测试（含升级测试）

```bash
node scripts/prerelease-test-win.mjs pre_release1.0.0 v{NEW} --test-upgrade on
```

`--test-upgrade on` 会额外跑旧版→新版的增量更新链路验证（Q2-Q4）。

#### Step 4~7：同场景 A 的 Step 4~7

- 手动补传大文件（如 scp 断线）
- 更新 releases.json（追加新版本条目）
- git commit releases.json + push
- 手动上传发布包到 GitHub Release（公开仓库 `knowledge_world_release`）

---

## 4. 验证方法

### 4.1 服务器端验证（curl + sha512sum，权威）

> ⚠️ **不要依赖 `test-update.sh` 在 MINGW64 下做最终判断**——它有 bug（见踩坑记录 5.2）。
> 用下面的 curl + sha512sum 手动验证，这是最权威的。

```bash
BASE="https://aiguard.site/kw-updates/windows"

# 1. HTTP 状态码：4 个文件 + releases.json 都应 200
for f in latest.yml KnowledgeWorld-1.0.0-setup.exe KnowledgeWorld-1.0.0-setup.exe.blockmap KnowledgeWorld-1.0.0-win.zip releases.json; do
  echo -n "$f: "; curl -s -o /dev/null -w '%{http_code}\n' --max-time 15 "$BASE/$f"
done

# 2. latest.yml 内容：version 正确，sha512 与实际 setup.exe 一致
curl -s --max-time 15 "$BASE/latest.yml"

# 3. 服务器文件 sha512 == 本地文件 sha512（内容完整性）
ssh root@180.76.60.240 "cd /var/www/kw-updates/windows && sha512sum KnowledgeWorld-1.0.0-setup.exe KnowledgeWorld-1.0.0-setup.exe.blockmap KnowledgeWorld-1.0.0-win.zip"
sha512sum dist-electron/KnowledgeWorld-1.0.0-setup.exe dist-electron/KnowledgeWorld-1.0.0-setup.exe.blockmap dist-electron/KnowledgeWorld-1.0.0-win.zip
# 两边三个 hash 必须完全一致
```

### 4.2 latest.yml 与 setup.exe 的一致性

`latest.yml` 里的 `sha512`（base64）必须等于实际 `setup.exe` 的 sha512。转成 hex 对比：

```bash
# latest.yml 里的 base64 sha512 → hex
echo "<base64-from-latest.yml>" | base64 -d | xxd -p -c 128
# 实际 setup.exe 的 hex sha512
sha512sum dist-electron/KnowledgeWorld-1.0.0-setup.exe | cut -d' ' -f1
# 两者必须一致
```

### 4.3 人眼验收（Q1）

启动安装版（`%LOCALAPPDATA%\Programs\KnowledgeWorld\KnowledgeWorld.exe`），确认：

- [ ] 界面无白屏
- [ ] 窗口标题显示版本号 `1.0.0`
- [ ] 地图节点正常渲染

> 这步在 `prerelease-test-win.mjs` 里由 Playwright `_electron.launch()` 驱动真窗口完成。
> 如果脚本在 Q1 前的步骤 FAIL 了没跑到 Q1，需手动启动安装版验收。

### 4.4 端到端更新验证（可选，发新版本时）

按 `test-update.sh` Phase 3 打印的清单手动走：

1. 启动旧版 → 等 30s autoUpdater 检查 → UpdateDialog 弹出
2. 点 [Update Now] → 进度条 → [Install and Restart]
3. 重启后版本号 == 新版本

---

## 5. 踩坑记录

### 5.1 scp 大文件断线

**现象**：scp 上传 setup.exe（~100MB）/ win.zip（~130MB）时 `lost connection`，传到一半断开。速度只有 ~800KB/s，传 100MB 要 2 分钟，连接被中途掐断。

**原因**：scp 单连接跑长流量，网络抖动或中间设备超时掐连接。服务器 sshd `ClientAliveInterval 30` 已开，不是服务端配置问题。

**解决**：

- 加压缩 + keepalive：`scp -C -o ServerAliveInterval=15 -o ServerAliveCountMax=6`
- 一个一个传，不要并发（降低单次时长）
- 传完**必须**校验服务器文件大小和 sha512，不能只看 scp 退出码

**注意**：本地 MINGW64 没有 rsync，无法用 rsync 断点续传。如果 scp 反复断，考虑在服务器端用 `curl` 从本地起的 HTTP 服务拉，或装 MSYS2 rsync。

### 5.2 test-update.sh 在 MINGW64 下不可靠

**现象**：`bash scripts/test-update.sh 1.0.0 --server-only` 报 `HTTP 200000`，setup.exe / zip 显示 NOT accessible，但实际 curl 直接测是 200。

**原因**：

1. `http_status` 函数 `curl ... || echo "000"` 在 MINGW64 下输出拼接，状态码 `200` 和 fallback `000` 粘成 `200000`
2. `bc: command not found`——MINGW64 没装 bc，`format_bytes` 函数崩

**解决**：`test-update.sh` **不适用 MINGW64 / Git Bash**——它只适合 Linux/macOS。Windows 下用 `test-update.bat`（cmd 下正常），或直接用 4.1 的 `curl -s -o /dev/null -w '%{http_code}'` + `sha512sum` 手动验证（最权威）。

### 5.3 release-update.bat 不能用于首发 / 同版本重打

**现象**：`release-update.bat 1.0.0` 报 `Current version already is 1.0.0. Bump version first.` 退出。

**原因**：[release-update.bat](../../scripts/release-update.bat) 第 90-93 行硬性要求 `current != target`，且会自动 bump 版本号。它是给 1.0.0 → 1.0.1 这种后续发版用的。

**解决**：首发 / 同版本重打统一用 `prerelease-test-win.mjs`，不用 `release-update.bat`。

### 5.4 releases.json 脚本不自动生成

**现象**：`prerelease-test-win.mjs` 只生成并上传 `latest.yml`，不管 `releases.json`。清理服务器后 releases.json 没了，要手动重建。

**解决**：手动算 sha512 + 编辑 `releases.json` + scp 上传（见 Step 5）。nsis/blockmap 的 sha512 可从 latest.yml 直接读，zip 的需单独算。

### 5.5 PowerShell 改 package.json 的行尾符陷阱

**现象**：用 `powershell -Command "(Get-Content) ... | Set-Content"` 改 package.json，git diff 显示全文件重写。

**原因**：PowerShell 文本模式把 LF 翻成 CRLF。

**解决**：用 `node -e` 替换（见场景 B Step 1），或显式锁换行。

---

## 6. 发布 Checklist

发布新版本前，逐项确认：

| # | 检查项 | ✅ |
|---|---|---|
| 1 | 5 个 package.json 版本号一致且 == 目标版本 | |
| 2 | tag `v{ver}` 已 push 到 origin，指向正确 commit | |
| 3 | `prerelease-test-win.mjs` 全绿（含 Q1 人眼验收） | |
| 4 | 服务器 4 个文件 + releases.json HTTP 全 200 | |
| 5 | 服务器文件 sha512 == 本地文件 sha512（内容完整） | |
| 6 | latest.yml 里 sha512 == 实际 setup.exe 的 sha512 | |
| 7 | releases.json 已更新并上传（sha512/size/releaseDate） | |
| 8 | releases.json 改动已 commit + push | |
| 9 | 人眼验收：安装版无白屏 / 标题版本号 / 地图渲染 | |
| 10 | 发布包已手动上传到 GitHub Release（公开仓库 `knowledge_world_release`） | |

---

## 7. 服务器文件保留规则

| 文件类型 | 保留策略 | 原因 |
|---|---|---|
| 最新版本 EXE | **必须保留** | 当前用户下载安装 |
| 最新版本 blockmap | **必须保留** | 当前用户增量更新 |
| 最新版本 ZIP | **必须保留** | 便携版下载 |
| `latest.yml` | **必须保留**（只有一个） | 版本元数据 |
| **上一版本** blockmap | **必须保留** | 旧版用户增量更新必需 |
| `releases.json` | **必须保留** | 版本审计日志 |
| 更早版本 EXE | 可以删除 | 节省空间（旧版用户改全量更新） |

---

## 8. 紧急回滚

如果发布后发现严重问题：

```bash
# 1. 删除服务器上新版本文件
ssh root@180.76.60.240 "rm /var/www/kw-updates/windows/KnowledgeWorld-{ver}*"

# 2. 恢复旧版 latest.yml 和 releases.json（从 git 历史或备份）
ssh root@180.76.60.240 "vim /var/www/kw-updates/windows/latest.yml"
# 改回旧版本号

# 3. 确认旧版 EXE 和 blockmap 仍在服务器
ssh root@180.76.60.240 "ls /var/www/kw-updates/windows/"
```

> 回滚只影响尚未更新的用户。已更新到新版本的用户需手动卸载重装旧版。
> 优先发布修复版本而非回滚。

---

## 9. 相关文档

- [发布流程.md](发布流程.md) — 版本号规范、Checklist（本文档是其超集，以本文档为准）
- [发布Release1.0.0.md](发布Release1.0.0.md) — v1.0.0 首发操作记录
- [Windows发布前测试指南.md](../发布前测试/Windows发布前测试指南.md) — `prerelease-test-win.mjs` 详细说明
- [更新服务器运维手册.md](更新服务器运维手册.md) — 服务器信息、Nginx 配置、文件保留规则
- [环境版本说明.md](环境版本说明.md) — Node v20.19.1 红线
- [CLAUDE.md](../../CLAUDE.md) — 编译与提交规范、测试命令
