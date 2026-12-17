import { defineConfig } from "@playwright/test";

/**
 * E09 性能测量专属配置（手动跑，不进默认 e2e）。
 *
 * 运行：node scripts/perf-multi-map.mjs（或在此目录执行
 *   npx playwright test -c perf.config.ts，需后端 3001 已起）。
 * 主 playwright.config.ts 以 testIgnore 排除本 spec（分钟级，不进 release 门禁）。
 */
export default defineConfig({
  testDir: "./e2e",
  testMatch: "**/multi-map-e09-perf.spec.ts",
  workers: 1,
  retries: 0,
  timeout: 600_000,
  use: {
    baseURL: "http://localhost:5173",
  },
  webServer: {
    command: "npm run dev",
    url: "http://localhost:5173",
    reuseExistingServer: true,
  },
});
