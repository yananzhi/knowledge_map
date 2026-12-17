# #8 代码混淆 — 执行计划

## 方案决策

**最终方案**：只保护 Backend 独立进程的代码，Frontend 和 Electron main 不保护。

```
esbuild 单文件 bundle + 关闭 source map + 可选轻度混淆
```

### 为什么只保护 Backend

- Backend 包含核心逻辑：agents、tools、guard、上下文注入、prompt 模板——这些才是需要保护的
- Frontend 就是 UI 代码，被看了也无所谓
- Electron main 进程只有入口 + IPC 桥接，没什么可保护的

### 为什么选 esbuild bundle

- bundle 后所有 `import from "@knowledge-world/backend"` 在构建时内联解析，运行时不需要 bare specifier 解析
- 单文件输出，代码合并压缩，不可直接阅读
- 不需要改 ESM 架构，不需要开启 asar，不需要 bytenode/SEA
- 保护力度：bundle 压缩 = 基础保护，可选混淆 = 增强

## 前置条件

**Backend 独立进程特性必须先完成**——Electron 把 Backend 作为独立 Node 子进程启动（通过 stdio/socket 通信），而不是在 main process 中 require。

当前状态：此特性正在开发中。

## 当前代码调研

### 1. Backend 依赖中无 native addon

`packages/backend/package.json` 的依赖：
- `fs-extra` — 纯 JS，无 native addon ✅
- `simple-git` — 纯 JS ✅
- `fastify` + 插件 — 纯 JS ✅
- `ai` / `@ai-sdk/openai` / `@ai-sdk/anthropic` — 纯 JS ✅
- `zod` — 纯 JS ✅

**结论**：esbuild 单文件 bundle 无需标记 external，所有依赖都可以内联。

### 2. 动态 import 情况

源码中的动态 import（非测试文件）：

| 文件 | 动态 import | 用途 | 处理方式 |
|---|---|---|---|
| `agents/guard.ts:239` | `await import("../services/llm.js")` | 懒加载 LLM 模型创建 | esbuild 会内联为静态引用 |
| `agents/guard.ts:240` | `await import("ai")` | 懒加载 streamText | 同上 |
| `agents/guard.ts:319` | `await import("../services/map-service.js")` | 懒加载 MapService | 同上 |
| `agents/explore-html-agent.ts:122` | `await import("../services/map-service.js")` | 懒加载 findPrimaryHtmlFile | 同上 |
| `services/map-service.ts:712` | `import(...)` 类型引用 | 仅类型标注，运行时无动态加载 | esbuild 忽略 |

测试文件中的动态 import 不影响 bundle（测试不打包）。

**结论**：源码中的动态 import 都是同包内的懒加载，esbuild 会自动内联处理，无需特殊配置。

### 3. 入口文件

当前 `src/index.ts` 是 HTTP server 模式入口。独立进程模式需要一个新入口（或改造现有入口），接收 Electron main 的 IPC 启动参数。

## 执行步骤

### Step 1：新增 Backend bundle 构建脚本

在 `packages/backend/` 新增 `scripts/build-bundle.ts`（或直接在 package.json 中加 npm script）：

```bash
# 开发模式（现有，不改）
npm run build        # tsc 编译，输出 dist/

# 生产模式（新增）
npm run build:bundle # esbuild bundle，输出 dist-bundle/backend.js
```

esbuild 配置要点：
```typescript
import esbuild from "esbuild";

await esbuild.build({
  entryPoints: ["src/index.ts"],        // 独立进程入口
  bundle: true,                          // 内联所有依赖
  platform: "node",                      // Node.js 目标
  target: "node20",                      // Electron 内置 Node 版本
  format: "esm",                         // 保持 ESM
  outfile: "dist-bundle/backend.js",     // 单文件输出
  sourcemap: false,                      // 关闭 source map
  minify: true,                          // 压缩（变量名缩短、空格删除）
  // 可选混淆增强（Step 3）
  // plugins: [obfuscatorPlugin()],
  external: [],                          // 全部内联，无 native addon
  banner: {
    // ESM 单文件需要这个，否则 Node 不认 .js 文件的 import.meta.url
    js: 'import{createRequire}from"module";const require=createRequire(import.meta.url);',
  },
});
```

