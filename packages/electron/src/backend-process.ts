/**
 * Backend HTTP process lifecycle manager for Electron desktop mode.
 *
 * Forks the Fastify HTTP server as a child process and manages its full
 * lifecycle: startup (with ready signal), health check (HTTP heartbeat),
 * crash restart (exponential backoff), graceful shutdown (SIGTERM/SIGKILL),
 * and orphan protection (disconnect event).
 *
 * Port configuration:
 *   - Default port: 3001
 *   - User override: `backend-config.json` in Electron userData directory
 *   - Port conflict (EADDRINUSE): shows dialog with config file path
 */

import { dialog } from "electron";
import { fork, type ChildProcess } from "node:child_process";
import path from "node:path";
import {
  loadUserPort,
  resolvePort,
  getBackendConfigPath,
  resolveServerMainPath,
} from "./backend-path-resolver.js";

// Re-export getBackendConfigPath so existing consumers (desktop-ipc.ts) don't
// need to change their import path.
export { getBackendConfigPath } from "./backend-path-resolver.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface BackendProcessOptions {
  /** Root data directory containing per-user subdirectories */
  dataDir: string;
  /** Port to listen on (overrides backend-config.json if provided) */
  port?: number;
}

export interface BackendStatus {
  running: boolean;
  port: number;
  pid: number | null;
  restartCount: number;
}

type ChildMessage =
  | { type: "ready"; port: number }
  | { type: "error"; code: string; message: string; port: number };

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

let backendProcess: ChildProcess | null = null;
let currentOptions: BackendProcessOptions;
let currentPort = 0;
let isShuttingDown = false;
let restartCount = 0;
let restartTimer: NodeJS.Timeout | null = null;
let healthCheckInterval: NodeJS.Timeout | null = null;
let consecutiveHealthFailures = 0;
let lastStartTime = 0;

const MAX_RESTART_COUNT = 5;
const HEALTH_CHECK_INTERVAL_MS = 15_000;
const HEALTH_CHECK_TIMEOUT_MS = 5_000;
const HEALTH_CHECK_MAX_FAILURES = 3;
const STARTUP_TIMEOUT_MS = 30_000;
const SHUTDOWN_SIGTERM_TIMEOUT_MS = 5_000;
const SHUTDOWN_SIGKILL_TIMEOUT_MS = 3_000;
const STABLE_UPTIME_MS = 60_000; // Reset restartCount after 60s uptime

// ---------------------------------------------------------------------------
// Health check
// ---------------------------------------------------------------------------

function startHealthCheck(): void {
  stopHealthCheck();
  consecutiveHealthFailures = 0;

  healthCheckInterval = setInterval(async () => {
    if (!backendProcess || !currentPort || isShuttingDown) return;

    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), HEALTH_CHECK_TIMEOUT_MS);

      const res = await fetch(`http://localhost:${currentPort}/api/health`, {
        signal: controller.signal,
      });
      clearTimeout(timeout);

      if (res.ok) {
        consecutiveHealthFailures = 0;
      } else {
        consecutiveHealthFailures++;
      }
    } catch {
      consecutiveHealthFailures++;
    }

    if (consecutiveHealthFailures >= HEALTH_CHECK_MAX_FAILURES) {
      console.error(
        `[backend-process] Health check failed ${consecutiveHealthFailures} times, killing process`,
      );
      killProcess();
    }
  }, HEALTH_CHECK_INTERVAL_MS);
}

function stopHealthCheck(): void {
  if (healthCheckInterval) {
    clearInterval(healthCheckInterval);
    healthCheckInterval = null;
  }
  consecutiveHealthFailures = 0;
}

// ---------------------------------------------------------------------------
// Process lifecycle
// ---------------------------------------------------------------------------

/**
 * Start the backend HTTP child process.
 *
 * Resolves when the child sends `{ type: "ready" }` via IPC.
 * Rejects on startup timeout or if the child sends an error (e.g. EADDRINUSE).
 */
