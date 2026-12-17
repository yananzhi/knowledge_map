# 开启 asar 打包：消除 bare specifier 依赖的设计方案

> 状态：**待实施**（设计完成，尚未排期）
> 目标：消除 electron 主进程对 `@knowledge-world/backend` 和 `@knowledge-world/shared` 的 bare specifier 引用，从而开启 `asar: true`，使 Universal 构建从 3+ 小时缩短到几分钟。

---

## 1. 问题

### 1.1 现状

`electron-builder.yml` 中 `asar: false`，原因是 electron 主进程代码（`ipc-handlers.ts`）通过 bare specifier 直接 import backend 的 service 类和 shared 的 schema：

```typescript
// packages/electron/src/ipc-handlers.ts
import { MapService } from "@knowledge-world/backend/dist/services/map-service.js";
import { ConfigService } from "@knowledge-world/backend/dist/services/config-service.js";
import { ChatService } from "@knowledge-world/backend/dist/services/chat-service.js";
import { GitStateService } from "@knowledge-world/backend/dist/agents/agent-flow.js";
import { LLMConfigSchema } from "@knowledge-world/shared";
// ... 共 13 个静态 import + 6 个动态 import
```

Node 的 ESM resolver 在 asar 归档内无法向上遍历目录树找 `node_modules/@knowledge-world/`，所以这些 bare specifier 在 asar 下解析失败。

### 1.2 影响

| 影响 | 说明 |
|---|---|
| Universal 构建极慢 | `asar: false` → app 是松散目录 → `@electron/universal` 的 `dircompare` 逐文件比较 → 3+ 小时 |
| 包体较大 | asar 有压缩效果，关闭后包体更大 |
| 启动略慢 | asar 归档的顺序 I/O 对冷启动更友好 |

### 1.3 开启 asar 后的收益

| 收益 | 说明 |
|---|---|
| Universal 构建从 3+ 小时 → ~5 分钟 | `dircompare` 只需比较单个 `app.asar` 的 hash |
| 包体减小 | asar 有轻量压缩 |
| 启动加速 | asar 的顺序 I/O 对 Electron 加载更友好 |

---

## 2. 根因分析

### 2.1 为什么 electron 主进程要直接 import backend？

当前架构中，Electron 桌面端有两种模式：

1. **Server 模式**：backend 作为独立 HTTP 服务器运行，electron 主进程通过 `fork()` 启动它，前端通过 HTTP 调用
2. **Desktop 模式**（当前）：backend 同样作为子进程运行，但 **IPC handlers 在 electron 主进程内直接实例化 backend 的 service 类**，绕过 HTTP，直接调用

IPC handlers 之所以直接 import backend，是因为桌面端需要：
- 直接读写文件系统（MapService、ConfigService）
- 直接调用 Agent 流程（executeAgentFlow）
- 直接使用 shared schema 做 Zod 校验
- 避免 HTTP 转发的序列化开销

### 2.2 bare specifier 的完整清单

**静态 import**（`ipc-handlers.ts`）：

| 来源 | 引入的符号 |
|---|---|
| `@knowledge-world/backend/dist/services/map-service.js` | `MapService` |
| `@knowledge-world/backend/dist/services/config-service.js` | `ConfigService` |
| `@knowledge-world/backend/dist/services/chat-service.js` | `ChatService` |
| `@knowledge-world/backend/dist/services/git-state-service.js` | `GitStateService` |
| `@knowledge-world/backend/dist/services/replay-log-service.js` | `ReplayLogService` |
| `@knowledge-world/backend/dist/services/share-service.js` | `ShareService` |
| `@knowledge-world/backend/dist/agents/agent-flow.js` | `executeAgentFlow` |
| `@knowledge-world/backend/dist/services/llm.js` | `createModel` |
| `@knowledge-world/backend/dist/agents/path-guard.js` | `isValidUserId`, `isValidNodeId`, `validateSafePath`, `maskApiKey` |
| `@knowledge-world/backend/dist/services/logger.js` | `logWarn`, `logError`, `logInfo` |
| `@knowledge-world/backend/dist/agents/context.js` | `buildAgentContext` |
| `@knowledge-world/backend/dist/agents/generate-chat-guidance.js` | `generateChatGuidance` |
| `@knowledge-world/shared` | `LLMConfigSchema`, `CURRENT_DATA_VERSION`, `FALLBACK_GUIDANCE` |

