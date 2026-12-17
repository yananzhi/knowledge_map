// Smoke test 1: Can Playwright launch the PACKAGED Electron exe?
//
// Goal: launch dist-electron/win-unpacked/KnowledgeWorld.exe, wait for the
// first window, capture its title + url, screenshot it, close it.
//
// This is the single most important experiment tonight. If this works, the
// whole "Playwright drives packaged Windows app" plan is viable.
//
// Run: node plan/tmp/electron-e2e-explore/smoke-1-launch-exe.mjs

import { _electron as electron } from "playwright";
import path from "node:path";
import fs from "node:fs";

const PROJECT_ROOT = path.resolve(import.meta.dirname, "../../..");
const EXE = path.join(PROJECT_ROOT, "dist-electron/win-unpacked/KnowledgeWorld.exe");
const DATA_DIR = path.join(PROJECT_ROOT, "plan/tmp/electron-e2e-explore/data-smoke1");
const SHOT_DIR = path.join(PROJECT_ROOT, "plan/tmp/electron-e2e-explore/shots");
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(SHOT_DIR, { recursive: true });

console.log("[smoke1] exe:", EXE);
console.log("[smoke1] exists:", fs.existsSync(EXE));
if (!fs.existsSync(EXE)) {
  console.error("[smoke1] ABORT: exe not found. Run build_exe.bat first.");
  process.exit(2);
}

const t0 = Date.now();
let app;
try {
  console.log("[smoke1] launching packaged exe via Playwright _electron...");
  app = await electron.launch({
    executablePath: EXE,
    env: {
      ...process.env,
      // Isolate data dir so we don't touch the user's real data
      DATA_DIR,
      // Disable auto-updater network calls during smoke test
      KW_E2E: "1",
    },
    timeout: 60_000,
  });
  console.log("[smoke1] launched. pid =", app.process().pid);

  // Capture console messages from renderer for debugging
  app.on("window", (page) => {
    page.on("console", (msg) => console.log(`[smoke1][renderer:console] ${msg.type()}: ${msg.text()}`));
    page.on("pageerror", (err) => console.log(`[smoke1][renderer:error] ${err.message}`));
  });

  console.log("[smoke1] waiting for first window...");
  const page = await app.firstWindow({ timeout: 60_000 });
  console.log("[smoke1] first window got. title =", await page.title());
  console.log("[smoke1] url =", page.url());

  // Give the app a moment to render (backend child process needs to start)
  await page.waitForTimeout(8000);

  const allPages = app.windows();
  console.log("[smoke1] window count =", allPages.length);
  for (const w of allPages) {
    console.log("[smoke1]   window url =", w.url(), "title =", await w.title().catch(() => "<no title>"));
  }

  const shot = path.join(SHOT_DIR, "smoke1-after-8s.png");
  await page.screenshot({ path: shot, fullPage: false });
  console.log("[smoke1] screenshot saved:", shot);

  // Try to read some DOM to confirm the app actually rendered
  const bodyText = await page.evaluate(() => document.body?.innerText?.slice(0, 200) ?? "<empty>").catch((e) => `<eval failed: ${e.message}>`);
  console.log("[smoke1] body text (first 200 chars):\n", bodyText);

  console.log("[smoke1] SUCCESS — packaged exe launched & window captured");
  process.exitCode = 0;
} catch (err) {
  console.error("[smoke1] FAILED:", err?.message ?? err);
  if (err?.stack) console.error(err.stack);
  process.exitCode = 1;
} finally {
  if (app) {
    try { await app.close(); } catch {}
  }
  console.log(`[smoke1] done in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}
