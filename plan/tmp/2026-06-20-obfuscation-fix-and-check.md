# 代码混淆修复 & 混淆检查脚本 — 执行计划

## 背景

对 `D:\tmp\six\KnowledgeWorld-1.0.0-win` 打包产物的安全检查发现以下问题：

| 等级 | 问题 | 说明 |
|---|---|---|
| 🔴 高 | Electron 主进程代码未混淆 | `packages/electron/dist/` 下所有 JS 是 tsc 直编，完整注释+原始变量名+业务逻辑可读 |
| 🔴 高 | shared schemas 未混淆 | `packages/shared/dist/schemas/` 下所有 JS 完全可读，暴露数据结构定义 |
| 🟡 中 | backend.js 虽 esbuild minify 但业务字符串可搜索 | 类名混淆了，但 `MapService`、`restoreSnapshot`、中文日志等仍可 grep |
| 🟢 低 | sourceMappingURL 引用残留 | JS 末尾引用 `.map` 但文件不存在，无安全风险但不专业 |
| 🟢 低 | debug.log 残留 | 应用启动失败日志残留在根目录 |

**关键架构约束**：
- `asar: false`（Node ESM resolver 需要真实目录树）
- Electron 主进程用 `tsc` 编译 → 需改为 esbuild 打包
- Backend 已经用 esbuild bundle → 只需增加字符串混淆
- Frontend 由 Vite 生产构建 → 已 minify，可接受

---

## 改动一：Electron 主进程代码混淆（🔴 高）

### 方案

参照 backend 的做法，为 electron 包新增 esbuild 打包脚本，替代 tsc 直编。

**为什么选 esbuild 而不是 javascript-obfuscator**：
- esbuild minify 已能有效混淆变量名/函数名，移除注释和空白
- javascript-obfuscator 体积大、速度慢、可能引入运行时兼容问题（控制流扁平化等）
- Electron 主进程代码量小（~1000 行），esbuild minify 足够
- 与 backend 保持一致的工具链，降低维护成本

### 具体步骤

1. **新建 `packages/electron/scripts/build-bundle.ts`**

   ```typescript
   // esbuild bundle script for Electron main process
   // 类似 backend/scripts/build-bundle.ts 的结构
   import esbuild from "esbuild";
   import fse from "fs-extra";
   import path from "node:path";
   import { fileURLToPath } from "node:url";

   const __dirname = path.dirname(fileURLToPath(import.meta.url));
   const projectRoot = path.resolve(__dirname, "..");
   const OUTDIR = path.join(projectRoot, "dist");

   // 收集所有入口点（排除 preload.js，它需要 CJS 格式）
   const entryPoints = [
     "src/main.ts",
     "src/backend-process.ts",
     "src/desktop-ipc.ts",
     "src/error-handler.ts",
     "src/ipc-channels.ts",
     "src/ipc-handlers.ts",
     "src/llm-config.ts",
   ];

   await esbuild.build({
     entryPoints: entryPoints.map(e => path.join(projectRoot, e)),
     bundle: false,           // 不 bundle，保留多文件结构
     platform: "node",
     target: "node20",
     format: "esm",
     outdir: OUTDIR,
     minify: true,            // 混淆变量名 + 移除注释和空白
     sourcemap: false,        // 不生成 source map
     legalComments: "none",   // 移除法律注释
   });

   // 复制 preload.js（CJS，不参与 esbuild）
   await fse.copy(
     path.join(projectRoot, "src/preload.js"),
     path.join(OUTDIR, "preload.js")
   );
   ```

2. **修改 `packages/electron/package.json`**

   ```diff
   - "build": "tsc && node -e \"require('fs').copyFileSync('src/preload.js','dist/preload.js')\"",
   + "build": "tsc",
   + "build:bundle": "node --import tsx scripts/build-bundle.ts",
   ```

   - `build`（tsc）保留给开发调试
   - `build:bundle`（esbuild）给打包用

