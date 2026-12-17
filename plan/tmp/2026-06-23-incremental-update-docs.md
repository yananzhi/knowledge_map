# 增量更新正式文档 + 发布规范 + 自动化验证

## Context

NSIS 增量更新功能已实现并验证通过，但缺少以下内容：
1. 正式的发布文档（含每一步详细命令，参数化版本号）
2. 发布版本哈希注册表规范（维护所有已发布版本的校验信息）
3. 不依赖安装版的自动化增量更新验证方案
4. 增量更新原理的详细技术文档

当前痛点：
- 手动测试容易出错（blockmap 不匹配导致全量下载）
- 发版流程分散在多个文档中，没有统一入口
- 没有版本注册表，无法回溯验证历史版本的完整性
- 每次测试都要安装/卸载 NSIS，效率低

## 改动清单

### 1. `docs/跨平台设计/桌面端自动更新设计.md` — 补充增量更新原理章节

在现有文档的第 6 章"增量更新设计"中，大幅扩展为详细的技术原理说明：

**6.1 Blockmap 是什么**
- blockmap 是 electron-builder 在打包 NSIS 安装包时自动生成的 gzip 压缩 JSON 文件
- 文件名：`{artifactName}.blockmap`，如 `KnowledgeWorld-1.0.1-setup.exe.blockmap`
- 生成时机：`NsisTarget.build()` 中调用 `createBlockmap()` → 执行 `app-builder blockmap --input {exe} --output {blockmap}`
- 内部格式：`{ version: "2", files: [{ name: "file", offset: 0, checksums: ["base64...", ...] }] }`
- 每个 checksum 是 64KB block 的 SHA512 哈希（base64 编码）
- 一个 ~98MB 的 EXE 约 1500 个 block，blockmap 约 100KB

**6.2 Blockmap 如何生成（打包时的流程）**
1. electron-builder 调用 NSIS 编译器生成安装包 EXE
2. 调用 `app-builder blockmap` 工具读取 EXE 文件
3. 将 EXE 按 64KB 分块，计算每块的 SHA512 哈希
4. 哈希列表序列化为 JSON → gzip 压缩 → 写入 `.blockmap` 文件
5. blockmap 的 SHA512 和大小写入 `latest.yml` 的 `sha512`/`blockMapSize` 字段

**6.3 增量下载如何工作（运行时的流程）**
完整流程图 + 每一步详细说明：
1. `checkForUpdates()` → 从服务器下载 `latest.yml`
2. `NsisUpdater.doDownloadUpdate()` → `findFile(files, "exe")` 选择 NSIS EXE
3. 尝试 `differentialDownloadInstaller()`：
   a. `provider.getBlockMapFiles(exeUrl, oldVersion, newVersion)` 构造新旧 blockmap URL
   b. 下载新版 blockmap → `curl {exeUrl}.blockmap`
   c. 查找旧版 blockmap：先查本地缓存 `{cacheDir}/current.blockmap`，若不存在则下载 `{exeUrl.replace(newVer, oldVer)}.blockmap`
   d. 对比新旧 blockmap 的 checksums，计算 COPY（相同块）和 DOWNLOAD（不同块）操作
   e. 读取本地缓存的旧版 `installer.exe`，COPY 相同块
   f. 通过 HTTP Range 请求下载不同块，写入新文件
   g. 校验新文件 SHA512 与 latest.yml 一致
4. 增量下载失败 → catch → `this.httpExecutor.download(exeUrl)` 全量下载
5. 下载成功后保存 `current.blockmap` 到缓存，供下次增量使用

**6.4 关键约束和常见陷阱**
- 旧版 blockmap 必须保留在服务器上，否则增量更新 fallback 到全量下载
- 本地缓存的 `installer.exe` 必须与服务器上的旧版 blockmap 匹配（同一份代码打包）
- 服务器必须支持 HTTP Range 请求（Nginx 默认支持）
- 多 Range 请求需要服务器支持 `multipart/byteranges`（Nginx 默认支持）
- 便携版（ZIP）用户首次更新走全量（没有旧版 NSIS blockmap 缓存）
- `configureDifferentialAwareArchiveOptions()` 设置 NSIS 压缩为 dictSize=1MB + 非固体压缩，以优化增量效果

