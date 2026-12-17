/**
 * launch-packaged-app.mjs
 *
 * Helper to launch the PACKAGED Electron Windows app and attach Playwright via CDP.
 *
 * Why CDP (not _electron.launch): Playwright's _electron.launch cannot drive a
 * packaged .exe directly (it expects a dev-mode Electron runtime + source entry).
 * Driving the real packaged exe requires spawning it with --remote-debugging-port
 * and attaching via chromium.connectOverCDP. This tests the ACTUAL packaged
 * runtime — the obfuscated backend.js bundle, the asar, the platform adapter
 * layer — which is the whole point.
 *
 * CRITICAL: must strip ELECTRON_RUN_AS_NODE from env. It lingers in the Claude
 * Code session (Claude runs inside Electron's embedded Node). With it set,
 * Electron starts in pure-Node mode, rejects all Chromium switches with
 * "bad option", and require("electron").app is undefined. CLAUDE.md's packaging
 * red-line warns about this; verify-packaged-app.sh uses `env -u` for the same.
 *
 * Usage:
 *   import { launchPackagedApp } from "./launch-packaged-app.mjs";
 *   const { browser, page, exeProc, cleanup } = await launchPackagedApp({ exePath, dataDir, cdpPort });
 *   ...
 *   await cleanup();
 */

import { chromium } from "playwright";
import { spawn, execSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

/**
 * @typedef {Object} LaunchOptions
 * @property {string} exePath - Path to KnowledgeWorld.exe (win-unpacked).
 * @property {string} dataDir - Isolated DATA_DIR (avoids polluting real user data).
 * @property {number} [cdpPort=9270] - Remote debugging port.
 * @property {number} [cdpTimeoutMs=60000] - How long to wait for CDP endpoint.
 * @property {number} [firstWindowTimeoutMs=30000] - How long to wait for a renderer page.
 * @property {number} [renderStabilizeMs=6000] - Extra wait after first window for backend+render.
 */

/**
 * Poll the CDP /json/version endpoint until it responds.
 * @param {number} port
 * @param {number} timeoutMs
 */
function waitForCdp(port, timeoutMs) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    function attempt() {
      const req = http.get(`http://127.0.0.1:${port}/json/version`, (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => { try { resolve(JSON.parse(body)); } catch { resolve(body); } });
      });
      req.on("error", () => {
        if (Date.now() - start > timeoutMs) reject(new Error(`CDP port ${port} never came up within ${timeoutMs}ms`));
        else setTimeout(attempt, 400);
      });
      req.setTimeout(2000, () => { req.destroy(); setTimeout(attempt, 400); });
    }
    attempt();
  });
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

/**
 * Launch the packaged app and attach Playwright over CDP.
 *
 * @param {LaunchOptions} opts
 * @returns {Promise<{ browser: import("playwright").Browser, page: import("playwright").Page, exeProc: import("child_process").ChildProcess, cleanup: () => Promise<void> }>}
 */
export async function launchPackagedApp(opts) {
  const { exePath, dataDir, cdpPort = 9270, cdpTimeoutMs = 60000, firstWindowTimeoutMs = 30000, renderStabilizeMs = 6000 } = opts;

  if (!fs.existsSync(exePath)) {
    throw new Error(`Packaged exe not found: ${exePath}. Run build_exe.bat first.`);
  }
  fs.mkdirSync(dataDir, { recursive: true });

  // Strip ELECTRON_RUN_AS_NODE — see module doc.
  const cleanEnv = { ...process.env };
  delete cleanEnv.ELECTRON_RUN_AS_NODE;

  const exeProc = spawn(exePath, [`--remote-debugging-port=${cdpPort}`], {
    env: { ...cleanEnv, DATA_DIR: dataDir },
    stdio: ["ignore", "pipe", "pipe"],
  });

  // Forward exe stderr to console (helps debug packaged-app crashes).
  // stdout is JSON logs (pino) — forward too but tagged.
  exeProc.stdout?.on("data", (d) => process.stdout.write(`[app:log] ${d}`));
  exeProc.stderr?.on("data", (d) => process.stderr.write(`[app:err] ${d}`));

  let browser = null;
  try {
    await waitForCdp(cdpPort, cdpTimeoutMs);
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`);

    let pages = [];
    let waited = 0;
    while (pages.length === 0 && waited < firstWindowTimeoutMs) {
      await sleep(500);
      waited += 500;
      pages = browser.contexts().flatMap((c) => c.pages());
    }
    if (pages.length === 0) {
      throw new Error(`No renderer page appeared within ${firstWindowTimeoutMs}ms`);
    }
    const page = pages[0];

    // Wait for the app to actually render (backend child process + frontend).
    // The KnowledgeMap SVG is the canonical "app is alive" signal.
    await page.waitForSelector("svg", { timeout: firstWindowTimeoutMs }).catch(() => {});
    await sleep(renderStabilizeMs);

    const cleanup = async () => {
      try { if (browser) await browser.close(); } catch {}
      try { if (exeProc) exeProc.kill(); } catch {}
      if (process.platform === "win32") {
        try { execSync('taskkill /im KnowledgeWorld.exe /F', { stdio: "ignore" }); } catch {}
      }
    };

    return { browser, page, exeProc, cleanup };
  } catch (err) {
    // Best-effort cleanup on failure too.
    try { if (browser) await browser.close(); } catch {}
    try { if (exeProc) exeProc.kill(); } catch {}
    if (process.platform === "win32") {
      try { execSync('taskkill /im KnowledgeWorld.exe /F', { stdio: "ignore" }); } catch {}
    }
    throw err;
  }
}

/**
 * Resolve the default packaged exe path under dist-electron/win-unpacked.
 * @param {string} projectRoot
 */
export function defaultExePath(projectRoot) {
  return path.join(projectRoot, "dist-electron", "win-unpacked", "KnowledgeWorld.exe");
}
