# 把 git commit ID 打包进软件并对外暴露

> 同步副本，主计划见 .claude/plans/quiet-discovering-teacup.md

## Context

目前软件打包/服务启动后，无法从运行时得知它对应哪次 git 提交。线上排查问题时只能靠包名猜测，不可靠。

需求：把 git commit ID（+ version + 构建时间）在**打包时**注入软件，运行时通过 **HTTP GET 接口**对外暴露，并在前端**设置面板的"关于"区**展示。Electron 打包态和 server 启动态都要支持（双模式不可互伤）。

## 决策（已与用户确认）

- 注入方式：编译期 esbuild `define` 注入全局常量
- 展示位置：设置面板 SettingsPanel 新增"关于"区（紧邻"法律与隐私"区）
- 接口返回：`{ commit, version, buildTime }`

## 改动清单

1. 新增 `packages/backend/scripts/git-info.ts`：`getGitBuildInfo()` 用 spawnSync 跑 git rev-parse，fallback "unknown"
2. 改 `packages/backend/scripts/build-bundle.ts`：esbuild `define` 注入 `__BUILD_COMMIT__`/`__BUILD_VERSION__`/`__BUILD_TIME__`
3. 新增 `packages/backend/src/build-info.ts`：运行时访问器 + `typeof !== "undefined"` 守卫（dev fallback "dev"）
4. 新增 `packages/backend/src/routes/build-info-routes.ts`：`GET /api/commit-id` 返回 BUILD_INFO
5. 改 `packages/backend/src/app.ts`：注册路由（与现有路由注册区一致）
6. 改 `packages/frontend/src/components/SettingsPanel/SettingsPanel.tsx`：在"法律与隐私"区上方加"关于"区，fetch /api/commit-id
7. 改 `packages/electron/scripts/build-bundle.ts`：同步 define 注入（留扩展点，本次不消费）

## 验证

- `npm run build` + `npm run build -w packages/electron` 全绿
- dev：`curl /api/commit-id` 返回全 "dev"
- 打包态：grep backend.js 应见 commit 字面量、无 `__BUILD_COMMIT__` 残留
- 前端设置面板"关于"区显示版本/commit/构建时间
- `node scripts/test.mjs smoke` 全绿
- `node scripts/check-node-modules-consistency.mjs` 一致
