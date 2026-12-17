/**
 * Electron E2E test fixtures for Playwright.
 *
 * Launches the Electron application with backend + frontend running,
 * and provides helpers for interacting with the app including:
 * - Electron app lifecycle (launch / close)
 * - iframe postMessage spying (addInitScript)
 * - Navigation helpers (click map node, wait for page viewer)
 *
 * Usage in test files:
 *   import { electronTest } from "./electron-fixture";
 *   electronTest("my test", async ({ electronApp, page }) => { ... });
 */

import { test as base, type ElectronApplication, type Page } from "@playwright/test";
import { _electron as electron } from "playwright";
import path from "node:path";
import { fileURLToPath } from "node:url";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type ElectronFixture = {
  electronApp: ElectronApplication;
  page: Page;
};

interface PostMessageLogEntry {
  direction: string;
  action: string;
  payload: unknown;
  origin?: string;
  timestamp: number;
}

// ---------------------------------------------------------------------------
// Resolve Electron entry point
// ---------------------------------------------------------------------------

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * Resolve the path to the compiled Electron main.js entry point.
 * In dev mode, this is packages/electron/dist/main.js.
 */
function resolveMainPath(): string {
  // This file is in packages/frontend/e2e/
  // Go up to monorepo root, then into packages/electron/dist/
  const monorepoRoot = path.resolve(__dirname, "../..");
  return path.join(monorepoRoot, "packages/electron/dist/main.js");
}

// ---------------------------------------------------------------------------
// Custom test fixture
// ---------------------------------------------------------------------------

export const electronTest = base.extend<ElectronFixture>({
  electronApp: async ({}, use) => {
    const mainPath = resolveMainPath();

    const app = await electron.launch({
      args: [mainPath],
      env: {
        ...process.env,
        ELECTRON_DEV: "true",
        // Use a separate data directory for E2E tests to avoid polluting real data
        DATA_DIR: path.resolve(__dirname, "../../backend/data-e2e-electron"),
      },
    });

    await use(app);
    await app.close();
  },

  page: async ({ electronApp }, use) => {
    const page = await electronApp.firstWindow();
    await use(page);
  },
});

// ---------------------------------------------------------------------------
// Helper: inject postMessage spy into all frames
// ---------------------------------------------------------------------------

/**
 * Inject a postMessage spy that captures all window.postMessage calls
 * and received message events across all frames (parent + iframe).
 *
 * The spy stores messages in window.__postMessageLog as an array of
 * { direction, action, payload, timestamp } objects.
 *
 * Call this BEFORE navigating to pages that send postMessage.
 */
export async function injectPostMessageSpy(page: Page): Promise<void> {
  await page.context().addInitScript(() => {
    // This runs in the browser context — no TS types available
    const w = window as unknown as Record<string, unknown>;
    // Spy on outgoing postMessage calls
    const origPostMessage = window.postMessage.bind(window);
    window.postMessage = function (msg: unknown, targetOrigin?: string, transfer?: unknown) {
      if (typeof msg === "object" && msg !== null) {
        const data = msg as Record<string, unknown>;
        if (!w.__postMessageLog) w.__postMessageLog = [];
        (w.__postMessageLog as PostMessageLogEntry[]).push({
          direction: "out",
          action: String(data.action ?? "unknown"),
          payload: data.payload ?? {},
          timestamp: Date.now(),
        });
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return origPostMessage(msg as any, targetOrigin as any, transfer as any);
    };

    // Spy on incoming message events
    window.addEventListener("message", (event: MessageEvent) => {
      if (typeof event.data === "object" && event.data !== null) {
        const data = event.data as Record<string, unknown>;
        if (!w.__postMessageLog) w.__postMessageLog = [];
        (w.__postMessageLog as PostMessageLogEntry[]).push({
          direction: "in",
          action: String(data.action ?? "unknown"),
          payload: data.payload ?? {},
          origin: event.origin,
          timestamp: Date.now(),
        });
      }
    });
  });
}

/**
 * Read the captured postMessage log from the given frame (or main frame).
 * Returns array of { direction, action, payload, origin?, timestamp } objects.
 */
export async function getPostMessageLog(
  page: Page,
  frameUrl?: string,
): Promise<PostMessageLogEntry[]> {
  const targetFrame = frameUrl
    ? page.frame({ url: frameUrl })
    : page.mainFrame();

  if (!targetFrame) return [];

  const raw = await targetFrame.evaluate(() => {
    const w = window as unknown as Record<string, unknown>;
    return (w.__postMessageLog ?? []) as PostMessageLogEntry[];
  });

  return raw;
}

/**
 * Wait for a specific postMessage action to appear in the log.
 * Polls until found or timeout expires.
 */
export async function waitForPostMessage(
  page: Page,
  action: string,
  options?: { timeout?: number; direction?: string },
): Promise<void> {
  const timeout = options?.timeout ?? 5000;
  const direction = options?.direction ?? "in";

  await page.waitForFunction(
    (args: { action: string; direction: string }) => {
      const w = window as unknown as Record<string, unknown>;
      const log = (w.__postMessageLog ?? []) as PostMessageLogEntry[];
      return log.some(
        (msg) => msg.action === args.action && msg.direction === args.direction,
      );
    },
    { action, direction },
    { timeout },
  );
}
