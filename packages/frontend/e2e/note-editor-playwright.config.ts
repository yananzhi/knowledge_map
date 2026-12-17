import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "@playwright/test";

const configDirectory = path.dirname(fileURLToPath(import.meta.url));
const frontendDirectory = path.resolve(configDirectory, "..");
const viteCli = path.resolve(frontendDirectory, "../../node_modules/vite/bin/vite.js");
const viteConfig = path.resolve(configDirectory, "note-editor.vite.config.ts");
const isProductionFixture = process.env.NOTE_EDITOR_PRODUCTION === "1";
const port = isProductionFixture ? 5195 : 5194;

export default defineConfig({
  testDir: configDirectory,
  testMatch: "note-editor.spec.ts",
  outputDir: path.resolve(frontendDirectory, "data-test/note-editor-playwright"),
  retries: 0,
  workers: 1,
  timeout: 30_000,
  expect: { timeout: 15_000 },
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    trace: "retain-on-failure",
  },
  webServer: {
    command: isProductionFixture
      ? `"${process.execPath}" "${viteCli}" preview --config "${viteConfig}" --host 127.0.0.1 --port ${port} --strictPort`
      : `"${process.execPath}" "${viteCli}" --config "${viteConfig}" --host 127.0.0.1 --port ${port} --strictPort`,
    url: `http://127.0.0.1:${port}/e2e/fixtures/notes/math/`,
    reuseExistingServer: false,
    timeout: 30_000,
  },
});