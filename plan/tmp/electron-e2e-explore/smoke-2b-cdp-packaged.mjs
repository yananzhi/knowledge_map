// Smoke test 2b: Launch PACKAGED exe with --remote-debugging-port, attach via CDP.
//
// KEY FIX: must DELETE ELECTRON_RUN_AS_NODE from env, else Electron runs in
// pure-Node mode and rejects all Chromium switches with "bad option". This env
// var lingers in the Claude Code session (it runs inside Electron's embedded
// Node). CLAUDE.md packaging red-line warns about this.
//
// This drives the REAL packaged runtime (KnowledgeWorld.exe + its own Chromium),
// which is the whole point of tonight's task.
//
// Run: node plan/tmp/electron-e2e-explore/smoke-2b-cdp-packaged.mjs

import { chromium } from "playwright";
import { spawn, execSync } from "node:child_process";
import path from "node:path";
import fs from "node:fs";
import http from "node:http";

const PROJECT_ROOT = path.resolve(import.meta.dirname, "../../..");
const EXE = path.join(PROJECT_ROOT, "dist-electron/win-unpacked/KnowledgeWorld.exe");
const DATA_DIR = path.join(PROJECT_ROOT, "plan/tmp/electron-e2e-explore/data-smoke2b");
const SHOT_DIR = path.join(PROJECT_ROOT, "plan/tmp/electron-e2e-explore/shots");
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(SHOT_DIR, { recursive: true });

const CDP_PORT = 9250;

// Clean env: strip ELECTRON_RUN_AS_NODE (lingers in Claude Code session)
const cleanEnv = { ...process.env };
delete cleanEnv.ELECTRON_RUN_AS_NODE;

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function waitForCdp(port, timeoutMs = 60000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    function attempt() {
      const req = http.get(`http://127.0.0.1:${port}/json/version`, (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => { try { resolve(JSON.parse(body)); } catch { resolve(body); } });
      });
      req.on("error", () => {
        if (Date.now() - start > timeoutMs) reject(new Error(`CDP port ${port} never came up`));
        else setTimeout(attempt, 400);
      });
      req.setTimeout(2000, () => { req.destroy(); setTimeout(attempt, 400); });
    }
    attempt();
  });
}

const t0 = Date.now();
let exeProc = null;
let browser = null;
try {
  console.log("[smoke2b] exe:", EXE, "exists:", fs.existsSync(EXE));
  console.log("[smoke2b] ELECTRON_RUN_AS_NODE stripped:", cleanEnv.ELECTRON_RUN_AS_NODE ?? "(unset)");
  console.log("[smoke2b] spawning packaged exe with --remote-debugging-port=" + CDP_PORT);
  exeProc = spawn(EXE, [`--remote-debugging-port=${CDP_PORT}`], {
    env: { ...cleanEnv, DATA_DIR },
    stdio: ["ignore", "pipe", "pipe"],
  });
  exeProc.stdout?.on("data", (d) => process.stdout.write(`[exe:stdout] ${d}`));
  exeProc.stderr?.on("data", (d) => process.stderr.write(`[exe:stderr] ${d}`));
  exeProc.on("exit", (code, sig) => console.log(`[smoke2b] exe exited code=${code} sig=${sig}`));

  console.log("[smoke2b] waiting for CDP endpoint...");
  const version = await waitForCdp(CDP_PORT);
  console.log("[smoke2b] CDP up:", JSON.stringify(version).slice(0, 200));

  console.log("[smoke2b] connecting over CDP...");
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${CDP_PORT}`);

  let contexts = browser.contexts();
  let pages = contexts.flatMap((c) => c.pages());
  let waited = 0;
  while (pages.length === 0 && waited < 30000) {
    await sleep(500); waited += 500;
    contexts = browser.contexts();
    pages = contexts.flatMap((c) => c.pages());
  }
  console.log(`[smoke2b] pages (${waited}ms):`, pages.length);
  if (pages.length === 0) throw new Error("No renderer page via CDP");

  const page = pages[0];
  console.log("[smoke2b] page url =", page.url());
  console.log("[smoke2b] page title =", await page.title().catch(() => "<none>"));

  // Wait for app to render (backend already up per earlier probe, but give renderer time)
  await sleep(6000);

  const shot = path.join(SHOT_DIR, "smoke2b-packaged-after-6s.png");
  await page.screenshot({ path: shot }).catch((e) => console.log("[smoke2b] screenshot failed:", e.message));
  console.log("[smoke2b] screenshot:", shot);

  const bodyText = await page.evaluate(() => document.body?.innerText?.slice(0, 400) ?? "<empty>").catch((e) => `<eval failed: ${e.message}>`);
  console.log("[smoke2b] body text (400 chars):\n", bodyText);

  console.log("[smoke2b] SUCCESS — real packaged exe driven via CDP");
  process.exitCode = 0;
} catch (err) {
  console.error("[smoke2b] FAILED:", err?.message ?? err);
  if (err?.stack) console.error(err.stack);
  process.exitCode = 1;
} finally {
  try { if (browser) await browser.close(); } catch {}
  try { if (exeProc) exeProc.kill(); } catch {}
  if (process.platform === "win32") {
    try { execSync(`taskkill /im KnowledgeWorld.exe /F`, { stdio: "ignore" }); } catch {}
  }
  console.log(`[smoke2b] done in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}
