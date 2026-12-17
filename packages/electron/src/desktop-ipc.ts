/**
 * Desktop-only IPC handlers for Electron.
 *
 * In the new HTTP architecture, all business logic goes through the fork'd
 * Fastify HTTP server — the frontend uses HttpTransport directly.
 * Only desktop-specific operations (data directory, backend status, port
 * configuration) remain as IPC handlers.
 *
 * The old ipc-handlers.ts is deprecated and should not be used.
 */

import { ipcMain, dialog, BrowserWindow } from "electron";
import path from "node:path";
import fs from "node:fs";
import {
  startBackendProcess,
  stopBackendProcess,
  getBackendStatus,
  getBackendConfigPath,
  type BackendProcessOptions,
} from "./backend-process.js";

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

let currentDataDir: string;

// ---------------------------------------------------------------------------
// Register desktop IPC handlers
// ---------------------------------------------------------------------------

/**
 * Register desktop-only IPC handlers.
 *
 * @param dataDir - Current data directory path
 * @param getMainWindow - Function to get the main BrowserWindow (may be null)
 */
export function registerDesktopIpc(
  dataDir: string,
  getMainWindow: () => BrowserWindow | null,
): void {
  currentDataDir = dataDir;

  // ====== Data directory management ======

  ipcMain.handle("desktop:selectDataDir", async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender) ?? getMainWindow();
    if (!win) return null;

    const result = await dialog.showOpenDialog(win, {
      properties: ["openDirectory"],
      title: "Select Data Directory",
    });

    if (result.canceled) return null;

    const selectedPath = result.filePaths[0];
    currentDataDir = selectedPath;

    // Restart backend with new data directory
    await stopBackendProcess();
    try {
      await startBackendProcess({ dataDir: currentDataDir });
      // Notify renderer of the change
      win.webContents.send("backend:data-dir-changed", { path: selectedPath });
    } catch (err) {
      console.error("[desktop-ipc] Failed to restart backend after data dir change:", err);
    }

    return selectedPath;
  });

  ipcMain.handle("desktop:getDataDir", async () => {
    return currentDataDir;
  });

  // 只选择目录并返回路径，不切换数据底座（F05 接入已有地图目录用）。
  ipcMain.handle("desktop:pickDirectory", async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender) ?? getMainWindow();
    if (!win) return null;
    const result = await dialog.showOpenDialog(win, {
      properties: ["openDirectory"],
      title: "选择要接入的旧数据目录",
    });
    if (result.canceled) return null;
    return result.filePaths[0] ?? null;
  });

  // ====== Backend status ======

  ipcMain.handle("desktop:backendStatus", async () => {
    return getBackendStatus();
  });

  // ====== Port configuration ======

  ipcMain.handle("desktop:selectPort", async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender) ?? getMainWindow();
    if (!win) return null;

    const configPath = getBackendConfigPath();
    const currentPort = getBackendStatus().port;

    const result = await dialog.showMessageBox(win, {
      type: "question",
      title: "Change Backend Port",
      message: `Current port: ${currentPort}\n\nTo change the port, edit the configuration file:\n${configPath}\n\nExample content:\n{\n  "port": 3002\n}\n\nClick "Open Config" to open the file, then restart the application.`,
      buttons: ["Open Config", "Cancel"],
      defaultId: 0,
      cancelId: 1,
    });

    if (result.response === 0) {
      // Ensure config file exists with current port
      ensureBackendConfig(currentPort);

      // Open the config file with the OS default editor
      const { shell } = await import("electron");
      await shell.openPath(configPath);
    }

    return null;
  });
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Ensure `backend-config.json` exists in userData with the current port.
 * If the file doesn't exist, create it with the given port.
 */
function ensureBackendConfig(currentPort: number): void {
  const configPath = getBackendConfigPath();
  try {
    if (!fs.existsSync(configPath)) {
      const dir = path.dirname(configPath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      fs.writeFileSync(
        configPath,
        JSON.stringify({ port: currentPort }, null, 2) + "\n",
        "utf-8",
      );
    }
  } catch (err) {
    console.error("[desktop-ipc] Failed to create backend config:", err);
  }
}

/**
 * Update the stored data directory (called when backend restarts with new dir).
 */
export function updateDataDir(newDir: string): void {
  currentDataDir = newDir;
}