**6.5 增量下载的缓存目录结构**
```
%LOCALAPPDATA%/knowledge-world-updater/
├── installer.exe              ← 缓存的当前版本 NSIS 安装包
├── current.blockmap           ← 缓存的当前版本 blockmap（增量下载成功后保存）
├── .updaterId                 ← 更新器 ID
└── pending/
    └── temp-{filename}.exe    ← 正在下载的新版本临时文件
```

### 2. `docs/跨平台设计/发布流程.md` — 新建正式发布文档

完整的、参数化的发布流程文档，包含：

**2.1 发布前置检查**
- 版本号规范（semver：patch/minor/major）
- 所有 5 个 package.json 版本号一致性
- 测试通过

**2.2 发布命令（逐步）**
每一步带完整命令，参数用 `{NEW_VER}` 和 `{OLD_VER}` 占位：
```bash
# 1. 更新版本号（5 个 package.json）
# 2. 全量测试
# 3. 全量编译
# 4. 打包 NSIS + ZIP
# 5. 验证打包产物
# 6. 上传到服务器（EXE + blockmap + ZIP + latest.yml）
# 7. 运行 test-update.bat 验证服务器文件
# 8. 旧版 blockmap 保留检查
# 9. 更新 releases.json 版本注册表
# 10. Git tag + commit + push
```

**2.3 旧版本文件保留规则**
- 必须保留：最新版本 + 上一个版本的 EXE 和 blockmap
- 可以删除：更早版本的 EXE（blockmap 建议保留，删除后用户无法增量更新）
- `latest.yml` 只指向最新版本

**2.4 版本注册表 `releases.json`**
设计一个 JSON 文件，记录每个已发布版本的校验信息，存放在服务器上。

### 3. `scripts/verify-differential-update.bat` — 新建自动化增量更新验证脚本

**核心思路**：不需要安装 NSIS，直接用 blockmap 对比来验证增量更新是否可行。

脚本逻辑：
```cmd
REM verify-differential-update.bat <old_version> <new_version>
REM 例：scripts\verify-differential-update.bat 1.0.0 1.0.1

# Phase 1: 服务器文件可达性检查
#   - latest.yml 存在且版本正确
#   - 新版 EXE + blockmap + ZIP 可达
#   - 旧版 blockmap 可达（增量更新必需）

# Phase 2: 本地产物完整性检查
#   - dist-electron/ 下所有文件存在
#   - SHA512 校验通过
#   - latest.yml 版本号一致

# Phase 3: Blockmap 增量可行性分析（核心新增）
#   - 下载新旧 blockmap
#   - 解压并解析 JSON
#   - 对比 checksums，统计：
#     - 相同块数 / 总块数
#     - 不同块数 / 总块数
#     - 预计增量下载量 vs 全量下载量
#     - 增量节省百分比
#   - 验证 blockmap 的 version 字段一致（都为 "2"）
#   - 如果相同块为 0 或增量节省 < 5%，发出警告

# Phase 4: SHA512 完整性交叉验证
#   - 本地 EXE 的 SHA512 与 latest.yml 中 sha512 字段一致
#   - 服务器 EXE 的 Content-Length 与 latest.yml 中 size 字段一致
#   - 本地 blockmap 的 SHA512 与 latest.yml 中 blockMapSize 可比对

# Phase 5: HTTP Range 请求测试
#   - 单 Range: curl -H "Range: bytes=0-99" → 206
#   - 多 Range: curl -H "Range: bytes=0-99,200-299" → 206 + multipart
#   - 如果不支持多 Range，增量更新仍可用（fallback 到单 Range 模式）

# Phase 6: 旧版 blockmap 匹配性检查
#   - 验证服务器上的旧版 blockmap 对应的 EXE 是否也存在于服务器
#   - 如果旧版 EXE 不在服务器上，发出警告（首次安装的用户仍可全量更新）
```

