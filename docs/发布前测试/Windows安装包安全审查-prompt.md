# Windows 安装包安全审查 Prompt

请对 KnowledgeWorld v1.0.0 Windows 安装包进行安全审查。从两个维度检查：

## 1. 打包产物检查（dist-electron/win-unpacked/ 目录）

在 `d:\work_dir\knowledge_map\dist-electron\win-unpacked\` 下检查：

### 1.1 代码混淆检查
- `resources/app.asar`：用 `npx asar list resources/app.asar` 列出内容，检查 `packages/electron/dist/main.cjs` 是否被 esbuild minify（混淆）
- `resources/backend/backend.js`：检查是否被 esbuild 打成单文件 minified bundle（混淆）
- `resources/app.asar/packages/shared/dist/index.js`：检查是否被 esbuild minify（混淆）
- **如果发现源码级别的 .ts 文件或未混淆的 .js 文件被打进 asar，报告为问题**

### 1.2 不该打包的内容检查
- 设计文档：搜索 `docs/` 目录是否被打进包里（asar 内或 resources 下不应有 docs/）
- 测试用例：搜索 `*.test.ts`、`*.test.tsx`、`*.spec.*`、`test-cases/`、`test-real/` 是否被打进包里
- plan/ 目录：搜索 `plan/` 是否被打进包里
- 开发脚本：搜索 `scripts/` 是否被打进包里（build 脚本、test 脚本等不应出现在产物中）
- .map 文件：搜索 `*.map` 是否被打进包里（source map 不应发布）
- .ts 源文件：搜索 `*.ts` 是否被打进包里（除 preload.js 等必要文件外）
- TypeScript 定义：搜索 `*.d.ts`、`*.tsbuildinfo` 是否被打进包里
- 大型 dev-only 包：检查 node_modules 下是否有 playwright、vitest、vite、esbuild、@types 等开发依赖被打进包里

### 1.3 API Key / 密钥泄漏检查
- 搜索所有 .js/.cjs/.json 文件中的 `api_key`、`apiKey`、`API_KEY`、`secret`、`password`、`token`、`authorization` 关键词
- 搜索 `sk-`、`ghp_`、`AKIA` 等常见密钥前缀
- 检查 `.env` 文件是否被打进包里
- 检查 `config.json` 模板/默认值是否包含真实 API Key
- 检查 `app-update.yml` 中的 URL 是否泄露内部信息

### 1.4 结构完整性检查
- 必须存在的文件：`app.asar`、`resources/backend/backend.js`、`resources/preload.js`、`resources/app-update.yml`、`resources/icon.png`
- 必须存在的目录：`resources/app.asar.unpacked/packages/frontend/dist/`（前端静态文件必须在 asar 外）
- 检查 `resources/seed/` 目录是否存在（首次运行种子数据）
- 检查 `node_modules/@knowledge-world/shared/package.json` 和 `node_modules/@knowledge-world/shared/dist/` 是否存在（workspace 包的真实拷贝，不是断链 symlink）

## 2. 打包流程检查（配置文件层面）

### 2.1 electron-builder.yml 检查
- 读取 `packages/electron/electron-builder.yml`
- 检查 `files` 白名单是否合理（不应包含 docs/、plan/、scripts/、test-*、*.map、*.ts）
- 检查 `extraResources.filter` 的排除规则是否充分（是否排除了 .cache、test*、*.md、*.map、*.ts、*.d.ts、开发依赖包等）
- 检查 `asarUnpack` 是否正确（preload.js 和 frontend/dist 必须在 asar 外）

### 2.2 build-bundle.ts 检查（electron 包）
- 读取 `packages/electron/scripts/build-bundle.ts`
- 检查 esbuild 配置：是否 minify（混淆）、是否 tree-shaking、是否排除 dev 依赖
- 检查是否有 `--keep-names` 或其他降低混淆度的选项

### 2.3 build-bundle.ts 检查（backend 包）
- 读取 `packages/backend/scripts/build-bundle.ts`
- 检查 backend bundle 是否 minified + 混淆

### 2.4 build-bundle.ts 检查（shared 包）
- 读取 `packages/shared/scripts/build-bundle.ts`
- 检查 shared schemas 是否 minified

### 2.5 检查 scripts/check-obfuscation.mjs
- 读取 `scripts/check-obfuscation.mjs`
- 理解其检查逻辑，确认打包流程中混淆检查是否覆盖关键文件

### 2.6 检查 .gitignore 和发布流程
- 确认 `releases.json` 中的 SHA512 是否与 latest.yml 中的一致
- 确认 latest.yml 的 sha512 字段与实际 setup.exe 文件的 SHA512 匹配

## 输出格式

请按以下格式输出审查结果：

```
## 审查结果摘要

### ✅ 通过项
- [列出确认安全的项]

### ⚠️ 警告项（非阻塞，但建议改进）
- [列出值得注意但不影响发布的项]

### ❌ 问题项（阻塞发布，必须修复）
- [列出必须修复的安全问题]

## 详细检查日志
[每个检查项的具体发现]
```

重点关注：混淆是否到位、是否有设计文档/测试/密钥泄漏、node_modules 是否精简到只含运行时必要依赖。
