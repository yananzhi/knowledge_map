/**
 * Electron main process entry point.
 *
 * - Creates BrowserWindow
 * - Forks backend HTTP server as a child process (LAN access)
 * - Registers desktop-only IPC handlers
 * - Loads frontend build output
 *
 * Architecture: the frontend connects to the backend via HTTP (HttpTransport
 * with baseUrl "http://localhost:3001"), not via Electron IPC. This allows
 * LAN devices to access the same backend at http://<PC-IP>:3001.
 */

import { app, BrowserWindow, dialog, Menu, shell, webFrameMain } from "electron";
import path from "node:path";
import dotenv from "dotenv";
import {
  startBackendProcess,
  stopBackendProcess,
  markShuttingDown,
  cleanupBackendProcess,
} from "./backend-process.js";
import { registerDesktopIpc } from "./desktop-ipc.js";
import { debugTokenFilePath, resolveDebugToken } from "./debug-token.js";
import { isFatalError } from "./error-handler.js";
import { stepZoomFactor } from "./zoom-levels.js";

// CJS-compatible __dirname: in CJS bundles, import.meta.url is empty,
// but __dirname is natively available. In ESM (dev mode), we derive it
// from import.meta.url.
declare const __dirname: string | undefined;
const thisDir = typeof __dirname !== "undefined" && __dirname
  ? __dirname
  : path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));

// Load .env from monorepo root
const monorepoRoot = path.resolve(thisDir, "../../..");
dotenv.config({ path: path.join(monorepoRoot, ".env") });

// Default data directory — per-user app data
const defaultDataDir = process.env.DATA_DIR || path.join(app.getPath("userData"), "data");

// ---------------------------------------------------------------------------
// Global exception handlers — registered BEFORE app.whenReady()
// ---------------------------------------------------------------------------

process.on("uncaughtException", (error: Error) => {
  console.error("[main] Uncaught Exception:", error);
  if (isFatalError(error)) {
    dialog.showErrorBox("致命错误", `程序无法继续运行：${error.message}\n\n请重启应用。`);
    app.quit();
  } else {
    showErrorDialog("程序遇到意外错误", error);
  }
});

process.on("unhandledRejection", (reason: unknown) => {
  console.error("[main] Unhandled Rejection:", reason);
  const error = reason instanceof Error ? reason : new Error(String(reason));
  if (isFatalError(error)) {
    dialog.showErrorBox("致命错误", `程序无法继续运行：${error.message}\n\n请重启应用。`);
    app.quit();
  } else {
    showErrorDialog("程序遇到异步错误", error);
  }
});

/**
 * Show a non-blocking error dialog. Only displays if windows exist,
 * otherwise the error is only logged to main process terminal.
 */
function showErrorDialog(title: string, error: Error): void {
  const message = error.message || "未知错误";
  if (BrowserWindow.getAllWindows().length > 0) {
    dialog.showErrorBox(title, message);
  }
}

let mainWindow: BrowserWindow | null = null;

/**
 * 视图菜单点击缩放：与 Ctrl+滚轮/键盘同一套档位（zoom-levels.ts）。
 */
function zoomMenuStep(direction: 1 | -1): void {
  try {
    const wc = mainWindow?.webContents;
    if (!wc || wc.isDestroyed()) return;
    wc.setZoomFactor(stepZoomFactor(wc.getZoomFactor(), direction));
  } catch (err) {
    console.warn("[main] zoomMenuStep failed:", err instanceof Error ? err.message : String(err));
  }
}

/**
 * 注入到每个子 frame 的 Ctrl+滚轮/键盘捕获脚本（字符串形式，经 executeJavaScript
 * 特权注入，无视 frame 的 origin/sandbox 限制——已在 sandbox="allow-scripts
 * allow-popups" srcdoc iframe 上实测）。抓到事件后 postMessage 给顶层，由
 * preload 中继缩放（顶层 webFrame 缩放会传导到子 frame，已实测）。
 *
 * 保持自包含、幂等（重复注入直接返回），不依赖任何外部变量。
 * 按键集合须与 preload.js 的 ZOOM_*_KEYS 保持一致。
 */