**动态 import**（`ipc-handlers.ts` 内的 `await import(...)`）：

| 来源 | 引入的符号 |
|---|---|
| `@knowledge-world/shared` | `UserConfigSchema`, `LLMConfigSchema`, `ContentGenConfigSchema`, `getNodeFallback` |
| `@knowledge-world/backend/dist/agents/generate-node-guidance.js` | `generateNodeGuidance` |
| `@knowledge-world/backend/dist/services/commit-message-formatter.js` | `formatCommitMessageForUser` |

**其他文件**：

| 文件 | 来源 |
|---|---|
| `backend-process.ts` | `@knowledge-world/backend`（仅用于路径拼接，非 import，是 `fork()` 的目标路径） |

### 2.3 当前 build-bundle.ts 为什么没有消除 bare specifier

`packages/electron/scripts/build-bundle.ts` 使用 esbuild 但设置了 `bundle: false`——只做 minify，不做 bundle。所以 bare specifier **原样保留**到产物中。

---

## 3. 方案设计

### 3.1 核心思路

**把 IPC handlers 也用 esbuild 打成单文件 bundle**，在 bundle 过程中把 `@knowledge-world/backend` 和 `@knowledge-world/shared` 的引用内联进去，消除 bare specifier。

这与 backend 的 bundle 策略一致：`packages/backend/dist-bundle/backend.js` 就是用 esbuild 把所有依赖打成一个单文件。

### 3.2 方案对比

| 方案 | 做法 | 优点 | 缺点 |
|---|---|---|---|
| **A. IPC handlers 单独 bundle** | `ipc-handlers.ts` 用 esbuild `bundle: true` 打成 `ipc-handlers.bundle.js`，内联所有 backend/shared 引用 | 改动最小，只改一个文件 | bundle 产物包含大量 backend 代码（agent-flow、LLM 调用等），体积大（~2MB+），且与 `backend.js` bundle 重复 |
| **B. Electron 主进程整体 bundle** | 所有 entry points 用 esbuild `bundle: true` 打成单个 `main.bundle.js` | 最彻底，一个文件包含所有主进程代码 | 同方案 A 的重复问题；且 `main.ts` 引用 `electron` 等 native 模块，需要 external 排除 |
| **C. IPC 改走 HTTP 通信** | IPC handlers 不直接 import backend，改为通过 HTTP 调用本地 backend 进程 | 架构最干净，electron 和 backend 完全解耦 | 改动量大（重写 IPC handlers 的所有方法）；增加 HTTP 序列化开销；需要处理 backend 进程启动时序 |
| **D. Backend re-export bundle** | 在 `backend.js` bundle 中 re-export IPC handlers 需要的所有符号，IPC handlers 改为从 `backend.js` import | 不重复打包；backend bundle 已有 | 需要改 backend bundle 入口，增加 re-export 层；`backend.js` 是给 fork() 用的服务器入口，混入 re-export 不自然 |

**推荐方案 A**：改动最小、风险最低、效果明确。重复打包的体积问题可以接受——electron 主进程 bundle 本来就小（~2-3MB），且只在桌面端存在。

### 3.3 方案 A 详细设计

#### 3.3.1 改动清单

| 文件 | 改动 |
|---|---|
| `packages/electron/scripts/build-bundle.ts` | 新增 `ipc-handlers.ts` 的 bundle 模式（`bundle: true`），产物为 `dist/ipc-handlers.js` |
| `packages/electron/src/ipc-handlers.ts` | 无需改动（bare specifier 在 bundle 时被 esbuild 内联） |
| `packages/electron/electron-builder.yml` | `asar: true` + `asarUnpack` 配置 |
| `packages/electron/src/main.ts` | 确认 `import "./ipc-handlers.js"` 在 asar 下能正确解析（相对路径，应该没问题） |

#### 3.3.2 build-bundle.ts 改造

当前逻辑：所有 entry points 统一用 `bundle: false` + `minify: true`。

改造后：**ipc-handlers.ts 单独用 `bundle: true`**，其余 entry points 保持 `bundle: false`。

