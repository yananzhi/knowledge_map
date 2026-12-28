import { defineConfig } from "@playwright/test";

const externalUrl = process.env.KW_HTML_VALIDATION_UI_URL;
const url = externalUrl ?? `http://127.0.0.1:${process.env.KW_HTML_VALIDATION_UI_PORT ?? 7517}`;
process.env.KW_HTML_VALIDATION_UI_URL = url;

export default defineConfig({
  testDir: ".", testMatch: "html-validation-real.spec.ts", workers: 1, retries: 0,
  outputDir: "../../../data/logs/html-validation-fix/ui-results",
  use: { headless: true, trace: "retain-on-failure" },
  webServer: externalUrl ? undefined : {
    command: "node --import tsx html-validation-server.ts",
    url: `${url}/api/health`, reuseExistingServer: false, timeout: 60_000,
  },
});
