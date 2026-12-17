# Electron 局域网访问功能 — 详细执行计划

> **日期**：2026-06-16
> **状态**：待实施
> **范围**：Phase 1 — 架构迁移（Electron 模式下启动 HTTP 端口，局域网浏览器可访问）

---

## 1. Context：为什么做 + 做什么

### 当前状态

Electron 桌面端使用 **IPC 模式**：前端通过 `ElectronTransport`（`ipcRenderer.invoke`/`webContents.send`）与主进程内的后端服务通信。**不开放任何 HTTP 端口**，局域网设备无法访问。

### 目标状态

Electron 启动时，**fork 一个独立的 Fastify HTTP 子进程**，监听 `localhost:3001`（或用户指定端口）。局域网内其他设备通过 `http://<PC-IP>:3001` 用浏览器访问。桌面端前端改用 `HttpTransport("http://localhost:3001")` 替代 `ElectronTransport`。

### 这是 Phase 1 的意义

根据 [docs/架构/多端访问.md](../../docs/架构/多端访问.md)，Phase 1 完成后：
- 局域网设备可直接访问（同一 WiFi 下浏览器打开 `http://<PC-IP>:3001`）
- Phase 2（中继服务器远程访问）有了基础（中继只需透传 HTTP 请求）
- 废弃 `ElectronTransport`，前端统一走 `HttpTransport`，架构大幅简化

---

## 2. 架构变更总览

```
【当前架构】
  Electron 主进程
    ├── initServices() → 直接创建 MapService/ConfigService/ChatService/...
    ├── registerIpcHandlers() → ipcMain.handle 桥接到服务方法
    └── createWindow() → 前端用 ElectronTransport (IPC)

【目标架构】
  Electron 主进程
    ├── forkBackendProcess() → child_process.fork 启动 Fastify HTTP 子进程
    ├── 进程管理 → 监控子进程崩溃/退出，自动重启
    └── createWindow() → 前端用 HttpTransport("http://localhost:3001")

  Fastify HTTP 子进程（独立 Node 进程）
    ├── Fastify app.listen({ port: 3001, host: "0.0.0.0" })
    ├── 所有路由（map/chat/config/quiz/...）
    └── 与当前 server 模式完全相同
```

---

## 3. 改动清单

### 3.1 后端：新增「子进程入口」`packages/backend/src/server-main.ts`

当前 `index.ts` 是 `packages/backend/` 的默认入口，既做服务初始化又做 `app.listen()`。我们需要一个**可被 Electron fork 的独立入口**，功能与 `index.ts` 完全一致，但：
- 支持通过 `process.send()` 与父进程通信（生命周期信号）
- 端口/dataDir 等参数通过环境变量或 IPC 消息传入

**具体改动**：

```typescript
// packages/backend/src/server-main.ts
// 功能与 index.ts 完全一致
// 额外：
//   1. 监听 process.on('message') 接收父进程命令（如 shutdown）
//   2. 启动成功后 process.send({ type: 'ready', port }) 通知父进程
//   3. 端口/host 从环境变量 BACKEND_PORT / BACKEND_HOST 读取（与现有一致）
```

**设计决策**：不复用 `index.ts` 本身，而是新建 `server-main.ts`。原因：
- `index.ts` 已是 server 模式的入口，改它可能影响 `npm start` / `npm run dev`
- fork 入口需要进程间通信逻辑，不应与通用入口混合
- 但两者共享 100% 的路由注册逻辑——抽一个 `createApp()` 函数

**重构 `index.ts`**：

```typescript
// packages/backend/src/index.ts（重构后）
import { createApp } from "./app.js";

const app = await createApp({ dataDir: config.dataDir });
await app.listen({ port: config.port, host: "0.0.0.0" });

// packages/backend/src/app.ts（新建）
export async function createApp(options: { dataDir: string }): Promise<FastifyInstance> {
  const app = Fastify({ logger: true, bodyLimit: 50 * 1024 * 1024 });
  // ... 所有当前的初始化逻辑移入此处
  return app;
}

// packages/backend/src/server-main.ts（新建，fork 入口）
import { createApp } from "./app.js";
// 与 index.ts 调用 createApp() 完全一致
// 加上 process.send({ type: 'ready' }) 和 process.on('message', ...) 生命周期管理
```

### 3.2 后端：修改监听地址支持 `0.0.0.0`（局域网访问）

当前 server 模式已监听 `0.0.0.0`，但需要确保：

- **新增环境变量 `BACKEND_HOST`**：默认 `0.0.0.0`，允许用户配置为 `localhost`（仅本机访问）
- **Electron 模式下**：子进程也监听 `0.0.0.0`（允许局域网访问），但未来可通过设置面板切换为 `localhost`

**具体改动**：

```typescript
// packages/backend/src/config.ts
export const config = {
  port: parseInt(process.env.BACKEND_PORT || "3001", 10),
  host: process.env.BACKEND_HOST || "0.0.0.0",  // 新增
  // ...
};
```