```typescript
// 1. 非 bundle 入口（保持现状）
await esbuild.build({
  entryPoints: nonBundleEntries.map((e) => path.join(projectRoot, e)),
  bundle: false,
  platform: "node",
  target: "node20",
  format: "esm",
  outdir: OUTDIR,
  minify: true,
  sourcemap: false,
  legalComments: "none",
});

// 2. ipc-handlers.ts 单独 bundle（内联 backend/shared 依赖）
await esbuild.build({
  entryPoints: [path.join(projectRoot, "src/ipc-handlers.ts")],
  bundle: true,
  platform: "node",
  target: "node20",
  format: "esm",
  outdir: OUTDIR,
  minify: true,
  sourcemap: false,
  legalComments: "none",
  external: [
    "electron",           // Electron 内置模块
    "electron-updater",   // Electron 运行时加载
    "fsevents",           // macOS 可选依赖
    // 其他 native 模块（如果有）
  ],
});
```

**关键：`external` 列表**。esbuild `bundle: true` 会尝试内联所有依赖，但 `electron` 和 `electron-updater` 是运行时提供的 native 模块，不能被内联，必须标记为 external。

#### 3.3.3 electron-builder.yml 改造

```yaml
asar: true

# asar 内无法访问的文件需要 unpack 到真实目录
asarUnpack:
  - "node_modules/**/*.node"       # native binary（fsevents 等，如果保留的话）
  - "packages/electron/dist/preload.js"  # preload 脚本（Electron 要求真实文件路径）
```

**注意**：开启 asar 后，`extraResources` 的行为会变化——`node_modules/` 和 `backend/` 等资源会被打包进 `app.asar`，而不是松散目录。需要验证：
- `backend-process.ts` 的 `resolveServerMainPath()` 是否还能找到 `resources/backend/backend.js`（extraResources 不受 asar 影响，仍在真实目录）
- `preload.js` 路径是否正确（Electron 的 preload 必须是真实文件路径，不能在 asar 内）

#### 3.3.4 需要验证的风险点

| 风险 | 验证方法 |
|---|---|
| `fork()` 启动 backend 路径是否正确 | `backend-process.ts` 用 `process.resourcesPath` 拼路径，extraResources 不受 asar 影响，应该 OK |
| `preload.js` 路径是否正确 | Electron 的 `webPreferences.preload` 要求真实文件路径，需用 `asarUnpack` 或 `process.resourcesPath` 拼接 |
| `fs-extra` / `fs.existsSync` 在 asar 内的路径解析 | Electron 会自动把 `app.asar` 路径重定向到 asar 归档内，大部分情况透明，但 `fs.existsSync` 对 asar 内的目录可能返回 false |
| 动态 `import()` 在 asar 内是否正常 | Electron 注入了 asar 的 `require` 拦截，但 ESM 的 `import()` 是否也被拦截需要验证 |
| `app.getAppPath()` 返回值 | 开启 asar 后可能返回 `.../app.asar` 而非 `.../app/`，影响路径拼接 |

#### 3.3.5 高风险：ESM + asar 的已知脆弱性（Electron 34 仍存在）

虽然 Electron 28+ 专门提交了 PR 修复 asar 内的 ESM 动态导入支持，当前版本 Electron 34.5.8 已包含该修复，但 **ESM + asar 仍然极其脆弱**。以下情况会导致动态导入秒退挂掉：

**风险 1：`__dirname` 路径拼接问题**

开启 asar 后，`__dirname` 变为 `.../app.asar/dist`。如果代码中有 `await import(path.join(__dirname, "foo.js"))`，Node 的 ESM 加载器可能认为 `.../app.asar/dist/foo.js` 不是合法的 `file://` 协议 URL，报错。

本项目 `backend-process.ts` 大量使用 `__dirname` + `path.resolve()` 拼接路径（backend 入口、preload.js 等），必须逐一改为 `process.resourcesPath` 或其他 asar-safe 的路径获取方式。

**风险 2：ESM 对扩展名极度敏感**

ESM 要求导入路径的扩展名必须是 `.js` 或 `.mjs`，且 `package.json` 的 `"type"` 必须匹配。在 asar 的虚拟文件环境里，任何配置不一致都会导致解析失败。例如，asar 内的 `package.json` 如果被截断或缺失 `"type": "module"`，所有 ESM 导入都会失败。

