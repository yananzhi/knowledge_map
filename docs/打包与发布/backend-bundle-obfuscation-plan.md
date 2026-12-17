# Backend Bundle 重度加固方案（javascript-obfuscator）

> 状态：方案文档，尚未实现。需要时按本文落地方可。
> 适用范围：仅 `packages/backend/dist-bundle/backend.js`（Electron 打包态产物）。
> 不影响：开发态（tsc `dist/`）、测试、server 模式（除非同样要求）。

## 1. 背景：为什么 esbuild 的 minify 偏弱

当前 backend 打包链路（`packages/backend/scripts/build-bundle.ts`）：

```
src/server-main.ts ─esbuild(bundle,minify,drop:console)─▶ dist-bundle/backend.js
```

- `minify: true` 只做**语法压缩 + 局部变量名缩短**。
- `drop: ["console"]` 去掉 console 调用。
- `sourcemap: false`（已正确）。

**能力天花板**：esbuild 的设计哲学是"快 + 压缩"，**不做真正的代码混淆**——没有控制流扁平化、没有字符串加密、没有反调试。即便把 esbuild 所有开关拉满，bundle 里仍保留：

- 7356+ 处明文中文 system prompt / agent 指令字符串（grep `你是|你的任务|必须|不允许` 直接命中）
- 完整的函数结构、控制流、调用关系
- 明文的 LLM 工具定义、schema 名称

具备逆向能力的人花几小时就能还原业务逻辑。这是 esbuild 的能力上限，不是配置问题。

**目标**：在 esbuild bundle 之后接入 `javascript-obfuscator`，把高价值字符串加密、控制流扁平化，让"随手翻看"和"认真逆向"的成本都显著上升。

## 2. 选型：为什么是 javascript-obfuscator

| 候选 | 是否选 | 理由 |
|---|---|---|
| **javascript-obfuscator** | ✅ 选 | 开源免费、社区主流、Node API 可编程、支持 ESM target、可与 esbuild 串联 |
| terser | ❌ | 本质是 minifier，能力与 esbuild minify 重叠，无字符串加密 / 控制流扁平化 |
| jscrambler / 商业方案 | ❌（暂） | 收费、需企业授权，本项目暂不需要这个级别 |
| bytenode（V8 字节码） | ❌ | 跨 Node 版本不稳定，Electron 内置 Node 升级会失效；V8 字节码也可被反编译，性价比低 |

## 3. 技术约束已确认（可行性前提）

落地方案前已确认以下约束，均不与 obfuscator 冲突：

- ✅ bundle 是**纯 JS**，无 native addon 进入产物（fsevents / rollup / iconv-corefoundation 是开发依赖，已被 `electron-builder.yml` 排除，不进 bundle）。
- ✅ 代码中**无 `eval()` / `new Function()`** 动态代码执行（已 grep 确认）。
- ✅ bundle 为 **ESM 格式**（`format: "esm"`），javascript-obfuscator 通过 `target: "browser"` 或显式配置可处理 ESM。
- ⚠️ bundle 顶部有 **`createRequire` banner**（`import{createRequire}from"module";const require=createRequire(import.meta.url);`）——obfuscator 不得破坏顶层 ESM import 语义，需保留 banner 或在 obfuscator 之后重新注入。
- ⚠️ `check-unrendered-latex.js` 是**独立 companion 文件**（运行时 `page.addScriptTag` 加载），不在 esbuild bundle 内，**不需要**也**不应该**混淆（混淆会破坏 Electron renderer 沙箱加载）。
- ⚠️ `guard.config.ini` 是 **INI 明文配置**，运行时由 `guard-config.ts` 读取。obfuscator 管不到它。若 guard 阈值算敏感业务逻辑，需单独处理（见 §6）。

## 4. 落地方案

### 4.1 新增依赖

```bash
cd packages/backend
npm install -D javascript-obfuscator
```

`javascript-obfuscator` 仅作 devDependency，不进打包产物（`electron-builder.yml` 的 `extraResources` 没有显式列入它，且 `node_modules` 复制时未排除——需确认它不会被复制进 `Resources/node_modules`，见 §5 风险 3）。

### 4.2 改造 build-bundle.ts

在现有 esbuild 步骤之后，增加一步 obfuscate。整体流程变为：

```
src/server-main.ts
  ──[Step 1: esbuild bundle]──▶ dist-bundle/backend.js        (minified, ESM)
  ──[Step 2: obfuscate]───────▶ dist-bundle/backend.js (覆盖)  (混淆后)
  ──[Step 3: copy companion]─▶ check-unrendered-latex.js + guard.config.ini
```

