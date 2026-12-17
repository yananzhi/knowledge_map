# Mac Universal 构建踩坑记录

> 记录在 macOS 上构建 Universal（x64+arm64）Electron 应用时遇到的所有问题、根因和解决方案。
> 供后续维护者参考，避免重复踩坑。

---

## 背景知识

### 什么是 Universal 构建

Universal 构建使用 `electron-builder --mac dmg zip --universal`，内部流程：

1. 分别打包 x64 和 arm64 两个 `.app`
2. 用 `@electron/universal` 的 `makeUniversalApp` 合并成一个 Universal `.app`
3. 合并时用 `dircompare` 逐文件比较两个 app 目录，用 `lipo` 合并 Mach-O binary

### 为什么不能用 asar

本项目 `asar: false`（见 `electron-builder.yml`），因为 Node 的 ESM resolver 在 asar 归档里找不到 bare specifier（如 `@knowledge-world/backend`）。asar 关闭意味着 app 代码以松散目录形式存在。

---

## 坑 1：`asar: false` + Universal = 极慢构建（2-4 小时）

### 现象

`scripts/build_mac.sh universal` 打包阶段跑了 3+ 小时，卡在 `packaging platform=darwin arch=universal` 阶段。

### 根因

`@electron/universal` 合并 x64+arm64 时，用 `dircompare` 逐文件比较两个 app 目录的内容差异。对 `asar: true` 的项目，app 代码打包成单个 `app.asar` 文件，比较只需对比一个文件的 hash，几秒就完。对 `asar: false` 的项目，app 是几千个松散文件，`dircompare` 需要逐字节比较，极其耗时。

### 约束

只要项目维持 `asar: false`，Universal 构建就会很慢。这不是 bug，是架构选择的结果。

### 应对

- 发布时提前规划时间（预留 3-4 小时给构建）
- 或考虑未来迁移到方案 B（双架构 yml），分别打 x64/arm64 各几分钟，不需要 universal 合并
- 可以先 `--skip-upload` 验证产物，确认无误后再上传

---

## 坑 2：`.bin/` 悬空符号链接导致 `ENOENT`

### 错误信息

```
ENOENT: no such file or directory, stat '.../node_modules/.bin/asar'
```

### 根因

`extraResources` 排除了 `@electron/**`（含 `@electron/asar`），但 `node_modules/.bin/asar` 是指向 `../@electron/asar/bin/asar.js` 的符号链接。符号链接被拷进 app 后变成悬空链接（目标已被排除），`dircompare` 遍历时 `stat()` 失败。

### 修复

`electron-builder.yml` 的 `extraResources` filter 加 `"!.bin/**"`。`.bin/` 里全是 CLI 工具（asar、esbuild、electron 等），运行时不需要。

---

## 坑 3：`bare-*` prebuilds 导致合并冲突

### 错误信息

```
Detected file "Contents/Resources/node_modules/bare-fs/prebuilds/darwin-arm64/bare-fs.bare"
that's the same in both x64 and arm64 builds and not covered by the x64ArchFiles rule
```

### 根因

`bare-fs`/`bare-os`/`bare-url` 是 `tar-stream` → `archiver` 的依赖链（裸机运行时 polyfill）。它们的 `prebuilds/` 按平台分目录存放 native binary。x64 和 arm64 构建都把整个 `node_modules/` 拷进了 app，两边都有 `darwin-x64/` 和 `darwin-arm64/`。合并器发现两个构建中 `darwin-arm64/bare-fs.bare` 内容完全相同，无法判断属于哪个架构。

### 为什么不能用 `x64ArchFiles`

- `x64ArchFiles` 只接受**单个字符串**（minimatch 模式），不接受数组
- 且只在 `mergeASARs: true` 时生效，我们 `asar: false`

### 为什么不能只排除非 darwin 的 prebuilds

排除了 `android-*`/`linux-*`/`win32-*`/`ios-*` 后，`darwin-x64/` 和 `darwin-arm64/` 仍然存在，冲突依旧。

### 修复

`extraResources` filter 加 `"!**/prebuilds/**"` 排除所有 prebuilds 目录。Electron 有完整 Node.js runtime，不使用 bare-* 的 prebuilds 加载机制。