const SUBFRAME_ZOOM_CAPTURE_JS = `(function () {
  if (window.__kwZoomCaptureInstalled) return;
  window.__kwZoomCaptureInstalled = true;
  window.addEventListener(
    "wheel",
    function (event) {
      if (!event.ctrlKey) return;
      event.preventDefault();
      event.stopPropagation();
      window.top.postMessage(
        { type: "kw:ctrl-wheel-zoom", deltaY: event.deltaY, deltaMode: event.deltaMode },
        "*",
      );
    },
    { passive: false, capture: true },
  );
  var ZOOM_KEYS = ["+", "=", "-", "_", "0"];
  window.addEventListener(
    "keydown",
    function (event) {
      if (!(event.ctrlKey || event.metaKey)) return;
      if (typeof event.key !== "string" || ZOOM_KEYS.indexOf(event.key) === -1) return;
      event.preventDefault();
      event.stopPropagation();
      window.top.postMessage({ type: "kw:ctrl-key-zoom", key: event.key }, "*");
    },
    { capture: true },
  );
})();`;

/**
 * 往子 frame 注入缩放捕获脚本。失败只记日志，绝不能影响窗口创建
 * （frame 可能在注入前已销毁/导航走，下次 did-frame-finish-load 会重试）。
 */
function injectSubframeZoomCapture(frame: Electron.WebFrameMain, topFrame: Electron.WebFrameMain): void {
  try {
    if (!frame || frame === topFrame || frame.detached) return;
    frame.executeJavaScript(SUBFRAME_ZOOM_CAPTURE_JS, false).catch((err: unknown) => {
      console.warn("[main] subframe zoom-capture injection failed:", err instanceof Error ? err.message : String(err));
    });
  } catch (err) {
    console.warn("[main] injectSubframeZoomCapture threw:", err instanceof Error ? err.message : String(err));
  }
}