### Step 2：Electron 打包配置切换

修改 `packages/electron/electron-builder.yml`：

```yaml
extraResources:
  # 原来：从 dist/ 复制整个 backend 目录（未保护的源码）
  # - from: packages/backend
  #   to: node_modules/@knowledge-world/backend

  # 新增：从 dist-bundle/ 复制单文件 bundle
  - from: packages/backend/dist-bundle
    to: backend
    filter:
      - "backend.js"
```

Electron main 进程启动 Backend 独立进程时：
```typescript
// 之前：node packages/backend/dist/index.js
// 之后：node resources/backend/backend.js
const backendEntry = path.join(process.resourcesPath, "backend", "backend.js");
spawn("node", [backendEntry, ...args]);
```

### Step 3：可选混淆增强

如果 Step 1-2 的 bundle 压缩保护力度不够，可以追加 javascript-obfuscator：

```typescript
import { JavaScriptObfuscator } from "javascript-obfuscator";

// 在 esbuild 构建完成后，对输出文件做二次处理
const result = JavaScriptObfuscator.obfuscate(bundleCode, {
  compact: true,
  controlFlowFlattening: false,       // 不开——性能杀手
  deadCodeInjection: false,           // 不开——体积膨胀严重
  identifierNamesGenerator: "hexadecimal",  // 变量名替换为 _0x1a2b
  stringArray: true,                  // 字符串提取为数组
  stringArrayRotate: true,
  stringArrayShuffle: true,
  stringArrayThreshold: 0.75,         // 75% 的字符串被加密
  transformObjectKeys: true,
});
```

**判断标准**：先跑 Step 1-2，看 bundle 后的代码可读性。如果觉得还能看懂，再加 Step 3。

### Step 4：验证

1. **构建验证**：`npm run build:bundle` 成功，无报错
2. **功能验证**：用 bundle 后的 `dist-bundle/backend.js` 启动 Backend，跑完整功能：
   - 搜索节点
   - 创建知识节点
   - 考试
   - 错题本
3. **测试验证**：`npm test` 全量通过（测试仍用 tsc 编译的 dist/，bundle 只用于生产打包）
4. **Electron 集成验证**：Electron 启动 → spawn bundle 进程 → 功能正常
5. **保护力度验证**：打开 `dist-bundle/backend.js`，确认不可直接阅读

### Step 5：构建流程整合

最终构建流程：

```bash
# 1. 编译 shared（被 backend 和 frontend 引用）
npm run build -w packages/shared

# 2. 编译 backend（测试用）+ bundle（生产用）
npm run build -w packages/backend          # tsc → dist/
npm run build:bundle -w packages/backend   # esbuild → dist-bundle/backend.js

# 3. 编译 frontend
npm run build -w packages/frontend

# 4. Electron 打包（自动复制 dist-bundle/backend.js）
npm run pack -w packages/electron
```

## 不做的事情

- ❌ 不改 ESM 架构（全项目保持 ESM）
- ❌ 不开启 asar
- ❌ 不用 bytenode（ESM 兼容性风险）
- ❌ 不用 pkg/SEA（和 Electron 冲突）
- ❌ 不保护 Frontend 代码
- ❌ 不保护 Electron main 进程代码
- ❌ 不开高强度混淆（控制流扁平化、dead code injection）——性能不可接受

## 风险与缓解

| 风险 | 缓解措施 |
|---|---|
| esbuild bundle 后运行时出错 | 逐步验证：先 bundle → 本地 node 运行 → Electron 集成 → 全量测试 |
| 动态 import 在 bundle 后行为变化 | 当前源码动态 import 都是同包内懒加载，esbuild 会内联。如有问题，改为静态 import |
| simple-git 内部可能有动态 require | 验证时关注 git 相关功能（历史版本），如有问题标记为 external |
| bundle 体积过大 | 当前依赖都是纯 JS，预估 2-5MB，可接受 |
| 混淆后无法排查生产问题 | 保留构建时的 source map 文件到内部存档（不随产品分发），用于内部调试 |
