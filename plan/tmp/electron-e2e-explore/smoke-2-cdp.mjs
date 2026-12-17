// Smoke test 2: Launch packaged exe with --remote-debugging-port, attach via CDP.
//
// This is the ONLY approach that tests the REAL packaged runtime (the actual
// KnowledgeWorld.exe with its own Chromium). Playwright's _electron.launch
// can't drive a packaged exe directly (see attempt 1 failure), so we:
//   1. Spawn KnowledgeWorld.exe --remote-debugging-port=9223 manually
//   2. Wait for the CDP endpoint at http://localhost:9223
//   3. Connect Playwright chromium.connectOverCDP
//   4. Grab the window, screenshot, read DOM
//
// Run: node plan/tmp/electron-e2e-explore/smoke-2-cdp.mjs

import { chromium } from "playwright";
import { spawn, execSync } from "node:child_process";
import path from "node:path";
import fs from "node:fs";
import http from "node:http";

const PROJECT_ROOT = path.resolve(import.meta.dirname, "../../..");
const EXE = path.join(PROJECT_ROOT, "dist-electron/win-unpacked/KnowledgeWorld.exe");
const DATA_DIR = path.join(PROJECT_ROOT, "plan/tmp/electron-e2e-explore/data-smoke2");
const SHOT_DIR = path.join(PROJECT_ROOT, "plan/tmp/electron-e2e-explore/shots");
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(SHOT_DIR, { recursive: true });

const CDP_PORT = 9223;

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

/** Poll the CDP /json/version endpoint until it responds. */
function waitForCdp(port, timeoutMs = 60000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    function attempt() {
      const req = http.get(`http://127.0.0.1:${port}/json/version`, (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => {
          try {
            resolve(JSON.parse(body));
          } catch {
            resolve(body);
          }
        });
      });
      req.on("error", () => {
        if (Date.now() - start > timeoutMs) {
          reject(new Error(`CDP endpoint on port ${port} never came up`));
        } else {
          setTimeout(attempt, 500);
        }
      });
      req.setTimeout(2000, () => { req.destroy(); setTimeout(attempt, 500); });
    }
    attempt();
  });
}

const t0 = Date.now();
let exeProc = null;
let browser = null;
try {
  console.log("[smoke2] exe:", EXE, "exists:", fs.existsSync(EXE));
  console.log("[smoke2] spawning packaged exe with --remote-debugging-port=" + CDP_PORT);
  exeProc = spawn(EXE, [`--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${DATA_DIR}`], {
    env: { ...process.env, DATA_DIR },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: false,
  });
  exeProc.stdout?.on("data", (d) => process.stdout.write(`[smoke2][exe:stdout] ${d}`));
  exeProc.stderr?.on("data", (d) => process.stderr.write(`[smoke2][exe:stderr] ${d}`));
  exeProc.on("exit", (code, sig) => console.log(`[smoke2] exe exited code=${code} sig=${sig}`));

  console.log("[smoke2] waiting for CDP endpoint...");
  const version = await waitForCdp(CDP_PORT);
  console.log("[smoke2] CDP up. version:", JSON.stringify(version).slice(0, 200));

  console.log("[smoke2] connecting over CDP...");
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${CDP_PORT}`);

  // List existing contexts/pages
  let contexts = browser.contexts();
  console.log("[smoke2] contexts:", contexts.length);
  let pages = contexts.flatMap((c) => c.pages());
  console.log("[smoke2] pages initially:", pages.length);

  // If no page yet, wait for one to appear
  let waited = 0;
  while (pages.length === 0 && waited < 30000) {
    await sleep(500);
    waited += 500;
    contexts = browser.contexts();
    pages = contexts.flatMap((c) => c.pages());
  }
  console.log(`[smoke2] pages after wait (${waited}ms):`, pages.length);

  if (pages.length === 0) {
    throw new Error("No renderer page appeared via CDP");
  }
  const page = pages[0];
  console.log("[smoke2] page url =", page.url());
  console.log("[smoke2] page title =", await page.title().catch(() => "<none>"));

  // Give backend child process time to start + frontend to render
  await sleep(8000);

  const shot = path.join(SHOT_DIR, "smoke2-cdp-after-8s.png");
  await page.screenshot({ path: shot }).catch((e) => console.log("[smoke2] screenshot failed:", e.message));
  console.log("[smoke2] screenshot:", shot);

  const bodyText = await page.evaluate(() => document.body?.innerText?.slice(0, 300) ?? "<empty>").catch((e) => `<eval failed: ${e.message}>`);
  console.log("[smoke2] body text (300 chars):\n", bodyText);

  console.log("[smoke2] SUCCESS — packaged exe driven via CDP");
  process.exitCode = 0;
} catch (err) {
  console.error("[smoke2] FAILED:", err?.message ?? err);
  if (err?.stack) console.error(err.stack);
  process.exitCode = 1;
} finally {
  try { if (browser) await browser.close(); } catch {}
  try { if (exeProc) exeProc.kill(); } catch {}
  // On Windows, kill the whole tree
  if (exeProc && process.platform === "win32") {
    try {
      execSync(`taskkill /pid ${exeProc.pid} /T /F`, { stdio: "ignore" });
    } catch {}
  }
  console.log(`[smoke2] done in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}
