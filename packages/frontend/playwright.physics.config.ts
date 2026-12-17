import { defineConfig } from "@playwright/test";
import path from "node:path";

const dataDir = process.env.PHYSICS_E2E_DATA_DIR;
if (!dataDir) throw new Error("请设置隔离的 PHYSICS_E2E_DATA_DIR");

export default defineConfig({
  testDir: "./e2e",
  testMatch: "physics-deep-teaching.spec.ts",
  workers: 1,
  retries: 0,
  webServer: [
    {
      command: "node --import tsx src/index.ts",
      cwd: path.resolve(process.cwd(), "../backend"),
      env: { ...process.env, DATA_DIR: dataDir, BACKEND_PORT: "3301" },
      url: "http://127.0.0.1:3301/api/health",
      reuseExistingServer: false,
      timeout: 90_000,
    },
    {
      command: "node ../../node_modules/vite/bin/vite.js --host 127.0.0.1",
      env: { ...process.env, BACKEND_PORT: "3301", FRONTEND_PORT: "5313" },
      url: "http://127.0.0.1:5313",
      reuseExistingServer: false,
      timeout: 90_000,
    },
  ],
});