核心改动（伪代码，落地时按实际 API 写）：

```typescript
import JavaScriptObfuscator from "javascript-obfuscator";

// ... 现有 esbuild.build(...) 不变，产出 backend.js ...

// Step 2: obfuscate
const bundleSource = await fse.readFile(OUTFILE, "utf8");

// 关键：createRequire banner 是顶层 ESM import，不能被混淆器塞进函数体。
// 方案 A（推荐）：把 banner 从 esbuild 移除，obfuscate 之后再 prepend。
// 方案 B：让 obfuscator 识别并保留顶层 import（identifierNamesGenerator 不动 import 绑定）。
// 这里采用方案 A，最稳。
const BANNER = 'import{createRequire}from"module";const require=createRequire(import.meta.url);';

const obfuscationResult = JavaScriptObfuscator.obfuscate(bundleSource, {
  // --- 目标平台 ---
  target: "browser",          // ESM 输出；"node" 也可，但 browser 对 ESM 兼容性更稳，需实测
  // --- 字符串加密（最高价值，挡住 grep 明文 prompt）---
  stringArray: true,                  // 把字符串抽到数组
  stringArrayEncoding: ["base64"],    // 或 ["rc4"] 更强但更慢
  stringArrayThreshold: 0.75,         // 75% 的字符串进入数组
  stringArrayWrappersCount: 2,
  stringArrayWrappersChainedCalls: true,
  stringArrayWrappersParametersMaxCount: 4,
  stringArrayWrappersType: "function",
  // --- 控制流扁平化（挡住"读函数逻辑"）---
  controlFlowFlattening: true,
  controlFlowFlatteningThreshold: 0.5,  // 0.5 是性能/强度的平衡点，别拉到 1
  // --- 死代码注入 ---
  deadCodeInjection: true,
  deadCodeInjectionThreshold: 0.2,
  // --- 变量名混淆 ---
  identifierNamesGenerator: "hexadecimal",  // 比 mangled 更不可读
  renameGlobals: false,        // ⚠️ false！ESM 顶层 export/import 名不能改
  // --- 自我防御 ---
  selfDefending: false,        // ⚠️ 建议先 false。开启后碰到 beautifier 会自杀，
                               //   但会和 Electron 的某些调试行为冲突，需充分测试
  debugProtection: false,      // 同上，先关
  // --- 格式 ---
  compact: true,
  // --- 不要动的 ---
  // transformObjectKeys: true  // 可选，会改写对象 key，注意 schema 字段名别被改
});

await fse.writeFile(OUTFILE, BANNER + obfuscationResult.getObfuscatedCode());
```

### 4.3 关键参数取舍说明

| 参数 | 推荐值 | 理由 |
|---|---|---|
| `stringArray` + `Encoding` | `true` / `base64` | **本方案的核心收益**——7356+ 处明文 prompt 字符串加密后 grep 不到，直接消除"业务逻辑泄漏"主载体 |
| `controlFlowFlattening` | `0.5` | 拉到 `1.0` 会让启动慢 2-3 倍，`0.5` 是公认平衡点 |
| `deadCodeInjection` | `0.2` | 体积会涨 30-50%，但能打散真实控制流；介意体积可关 |
| `renameGlobals` | **`false`** | ESM 顶层绑定不能改，改了必崩 |
| `selfDefending` / `debugProtection` | **先 `false`** | 与 Electron 调试 / V8 inspector 冲突风险高，先关，跑稳后再评估 |
| `target` | `"browser"` | ESM 输出兼容性更稳；落地时务必用 Node 20.19.1 实测，若报错改 `"node"` |

### 4.4 不混淆的东西（明确边界）

| 文件 | 处理 | 原因 |
|---|---|---|
| `dist-bundle/backend.js` | ✅ 混淆 | 主目标 |
| `dist-bundle/check-unrendered-latex.js` | ❌ 不混淆 | Electron renderer 沙箱 `page.addScriptTag` 加载，混淆可能破坏 |
| `dist-bundle/guard.config.ini` | ❌ 管不到 | INI 明文，obfuscator 不处理，见 §6 |
| 前端 `frontend/dist/assets/*.js` | ❌ 本方案不含 | 前端 bundle 是另一回事，需要单独评估（Vite 的 minify 同样偏弱） |

## 5. 风险与对策

1. **启动性能下降**：`controlFlowFlattening` + `deadCodeInjection` 会让 backend fork 启动变慢 100-500ms，运行时每次函数调用也有开销。**对策**：用 `node scripts/test.mjs smoke` 测启动时间，用 `test:real` 测 agent 端到端延迟，若回归超 20% 就调低 `controlFlowFlatteningThreshold`。