### 3.3 Electron 主进程：新增子进程管理 `packages/electron/src/backend-process.ts`

**核心职责**：
- fork Fastify 子进程
- 监控子进程生命周期（崩溃重启、正常退出清理）
- 提供启动/停止/重启 API
- 与子进程通过 IPC 消息通信

**具体实现**：

```typescript
// packages/electron/src/backend-process.ts

import { fork, ChildProcess } from "node:child_process";
import path from "node:path";

let backendProcess: ChildProcess | null = null;

export function startBackendProcess(options: {
  dataDir: string;
  port?: number;
  host?: string;
}): Promise<{ port: number; pid: number }> {
  // 1. 解析 server-main.js 路径
  //    开发模式: packages/backend/dist/server-main.js
  //    打包模式: process.resourcesPath/backend/server-main.js
  const entryPath = resolveServerMainPath();

  // 2. fork 子进程，传入环境变量
  backendProcess = fork(entryPath, [], {
    env: {
      ...process.env,
      DATA_DIR: options.dataDir,
      BACKEND_PORT: String(options.port ?? 3001),
      BACKEND_HOST: options.host ?? "0.0.0.0",
      ELECTRON_BACKEND_CHILD: "1",  // 标识这是 Electron fork 的子进程
    },
    stdio: ["pipe", "pipe", "pipe", "ipc"],
  });

  // 3. 转发子进程 stdout/stderr 到主进程日志
  backendProcess.stdout?.on("data", (data) => { /* log */ });
  backendProcess.stderr?.on("data", (data) => { /* log error */ });

  // 4. 监听子进程退出 → 自动重启（指数退避）
  backendProcess.on("exit", (code, signal) => { /* 重启逻辑 */ });

  // 5. 等待子进程发来 { type: 'ready' } 消息
  return new Promise((resolve) => {
    backendProcess!.on("message", (msg: { type: string; port: number; pid: number }) => {
      if (msg.type === "ready") {
        resolve({ port: msg.port, pid: msg.pid });
      }
    });
  });
}

export function stopBackendProcess(): Promise<void> {
  // 向子进程发 shutdown 消息，等待退出
  // 超时后 SIGTERM → SIGKILL
}

export function restartBackendProcess(options: { dataDir: string; port?: number }): Promise<{ port: number; pid: number }> {
  await stopBackendProcess();
  return startBackendProcess(options);
}
```

**关键路径解析**：`resolveServerMainPath()`
- 开发模式（`ELECTRON_DEV=true`）：`path.resolve(__dirname, "../../backend/dist/server-main.js")`（tsc 编译后）
- 打包模式：需 electron-builder 配置将 backend 包拷贝到 `resources/backend/`

### 3.4 Electron 主进程：修改 `main.ts` 启动流程

**当前启动顺序**：
```
app.whenReady()
  → initDefaultData()
  → initServices()          ← 直接在主进程创建服务
  → registerIpcHandlers()   ← 注册 IPC 桥接
  → createWindow()          ← 前端用 ElectronTransport
```

**新启动顺序**：
```
app.whenReady()
  → initDefaultData()
  → startBackendProcess()   ← fork Fastify 子进程，等待 ready
  → createWindow()          ← 前端用 HttpTransport("http://localhost:3001")
  → (可选) 注册少量 IPC handler 仅用于桌面专属功能
```

**关键变更**：
- `initServices()` 和 `registerIpcHandlers()` **整体废弃**——后端逻辑完全由 Fastify 子进程承载
- 保留桌面专属 IPC handler（`desktop:selectDataDir`、`desktop:getDataDir`），这些不走 HTTP

### 3.5 Electron：保留桌面专属 IPC handler

以下功能不走 HTTP，仍然通过 IPC：
- `desktop:selectDataDir` — 使用 Electron 原生 `dialog.showOpenDialog()`
- `desktop:getDataDir` — 返回当前数据目录路径

切换数据目录时，主进程需要：
1. 调用 `restartBackendProcess({ dataDir: newDir })`
2. 子进程重启后，前端通过 HTTP 连接新的后端

**实现**：