3. **修改 `packages/electron/tsconfig.json`**

   打包时不再需要 sourceMap 和 declaration：
   ```diff
   - "declaration": true,
   - "declarationMap": true,
   - "sourceMap": true,
   + "declaration": false,
   + "declarationMap": false,
   + "sourceMap": false,
   ```

   或者保持 tsconfig 不变（tsc 开发用），只在 esbuild 脚本中控制输出。

4. **修改构建脚本**（三处）

   - `scripts/build_exe.bat`：Step 5 改为 `npm run build:bundle -w packages/electron`，并补上缺失的 `build:bundle` 步骤（backend）
   - `scripts/build_dev_exe.bat`：同上
   - `scripts/build_exe.sh`：Step 6 改为 `npm run build:bundle -w packages/electron`

5. **修改 `electron-builder.yml`** 的 files filter

   确认 `!**/*.map` 和 `!**/*.d.ts` 过滤器已存在（当前已有），不需要改。

### 验证

- 打包后检查 `resources/app/packages/electron/dist/main.js`：应无注释、变量名缩短、不可直接阅读
- 运行打包后的 exe，验证功能正常

---

## 改动二：shared schemas 代码混淆（🔴 高）

### 方案

shared 包目前是 `tsc` 编译的纯 JS schema 定义。由于 electron 主进程和 backend bundle 都会 import shared，有两个选择：

**方案 A（推荐）：shared 不单独混淆，而是在消费端打包时 inline**

- Electron 主进程：esbuild `bundle: true` 时 shared 会被内联，自动 minify
- Backend bundle：已有 `bundle: true`，shared 已经内联
- 打包产物中的 `packages/shared/dist/` 和 `node_modules/@knowledge-world/shared/`：仍有未混淆版本

但 electron 主进程不能用 `bundle: true`（因为 `electron` 模块不能被 bundle），所以 shared 仍然会以独立模块被加载。

**方案 B（选择）：为 shared 也增加 esbuild minify 构建**

1. **新建 `packages/shared/scripts/build-bundle.ts`**

   ```typescript
   import esbuild from "esbuild";
   import path from "node:path";
   import { fileURLToPath } from "node:url";

   const __dirname = path.dirname(fileURLToPath(import.meta.url));
   const projectRoot = path.resolve(__dirname, "..");
   const OUTDIR = path.join(projectRoot, "dist");

   // 对 schemas/ 下每个文件单独 minify
   const entryPoints = [
     "dist/schemas/chat.js",
     "dist/schemas/config.js",
     "dist/schemas/map.js",
     "dist/schemas/quiz-evaluation.js",
     "dist/schemas/replay.js",
     "dist/schemas/share.js",
     "dist/schemas/version-history.js",
     "dist/schemas/wrongbook.js",
     "dist/index.js",
   ];

   // 先 tsc 编译，再 esbuild 覆盖 minify
   await esbuild.build({
     entryPoints: entryPoints.map(e => path.join(projectRoot, e)),
     bundle: false,
     platform: "neutral",
     format: "esm",
     outdir: OUTDIR,
     minify: true,
     sourcemap: false,
     legalComments: "none",
   });
   ```

   > 注意：Zod schema 定义在 minify 后仍然可读 `.enum()`、`.object()` 等链式调用，
   > 但字段名（`api_key`、`max_tokens`）和注释会被移除。对于纯 schema 包，
   > 字段名无法混淆（它们是 API 契约），所以 minify 的主要效果是移除注释和空白。

2. **修改 `packages/shared/package.json`**

   ```diff
   + "build:bundle": "npm run build && node --import tsx scripts/build-bundle.ts",
   ```

3. **修改构建脚本**：shared 构建步骤改用 `build:bundle`

### 验证

- 打包后检查 `resources/app/packages/shared/dist/schemas/map.js`：注释应被移除

---

## 改动三：backend.js 字符串混淆（🟡 中）

### 方案

在 `packages/backend/scripts/build-bundle.ts` 中增加 esbuild 的 `drop` 和字符串转换选项。

