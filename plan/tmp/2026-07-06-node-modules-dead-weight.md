# node_modules 死重调研报告

> 日期：2026-07-06
> 来源：Windows 安装包安全审计 → `D:\tmp\install\KnowledgeWorld\resources\node_modules`（46.5MB）

## 结论

**node_modules 46.5MB 里，运行时真正需要的只有 ~1.7MB（electron-updater 子树，27 个包），其余 ~44.8MB 全是死重。**

## 证据链

### 1. bundle 是 esbuild 单文件自包含 bundle

- `packages/electron/scripts/build-bundle.ts`：`bundle: true, format: "cjs"`
- `packages/backend/scripts/build-bundle.ts`：`bundle: true, format: "esm"`

esbuild `bundle: true` 把所有 ESM/CJS import **内联**进单个 bundle 文件。运行时 Node 只加载 bundle 本身，不去 node_modules 解析 bare specifier。

### 2. esbuild external 清单（未内联、留作运行时 require 的包）

| bundle | external 清单 | 真运行时需要 |
|---|---|---|
| main.cjs | `electron`, `electron-updater`, `fsevents`, `playwright`, `playwright-core` | **只有 `electron-updater`**（electron 是内置；fsevents 是 macOS 可选 dev；playwright 是 dev 可选懒加载） |
| backend.js | `playwright`, `playwright-core` | **无**（playwright 是 dev 可选懒加载，生产不触发） |

### 3. 运行时实验（铁证）

**实验 A：把 `resources/node_modules` 改名清空，启动 backend.js**

```
$ mv node_modules node_modules_RENAMED && mkdir node_modules
$ node backend/backend.js
{"level":30,"msg":"Server listening at http://127.0.0.1:3001"}
```

backend.js **零报错启动，监听 3001**。证明 backend.js 完全不读 node_modules。

**实验 B：node_modules 只保留 electron-updater 子树（27 个包）**，main.cjs 能正常加载（main.cjs 运行时 require electron-updater 做更新检查）。

### 4. 之前"backend.js require ajv"的判断是误判

minified bundle 静态分析极易误判：
- `require` 是 `const require = createRequire(import.meta.url)` 创建的本地变量
- minify 后 `require(变量名)` / `.require("...")` / 字符串字面量（如 `"ajv implementation error"`）会被正则错配为模块加载
- esbuild external 清单是**编译期权威**，backend external 只有 playwright，ajv 不在其中 → ajv 已被内联

**教训**：判断 bundle 运行时依赖，以 esbuild external 清单 + 运行时实验为准，**不要扫 minified bundle 找 require()**。

## 真运行时需要的 node_modules 子树

从 electron-updater 出发，递归 `package.json.dependencies`，共 27 个包 / ~1.7MB：

```
electron-updater (0.36 MB)
├─ builder-util-runtime
├─ js-yaml (0.33 MB)
│  ├─ argparse (0.14 MB)
│  └─ ...
├─ semver (0.07 MB)
├─ lodash.isequal
├─ sax
└─ ...
```

（完整清单见 `scripts/audit-packaged-app.mjs` 的 `--check-dev-deps` 实测输出）

## 根因：electron-builder.yml 黑名单模式

`packages/electron/electron-builder.yml` 第 121-202 行：

```yaml
extraResources:
  - from: node_modules
    to: node_modules
    filter:
      - "**/*"
      - "!@knowledge-world/**"
      - "!typescript/**"
      - "!vite/**"
      - "!vitest/**"
      - "!esbuild/**"
      - "!playwright/**"
      - "!@types/**"
      ... (一长串 dev 包黑名单)
```

**黑名单模式**：`**/*` 全复制，再逐个 `!排除` 已知 dev 包。

**为什么漏**：
- 第一类（纯 dev 工具：typescript/vite/vitest/esbuild/playwright/@types/...）已排除 ✅
- 第二类（**生产依赖但被 bundle 内联**：react-dom 7MB / katex 3.2MB / ai 2.8MB / zod 1.5MB / d3 / lodash / @ai-sdk/* / @fastify/* / fastify / simple-git ...）**不在黑名单里，全被复制** ❌
- 黑名单注定漏：开发者每加一个生产依赖（如 react-dom），要手动在黑名单补 `!react-dom/**` 才能不复制——但加依赖的人不会想到去改打包排除清单

## 修复方向：白名单模式

把 `from: node_modules` 的全量复制，改成**只复制 esbuild external 清单里真运行时需要的包**：

```yaml
extraResources:
  # 只复制 bundle 运行时真去 require 的包（见 build-bundle.ts external 清单）
  # backend.js 完全自包含（external 只有 playwright，dev 可选，不复制）
  # main.cjs external: electron(内置)/electron-updater/fsevents(mac可选)/playwright(dev)
  - from: node_modules/electron-updater
    to: node_modules/electron-updater
  - from: node_modules/builder-util-runtime
    to: node_modules/builder-util-runtime
  - from: node_modules/js-yaml
    to: node_modules/js-yaml
  # ... electron-updater 的全部间接依赖
```

**预期效果**：node_modules 从 46.5MB 降到 ~1.7MB，省 ~44.8MB。

## 配套：一致性检查脚本

写一个脚本 `scripts/check-node-modules-consistency.mjs`，CI/打包前跑：

1. 读 `packages/{electron,backend}/scripts/build-bundle.ts`，提取 esbuild `external` 清单
2. 从 external 清单出发，递归 `package.json.dependencies`，算出"理论真运行时需要的包集合 R"
3. 扫描打包后 `resources/node_modules`，算出"实际复制的包集合 A"
4. 报告：A 中不在 R 里的包 = **死重**（应删）；R 中不在 A 里的包 = **缺失**（运行时会崩）
5. 退出码：有缺失=1（致命）；有死重=0 但 warn

这样开发者改 external 清单后，脚本能自动发现 electron-builder.yml 白名单需要同步。

## CLAUDE.md 规则（待写）

在「Electron 打包编码红线」章节加一条：

> **esbuild external 包必须同步到 electron-builder.yml 白名单**：
> - `packages/{electron,backend}/scripts/build-bundle.ts` 的 `external` 清单 = 运行时真去 node_modules require 的包
> - `electron-builder.yml` 的 `extraResources` 必须且只复制这些包（+ 间接依赖）
> - 改 external 清单后，跑 `node scripts/check-node-modules-consistency.mjs` 验证一致性
> - **禁止**用 `from: node_modules` + `**/*` 全量复制（黑名单模式漏已内联的生产依赖，详见 plan/tmp/2026-07-06-node-modules-dead-weight.md）
