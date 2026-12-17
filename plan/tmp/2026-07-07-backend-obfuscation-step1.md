# Backend Bundle 多档位混淆 — Step 1 落地计划

> 范围：仅 Step 1（落地可切换混淆能力 + 编译/smoke 通过）。
> Step 2（4 档打包对照）的详细计划在本步完成、拿到真实产物后再写。
> 对应方案文档：`docs/打包与发布/backend-bundle-obfuscation-plan.md`

## Context（为什么做）

esbuild minify 只做语法压缩 + 局部变量名缩短，不做真正的代码混淆：bundle 里仍保留 7356+ 处明文中文 system prompt / agent 指令字符串，函数结构、控制流、调用关系完整，逆向成本很低。这是 esbuild 的能力上限，不是配置问题。

目标：在 esbuild bundle 之后接入 `javascript-obfuscator`，用环境变量 `OBFUSCATE_LEVEL=none|light|medium|heavy` 切换 4 档混淆强度，为 Step 2 的"4 档打包大小对照实验"提供可切换的工程能力。

## 探索阶段已确认的关键事实（修正方案文档的几处假设）

1. **`javascript-obfuscator` 已装好** —— `packages/backend/package.json` devDependencies 已有 `"javascript-obfuscator": "^5.4.3"`，无需再 `npm install`。
2. **electron-builder.yml 已是白名单模式** —— `extraResources` 逐条列出 `from: node_modules/xxx`，没有 `from: node_modules` + `**/*` 全量复制。`javascript-obfuscator` 不在 esbuild `external`（external 只有 playwright），不在白名单条目里，**根本不会被复制进打包产物**。方案文档 §5 风险 3"误进产物"的担心不成立，**不需要加 `!javascript-obfuscator/**` 排除项**。
3. **smoke 套件不跑 `build:bundle`** —— `scripts/test.mjs` 的 smoke 跑 shared/backend/frontend/electron/audit，全是 tsc 的 dist/，**不碰混淆产物**。所以 smoke 全绿 ≠ 混淆后 backend.js 能跑。Step 1 只能用 `node --check` 做语法兜底，运行时验证留到 Step 2。
4. **check-node-modules-consistency.mjs 不受影响** —— 它从 build-bundle.ts 的 `external` 数组推导白名单。我不改 external（还是 playwright），白名单不变，audit 套件照过。
5. **guard-config.ts 有完整 DEFAULTS fallback**（`guard-config.ts:199-213`）—— 打包态根本没拷 guard.config.ini（yml filter 只列 backend.js + check-unrendered-latex.js），打包态跑内联 DEFAULTS。这是现状，不是 bug。方案 §6 方向 A（内联）已部分实现。**Step 1 不动 guard.config.ini**。
6. **backend 和 electron 是两个独立 build-bundle.ts** —— 我只改 backend 的，`OBFUSCATE_LEVEL` 只在 backend build-bundle.ts 里读，不误伤 electron 主进程 main.cjs。
7. **根 package.json 无 scripts 字段** —— CLAUDE.md 说的"根目录 npm run build"过时。全量编译用 `npm run build -w packages/{shared,backend,frontend}` 分包跑，或直接用 build_exe.bat 的 Step 2-5。
8. **check-obfuscation.mjs 已存在且在打包流程调用** —— 它的 backend 检查只看"平均行长 ≥ 200"。混淆后行长只会更长，不会失败。但它不在 smoke 里，Step 1 单独跑一次确认。

## 改动清单

### 改动 1：`packages/backend/scripts/build-bundle.ts`（核心）

重构成"esbuild → (可选)obfuscate → prepend banner → 验证"四步流程。

**档位参数表**（按用户描述的轻/中/重 + none）：

| 档位 | stringArray | stringArrayEncoding | controlFlowFlattening | deadCodeInjection | identifierNamesGenerator | 预期体积 |
|---|---|---|---|---|---|---|
| none | — | — | — | — | — | 基准（仅 esbuild minify） |
| light | true | `["none"]` | false | false | `hexadecimal` | +15~30% |
| medium | true | `["base64"]` | false | `true (0.2)` | `hexadecimal` | +50~150% |
| heavy | true | `["rc4"]` | `true (0.5)` | `true (0.2)` | `hexadecimal` | +300%+ |

**所有档位共用**（安全约束，不可变）：
- `target: "browser"`（ESM 输出兼容性，落地用 v20.19.1 实测）
- `compact: true`
- `renameGlobals: false`（ESM 顶层绑定不能改，改了必崩）
- `selfDefending: false`、`debugProtection: false`（与 Electron 调试/V8 inspector 冲突，先关）
- `transformObjectKeys: false`（避免误伤 schema 字段名如 data_version、node_id）
- `stringArrayThreshold: 0.75`、`stringArrayWrappersCount: 2`、`stringArrayWrappersChainedCalls: true`

**banner 处理（方案 A，最稳）**：
- 把 `createRequire` banner **从 esbuild 配置移除**
- esbuild 产出"纯逻辑"bundle（无顶层 import，因为依赖全 inline，唯一外部 import 是 createRequire）
- 混淆器处理纯逻辑 bundle（不会碰到 ESM 顶层 import 语义）
- 混淆完成后 **prepend** banner：`'import{createRequire}from"module";const require=createRequire(import.meta.url);'`
- none 档也走同一流程（移除 banner → esbuild → prepend banner），只是跳过 obfuscate，保证 4 档流程一致、none 行为不变