```typescript
// packages/electron/src/desktop-ipc.ts（新建，精简版）
import { ipcMain, dialog } from "electron";
import { restartBackendProcess, getBackendStatus } from "./backend-process.js";

let currentDataDir: string;

export function registerDesktopIpc(dataDir: string): void {
  currentDataDir = dataDir;

  ipcMain.handle("desktop:selectDataDir", async () => {
    const result = await dialog.showOpenDialog({ properties: ["openDirectory"] });
    if (result.canceled || !result.filePaths[0]) return { canceled: true };

    const newDir = result.filePaths[0];
    await restartBackendProcess({ dataDir: newDir });
    currentDataDir = newDir;
    return { canceled: false, path: newDir };
  });

  ipcMain.handle("desktop:getDataDir", () => {
    return { path: currentDataDir };
  });

  ipcMain.handle("desktop:backendStatus", () => {
    return getBackendStatus();  // { running: boolean, port: number, pid: number }
  });

  ipcMain.handle("desktop:selectPort", async () => {
    // 弹窗让用户输入新端口号
    const result = await dialog.showMessageBox({
      type: "question",
      title: "Change Backend Port",
      message: `Current port: ${getBackendStatus().port}\n\nEnter a new port number:`,
      // Electron dialog 不支持文本输入，改用如下方案：
      // 方案 A：让用户直接编辑配置文件（弹窗中给出路径）
      // 方案 B：未来在设置 UI 中提供端口输入框
    });
    // 推荐方案 A：显示配置文件路径，让用户编辑
    const configPath = path.join(app.getPath("userData"), "backend-config.json");
    await dialog.showMessageBox({
      type: "info",
      title: "Change Backend Port",
      message: `To change the backend port, edit the config file:\n\n${configPath}\n\n` +
               `Example:\n{\n  "port": 3002\n}\n\n` +
               `Then restart the application.`,
      buttons: ["Open Config File", "OK"],
    }).then(async ({ response }) => {
      if (response === 0) {
        // 打开配置文件所在目录（用 shell.openPath）
        const { shell } = require("electron");
        await shell.openPath(path.dirname(configPath));
      }
    });
  });
}
```

### 3.11 端口占用处理

子进程 `app.listen()` 失败时（如 EADDRINUSE），通过 `process.send` 通知父进程：

```typescript
// server-main.ts — listen 失败处理
try {
  await app.listen({ port: config.port, host: config.host });
  if (process.send) process.send({ type: "ready", port: config.port });
} catch (err) {
  if (process.send) {
    process.send({
      type: "error",
      code: (err as any).code,  // "EADDRINUSE"
      message: `Port ${config.port} is already in use`,
      port: config.port,
    });
  }
  process.exit(1);
}
```

父进程收到 `error` 消息后弹窗：

```typescript
// backend-process.ts
if (msg.code === "EADDRINUSE") {
  const configPath = path.join(app.getPath("userData"), "backend-config.json");
  dialog.showErrorBox(
    "Backend Port In Use",
    `Port ${msg.port} is already in use by another program.\n\n` +
    `To change the port, edit the file:\n${configPath}\n\n` +
    `Example content:\n{\n  "port": 3002\n}\n\n` +
    `Then restart the application.`
  );
}
```

### 3.12 用户端口配置

在 Electron 数据目录（`app.getPath("userData")`）下创建配置文件 `backend-config.json`：

```json
{
  "port": 3001
}
```

`startBackendProcess()` 启动时读取该文件获取用户配置的端口（默认 3001）：

```typescript
// backend-process.ts
function loadUserPort(): number {
  const configPath = path.join(app.getPath("userData"), "backend-config.json");
  try {
    const content = fs.readFileSync(configPath, "utf-8");
    const userConfig = JSON.parse(content);
    if (typeof userConfig.port === "number" && userConfig.port > 0 && userConfig.port < 65536) {
      return userConfig.port;
    }
  } catch { /* file not found or invalid — use default */ }
  return 3001;
}
```

此端口同时传给子进程环境变量 `BACKEND_PORT` 和前端 `HttpTransport({ baseUrl: "http://localhost:${port}" })`。

### 3.6 前端：修改 Transport 选择逻辑

**当前**（`packages/frontend/src/index.tsx`）：
```typescript
if (mode === "desktop") {
  setDefaultTransport(new ElectronTransport());
} else {
  setDefaultTransport(new HttpTransport());
}
```

**改为**：
```typescript
if (mode === "desktop") {
  setDefaultTransport(new HttpTransport());  // 桌面端也用 HTTP
} else {
  setDefaultTransport(new HttpTransport());
}
```

等等——两端都变成 `HttpTransport`，但桌面端的 base URL 是 `http://localhost:3001`，而服务端模式的 base URL 由 Vite proxy 处理（相对路径 `/api/*`）。

**现状问题**：当前 `HttpTransport` 构造函数只接受 `fetchFn`，没有 `baseUrl` 参数。API 函数在 `api.ts` 中写死了 `_url` 为相对路径（如 `/api/map/default`）。

**需要改动**：`HttpTransport` 支持 `baseUrl` 参数，桌面端传入 `http://localhost:3001`。

```typescript
// packages/frontend/src/services/http-transport.ts（改造）
export class HttpTransport implements Transport {
  private fetchFn: typeof fetch;
  private baseUrl: string;

  constructor(options?: { fetchFn?: typeof fetch; baseUrl?: string }) {
    this.fetchFn = options?.fetchFn ?? fetch.bind(globalThis);
    this.baseUrl = options?.baseUrl ?? "";  // 默认空字符串 = 相对路径
  }

  private channelToHttpRequest(...): { url: string; method: string; body: string | undefined } {
    const rawUrl = params._url as string;
    const url = this.baseUrl ? `${this.baseUrl}${rawUrl}` : rawUrl;
    // ...
  }
}
```