**风险 3：动态 `import()` 在 asar 内不稳定**

`ipc-handlers.ts` 有 6 处 `await import("@knowledge-world/...")`。即使方案 A 消除了这些 bare specifier（bundle 成单文件），**bundle 产物内的代码可能仍然有动态 `import()` 路径拼接**——esbuild `bundle: true` 会尝试内联静态 import，但动态 import 可能保留为运行时解析。

**结论**：方案 A（IPC handlers bundle）只能消除 bare specifier，**不能解决 asar 下 `__dirname` 路径变 `app.asar` 的问题**。开启 asar 需要同时处理路径拼接改造，这是独立于 bundle 的工作量。如果路径拼接改造踩坑，整个方案的风险会显著增加。

---

## 4. 实施步骤

### Phase 1：IPC handlers bundle（消除 bare specifier）

1. 修改 `packages/electron/scripts/build-bundle.ts`，为 `ipc-handlers.ts` 单独启用 `bundle: true`
2. 确定 `external` 列表（`electron`、`electron-updater`、native 模块）
3. 运行 `npm run build:bundle -w packages/electron`，确认产物 `dist/ipc-handlers.js` 不含 bare specifier
4. 运行 `grep "@knowledge-world" packages/electron/dist/ipc-handlers.js`，应为空

### Phase 2：开启 asar

1. 修改 `electron-builder.yml`：`asar: true` + `asarUnpack` 配置
2. 本地打包测试：`scripts/build_mac.sh`（先打 x64 验证，再打 universal）
3. 安装 DMG 验证：app 能正常启动、backend 能 fork、IPC 通信正常

### Phase 3：Universal 构建验证

1. `scripts/build_mac.sh universal`，确认构建时间从 3+ 小时缩短到 ~5 分钟
2. 验证产物：`latest-mac.yml` + `.dmg` + `-mac.zip` 齐全
3. 端到端测试：旧版检查更新 → 弹出新版本 → 下载安装 → 启动正常

### Phase 4：清理

1. 移除 `electron-builder.yml` 中为 `asar: false` universal 构建添加的 extraResources 排除项（`.bin`、prebuilds、fsevents 等——asar 下这些不再导致合并冲突）
2. 更新 `docs/跨平台设计/Mac-Universal构建踩坑记录.md`，标注哪些坑在 asar 下不再存在
3. 更新运维手册

---

## 5. 回退方案

如果开启 asar 后遇到无法解决的路由/路径问题，可以：
1. 回退 `asar: false`
2. 改用方案 B（双架构 yml）替代 Universal，避免慢构建问题
3. IPC handlers 的 bundle 改动可以保留（即使 asar 关闭，bundle 也有减小包体的好处）

---

## 6. 工作量估算

| 阶段 | 预估时间 | 风险 |
|---|---|---|
| Phase 1：IPC handlers bundle | 2-3 小时 | 低（esbuild bundle 是成熟操作） |
| Phase 2：开启 asar + 路径改造 + 验证 | 6-10 小时 | **高**（`__dirname` → `app.asar` 路径问题、ESM 扩展名敏感性、动态 import 不稳定） |
| Phase 3：Universal 验证 | 1-2 小时 | 低（asar 下 Universal 应该很快） |
| Phase 4：清理 | 1 小时 | 低 |
| **总计** | **10-16 小时** | |

**最大不确定性**：Phase 2 的 ESM + asar 脆弱性。Electron 34 虽然理论上支持 asar 内 ESM，但实际落地时 `__dirname` 路径变化和动态 `import()` 的不稳定性可能导致调试时间远超预期。

**建议**：如果 Universal 构建慢的问题不紧急，可以先不做。等 Electron 对 asar + ESM 的支持更成熟后再实施。如果急需缩短 Universal 构建时间，可以先用方案 B（双架构 yml）作为过渡——分别打 x64/arm64 各几分钟，无需 universal 合并也无需开 asar。

---

## 7. 终极底牌：全量 CJS Bundle

如果 Phase 2 验证时发现 ESM 动态 `import()` 在 asar 里真的报错挂掉，不需要重构业务代码——**把整个 electron 主进程打成 CJS 单文件 bundle**。