2. **错误可读性下降**：混淆后 stack trace 全是 `_0x1a2b3c`，排查线上问题极痛苦。**对策**：
   - 保留一份**未混淆**的 `dist-bundle/backend.js.map`（sourcemap）**只在内部存档，绝不打包**（`electron-builder.yml` 已排除 `*.map`）。
   - 落地时在 `build-bundle.ts` 里加一个开关：`OBFUSCATE=0` 环境变量跳过混淆，本地排查用未混淆版。

3. **`javascript-obfuscator` 误进打包产物**：它是 devDependency，但 `electron-builder.yml` 的 `extraResources` 复制 `node_modules` 时没显式排除它。**对策**：在 `extraResources` 的 filter 里加 `!javascript-obfuscator/**`（参考现有 `!typescript/**` / `!vite/**` 的写法）。

4. **ESM banner 被破坏**：`createRequire` 顶层 import 若被 obfuscator 塞进函数体或改名，整个 bundle 的 CJS interop 崩。**对策**：用 §4.2 的方案 A（banner 移出 esbuild、obfuscate 后 prepend），并在 verify-packaged-app.sh 里加一个启动冒烟。

5. **`transformObjectKeys` 误伤 schema 字段**：若开启，可能把 `data_version` / `node_id` 等对象 key 改写，导致 JSON 读写对不上。**对策**：默认不开；若要开，必须跑 `test:all` 验证数据 schema 读写。

6. **与 Electron asar / universal merge 冲突**：obfuscate 后 backend.js 是单文件，仍在 `extraResources` 里（asar 外），不触发 asar 完整性 / universal merge 问题。**对策**：仍需跑 `./scripts/verify-packaged-app.sh universal --build` 全链路验证。

## 6. 附：guard.config.ini 明文问题（独立于本方案）

`guard.config.ini`（2.4KB）以**明文 INI** 躺在 `Resources/backend/guard.config.ini`，运行时由 `guard-config.ts` 读取。它不在 esbuild bundle 内，obfuscator 管不到。

若 guard 阈值（步数上限、Loop Breaker 阈值等）算敏感业务逻辑，有两个方向：

- **方向 A（轻）**：把 guard 配置**内联进代码**（变成 `const GUARD_CONFIG = {...}` 常量），让它随 backend.js 一起被 obfuscator 处理。代价：改阈值要改代码、重新打包。
- **方向 B（重）**：保持 INI 但加密存储，运行时解密。代价：要写加解密 + 密钥管理，密钥放哪又是个新问题。

建议先做本方案的 backend.js 混淆，guard.config.ini 按需单独决策。

## 7. 落地验证清单

实现后，按顺序跑完才算通过：

```bash
# 1. 确认 Node 版本
node --version   # 必须 v20.19.1

# 2. 重新构建 backend bundle
cd packages/backend && npm run build:bundle

# 3. 确认产物
ls -lh dist-bundle/backend.js          # 体积应涨 30-60%
grep -c "你是" dist-bundle/backend.js   # 应为 0 或极小（字符串加密生效）

# 4. 全量编译 + smoke
cd /Users/lijun/workdir/knowledge_map
npm run build
node scripts/test.mjs smoke            # 必须全绿

# 5. 真实 LLM 端到端（验证 agent 路径没被混淆搞坏）
node scripts/test.mjs all

# 6. 打包态端到端（macOS only）
./scripts/verify-packaged-app.sh universal --build

# 7. 启动打包后的 app，确认 backend fork 正常起来
#    取消 ELECTRON_RUN_AS_NODE 后启动，看 backend.log 无报错
```

## 8. 不建议做的事

- ❌ 不要对前端 bundle 直接套 javascript-obfuscator。前端 bundle 体积已经 920KB，混淆后可能涨到 2MB+，影响首屏；且前端逻辑很多是 UI，敏感度低于 agent。前端要加固应单独评估（比如只混淆含 prompt 的 chunk）。
- ❌ 不要开 `selfDefending: true` / `debugProtection: true` 后直接发布。这两个会和 Electron 的 V8 inspector、DevTools、以及某些 LLM SDK 的内部行为冲突，必须先在真实打包 app 里跑通再开。
- ❌ 不要混淆后还保留 sourcemap 进产物。`electron-builder.yml` 已排除 `*.map`，但要确保 build-bundle.ts 不会把内部存档的 map 写到 `dist-bundle/` 里被一起打包。