---

## 坑 4：`fsevents.node` 导致合并冲突

### 错误信息

```
Detected file "Contents/Resources/node_modules/fsevents/fsevents.node"
that's the same in both x64 and arm64 builds
```

### 根因

同坑 3。`fsevents` 是 macOS 文件系统事件监听库（playwright/tsx/vite 的依赖），`.node` native binary 在两个架构构建中内容相同。

### 修复

`extraResources` filter 加 `"!fsevents/**"`。fsevents 是开发工具依赖，Electron 有自己的 `fs.watch`。

---

## 坑 5：`iconv-corefoundation` 导致合并冲突

### 错误信息

```
Detected file "Contents/Resources/node_modules/iconv-corefoundation/lib/native.node"
that's the same in both x64 and arm64 builds
```

### 根因

`iconv-corefoundation` 是 `dmg-license` → `dmg-builder` → `electron-builder` 的依赖链，构建时生成 DMG 许可证用。运行时不需要，但被拷进了 app。

### 修复

`extraResources` filter 加 `"!dmg-builder/**"` `"!dmg-license/**"` `"!iconv-corefoundation/**"`。

---

## 坑 6：`mapfile` 在 macOS bash 3.2 不可用

### 错误信息

```
release-update-mac.sh: line 304: mapfile: command not found
```

### 根因

`mapfile` 是 bash 4+ 特性，macOS 自带 bash 3.2 不支持。

### 修复

改用 `for f in glob; do [ -f "$f" ] && array+=("$f"); done` 循环赋值。

---

## 坑 7：服务器缺 `latest-mac.yml` 导致 404（原始 bug）

### 错误信息

```
Cannot find channel "latest-mac.yml" update info: HttpError: 404
```

### 根因

手动 scp 上传时只传了 zip，漏传了 `latest-mac.yml` 和 DMG。

### 修复

写 `scripts/release-update-mac.sh` 自动化脚本，强制校验三个产物齐全 + 一次性上传 + curl 验证服务器。

---

## 通用约束

| 约束 | 说明 |
|---|---|
| Universal 构建必须在 macOS 上 | DMG 生成依赖 `hdiutil`，Linux/Windows 只能出 zip |
| `asar: false` 下 Universal 构建极慢 | `dircompare` 逐文件比较，约 2-4 小时 |
| `x64ArchFiles` 在 `asar: false` 下不可用 | 只接受单个字符串，且需 `mergeASARs: true` |
| 所有 native binary 都可能触发合并冲突 | 排除策略："不需要的都不拷进 app" |
| Universal 产物文件名带 `universal` 字样 | `KnowledgeWorld-{ver}-universal-mac.zip` / `-universal.dmg`，不是 `-mac.zip` / `.dmg` |
| `electron-builder.yml` 的 `mac.target.arch` 应为 `[universal]` | 配合默认构建行为 |

---

## 排除清单速查

`electron-builder.yml` 的 `extraResources` filter 中，为 Universal 构建新增的排除项：

```yaml
# .bin/ — 悬空符号链接（目标 @electron/asar 等已排除）
- "!.bin/**"
# prebuilds/ — bare-fs/bare-os/bare-url 的 native prebuilds
- "!**/prebuilds/**"
# fsevents — macOS 文件监听（开发工具，Electron 有 fs.watch）
- "!fsevents/**"
# @rollup/rollup — 开发打包工具 native module
- "!@rollup/**"
- "!rollup/**"
# dmg-builder/dmg-license/iconv-corefoundation — 构建时 DMG 许可证生成
- "!dmg-builder/**"
- "!dmg-license/**"
- "!iconv-corefoundation/**"
```

**新增排除项时的判断标准**：

1. 该包是否运行时需要？（如果不需要 → 排除）
2. 该包是否包含 `.node` native binary 或 `prebuilds/`？（如果是 → 可能在 Universal 合并时冲突 → 排除）
3. 排除后运行时是否受影响？（Electron app 的运行时需求 ≠ Node.js 服务器，很多开发工具在 Electron 环境中不必要）