这个脚本的优点：
- **不需要安装 NSIS**，纯文件和网络操作
- **不需要运行 Electron 应用**，bash/curl 即可
- 可以在 CI/CD 中自动运行
- 能提前发现 blockmap 不匹配、Range 请求不支持等问题

### 4. ~~`scripts/verify-differential-update.bat` — Windows 版本的验证脚本~~

不需要，只做 `.bat` 版本，上面那个就是。

### 5. `scripts/release-update.bat` — 新建发布脚本

自动化的发布脚本，整合了版本号更新、构建、打包、上传、验证的完整流程：
```cmd
REM release-update.bat <new_version>
REM 例：scripts\release-update.bat 1.0.1

# 1. 验证版本号格式
# 2. 确认当前版本（从 package.json 读取）
# 3. 全量测试
# 4. 更新所有 package.json 版本号
# 5. 全量编译
# 6. 打包 NSIS + ZIP
# 7. 上传到服务器
# 8. 运行 verify-differential-update.sh 验证
# 9. 更新 releases.json
# 10. Git tag + commit
```

### 6. 服务器端 `releases.json` — 版本注册表

上传到服务器的 JSON 文件，记录每个已发布版本的校验信息：

```json
{
  "versions": [
    {
      "version": "1.0.0",
      "releaseDate": "2026-06-23",
      "files": {
        "nsis": {
          "url": "KnowledgeWorld-1.0.0-setup.exe",
          "size": 97893591,
          "sha512": "LFEC5JzlE/RjAoBsJU3o052vDupi7UGQZ58eyoG+UonBm0zWbem4hAGCsnTQ5bwoEOi8FI0mNjydYdVK2Z+bog=="
        },
        "blockmap": {
          "url": "KnowledgeWorld-1.0.0-setup.exe.blockmap",
          "size": 103398,
          "sha512": "..."
        },
        "zip": {
          "url": "KnowledgeWorld-1.0.0-win.zip",
          "size": 130070708,
          "sha512": "..."
        }
      },
      "releaseNotes": "Initial release"
    },
    {
      "version": "1.0.1",
      "releaseDate": "2026-06-24",
      "files": { ... },
      "releaseNotes": "Bug fixes and improvements"
    }
  ]
}
```

这个文件上传到 `https://aiguard.site/kw-updates/windows/releases.json`，用途：
- 发布脚本自动更新
- 验证脚本用它检查旧版文件是否存在
- 未来可用于前端显示"更新历史"
- 人类可读的版本审计日志

### 7. `docs/跨平台设计/更新服务器运维手册.md` — 更新

补充以下内容：
- `releases.json` 的运维说明
- 旧版本文件保留策略
- 版本注册表的更新流程
- 修正文件名格式（当前文档中还用旧的有空格的文件名）

## 关键文件

| 文件 | 操作 | 说明 |
|---|---|---|
| `docs/跨平台设计/桌面端自动更新设计.md` | 修改 | 扩展第 6 章增量更新原理 |
| `docs/跨平台设计/发布流程.md` | 新建 | 正式发布流程文档 |
| `docs/跨平台设计/更新服务器运维手册.md` | 修改 | 补充 releases.json + 旧版本保留策略 |
| `scripts/verify-differential-update.bat` | 新建 | 自动化增量更新验证脚本 |
| `scripts/release-update.bat` | 新建 | 自动化发布脚本 |

## 不修改的文件

- `packages/electron/src/auto-updater.ts` — 代码已稳定
- `packages/electron/electron-builder.yml` — 配置已正确
- `scripts/prepare-update-test.bat` — 现有测试脚本保持不变
- `scripts/test-update.bat` — 现有测试脚本保持不变

## 验证步骤

1. 运行 `verify-differential-update.bat 1.0.0 1.0.1`，确认所有 Phase 通过
2. 阅读 `docs/跨平台设计/发布流程.md`，确认命令可执行
3. 阅读 `docs/跨平台设计/桌面端自动更新设计.md` 第 6 章，确认原理描述准确
4. 检查 `releases.json` 格式，确认符合设计