```diff
  await esbuild.build({
    entryPoints: [path.join(projectRoot, "src/server-main.ts")],
    bundle: true,
    platform: "node",
    target: "node20",
    format: "esm",
    outfile: OUTFILE,
    minify: true,
    sourcemap: false,
+   drop: ["console"],       // 移除 console.log/warn/error
+   pure: ["logInfo", "logWarn"],  // 标记日志函数为 pure（可 tree-shake）
    external: ["playwright", "playwright-core"],
    banner: { js: '...' },
    logLevel: "info",
  });
```

**⚠️ 注意**：`drop: ["console"]` 会移除所有 `console.*` 调用，包括 `console.error`。
后端的 `logWarn`/`logError` 使用的是 pino（Fastify logger），不走 console，所以安全。
但 Electron 主进程的 `console.error`/`console.log` 如果被移除会影响错误处理。
所以只对 backend bundle 应用 `drop: ["console"]`。

**中文日志字符串**：esbuild 不提供字符串加密。要加密中文字符串需要 javascript-obfuscator，
但引入的复杂度和性能风险不值得。中文日志即使可搜也不构成安全风险（只是错误提示）。

### 结论

backend.js 的中风险问题**通过 `drop: ["console"]` 部分缓解**（移除 console 日志），
不完全解决（pino 日志字符串仍可搜），但 pino 日志是结构化 JSON 在运行时生成，
不会在静态文件中暴露可读的中文。**可以接受当前状态**，不做更重的混淆。

---

## 改动四：新增混淆检查脚本（🟢 新功能）

### 需求

在打包流程中加入自动检查，确保代码混淆生效，防止以后回归。

### 方案

新增 `scripts/check-obfuscation.mjs` 脚本，在 `build_exe.*` 的打包步骤之前执行。

### 脚本逻辑

```javascript
#!/usr/bin/env node
/**
 * check-obfuscation.mjs — Verify that packaged code is obfuscated/minified.
 *
 * Checks:
 * 1. Electron dist files should NOT contain JSDoc comments (/** ... */)
 * 2. Electron dist files should NOT contain long descriptive variable names
 * 3. shared dist files should NOT contain JSDoc comments
 * 4. backend bundle should be minified (no multi-line formatting)
 * 5. No .map files should exist in dist directories
 * 6. No sourceMappingURL references in JS files
 *
 * Exit code: 0 = pass, 1 = fail (with details)
 */

import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join, extname } from "node:path";

const ROOT = new URL("..", import.meta.url).pathname;

// ---- Helpers ----
function walkDir(dir, ext = ".js") {
  if (!existsSync(dir)) return [];
  const results = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) results.push(...walkDir(full, ext));
    else if (extname(full) === ext) results.push(full);
  }
  return results;
}

// ---- Checks ----
const errors = [];

// Check 1: No JSDoc comments in electron dist
const electronDist = join(ROOT, "packages/electron/dist");
for (const file of walkDir(electronDist)) {
  const content = readFileSync(file, "utf-8");
  if (/\/\*\*[\s\S]*?\*\//g.test(content)) {
    errors.push(`[JSDoc] ${file} contains JSDoc comments — not minified`);
  }
}

// Check 2: No long descriptive function names in electron dist
// (minified code uses short names like "function a()", "function e()")
for (const file of walkDir(electronDist)) {
  const content = readFileSync(file, "utf-8");
  // Match exported function/class names that are multi-word camelCase or long
  const longNames = content.match(
    /(?:export\s+(?:function|class|const|let|var)\s+)[A-Z][a-zA-Z]{15,}/g
  );
  if (longNames && longNames.length > 0) {
    errors.push(
      `[Naming] ${file} has long identifiers: ${longNames.slice(0, 3).join(", ")}`
    );
  }
}

// Check 3: No JSDoc comments in shared dist
const sharedDist = join(ROOT, "packages/shared/dist");
for (const file of walkDir(sharedDist)) {
  const content = readFileSync(file, "utf-8");
  if (/\/\*\*[\s\S]*?\*\//g.test(content)) {
    errors.push(`[JSDoc] ${file} contains JSDoc comments — not minified`);
  }
}

// Check 4: backend bundle should be minified (single line or very long lines)
const backendBundle = join(ROOT, "packages/backend/dist-bundle/backend.js");
if (existsSync(backendBundle)) {
  const content = readFileSync(backendBundle, "utf-8");
  const lines = content.split("\n");
  const avgLineLen = content.length / lines.length;
  if (avgLineLen < 200) {
    errors.push(
      `[Minify] ${backendBundle} avg line length ${avgLineLen.toFixed(0)} < 200 — may not be minified`
    );
  }
} else {
  errors.push(`[Missing] ${backendBundle} does not exist — run build:bundle first`);
}

// Check 5: No .map files
for (const dir of [
  join(ROOT, "packages/electron/dist"),
  join(ROOT, "packages/shared/dist"),
  join(ROOT, "packages/backend/dist-bundle"),
  join(ROOT, "packages/frontend/dist"),
]) {
  for (const file of walkDir(dir, ".map")) {
    errors.push(`[SourceMap] ${file} exists — should be excluded`);
  }
}

// Check 6: No sourceMappingURL references
for (const dir of [
  join(ROOT, "packages/electron/dist"),
  join(ROOT, "packages/shared/dist"),
  join(ROOT, "packages/backend/dist-bundle"),
]) {
  for (const file of walkDir(dir)) {
    const content = readFileSync(file, "utf-8");
    if (content.includes("sourceMappingURL")) {
      errors.push(`[SourceMapRef] ${file} references sourceMappingURL`);
    }
  }
}

// ---- Report ----
if (errors.length === 0) {
  console.log("[check-obfuscation] ✅ All checks passed — code is properly obfuscated");
  process.exit(0);
} else {
  console.error(`[check-obfuscation] ❌ ${errors.length} check(s) failed:`);
  for (const e of errors) console.error(`  - ${e}`);
  process.exit(1);
}
```