**前端入口改动**：

```typescript
// packages/frontend/src/index.tsx
if (mode === "desktop") {
  setDefaultTransport(new HttpTransport({ baseUrl: "http://localhost:3001" }));
} else {
  setDefaultTransport(new HttpTransport());
}
```

### 3.7 前端：`ElectronTransport` 废弃但不删除

- `ElectronTransport` 不再被使用，但**保留源码**（标记 `@deprecated`），避免一次性删除过多代码
- `preload.js` 中的 `invoke`/`onStream` 保留（桌面专属功能如 `selectDataDir` 仍需 IPC），但 `deploymentMode` 改为仍然返回 `"desktop"`

### 3.8 前端：CORS 和 Cookie 处理

桌面端前端通过 `http://localhost:3001` 访问后端，而非同源。需要处理：

1. **Fastify CORS 已开启**（`origin: true`），HTTP 请求不受影响
2. **Cookie 认证**：桌面端当前免认证（`AUTH_STATUS` 返回 `{ authenticated: true, authConfigured: false }`）。HTTP 模式下，需要确保桌面端子进程**不启用 Auth Guard**，或桌面端前端能正确处理认证

**方案**：Electron fork 子进程时，设置 `AUTH_USERNAME=""` 和 `AUTH_PASSWORD=""`，子进程的 `isAuthConfigured()` 返回 false，Auth Guard 不生效。与当前桌面端行为一致。

### 3.9 Electron：Vite 开发模式适配

开发模式下，前端从 Vite dev server 加载（`http://localhost:5173`），API 请求通过 Vite proxy 转发到 `http://localhost:3001`。但桌面端前端现在直接用 `HttpTransport({ baseUrl: "http://localhost:3001" })`，绕过了 Vite proxy。

**两种方案**：

| 方案 | 描述 | 优缺点 |
|---|---|---|
| **A：前端始终直连后端** | 桌面端 `HttpTransport({ baseUrl: "http://localhost:3001" })` | 简单直接，与生产模式一致；跨域请求需 CORS（已开启） |
| **B：桌面端开发走 Vite proxy** | 桌面端 `HttpTransport()` 无 baseUrl，走 Vite proxy | 不需要 CORS；但 dev 和 prod 行为不一致 |

**推荐方案 A**：前端始终直连后端。理由：
- dev 和 prod 行为完全一致
- CORS 已开启，无额外配置
- 简化前端代码

### 3.10 Electron：打包模式（electron-builder）配置

子进程需要运行编译后的 `server-main.js` 及其依赖。electron-builder 配置需要：

1. **将 backend 包拷贝到 `resources/backend/`**
2. **确保 `node_modules` 依赖完整**（backend 的 runtime 依赖如 `fastify`、`ai`、`@ai-sdk/*` 等）
3. **子进程入口路径解析**：打包后从 `process.resourcesPath` 读取

```yaml
# packages/electron/electron-builder.yml（追加）
files:
  - ...
extraResources:
  - from: "../../packages/backend/dist"
    to: "backend/dist"
  - from: "../../packages/backend/node_modules"
    to: "backend/node_modules"
    # 排除 devDependencies
```

**注意**：当前 `electron-builder.yml` 已有复杂的 workspace 包拷贝逻辑，需要与之协调。

---

## 4. 子进程生命周期管理

> **核心原则**：Electron 主进程是子进程的「监护者」，负责从 fork 到退出的完整生命周期。
> 管理逻辑封装在 `packages/electron/src/backend-process.ts`，单一职责模块，不依赖 React/Electron UI，可独立测试。

### 4.0 生命周期全景图

```
Electron 主进程                                  Fastify 子进程
     │                                                │
     │  ──── 1. 启动 ────                             │
     │  fork(env: DATA_DIR, PORT, HOST)  ────────►    │
     │  （阻塞等待 ready，30s 超时）                   │  createApp() → app.listen()
     │  ◄────────  process.send({type:"ready"})       │
     │  createWindow()                                │
     │                                                │
     │  ──── 2. 运行中 ────                           │
     │  ◄── stdout/stderr 转发 ──────                 │  正常处理 HTTP 请求
     │  GET /api/health（每15s心跳） ──────►           │  返回 {status:"ok"}
     │                                                │
     │  ──── 3. 崩溃重启 ────                         │
     │  ◄── exit(code=null, signal="SIGSEGV")         │  💥 崩溃
     │  等待 1s → fork ──────────────────►           │  重新启动
     │  （指数退避：1s→2s→4s→8s→16s→32s→60s）        │
     │  连续崩溃 >5次 → 停止重启，弹窗通知用户         │
     │  存活 >60s → 重置重启计数器                     │
     │                                                │
     │  ──── 4. 数据目录切换 ────                     │
     │  用户点"选择目录"                              │
     │  send({type:"shutdown"}) ────────►             │  优雅关闭（app.close()）
     │  ◄── exit(0)                                   │
     │  fork(env: DATA_DIR=newDir) ──────►            │  重新启动
     │  ◄── {type:"ready"}                            │
     │  webContents.send("backend:data-dir-changed")  │
     │                                                │
     │  ──── 5. 应用退出 ────                         │
     │  window-all-closed → app.quit()                │
     │  send({type:"shutdown"}) ────────►             │  优雅关闭
     │  等 5s → SIGTERM ──────────────►               │
     │  等 3s → SIGKILL ──────────────►               │  强制杀死
     │  主进程退出                                     │
```

