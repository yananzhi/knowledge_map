# #7 全局异常兜底 — 执行计划

## 目标

Electron main process 的 `uncaughtException` / `unhandledRejection` 不处理 = 进程静默崩溃。需要全局拦截，给用户反馈，配合 #3 崩溃收集上报。

## 当前状态

`packages/electron/src/main.ts` 只有 `window-all-closed` 事件处理，没有进程级异常拦截。

## 执行步骤

### Step 1：main.ts 添加全局异常处理

在 `app.whenReady()` 之前注册：

```typescript
// 全局异常兜底 — 防止进程静默崩溃
process.on("uncaughtException", (error) => {
  console.error("[main] Uncaught Exception:", error);
  // 配合 #3 崩溃收集时，这里加 Sentry capture
  showErrorDialog("程序遇到意外错误", error);
});

process.on("unhandledRejection", (reason) => {
  console.error("[main] Unhandled Rejection:", reason);
  // 配合 #3 崩溃收集时，这里加 Sentry capture
  showErrorDialog("程序遇到异步错误", reason instanceof Error ? reason : new Error(String(reason)));
});
```

### Step 2：实现 showErrorDialog

```typescript
import { dialog } from "electron";

function showErrorDialog(title: string, error: Error): void {
  const message = error.message || "未知错误";
  // 如果窗口还在，用 dialog 弹窗；否则只记日志
  if (BrowserWindow.getAllWindows().length > 0) {
    dialog.showErrorBox(title, message);
  }
}
```

注意：`dialog.showErrorBox` 是非阻塞的，不会阻止进程继续运行。如果错误是致命的（如数据目录无法访问），需要额外判断是否退出进程。

### Step 3：区分致命错误 vs 可恢复错误

```typescript
const FATAL_ERROR_PATTERNS = [
  /EACCES/,           // 权限错误
  /ENOSPC/,           // 磁盘满
  /data directory/,   // 数据目录不可用
];

function isFatalError(error: Error): boolean {
  return FATAL_ERROR_PATTERNS.some(p => p.test(error.message));
}

process.on("uncaughtException", (error) => {
  console.error("[main] Uncaught Exception:", error);
  if (isFatalError(error)) {
    dialog.showErrorBox("致命错误", `程序无法继续运行：${error.message}\n\n请重启应用。`);
    app.quit();
  } else {
    showErrorDialog("程序遇到意外错误", error);
    // 不退出，让用户继续使用
  }
});
```

### Step 4：renderer 进程异常转发

当前 `main.ts` 已有 `console-message` 监听，把 renderer 的 console 输出转发到 main。但 renderer 的 `unhandledrejection` 不会触发 console.error，需要在前端加一层：

在 `packages/frontend/src/` 的入口文件中：
```typescript
window.addEventListener("unhandledrejection", (event) => {
  console.error("[renderer] Unhandled Rejection:", event.reason);
  // console.error 会被 main.ts 的 console-message 监听捕获
});
```

这样 renderer 的未处理 Promise 异常也会出现在 main 进程的日志中。

### Step 5：验证

1. 在 main.ts 中手动 `throw new Error("test uncaught")` → 弹窗提示 ✅
2. 在 main.ts 中 `Promise.reject("test unhandled")` → 弹窗提示 ✅
3. 在 renderer 中 `Promise.reject("test")` → main 进程日志中出现 ✅
4. 模拟致命错误（如数据目录不可访问）→ 弹窗 + 退出 ✅
5. 模拟非致命错误 → 弹窗 + 不退出，继续使用 ✅

## 改动文件

| 文件 | 改动 |
|---|---|
| `packages/electron/src/main.ts` | 添加 process.on + showErrorDialog + isFatalError |
| `packages/frontend/src/main.tsx`（或入口文件） | 添加 window.addEventListener("unhandledrejection") |

## 与 #3 崩溃收集的衔接

本任务只做"拦截 + 本地反馈"。#3 崩溃收集会在 Step 1/2 的处理函数中追加 Sentry 上报调用，不冲突。
