# Debug 页三连击入口 + DEBUG_TOKEN 配置

## Context（为什么改）

用户两个诉求：
1. 配置 `DEBUG_TOKEN=test1234`。
2. 设置页底部「关于」标题**三连击**自动打开 Debug 页。

现状摸查：
- Debug 页 [DebugPage.tsx](../../packages/frontend/src/pages/DebugPage.tsx) 在 [index.tsx:44](../../packages/frontend/src/index.tsx#L44) 经 `pathname` 末尾 `/debug` 识别，**独立挂载**（无 Layout / 无鉴权 / 无 DeviceContext）。token 解析：`?token=` URL 参数 → `sessionStorage("kw-debug-token")`，无 token 显示提示页。
- 后端 [debug-routes.ts](../../packages/backend/src/routes/debug-routes.ts) 的 `/api/debug/*` 全由 `process.env.DEBUG_TOKEN` 把关（[L38](../../packages/backend/src/routes/debug-routes.ts#L38)），**未配置全 403**。该组路由在 [app.ts:85](../../packages/backend/src/app.ts#L85) 被**显式豁免 cookie 鉴权**（设计上可不登录 App 打开，token 是唯一门禁）。
- env 加载：[config.ts:6-9](../../packages/backend/src/config.ts#L6-L9) `dotenv.config({ path: monorepoRoot/.env })` —— 从**仓库根 `.env`** 加载。根目录目前只有 `.env.example`（且无 `DEBUG_TOKEN` 项），无真实 `.env`。`.env` 已被 gitignore。
- 「关于」标题在 [AboutSection.tsx:23](../../packages/frontend/src/components/SettingsPanel/AboutSection.tsx#L23) `{t("settings.about")}`，由 [SettingsPanel.tsx:913](../../packages/frontend/src/components/SettingsPanel/SettingsPanel.tsx#L913) 渲染。AboutSection 现为**纯展示组件**。
- transport：桌面+服务器**两端都走 `HttpTransport`**（旧 ElectronTransport 已废弃），新增 `_url` 请求自动双模式兼容，无需注册 IPC handler。`getDefaultBaseUrl()` 桌面返回 `http://localhost:3001`，服务器返回 `""`。
- Electron `setWindowOpenHandler`（[main.ts:121-128](../../packages/electron/src/main.ts#L121-L128)）放行 `http(s)://` URL 走 `shell.openExternal`，故桌面端 `window.open("http://localhost:3001/debug?token=...")` 会在系统浏览器打开。
- 前端**无 toast 机制**。

核心难点：**前端不知道 `DEBUG_TOKEN`**。三连击只打开 `/debug` 会落到「未提供 token」提示页。用户已选方案 A：**新增 cookie 鉴权接口下发 token**。

## 安全关键约束

token 下发端点**绝不能落在 `/api/debug/` 前缀**下——那会被 app.ts preHandler 豁免 cookie 鉴权，变成任何人可取。必须用 `/api/debug-token`（不在豁免清单），由 cookie 鉴权保护（已登录才能拿）。debug 接口全只读，已登录用户拿 token 可接受。

## 改动清单

### 1. 后端：新增 cookie 鉴权的 token 下发端点

**新文件** `packages/backend/src/routes/debug-token-routes.ts`：
```ts
import type { FastifyPluginCallback } from "fastify";

/**
 * GET /api/debug-token -> { token: string | null }
 *
 * Issues the DEBUG_TOKEN to already-authenticated sessions, so the in-app
 * "triple-click 关于" shortcut can open /debug?token=... without the user
 * typing the secret. Path is deliberately NOT under /api/debug/ — that prefix
 * is exempt from cookie auth (app.ts preHandler); this endpoint must stay
 * cookie-gated so only logged-in users get the token. Debug endpoints are
 * read-only, so handing the token to an authenticated user is acceptable.
 */
export const debugTokenRoutes: FastifyPluginCallback = (app, _opts, done) => {
  app.get("/api/debug-token", async () => {
    const token = process.env.DEBUG_TOKEN;
    return { token: token && token.length > 0 ? token : null };
  });
  done();
};
```

**改** `packages/backend/src/app.ts`：import `debugTokenRoutes` + `await app.register(debugTokenRoutes);`（紧邻 `buildInfoRoutes` 注册处）。

**测试** `packages/backend/src/routes/debug-token-routes.test.ts`（TDD，先写）：
- `DEBUG_TOKEN` 设置时 → `{ token: "<值>" }`
- 未设置时 → `{ token: null }`
- 用 `app.inject`，plugin 级测试（模板参考 [debug-routes.test.ts](../../packages/backend/src/routes/debug-routes.test.ts)）。注意 set/restore `process.env.DEBUG_TOKEN` 避免污染其他用例。

### 2. 前端：API 封装

**改** `packages/frontend/src/services/api/debug.ts` 末尾增加：
```ts
/** Fetch the backend DEBUG_TOKEN for the in-app triple-click shortcut.
 *  Cookie-auth-gated (not under /api/debug/). Returns null when unset. */
export async function apiGetDebugToken(transport: Transport = defaultTransport()): Promise<{ token: string | null }> {
  return transport.request("debug-token", { _url: "/api/debug-token" }) as Promise<{ token: string | null }>;
}
```
走标准 transport，cookie 同源/localhost 自动携带，两端通用。

### 3. 前端：AboutSection 三连击 + SettingsPanel 触发

**改** `packages/frontend/src/components/SettingsPanel/AboutSection.tsx`（保持纯展示）：
- 新增可选 prop `onActivate?: () => void`。
- 「关于」标题 div 加 `onClick` 三连击检测：用 `useRef<number[]>` 存最近点击时间戳，每次点击 push `Date.now()` 并裁剪到 600ms 窗口内，长度 ≥ 3 → 调 `onActivate?.()` 并清空。1/2 次点击不触发。标题加 `userSelect: "none"` 避免连点选中文本。
- 纯展示边界：只做点击检测 + 调回调，**不**做网络/导航。
- 新增可选 prop `hint?: string | null` 用于渲染「未配置 DEBUG_TOKEN」之类的瞬态提示文案（由父组件控制）。

**改** `packages/frontend/src/components/SettingsPanel/SettingsPanel.tsx`：
- 传 `onActivate={handleOpenDebugDashboard}` 与 `hint`。
- `handleOpenDebugDashboard`：
  ```ts
  const { token } = await apiGetDebugToken();
  if (token) {
    window.open(getDefaultBaseUrl() + "/debug?token=" + encodeURIComponent(token), "_blank", "noopener");
  } else {
    setHint("DEBUG_TOKEN 未配置，无法打开 Debug 页"); // 几秒后自清
  }
  ```
- 无 toast → 用瞬态 inline state 文案（setTimeout 几秒自清），避免 `alert` 阻塞。

**前端测试**（vitest + jsdom）：
- 三连击在窗口内 → 触发 `onActivate` 回调。
- 单击 / 双击 → 不触发。
- 间隔 > 600ms 的三次点击 → 不触发（重置）。

### 4. ENV 配置

- **根 `.env`**（gitignored，本地）：新增 `DEBUG_TOKEN=test1234`（文件不存在则创建；保留已有内容）。
- **根 `.env.example`**（进 git，模板）：补注释 + `DEBUG_TOKEN=test1234`，说明三连击入口 + 未配置则调试接口全 403。

## 关键文件

- 新增：`packages/backend/src/routes/debug-token-routes.ts` + `.test.ts`
- 改：`packages/backend/src/app.ts`、`packages/frontend/src/services/api/debug.ts`、`packages/frontend/src/components/SettingsPanel/AboutSection.tsx`、`packages/frontend/src/components/SettingsPanel/SettingsPanel.tsx`、根 `.env`、根 `.env.example`
- 前端测试：AboutSection 三连击行为测试（新增 `AboutSection.test.tsx` 或并入现有 settings 测试）

## 双模式 / 跨平台

- transport 两端走 HttpTransport，新 `_url` 请求自动兼容桌面+服务器。
- 桌面：`window.open("http://localhost:3001/debug?token=...")` → `setWindowOpenHandler` → `shell.openExternal`（系统浏览器）✅
- 服务器：`getDefaultBaseUrl()=""` → `window.open("/debug?token=...")` → 同源新标签 ✅
- token 端点 cookie 鉴权：两端同源，cookie 自动携带 ✅
- 双端 UI：AboutSection 是共用组件，三连击两端都生效 ✅

## 验证

1. 全量编译：
   ```bash
   npm run build -w @knowledge-world/shared && npm run build -w @knowledge-world/backend && npm run build -w @knowledge-world/frontend
   ```
2. `node scripts/test.mjs smoke` 必须全绿（含新增后端 debug-token-routes 测试 + 前端三连击测试）。
3. 手动：start app → 设置页「关于」三连击 → Debug 页在新标签打开且有实时数据；`DEBUG_TOKEN` 未配置时显示提示文案。
4. 回归：`/api/debug/*` 仍由 token 把关、未登录拿不到 `/api/debug-token`（cookie 鉴权未破坏）。