### 4.1 启动阶段：阻塞式等待 ready

主进程 fork 子进程后，**必须等子进程发回 `{ type: "ready" }` 消息后才创建窗口**。否则前端加载时后端还没就绪，所有 API 调用都会失败。

```typescript
// main.ts 启动流程
app.whenReady().then(async () => {
  await initDefaultData(defaultDataDir);

  // ⚠️ 阻塞等待：子进程 ready 后再 createWindow
  const { port } = await startBackendProcess({
    dataDir: defaultDataDir,
    port: 3001,
  });

  registerDesktopIpc(defaultDataDir);
  createWindow();  // 此时 HttpTransport("http://localhost:3001") 可用
});
```

子进程侧：

```typescript
// server-main.ts
const app = await createApp({ dataDir: config.dataDir });
await app.listen({ port: config.port, host: config.host });
// ✅ 监听成功后通知父进程
process.send!({ type: "ready", port: config.port });
```

**超时保护**：`startBackendProcess()` 内部设 30s 超时。超时未收到 ready → Promise reject → 主进程弹窗报错，应用仍可启动（前端显示"后端连接失败"）。

### 4.2 运行阶段：日志转发 + 心跳检测

**日志转发**：子进程的 stdout/stderr 全部转发到 Electron 主进程终端，开发者能看到后端日志：

```typescript
backendProcess.stdout?.on("data", (data) => {
  console.log(`[backend:out] ${data.toString().trim()}`);
});
backendProcess.stderr?.on("data", (data) => {
  console.error(`[backend:err] ${data.toString().trim()}`);
});
```

**心跳检测**：主进程每 15s 向 `http://localhost:3001/api/health` 发 GET 请求。连续 3 次超时（每次 5s）→ 判定子进程卡死 → 强制杀死 → 触发重启流程。

```typescript
let healthCheckInterval: NodeJS.Timeout | null = null;
let consecutiveHealthFailures = 0;

function startHealthCheck(): void {
  healthCheckInterval = setInterval(async () => {
    try {
      const res = await fetch(`http://localhost:${currentPort}/api/health`, {
        signal: AbortSignal.timeout(5_000),
      });
      if (res.ok) {
        consecutiveHealthFailures = 0;
      } else {
        consecutiveHealthFailures++;
      }
    } catch {
      consecutiveHealthFailures++;
    }

    if (consecutiveHealthFailures >= 3) {
      console.error("[backend-process] Health check failed 3 times, killing process");
      if (backendProcess && !backendProcess.killed) {
        process.kill(backendProcess.pid!, "SIGKILL");
        // exit 事件会触发重启逻辑
      }
      consecutiveHealthFailures = 0;
    }
  }, 15_000);
}

function stopHealthCheck(): void {
  if (healthCheckInterval) {
    clearInterval(healthCheckInterval);
    healthCheckInterval = null;
  }
  consecutiveHealthFailures = 0;
}
```

### 4.3 崩溃重启：指数退避 + 上限保护

子进程异常退出时（非 shutdown 导致），自动重启，但要有退避和上限，防止 CPU 飙升：

```typescript
const MAX_RESTART_ATTEMPTS = 5;
let restartCount = 0;
let restartTimer: NodeJS.Timeout | null = null;
let isShuttingDown = false;
let aliveTimer: NodeJS.Timeout | null = null;
let currentOptions: { dataDir: string; port?: number; host?: string };

