/**
 * packaged-app-basic.spec.mjs
 *
 * End-to-end tests against the PACKAGED Electron Windows app (win-unpacked exe),
 * driven via Playwright + CDP (see launch-packaged-app.mjs).
 *
 * Each test launches a FRESH app instance (state isolation) — this is the
 * correct E2E architecture and sidesteps the "close settings panel" reliability
 * problem (2 identical × buttons; backdrop onClick doesn't reliably fire).
 *
 * Covers:
 *   1. App boots + renders knowledge map (smoke)
 *   2. Open settings panel  → "LLM 配置" appears
 *   3. Open history panel   → history UI appears
 *
 * Run: node plan/tmp/electron-e2e-explore/packaged-app-basic.spec.mjs
 */

import { expect } from "@playwright/test";
import path from "node:path";
import fs from "node:fs";
import { launchPackagedApp, defaultExePath } from "./launch-packaged-app.mjs";

const PROJECT_ROOT = path.resolve(import.meta.dirname, "../../..");
const EXE = defaultExePath(PROJECT_ROOT);
const BASE_DATA = path.join(PROJECT_ROOT, "plan/tmp/electron-e2e-explore/data-basic");
const SHOTS = path.join(PROJECT_ROOT, "plan/tmp/electron-e2e-explore/shots");
fs.mkdirSync(SHOTS, { recursive: true });

let portCounter = 9280;
async function freshSession(testName) {
  const dataDir = path.join(BASE_DATA, testName);
  fs.rmSync(dataDir, { recursive: true, force: true });
  const launched = await launchPackagedApp({
    exePath: EXE,
    dataDir,
    cdpPort: portCounter++,
    renderStabilizeMs: 7000,
  });
  return launched;
}

const results = [];
async function step(name, fn) {
  const t0 = Date.now();
  try { await fn(); results.push({ name, passed: true, ms: Date.now()-t0 }); console.log(`  ✓ ${name}`); }
  catch (err) { results.push({ name, passed: false, ms: Date.now()-t0, err: err?.message ?? String(err) }); console.log(`  ✗ ${name} — ${err?.message ?? err}`); }
}

console.log("\n=== packaged-app-basic (fresh session per test) ===");

// Test 1: boot + render
let s = await freshSession("boot");
await step("app boots and renders the knowledge map SVG", async () => {
  await expect(s.page.locator("svg").first()).toBeVisible({ timeout: 15000 });
  // Confirm map data loaded — root node exists
  await expect(s.page.locator('[data-node-id="root"]')).toBeVisible({ timeout: 10000 });
  await s.page.screenshot({ path: path.join(SHOTS, "basic-boot.png") });
});
await s.cleanup();

// Test 2: settings
s = await freshSession("settings");
await step("open settings panel shows LLM 配置", async () => {
  await s.page.click('button[title="设置"]', { timeout: 10000 });
  await expect(s.page.getByText("LLM 配置", { exact: true })).toBeVisible({ timeout: 10000 });
  // Also confirm the "+ 添加 LLM 配置" button (settings-only element) is visible
  await expect(s.page.getByRole("button", { name: /添加 LLM 配置/ })).toBeVisible({ timeout: 5000 });
  await s.page.screenshot({ path: path.join(SHOTS, "basic-settings.png") });
});
await s.cleanup();

// Test 3: history
s = await freshSession("history");
await step("open history panel shows history UI", async () => {
  await s.page.click('button[title="历史管理"]', { timeout: 10000 });
  await s.page.waitForTimeout(1500);
  await s.page.screenshot({ path: path.join(SHOTS, "basic-history.png") });
  const bodyText = await s.page.evaluate(() => document.body.innerText);
  if (!/历史|版本|回退|操作记录/.test(bodyText)) {
    throw new Error("history panel did not show expected text (历史/版本/回退)");
  }
});
await s.cleanup();

console.log("\n--- summary ---");
for (const r of results) console.log(`  ${r.passed?"PASS":"FAIL"}  ${r.name}`);
const allPassed = results.every(r => r.passed);
console.log(`\n${allPassed ? "ALL PASSED" : "SOME FAILED"}`);
process.exitCode = allPassed ? 0 : 1;