export async function startBackendProcess(
  options: BackendProcessOptions,
): Promise<void> {
  if (backendProcess && !backendProcess.killed) {
    console.warn("[backend-process] Already running, stopping first");
    await stopBackendProcess();
  }

  currentOptions = options;
  const port = resolvePort(options);
  currentPort = port;

  const serverMainPath = resolveServerMainPath();
  console.log(
    `[backend-process] Forking backend on port ${port}, dataDir=<data>`,
  );

  // Packaged: resources/ms-playwright (outside app.asar). Dev: let the backend
  // resolve vendor/ms-playwright from the repo; do NOT point it at Electron's
  // resources dir (which has no browser).
  const isDev = process.env.ELECTRON_DEV === "true";
  const browserRuntimeEnv = isDev
    ? {}
    : {
        // Set even when missing so the backend reports the exact expected path.
        KW_PLAYWRIGHT_BROWSERS_PATH: path.join(process.resourcesPath, "ms-playwright"),
        // Backend is a plain Node child and cannot read files inside app.asar.
        KW_PAGE_ASSETS_DIR: path.join(process.resourcesPath, "page-assets"),
      };

  return new Promise<void>((resolve, reject) => {
    const startupTimer = setTimeout(() => {
      console.error("[backend-process] Startup timeout (30s)");
      killProcess();
      reject(new Error("Backend process startup timeout"));
    }, STARTUP_TIMEOUT_MS);

    try {
      backendProcess = fork(serverMainPath, [], {
        env: {
          ...process.env,
          BACKEND_PORT: String(port),
          BACKEND_HOST: "0.0.0.0",
          DATA_DIR: options.dataDir,
          KW_DISTRIBUTION: isDev ? "electron-dev" : "electron",
          ...browserRuntimeEnv,
        },
        stdio: ["pipe", "pipe", "pipe", "ipc"],
      });
    } catch (err) {
      clearTimeout(startupTimer);
      reject(
        new Error(
          `Failed to fork backend process: ${err instanceof Error ? err.message : String(err)}`,
        ),
      );
      return;
    }

    lastStartTime = Date.now();

    // Forward child stdout/stderr to main process console
    backendProcess.stdout?.on("data", (data: Buffer) => {
      process.stdout.write(data);
    });
    backendProcess.stderr?.on("data", (data: Buffer) => {
      process.stderr.write(data);
    });

    // Handle IPC messages from child
    backendProcess.on("message", (msg: ChildMessage) => {
      if (msg.type === "ready") {
        clearTimeout(startupTimer);
        console.log(`[backend-process] Ready on port ${msg.port}`);
        startHealthCheck();
        resolve();
      } else if (msg.type === "error") {
        clearTimeout(startupTimer);

        if (msg.code === "EADDRINUSE") {
          const configPath = getBackendConfigPath();
          dialog.showErrorBox(
            "Backend Port In Use",
            `Port ${msg.port} is already in use by another program.\n\n` +
              `To change the port, edit the file:\n${configPath}\n\n` +
              `Example content:\n{\n  "port": 3002\n}\n\n` +
              `Then restart the application.`,
          );
        }

        reject(new Error(msg.message));
      }
    });

    // Handle unexpected exit — schedule restart
    backendProcess.on("exit", (code, signal) => {
      clearTimeout(startupTimer);
      backendProcess = null;
      stopHealthCheck();

      console.log(
        `[backend-process] Exited with code=${code} signal=${signal}`,
      );

      if (isShuttingDown) return;

      // Reset restart count if process was stable for a while
      if (Date.now() - lastStartTime > STABLE_UPTIME_MS) {
        restartCount = 0;
      }

      restartCount++;
      if (restartCount > MAX_RESTART_COUNT) {
        console.error(
          `[backend-process] Exceeded max restart count (${MAX_RESTART_COUNT})`,
        );
        dialog.showErrorBox(
          "Backend Crashed",
          `The backend process has crashed ${MAX_RESTART_COUNT} times and will not be restarted.\n\n` +
            `Please restart the application manually.`,
        );
        return;
      }

      // Exponential backoff: 1s, 2s, 4s, 8s, ... max 60s
      const delay = Math.min(1000 * Math.pow(2, restartCount - 1), 60_000);
      console.log(
        `[backend-process] Restarting in ${delay}ms (attempt ${restartCount}/${MAX_RESTART_COUNT})`,
      );

      restartTimer = setTimeout(() => {
        restartTimer = null;
        startBackendProcess(currentOptions).catch((err) => {
          console.error("[backend-process] Restart failed:", err);
        });
      }, delay);
    });

    // Orphan protection: if parent dies, IPC channel disconnects
    backendProcess.on("disconnect", () => {
      console.log("[backend-process] Parent disconnected (orphan protection)");
      // The child process handles disconnect itself (gracefulShutdown)
    });
  });
}