function createWindow(): void {
  const isMac = process.platform === "darwin";
  // Resolve window icon for runtime (taskbar, alt-tab, etc.)
  // - Dev mode: icon.png lives in packages/electron/build/ relative to dist/main.js
  // - Packaged app: icon.png is copied to resources/icon.png via extraResources
  const isDev = process.env.ELECTRON_DEV === "true";
  const iconPath = isDev
    ? path.join(thisDir, "../build/icon.png")
    : path.join(process.resourcesPath, "icon.png");

  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    title: "KnowledgeWorld",
    icon: iconPath,
    // Windows/Linux: 隐藏菜单栏，避免 Alt 键被菜单助记键机制拦截，
    // 导致第三方输入法（如豆包语音输入法 Alt 键触发）无法使用。
    // 菜单仍然存在，Ctrl+C/V 等快捷键继续生效，按 Alt 可临时显示菜单。
    autoHideMenuBar: !isMac,
    webPreferences: {
      preload: preloadPath(),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false, // needed for preload script's ipcRenderer access
    },
  });

  // In dev mode, load from Vite dev server; in production, load from built dist
  if (isDev) {
    const frontendPort = process.env.FRONTEND_PORT || "5173";
    mainWindow.loadURL(`http://localhost:${frontendPort}`);
    mainWindow.webContents.openDevTools();
  } else {
    const frontendDist = path.join(thisDir, "../../frontend/dist/index.html");
    mainWindow.loadFile(frontendDist);
  }

  // Intercept window.open / target="_blank" clicks: open external URLs in the
  // system's default browser instead of creating a new Electron BrowserWindow.
  // Without this handler, clicking <a target="_blank"> in the renderer creates
  // an empty BrowserWindow that shows nothing useful.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    // Only allow http(s) URLs to be opened externally — block anything else
    // (javascript:, data:, etc.) to prevent security issues.
    if (url.startsWith("http://") || url.startsWith("https://")) {
      shell.openExternal(url);
    }
    return { action: "deny" }; // Prevent Electron from creating a new window
  });

  // 子 frame 缩放捕获注入 —— preload 只在顶层 frame 运行，PageViewer 的
  // 学习页在 sandbox iframe（不透明 origin）里：顶层收不到它的滚轮/按键事件，
  // 也伸不进去装监听器。经 WebFrameMain.executeJavaScript 特权注入后，子 frame
  // 抓到事件 postMessage 给顶层中继。SPA 内每次打开学习页都会建新 frame →
  // did-frame-finish-load 覆盖；dom-ready 再扫一遍存量子 frame 托底。
  mainWindow.webContents.on("did-frame-finish-load", (_event, isMainFrame, frameProcessId, frameRoutingId) => {
    try {
      if (isMainFrame || !mainWindow) return;
      const frame = webFrameMain.fromId(frameProcessId, frameRoutingId);
      if (frame) injectSubframeZoomCapture(frame, mainWindow.webContents.mainFrame);
    } catch {
      // 注入失败绝不能影响窗口创建
    }
  });
  mainWindow.webContents.on("dom-ready", () => {
    try {
      const topFrame = mainWindow?.webContents.mainFrame;
      if (!topFrame) return;
      for (const frame of topFrame.framesInSubtree) {
        injectSubframeZoomCapture(frame, topFrame);
      }
    } catch {
      // 注入失败绝不能影响窗口创建
    }
  });

  // 应用菜单 — macOS 需要完整的菜单才能绑定系统级快捷键（Cmd+C/V/X/Z/A），
  // 否则粘贴等基础操作和第三方输入法快捷键会完全失效。
  // Windows/Linux 也需要 Edit 菜单，因为自定义菜单替换了 Electron 默认菜单。
  const template: Electron.MenuItemConstructorOptions[] = [
    // macOS 专属应用菜单（关于、隐藏、退出等）
    ...(isMac
      ? [
          {
            label: app.name,
            submenu: [
              { role: "about" as const },
              { type: "separator" as const },
              { role: "hide" as const },
              { role: "hideOthers" as const },
              { role: "unhide" as const },
              { type: "separator" as const },
              { role: "quit" as const },
            ],
          },
        ]
      : []),
    // 编辑菜单 — 所有平台都需要，恢复 Cmd/Ctrl + C/V/X/Z/A
    {
      label: "编辑",
      submenu: [
        { role: "undo", label: "撤销" },
        { role: "redo", label: "重做" },
        { type: "separator" },
        { role: "cut", label: "剪切" },
        { role: "copy", label: "复制" },
        { role: "paste", label: "粘贴" },
        { type: "separator" },
        { role: "selectAll", label: "全选" },
      ],
    },
    // 视图菜单 — 鼠标点击缩放，与 Ctrl+滚轮/键盘走同一套档位（zoom-levels.ts）。
    // 刻意不用 zoomIn/zoomOut/resetZoom role：role 自带快捷键在 Windows 上实测
    // 不触发，且 Electron 原生快捷键匹配不可观测（合成按键到不了匹配管线）；
    // 键盘缩放统一走 preload 的 keydown 捕获（顶层直连 + 子 frame 注入中继），
    // 与菜单互不重叠，不会双重步进。
    {
      label: "视图",
      submenu: [
        { label: "放大", click: () => zoomMenuStep(1) },
        { label: "缩小", click: () => zoomMenuStep(-1) },
        { label: "实际大小", click: () => mainWindow?.webContents.setZoomFactor(1) },
      ],
    },
    // 帮助菜单
    {
      label: "帮助",
      submenu: [
        {
          label: "使用说明书",
          accelerator: "F1",
          click: () => {
            mainWindow?.webContents.send("menu:open-help");
          },
        },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));

  // Forward renderer-side console messages to main process terminal.
  // In production, only forward ERROR level to reduce noise.
  // In dev mode, forward all levels for debugging.
  mainWindow.webContents.on("console-message", (_event, level, message, _line, sourceId) => {
    const isDev = process.env.ELECTRON_DEV === "true";
    // level: 0=verbose, 1=info, 2=warn, 3=error
    if (!isDev && level < 2) return; // Production: only warn + error
    const prefix = level === 0 ? "DEBUG" : level === 1 ? "INFO" : level === 2 ? "WARN" : "ERROR";
    if (level >= 2) {
      console.error(`[renderer:${prefix}] ${message} (${sourceId})`);
    } else {
      console.log(`[renderer:${prefix}] ${message} (${sourceId})`);
    }
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

app.whenReady().then(async () => {
  // Initialize data directory
  await initDefaultData(defaultDataDir);

  // 桌面端默认带 DEBUG_TOKEN（见 debug-token.ts）：显式 env > userData 持久化文件 >
  // 随机生成并落盘。写入 process.env 后，下面 fork 的后端子进程通过 env 继承拿到，
  // 因此打包版不用配 .env 也能打开 /debug?token=…（侧边栏 Debug 入口走 /api/debug-token）。
  const debugToken = resolveDebugToken({
    userDataDir: app.getPath("userData"),
    envToken: process.env.DEBUG_TOKEN,
  });
  process.env.DEBUG_TOKEN = debugToken.token;
  console.log(
    `[main] debug token ready (source=${debugToken.source}, file=${debugTokenFilePath(app.getPath("userData"))})`,
  );

  // Start backend HTTP server as a child process
  try {
    await startBackendProcess({ dataDir: defaultDataDir });
  } catch (err) {
    console.error("[main] Failed to start backend process:", err);
    // EADDRINUSE dialog is already shown by backend-process.ts
    // Continue to create window — frontend will show connection error
  }

  // Register desktop-only IPC handlers
  registerDesktopIpc(defaultDataDir, () => mainWindow);

  // Create window
  createWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

// Graceful shutdown: mark as shutting down before quit
app.on("before-quit", () => {
  markShuttingDown();
});

// Synchronous cleanup on quit — SIGKILL the child process
app.on("will-quit", () => {
  cleanupBackendProcess();
});

app.on("window-all-closed", () => {
  // On macOS, apps typically stay active with no windows until the user
  // explicitly quits via Cmd+Q. The activate handler recreates the window.
  if (process.platform !== "darwin") {
    app.quit();
  }
});

// ---------------------------------------------------------------------------
// Resolve preload script path
// ---------------------------------------------------------------------------

/**
 * In development and `npm run dev`, preload.js lives at dist/preload.js
 * alongside main.js. In the packaged app, it's copied to resources/preload.js
 * (outside asar) by extraResources — Electron's webPreferences.preload needs a
 * real file path and must load it as CommonJS (the renderer sandbox cannot
 * load CJS from inside app.asar).
 */
function preloadPath(): string {
  const localPreload = path.join(thisDir, "preload.js");
  try {
    const fse = require("fs-extra") as typeof import("fs-extra");
    if (fse.pathExistsSync(localPreload)) return localPreload;
  } catch (err) {
    // fs-extra not available (shouldn't happen in packaged app) — fall through to resourcesPath
    console.warn("[main] fs-extra require failed in preloadPath, falling back to resourcesPath:", err instanceof Error ? err.message : String(err));
  }
  // Packaged app: resources/preload.js (outside asar)
  return path.join(process.resourcesPath, "preload.js");
}

// ---------------------------------------------------------------------------
// Ensure data directory exists
// ---------------------------------------------------------------------------

async function initDefaultData(dataDir: string): Promise<void> {
  const fse = await import("fs-extra");
  // Ensure the data directory exists.
  // Seed data initialization is handled by the backend process
  // (both server-main.ts and index.ts), which copies from
  // packages/backend/seed/ (→ resources/seed/ when packaged) on first run.
  // The old data-default-backup copy is removed because:
  //   1. It was v1 format (incompatible with current v6)
  //   2. It contained API keys in config.json
  //   3. The path didn't resolve correctly in packaged apps
  //   4. It didn't include chat sessions
  await fse.ensureDir(dataDir);
}
