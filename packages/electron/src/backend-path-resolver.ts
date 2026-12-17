/**
 * Port and path resolution utilities for the backend process.
 *
 * Pure functions with no process-lifecycle state — safe to import from
 * any module without creating circular dependencies on backend-process state.
 */

import { app } from "electron";
import path from "node:path";
import fs from "node:fs";

// CJS-compatible __dirname: in CJS bundles, import.meta.url is empty,
// but __dirname is natively available. In ESM (dev mode), we derive it
// from import.meta.url.
declare const __dirname: string | undefined;
const thisDir = typeof __dirname !== "undefined" && __dirname
  ? __dirname
  : path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));

// ---------------------------------------------------------------------------
// Port configuration
// ---------------------------------------------------------------------------

const DEFAULT_PORT = 3001;

/**
 * Read user-configured port from `backend-config.json` in Electron userData.
 * Returns DEFAULT_PORT (3001) if file is missing or invalid.
 */
export function loadUserPort(): number {
  const configPath = path.join(app.getPath("userData"), "backend-config.json");
  try {
    const content = fs.readFileSync(configPath, "utf-8");
    const userConfig = JSON.parse(content) as { port?: unknown };
    if (
      typeof userConfig.port === "number" &&
      userConfig.port > 0 &&
      userConfig.port < 65536
    ) {
      return userConfig.port;
    }
  } catch (err) {
    // File not found or invalid JSON — use default
    console.warn("[backend-process] user config port unreadable, using default:", err instanceof Error ? err.message : String(err));
  }
  return DEFAULT_PORT;
}

/**
 * Resolve the effective port: explicit option > user config > default.
 */
export function resolvePort(options: { port?: number }): number {
  if (options.port) return options.port;
  return loadUserPort();
}

/**
 * Return the path to `backend-config.json` for display in error dialogs.
 */
export function getBackendConfigPath(): string {
  return path.join(app.getPath("userData"), "backend-config.json");
}

// ---------------------------------------------------------------------------
// Resolve server-main.js path
// ---------------------------------------------------------------------------

/**
 * Resolve the path to the compiled `server-main.js` entry point.
 *
 * - Dev mode (`ELECTRON_DEV=true`): looks in `../../backend/dist/` relative
 *   to this source file (monorepo structure, tsc-compiled output).
 * - Packaged mode: looks for the esbuild-bundled single file at
 *   `resources/backend/backend.js` (copied by electron-builder from dist-bundle/).
 *   Falls back to the old loose-file layout for backward compatibility.
 */
export function resolveServerMainPath(): string {
  const isDev = process.env.ELECTRON_DEV === "true";

  if (isDev) {
    // Dev: tsx runs src/main.ts directly, thisDir is packages/electron/src/
    return path.resolve(thisDir, "../../backend/dist/server-main.js");
  }

  // Packaged: electron-builder places files in two locations:
  //
  //   resources/app/                          — "files" glob (electron, frontend, shared dist)
  //   resources/                              — "extraResources" (node_modules, preload.js, backend bundle)
  //
  // The backend is now bundled as a single file at resources/backend/backend.js.
  const resourcesPath = process.resourcesPath;

  // Priority 1: bundled backend (resources/backend/backend.js)
  const bundlePath = path.resolve(
    resourcesPath,
    "backend/backend.js",
  );
  if (fs.existsSync(bundlePath)) return bundlePath;

  // Priority 2: old loose-file layout (backward compatibility during transition)
  const extraNmPath = path.resolve(
    resourcesPath,
    "node_modules/@knowledge-world/backend/dist/server-main.js",
  );
  if (fs.existsSync(extraNmPath)) return extraNmPath;

  const appPath = app.getAppPath();
  const nmPath = path.resolve(
    appPath,
    "node_modules/@knowledge-world/backend/dist/server-main.js",
  );
  if (fs.existsSync(nmPath)) return nmPath;

  const directPath = path.resolve(
    appPath,
    "packages/backend/dist/server-main.js",
  );
  if (fs.existsSync(directPath)) return directPath;

  // Fallback: return the bundle path even if it doesn't exist yet
  // (will fail with a clear error when fork() is attempted)
  return bundlePath;
}
