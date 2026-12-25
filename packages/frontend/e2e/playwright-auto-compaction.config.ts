import path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { defineConfig } from "@playwright/test";

const directory = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(directory, "../../..");
const frontend = path.join(root, "packages", "frontend");
const backendPort = process.env.KW_AUTO_COMPACT_BACKEND_PORT ?? "3338";
const frontendPort = process.env.KW_AUTO_COMPACT_FRONTEND_PORT ?? "5338";
const runId = process.env.KW_AUTO_COMPACT_RUN_ID ?? randomUUID();
process.env.KW_AUTO_COMPACT_RUN_ID = runId;
const dataDir = process.env.KW_AUTO_COMPACT_DATA_DIR ?? path.join(os.tmpdir(), `kw-auto-compact-ui-${randomUUID()}`);
process.env.KW_AUTO_COMPACT_DATA_DIR = dataDir;
process.env.KW_AUTO_COMPACT_BASE_URL = `http://127.0.0.1:${frontendPort}`;
const runtime = path.join(root, "vendor", "ms-playwright");
const manifest: { executableRelPath: string } = JSON.parse(readFileSync(path.join(runtime, "browser-runtime.json"), "utf8"));
const environment = { BACKEND_PORT: backendPort, FRONTEND_PORT: frontendPort, KW_AUTO_COMPACT_DATA_DIR: dataDir,
  CODEBUDDY_SAFE_DELETE_ENABLED: "0", KW_E2E_REAL_LLM: "1" };

export default defineConfig({
  testDir: directory,
  testMatch: "auto-compaction-real.spec.ts",
  outputDir: path.join(root, "data", "logs", `auto-compaction-playwright-${runId}`),
  reporter: [["list"], ["json", { outputFile: path.join(root, "data", "logs", `auto-compaction-playwright-results-${runId}.json`) }]],
  workers: 1, retries: 0, timeout: 600_000,
  use: { baseURL: process.env.KW_AUTO_COMPACT_BASE_URL, viewport: { width: 1365, height: 900 },
    trace: "retain-on-failure", screenshot: "only-on-failure",
    launchOptions: { executablePath: path.join(runtime, manifest.executableRelPath) } },
  webServer: [
    { command: `"${process.execPath}" --import tsx "${path.join(directory, "auto-compaction-real-server.ts")}"`,
      cwd: root, url: `http://127.0.0.1:${backendPort}/api/auth/status`, env: environment, reuseExistingServer: false, timeout: 90_000 },
    { command: `"${process.execPath}" "${path.join(root, "node_modules", "vite", "bin", "vite.js")}" --host 127.0.0.1 --port ${frontendPort} --strictPort`,
      cwd: frontend, url: process.env.KW_AUTO_COMPACT_BASE_URL, env: environment, reuseExistingServer: false, timeout: 60_000 },
  ],
});