### 7.1 思路

esbuild `bundle: true` + `format: "cjs"` 会自动将所有 ESM import 和 `await import()` 编译为 CJS `require()`。CJS `require()` 是 Electron asar 支持最成熟的路径（从 Electron 1.x 起就有拦截），不存在 ESM 那些脆弱性问题。

```typescript
await esbuild.build({
  entryPoints: [path.join(projectRoot, "src/main.ts")],
  bundle: true,
  platform: "node",
  target: "node20",
  format: "cjs",           // 关键：CJS 格式
  outfile: path.join(OUTDIR, "main.cjs"),
  minify: true,
  sourcemap: false,
  legalComments: "none",
  external: [
    "electron",             // Electron 内置模块
    "electron-updater",     // 运行时 CJS 加载
    "fsevents",             // macOS 可选依赖
  ],
});
```

### 7.2 为什么不能只把 ipc-handlers 打成 CJS

`main.ts` 是 ESM，通过 `import { registerDesktopIpc } from "./desktop-ipc.js"` 引用，最终链到 `ipc-handlers.ts`。如果只有 `ipc-handlers.js` 是 CJS 格式，就出现 ESM import CJS 的混用——在 asar 虚拟文件系统里这是最容易出问题的边界。而且项目 `"type": "module"`，Node 对 `.js` 文件按 ESM 解析，CJS 格式的 `.js` 会直接语法报错。

**所以要么全量 CJS，要么全量 ESM，不能混。**

### 7.3 改动清单

| 文件 | 改动 |
|---|---|
| `packages/electron/scripts/build-bundle.ts` | 入口改为 `src/main.ts` 单文件，`bundle: true` + `format: "cjs"`，产物 `dist/main.cjs` |
| `packages/electron/package.json` | `"main": "dist/main.cjs"` |
| `packages/electron/electron-builder.yml` | `asar: true`；**不用 `extraMetadata`**（见 7.3.1） |
| 根 `package.json` | `"main"` 改为 `packages/electron/dist/main.cjs`（无 `type` 字段，默认 commonjs） |
| `packages/electron/src/backend-process.ts` | `import.meta.url` 被编译成 `__filename`，路径拼接自动适配 CJS |

#### 7.3.1 为什么不用 `extraMetadata`（实现时的重要调整）

设计方案原计划用 `extraMetadata.main` + `extraMetadata.type` 改写打包后的 `package.json`。**实现时放弃了这个做法**，因为 electron-builder 计算 asar 完整性 hash 后才应用 `extraMetadata`，导致 `Info.plist` 里的 hash 与 asar 实际内容不符，Electron 34+ 拒绝加载 asar → app 静默退出（exit 0 无输出）。

改为直接让源 `package.json` 正确：根 `package.json` 的 `main` 指向 `packages/electron/dist/main.cjs`，且不设 `type` 字段（默认 `commonjs`，对 `.cjs` 正确）。这样 asar 一次成型、hash 自洽，无需事后改写。详见 [Mac-Universal构建踩坑记录.md](Mac-Universal构建踩坑记录.md) 坑 8。

### 7.4 优势

- **彻底绕开 ESM + asar 脆弱性**：CJS `require()` 在 asar 里稳如磐石
- **6 个动态 `import()` 全部编译为 `require()`**：无需逐个改造
- **`__dirname` 在 CJS 里天然可用**：不需要 `import.meta.url` + `fileURLToPath` 的转换
- **单文件产物**：主进程代码 + backend/shared 依赖全内联，打包干净

### 7.5 风险

| 风险 | 说明 |
|---|---|
| `electron-updater` 是 CJS 包 | 全量 CJS bundle 正好解决了之前 `import { autoUpdater } from "electron-updater"` 的命名导入问题 |
| preload.js 保持 CJS | preload 本来就是 CJS，不受影响 |
| 产物体积 | ~2-3MB 单文件，可接受 |
| 调试困难 | minified CJS 不如源码可读，但这是所有 bundle 的通病 |

### 7.6 这个方案的定位

这是**方案 B（Electron 主进程整体 bundle）的 CJS 变体**。当 Phase 2 的 ESM + asar 验证失败时，直接切到这个底牌，无需重新设计。
