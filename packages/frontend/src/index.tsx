import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App.js";
import { DebugPage } from "./pages/DebugPage.js";
import { DepGraphStandalonePage } from "./pages/DepGraphStandalonePage.js";
import { NoteStandalonePage } from "./pages/NoteStandalonePage.js";
import "./i18n/index.js";
import "./index.css";
import { DeploymentModeContext, type DeploymentMode } from "./contexts/DeploymentModeContext.js";
import { DeviceProvider } from "./contexts/DeviceContext.js";
import { ColorSchemeProvider } from "./contexts/ColorSchemeContext.js";
import { AppDialogHost } from "./components/AppDialog/index.js";
import { setDefaultTransport } from "./services/api/index.js";
import { HttpTransport } from "./services/http-transport.js";

// Forward renderer unhandled rejections to main process via console.error.
// main.ts already listens on webContents "console-message" and logs to terminal.
window.addEventListener("unhandledrejection", (event: PromiseRejectionEvent) => {
  console.error("[renderer] Unhandled Rejection:", event.reason);
});

// Detect deployment mode: Electron preload sets window.electronAPI.deploymentMode = "desktop"
const mode: DeploymentMode = (window as unknown as { electronAPI?: { deploymentMode?: string } })
  .electronAPI?.deploymentMode === "desktop"
  ? "desktop"
  : "server";

// Set the default transport SYNCHRONOUSLY before any React render.
// Both desktop and server modes now use HttpTransport.
// Desktop mode connects directly to the fork'd backend at localhost:3001,
// which also enables LAN access at http://<PC-IP>:3001.
if (mode === "desktop") {
  setDefaultTransport(new HttpTransport({ baseUrl: "http://localhost:3001" }), "http://localhost:3001");
} else {
  setDefaultTransport(new HttpTransport());
}

// In Electron, BrowserWindow.title is set at creation, but the
// frontend's <title> tag ("KnowledgeWorld") overrides it once the page loads.
// This restores the title so it stays "KnowledgeWorld".
document.title = "KnowledgeWorld";

// Dev-only worktree label (VITE_INSTANCE_TITLE in the gitignored repo-root
// .env, exposed by Vite). It makes the dev (:5173) and devt (:5174) tabs tell
// themselves apart — reading the wrong worktree's code is exactly how the
// 2026-09-30 mix-up went unnoticed. Gated on DEV so a packaged build can never
// bake a local label into the title.
const instanceTitle = import.meta.env.VITE_INSTANCE_TITLE;
if (import.meta.env.DEV && instanceTitle) {
  document.title = `${document.title} · ${instanceTitle}`;
}

// Debug dashboard is a standalone route that bypasses the main app (no Layout,
// no auth, no device context). It uses the backend's token-guarded /api/debug/*
// endpoints. Served by server-main.ts's SPA fallback: GET /debug returns this
// index.html, then we route client-side.
const isDebugRoute = window.location.pathname.replace(/\/+$/, "").endsWith("/debug");

// 内置依赖树也能当独立网页标签打开：/dependency-graph 直接渲染编辑器
// （不挂 Layout / Tab 体系 / 设备上下文），方便在浏览器里单独开一个标签。
// 与 /debug 同路数，走 server-main.ts 的 SPA fallback。
const isDepGraphRoute = window.location.pathname.replace(/\/+$/, "").endsWith("/dependency-graph");

if (isDepGraphRoute) document.title = "内置依赖树";

// 笔记独立页（/note?user=...&map=...&node=...&uid=...）：供 TabBar「在浏览器中打开」
// 在浏览器新标签 / 系统浏览器里单独打开一篇可编辑笔记，不挂 Layout / Tab。
const isNoteRoute = window.location.pathname.replace(/\/+$/, "").endsWith("/note");

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <DeploymentModeContext.Provider value={mode}>
      {isDebugRoute ? <DebugPage /> : isDepGraphRoute ? (
        <DepGraphStandalonePage />
      ) : isNoteRoute ? (
        <NoteStandalonePage />
      ) : (
        <DeviceProvider>
          <ColorSchemeProvider>
            <App />
          </ColorSchemeProvider>
        </DeviceProvider>
      )}
      <AppDialogHost />
    </DeploymentModeContext.Provider>
  </React.StrictMode>
);