### 集成到构建脚本

1. **`scripts/build_exe.bat`**：在 Step 6（package）之前插入

   ```bat
   echo [5.5/6] Checking code obfuscation...
   node scripts/check-obfuscation.mjs
   if errorlevel 1 (
       echo [ERROR] Code obfuscation check failed. See errors above.
       echo         Run 'npm run build:bundle -w packages/electron' and 'npm run build:bundle -w packages/shared'
       pause
       exit /b 1
   )
   ```

2. **`scripts/build_exe.sh`**：在 Step 7（package）之前插入

   ```bash
   echo "[6.5/7] Checking code obfuscation..."
   node scripts/check-obfuscation.mjs
   ```

3. **也可单独运行**：`node scripts/check-obfuscation.mjs`

---

## 执行顺序总览

| 步骤 | 改动 | 涉及文件 |
|---|---|---|
| 1 | 新建 electron esbuild 打包脚本 | `packages/electron/scripts/build-bundle.ts` |
| 2 | 修改 electron package.json | `packages/electron/package.json` |
| 3 | 新建 shared esbuild 打包脚本 | `packages/shared/scripts/build-bundle.ts` |
| 4 | 修改 shared package.json | `packages/shared/package.json` |
| 5 | backend bundle 增加 drop: ["console"] | `packages/backend/scripts/build-bundle.ts` |
| 6 | 新增混淆检查脚本 | `scripts/check-obfuscation.mjs` |
| 7 | 修改 Windows 构建脚本 | `scripts/build_exe.bat` |
| 8 | 修改 Linux 构建脚本 | `scripts/build_exe.sh` |
| 9 | 修改 dev 构建脚本 | `scripts/build_dev_exe.bat` |
| 10 | Windows 上构建 + 混淆检查验证 | 运行 `build_exe.bat` |

---

## 验证清单

在 Windows 上完成构建后，手动检查：

1. `resources/app/packages/electron/dist/main.js` — 无 JSDoc 注释、变量名缩短
2. `resources/app/packages/shared/dist/schemas/map.js` — 无 JSDoc 注释
3. `resources/backend/backend.js` — 无 console.log 调用
4. 打包后 exe 功能正常（启动、聊天、地图、设置）
5. `node scripts/check-obfuscation.mjs` 通过