**新增产物验证**（混淆后、写回 OUTFILE 之后）：
- `node --check dist-bundle/backend.js` 语法验证（ESM，Node 20+ 支持 --check）
- 打印体积（MB）
- 打印明文 grep 命中数：`grep -c "你是\|你的任务\|必须\|不允许"` —— none 应有命中，light 减少，medium/heavy 应为 0 或极小（验证 stringArray 生效）

**companion 文件拷贝**：不变（check-unrendered-latex.js、guard.config.ini 仍 copy 到 dist-bundle/）。

**实现要点**：
- 读 `process.env.OBFUSCATE_LEVEL`，校验值 ∈ {none,light,medium,heavy}，非法值报错退出（不静默 fallback，避免 Step 2 对照实验里档位设错却不知道）
- 默认值 `none`（向后兼容，不设环境变量时行为与现状一致）
- `import JavaScriptObfuscator from "javascript-obfuscator"` 顶层静态 import

### 不改的东西（明确边界）

| 文件 | 处理 | 原因 |
|---|---|---|
| `packages/electron/electron-builder.yml` | ❌ 不改 | 白名单模式天然不复制 javascript-obfuscator；backend.js 路径/文件名不变；`!**/*.map` 已在 files 里 |
| `packages/electron/scripts/build-bundle.ts` | ❌ 不改 | electron 主进程 bundle 独立，不在本方案范围 |
| `scripts/check-node-modules-consistency.mjs` | ❌ 不改 | external 不变，白名单不变 |
| `scripts/check-obfuscation.mjs` | ❌ 不改 | backend 检查只看平均行长，混淆后更长安行 |
| `check-unrendered-latex.js` | ❌ 不混淆 | companion，不进 esbuild bundle |
| `guard.config.ini` | ❌ 不动 | 打包态用 DEFAULTS fallback，独立决策 |
| 前端 bundle | ❌ 不含 | 方案 §8 明确不做 |

## 关键文件

- `packages/backend/scripts/build-bundle.ts`（唯一改动文件）
- `packages/backend/package.json`（仅确认依赖已存在，不改）
- `packages/backend/src/agents/guard-config.ts`（只读参考，确认 fallback 逻辑）
- `scripts/check-obfuscation.mjs`（只读参考，确认 backend 检查逻辑）
- `scripts/test.mjs`（只读参考，确认 smoke 不跑 build:bundle）

## Step 1 验证清单（退出标准）

前置：`node --version` 必须显示 v20.19.1。

1. **4 档各自 build:bundle 通过**：对 none/light/medium/heavy 各跑一次
   `OBFUSCATE_LEVEL=xxx npm run build:bundle -w packages/backend`（Windows bash: `OBFUSCATE_LEVEL=xxx npm run build:bundle -w packages/backend`）
   - 产物 `packages/backend/dist-bundle/backend.js` 存在
   - `node --check packages/backend/dist-bundle/backend.js` 退出码 0（语法 OK）
   - 记录体积、grep 明文命中数，4 档形成对比（none 有命中，heavy 为 0）

2. **全量编译通过**：
   ```
   npm run build -w packages/shared
   npm run build -w packages/backend
   npm run build -w packages/frontend
   npm run build:bundle -w packages/electron
   ```
   全绿（等价于 build_exe.bat 的 Step 2-5）。

3. **smoke 全绿**：`node scripts/test.mjs smoke`
   - 注意：smoke 不验证混淆产物，只证明源码/配置没改坏。

4. **check-obfuscation 全绿**：`node scripts/check-obfuscation.mjs`
   - 确认混淆后仍过这个检查（为 Step 2 打包铺路）。需对 4 档各跑一次确认。

5. **档位非法值报错**：`OBFUSCATE_LEVEL=invalid npm run build:bundle -w packages/backend` 应非零退出并报错。

## 已知风险与对策

1. **`node --check` 对 ESM 顶层 import**：banner prepend 后 backend.js 顶部有 `import{createRequire}from"module"`。Node 20 的 `--check` 支持 ESM 语法检查。若实测报错，备选：用 esbuild `transform` 做语法校验，或临时去掉 banner 后 --check 再加回。实现时验证。
2. **混淆后运行时能否起来**：Step 1 无法验证（smoke 不跑 bundle，server-main.ts 顶层 await 启动 server 不能直接 node 跑）。这是 Step 1 的固有边界，运行时验证是 Step 2 的事。诚实承认，不假装覆盖。
3. **heavy 档启动性能**：rc4 + 控制流扁平化会让 backend fork 启动变慢。Step 1 不测启动时间（属于运行时，Step 2 验证），但 build:bundle 本身的混淆耗时会在控制台打印。
4. **banner prepend 后的 CJS interop**：createRequire 是 bundle 内 CJS 依赖互操作的关键。prepend 后语法对，但运行时 require 能否解析需 Step 2 打包后启动验证。Step 1 用 --check 兜底语法。

## 不在 Step 1 范围

- 4 档 Windows 打包对照、包大小记录、归档（→ Step 2）
- 打包后启动 app 看 backend.log（→ Step 2）
- guard.config.ini 内联加密决策（独立议题）
- 前端 bundle 混淆（方案 §8 明确不做）
- selfDefending / debugProtection 开启评估（方案明确先关，Step 2 跑稳后再议）

## Step 1 完成后

停下来，把 4 档的体积/grep 命中/build 耗时贴给旬飞确认混淆实际生效，再开 Step 2 的详细 plan（依赖 Step 1 真实产物，现在写是瞎猜）。