/**
 * Stop the backend process gracefully.
 *
 * 1. Send "shutdown" IPC message
 * 2. Wait up to 5s for graceful exit
 * 3. Send SIGTERM
 * 4. Wait up to 3s
 * 5. Send SIGKILL
 */
export async function stopBackendProcess(): Promise<void> {
  stopHealthCheck();
  if (restartTimer) {
    clearTimeout(restartTimer);
    restartTimer = null;
  }

  if (!backendProcess || backendProcess.killed) {
    backendProcess = null;
    return;
  }

  return new Promise<void>((resolve) => {
    let settled = false;
    const proc = backendProcess;
    const done = () => {
      if (settled) return;
      settled = true;
      backendProcess = null;
      resolve();
    };

    // Step 1: Send graceful shutdown message
    try {
      proc?.send({ type: "shutdown" });
    } catch (err) {
      // Channel already closed — non-critical, fall through to SIGTERM/SIGKILL
      console.warn("[backend-process] IPC shutdown send failed (channel closed, non-critical):", err instanceof Error ? err.message : String(err));
    }

    // Step 2: Wait for graceful exit, then SIGTERM
    const sigtermTimer = setTimeout(() => {
      if (backendProcess && !backendProcess.killed) {
        console.log("[backend-process] Sending SIGTERM");
        backendProcess.kill("SIGTERM");
      }
    }, SHUTDOWN_SIGTERM_TIMEOUT_MS);

    // Step 3: After SIGTERM, send SIGKILL
    const sigkillTimer = setTimeout(() => {
      if (backendProcess && !backendProcess.killed) {
        console.log("[backend-process] Sending SIGKILL");
        backendProcess.kill("SIGKILL");
      }
    }, SHUTDOWN_SIGTERM_TIMEOUT_MS + SHUTDOWN_SIGKILL_TIMEOUT_MS);

    // Final cleanup
    const maxTimer = setTimeout(() => {
      done();
    }, SHUTDOWN_SIGTERM_TIMEOUT_MS + SHUTDOWN_SIGKILL_TIMEOUT_MS + 1_000);

    proc?.once("exit", () => {
      clearTimeout(sigtermTimer);
      clearTimeout(sigkillTimer);
      clearTimeout(maxTimer);
      done();
    });

    // If process is already dead
    if (proc?.exitCode !== null && proc?.exitCode !== undefined) {
      clearTimeout(sigtermTimer);
      clearTimeout(sigkillTimer);
      clearTimeout(maxTimer);
      done();
    }
  });
}

/**
 * Force-kill the backend process (used by health check after repeated failures).
 */
function killProcess(): void {
  if (!backendProcess || backendProcess.killed) {
    backendProcess = null;
    return;
  }
  backendProcess.kill("SIGKILL");
  // The exit handler will clean up
}

/**
 * Get current backend process status.
 */
export function getBackendStatus(): BackendStatus {
  return {
    running: backendProcess !== null && !backendProcess.killed,
    port: currentPort,
    pid: backendProcess?.pid ?? null,
    restartCount,
  };
}

/**
 * Mark that the app is shutting down — prevents restart attempts.
 * Call from `before-quit` event.
 */
export function markShuttingDown(): void {
  isShuttingDown = true;
  stopHealthCheck();
  if (restartTimer) {
    clearTimeout(restartTimer);
    restartTimer = null;
  }
}

/**
 * Synchronous cleanup for `will-quit` event.
 * Sends SIGKILL to the child process — no graceful shutdown wait.
 */
export function cleanupBackendProcess(): void {
  if (backendProcess && !backendProcess.killed) {
    try {
      backendProcess.kill("SIGKILL");
    } catch (err) {
      // Process may already be dead — non-critical
      console.warn("[backend-process] cleanupBackendProcess SIGKILL failed (process may be dead):", err instanceof Error ? err.message : String(err));
    }
  }
  backendProcess = null;
}