backendProcess.on("exit", (code, signal) => {
  stopHealthCheck();

  if (isShuttingDown) return;  // 正常退出，不重启

  console.warn(`[backend-process] Child exited: code=${code}, signal=${signal}`);

  restartCount++;
  if (restartCount > MAX_RESTART_ATTEMPTS) {
    // 🛑 停止重启，通知用户
    dialog.showErrorBox(
      "Backend Crashed",
      `后端进程已崩溃 ${restartCount} 次，自动重启已停止。\n` +
      `上次退出: code=${code}, signal=${signal}。\n` +
      `请重新启动应用。`
    );
    return;
  }

  // 指数退避：1s → 2s → 4s → 8s → 16s → 32s → 60s（上限）
  const delay = Math.min(1000 * Math.pow(2, restartCount - 1), 60_000);
  console.log(`[backend-process] Restarting in ${delay}ms (attempt ${restartCount}/${MAX_RESTART_ATTEMPTS})`);

  restartTimer = setTimeout(() => {
    startBackendProcess(currentOptions);
  }, delay);
});
```

**存活重置**：重启成功后，如果子进程存活超过 60s，重置 `restartCount = 0`。避免一次意外崩溃就耗尽所有重启机会。

```typescript
// 在 startBackendProcess() 收到 ready 消息后
aliveTimer = setTimeout(() => {
  restartCount = 0;  // 存活 60s，重置重启计数器
}, 60_000);
```

### 4.4 数据目录切换：优雅重启

用户通过桌面端「选择数据目录」时，需要停止旧子进程并启动新的：

```typescript
// desktop-ipc.ts
ipcMain.handle("desktop:selectDataDir", async () => {
  const result = await dialog.showOpenDialog({ properties: ["openDirectory"] });
  if (result.canceled || !result.filePaths[0]) return { canceled: true };

  const newDir = result.filePaths[0];

  // 1. 优雅关闭旧子进程
  await stopBackendProcess();

  // 2. 用新的 DATA_DIR 重新 fork
  const { port } = await startBackendProcess({ dataDir: newDir });

  // 3. 通知前端刷新（前端会重新调用 API，自动连到新后端）
  mainWindow?.webContents.send("backend:data-dir-changed", { path: newDir });

  currentDataDir = newDir;
  return { canceled: false, path: newDir };
});
```

### 4.5 应用退出：分级杀死

应用退出时，不能简单 SIGKILL——子进程可能正在写文件（git commit 等），需要给时间优雅关闭：

```typescript
// main.ts
app.on("before-quit", () => {
  isShuttingDown = true;  // 防止 exit 事件触发重启
  stopHealthCheck();
});

app.on("will-quit", () => {
  // before-quit 可能被多次触发，will-quit 只触发一次
  return cleanupBackendProcess();
});

// backend-process.ts
async function cleanupBackendProcess(): Promise<void> {
  if (!backendProcess || backendProcess.killed) return;

  // 第一步：发 IPC 消息请求优雅关闭
  backendProcess.send({ type: "shutdown" });

  // 第二步：等 5s，如果还没退出就 SIGTERM
  await Promise.race([
    waitForExit(backendProcess),
    sleep(5_000),
  ]);

  if (!backendProcess.killed) {
    process.kill(backendProcess.pid!, "SIGTERM");

    // 第三步：再等 3s，还不退出就 SIGKILL
    await Promise.race([
      waitForExit(backendProcess),
      sleep(3_000),
    ]);

    if (!backendProcess.killed) {
      process.kill(backendProcess.pid!, "SIGKILL");
    }
  }

  backendProcess = null;
}

function waitForExit(proc: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    proc.on("exit", () => resolve());
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
```

### 4.6 子进程侧：响应 shutdown + 孤儿保护

子进程需要正确响应父进程的关闭命令，以及处理父进程意外退出的情况：

```typescript
// server-main.ts

// 响应父进程的 shutdown 命令
process.on("message", (msg: { type: string }) => {
  if (msg.type === "shutdown") {
    console.log("[server-main] Received shutdown command, closing server...");
    app.close().then(() => {
      console.log("[server-main] Server closed, exiting");
      process.exit(0);
    }).catch((err) => {
      console.error("[server-main] Error closing server:", err);
      process.exit(1);
    });
  }
});

// 孤儿进程保护：父进程意外退出时，子进程也自动退出
// Node.js fork 的子进程在父进程退出后，IPC 通道断开，触发 'disconnect' 事件
process.on("disconnect", () => {
  console.log("[server-main] Parent process disconnected, exiting");
  app.close().then(() => process.exit(0)).catch(() => process.exit(1));
});
```

### 4.7 状态机

```
                    fork
                     │
                     ▼
              ┌─────────────┐
              │  STARTING    │  等待 ready 消息（30s 超时 → 报错）
              └──────┬──────┘
                     │ ready
                     ▼
              ┌─────────────┐
         ┌────│  RUNNING    │◄─────── 存活 >60s → restartCount 重置为 0
         │    └──────┬──────┘
         │           │
         │  崩溃/心跳超时/卡死
         ▼           │
  ┌─────────────┐    │
  │  RESTARTING  │────┘ fork 成功 → 回到 RUNNING
  │ (指数退避)   │
  └──────┬──────┘
         │ 连续崩溃 >5 次
         ▼
  ┌─────────────┐
  │  DEAD       │  弹窗通知用户，不再重启
  └─────────────┘

  任意时刻：app.quit() → isShuttingDown=true → SHUTTING_DOWN → 进程退出
```

### 4.8 模块导出 API 总览

`backend-process.ts` 对外暴露以下接口：

| 方法 | 签名 | 说明 |
|---|---|---|
| `startBackendProcess` | `(options: { dataDir: string; port?: number; host?: string }) → Promise<{ port: number; pid: number }>` | 启动子进程，阻塞等 ready |
| `stopBackendProcess` | `() → Promise<void>` | 优雅关闭（shutdown → 5s → SIGTERM → 3s → SIGKILL） |
| `restartBackendProcess` | `(options: { dataDir: string; port?: number }) → Promise<{ port: number; pid: number }>` | 先停再启 |
| `getBackendStatus` | `() → { running: boolean; port: number; pid: number; restartCount: number }` | 查询当前状态 |

---

## 5. 文件改动清单

| 文件 | 操作 | 说明 |
|---|---|---|
| `packages/backend/src/app.ts` | **新建** | 从 index.ts 抽取 `createApp()` 函数 |
| `packages/backend/src/server-main.ts` | **新建** | Electron fork 的子进程入口 |
| `packages/backend/src/index.ts` | **修改** | 改为调用 `createApp()`，server 模式入口不变 |
| `packages/backend/src/config.ts` | **修改** | 新增 `host` 字段（`BACKEND_HOST` 环境变量） |
| `packages/electron/src/backend-process.ts` | **新建** | 子进程管理（fork/监控/重启/停止） |
| `packages/electron/src/desktop-ipc.ts` | **新建** | 精简桌面专属 IPC handler |
| `packages/electron/src/main.ts` | **修改** | 改为 fork 后端子进程 + 注册桌面 IPC |
| `packages/electron/src/ipc-handlers.ts` | **废弃** | 整体不再使用（标记 `@deprecated`，暂不删除） |
| `packages/electron/src/ipc-channels.ts` | **精简** | 仅保留桌面专属 channel 常量 |
| `packages/electron/electron-builder.yml` | **修改** | 追加 backend 资源拷贝配置 |
| `packages/frontend/src/services/http-transport.ts` | **修改** | 支持 `baseUrl` 参数 |
| `packages/frontend/src/services/ipc-transport.ts` | **标记废弃** | `@deprecated`，暂不删除 |
| `packages/frontend/src/index.tsx` | **修改** | 桌面端改用 `HttpTransport({ baseUrl: "http://localhost:3001" })` |
| `packages/frontend/src/services/transport.test.ts` | **修改** | 更新 HttpTransport 构造函数签名测试 |

---

## 6. 关键设计决策与权衡

### 6.1 fork 而非 embed：为什么不在主进程内启动 Fastify

| 方案 | 优点 | 缺点 |
|---|---|---|
| **A：fork 独立进程** | 进程隔离（后端崩溃不拖垮 UI）；可独立重启；内存隔离；与 server 模式完全一致 | 需要进程管理代码；IPC 通信开销（但桌面端只用少量桌面 IPC，业务走 HTTP） |
| **B：主进程内嵌 Fastify** | 无进程管理复杂度；无 IPC 开销 | 后端崩溃 = 主进程崩溃 = 整个应用挂；与 server 模式初始化路径不同（需维护两套启动逻辑） |
| **C：Worker 线程** | 比 fork 轻量；共享内存 | Fastify 监听端口需要主线程配合；Worker 限制多（无法 import ESM 包、无法直接 listen） |

**选择方案 A（fork 独立进程）**：
- 生产级稳定性（后端崩溃 UI 不挂）
- 与 server 模式 100% 代码复用（`createApp()` → `app.listen()`）
- 未来 Phase 2 中继服务器只需透传 HTTP，零适配

### 6.2 `HttpTransport` baseUrl vs Vite proxy

选择直连后端（带 baseUrl），不走 Vite proxy。理由：
- dev/prod 行为一致
- 减少 Vite proxy 中间层（proxy 会增加延迟、可能有 SSE 缓冲问题）
- CORS 已配置，无需额外处理

### 6.3 `ElectronTransport` 废弃策略

**标记 `@deprecated` 但暂不删除**：
- 一次性删除 700+ 行 IPC handler 代码风险大
- 保留代码可回滚，渐进式迁移更安全
- 后续版本确认稳定后再清理

### 6.4 认证模型保持一致

桌面端子进程**不启用 Auth Guard**（`AUTH_USERNAME=""`），与当前桌面端行为一致。局域网其他设备访问时，也无需认证——与当前 server 模式不配置认证时的行为一致。

**未来可扩展**：局域网访问的安全策略（如限制仅本机 IP 段、配对码认证）作为 Phase 1.5 或 Phase 2 实现。

---

## 7. 实施步骤（建议顺序）

### Step 1：重构后端 — 抽取 `createApp()`

1. 新建 `packages/backend/src/app.ts`，将 `index.ts` 中的 Fastify 初始化逻辑抽取为 `createApp({ dataDir })` 函数
2. 修改 `index.ts` 为调用 `createApp()` + `app.listen()`
3. 运行 `npm test`（server 模式测试全部通过）
4. 手动验证 `npm run dev`（server 模式功能正常）

### Step 2：新建子进程入口 `server-main.ts`

1. 新建 `packages/backend/src/server-main.ts`
2. 调用 `createApp()` + `app.listen()`
3. 启动成功后 `process.send({ type: 'ready', port })`
4. 监听 `process.on('message', ...)` 处理 `shutdown` 命令
5. 运行 `npm test` 确保 server 模式不受影响

### Step 3：`HttpTransport` 支持 baseUrl

1. 修改 `HttpTransport` 构造函数接受 `{ baseUrl, fetchFn }` options
2. 在 `channelToHttpRequest()` 中拼接 baseUrl
3. 更新 `transport.test.ts` 测试
4. 确保 server 模式（无 baseUrl）行为不变

### Step 4：Electron 子进程管理

1. 新建 `packages/electron/src/backend-process.ts`
2. 实现 `startBackendProcess()`（含 30s 超时保护）、`stopBackendProcess()`（分级杀死）、`restartBackendProcess()`
3. 实现：路径解析（dev/prod）、stdout/stderr 转发、心跳检测（15s 间隔 / 3 次失败杀进程）、崩溃重启（指数退避 1s→60s / 上限 5 次）、存活重置（60s 存活 → restartCount 归零）、退出清理
4. 实现 `getBackendStatus()` 状态查询
5. 新建 `packages/electron/src/desktop-ipc.ts`，精简桌面专属 IPC（见 §3.5）

### Step 5：Electron 主入口改造

1. 修改 `packages/electron/src/main.ts`：
   - 移除 `initServices()` / `registerIpcHandlers()` 调用
   - 添加 `startBackendProcess()` 调用（阻塞等 ready 后再 createWindow）
   - 添加 `registerDesktopIpc()` 调用
   - 添加 `before-quit` / `will-quit` 事件处理（设 `isShuttingDown=true`，调 `cleanupBackendProcess()`）
2. 确保子进程先 ready 再 createWindow
3. 退出时分级杀死子进程（shutdown → 5s → SIGTERM → 3s → SIGKILL）

### Step 6：前端 Transport 切换

1. 修改 `packages/frontend/src/index.tsx`：桌面端改用 `HttpTransport({ baseUrl: "http://localhost:3001" })`
2. 修改 `preload.js`：保留 `invoke`（桌面专属功能需要），`deploymentMode` 仍返回 `"desktop"`
3. 标记 `ElectronTransport` 为 `@deprecated`

### Step 7：electron-builder 打包配置

1. 修改 `electron-builder.yml`：追加 `extraResources` 拷贝 backend 编译产物和 node_modules
2. 测试打包后应用：`npm run build` → 打包 → 安装运行 → 验证子进程启动

### Step 8：全量测试 + 手动验证

1. `npm run build`（全量编译）
2. `cd packages/backend && npm run test:all`（后端全量测试）
3. `cd packages/frontend && npm test`（前端测试）
4. 手动验证：
   - 桌面端启动 → 功能正常
   - 局域网设备浏览器访问 `http://<PC-IP>:3001` → 功能正常
   - Chat 流式对话 → SSE 正常
   - 切换数据目录 → 子进程重启 → 功能恢复
   - 子进程崩溃 → 自动重启 → UI 不挂

---

## 8. 风险与缓解

| 风险 | 影响 | 缓解 |
|---|---|---|
| 子进程启动慢导致前端白屏 | createWindow 在 backend ready 之前 | 阻塞等待 ready 后再 createWindow；或前端显示 loading 状态 |
| **端口被占用（EADDRINUSE）** | 子进程启动失败 | 子进程 `process.send({type:"error",code:"EADDRINUSE"})` → 父进程弹窗提示修改 `backend-config.json` |
| 打包后 backend 路径解析错误 | 子进程无法启动 | 多平台测试；`resolveServerMainPath()` 加 fallback |
| SSE 跨域 Cookie 丢失 | 桌面端前端 localhost:5173 → 后端 localhost:3001 | 桌面端子进程不启 Auth Guard，无需 Cookie |
| 子进程崩溃循环重启 | CPU 飙升 | 指数退避上限 60s；连续崩溃 >5 次停止重启，弹窗通知用户；存活 >60s 重置计数器 |
| 子进程卡死不退出 | 心跳超时 | 15s 心跳 + 3 次失败强制 SIGKILL → 触发重启 |
| 父进程意外退出子进程变孤儿 | 资源泄漏 | 子进程监听 `process.on("disconnect")` 自动退出 |
| `HttpTransport` baseUrl 改动影响 server 模式 | 现有功能回归 | baseUrl 默认空字符串，server 模式行为不变；加测试覆盖 |
| 数据目录切换时 HTTP 连接中断 | 正在进行的 Chat 流中断 | 切换数据目录前提示用户确认 |

---

## 9. 不在本次范围内（Future Work）

- **局域网发现 UI**（mDNS/SSDP 广播，让手机自动发现 PC）→ Phase 1.5
- **局域网访问安全策略**（IP 白名单、配对码）→ Phase 1.5
- **中继服务器远程访问** → Phase 2
- **端到端加密** → Phase 3
- **`ElectronTransport` 代码清理** → 稳定 1-2 个版本后
- **`ipc-handlers.ts` 整体删除** → 同上
