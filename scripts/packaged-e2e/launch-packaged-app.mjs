/**
 * launch-packaged-app.mjs — Launch the PACKAGED Electron Windows app and attach
 * Playwright over CDP.
 *
 * Why CDP (not Playwright's _electron.launch): _electron.launch drives a
 * dev-mode Electron runtime + source entry point. It CANNOT drive a packaged
 * .exe directly (the packaged exe doesn't emit the handshake Playwright waits
 * for; see plan/tmp/2026-07-08-electron-windows-e2e-explore.md attempt 1).
 * Driving the REAL packaged exe requires spawning it with
 * --remote-debugging-port and attaching via chromium.connectOverCDP. This tests
 * the actual packaged runtime — the obfuscated backend.js bundle, the asar,
 * the platform adapter layer — which is the whole point.
 *
 * CRITICAL: must strip ELECTRON_RUN_AS_NODE from env. It lingers in a Claude
 * Code session (Claude runs inside Electron's embedded Node). With it set,
 * Electron starts in pure-Node mode, rejects all Chromium switches with
 * "bad option", and require("electron").app is undefined. CLAUDE.md's packaging
 * red-line warns about this; verify-packaged-app.sh uses `env -u` for the same.
 *
 * Used by basic.spec.mjs / nodes.spec.mjs via run.mjs.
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
 * @property {number} [cdpPort=9270]
 * @property {number} [cdpTimeoutMs=60000]
 * @property {number} [firstWindowTimeoutMs=30000]
 * @property {number} [renderStabilizeMs=6000] - Extra wait after first window.
 * @property {string | null} [debugTokenEnv=undefined] - Override the DEBUG_TOKEN
 *   handed to the spawned app: a string forces that token, `null` removes it
 *   (forcing the built-in "generate + persist in userData" path), `undefined`
 *   keeps the default harness token (packaged-e2e-debug).
 */

/** Poll CDP /json/version until it responds. */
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
 * @param {LaunchOptions} opts
 */
export async function launchPackagedApp(opts) {
  // 冷启动余量：刚打包 / Defender 首次扫描 / 机器负载高时，Electron 建窗可能 >30s。
  // 实测连续跑打包 e2e 时首个用例偶发 “No renderer page appeared within 30000ms”，
  // 放宽到 90s；真正启动失败仍会在超时后报错（不是静默跳过）。
  const { exePath, dataDir, cdpPort = 9270, cdpTimeoutMs = 120000, firstWindowTimeoutMs = 90000, renderStabilizeMs = 6000, debugTokenEnv } = opts;

  if (!fs.existsSync(exePath)) {
    throw new Error(`Packaged exe not found: ${exePath}. Run build_exe.bat first.`);
  }
  fs.mkdirSync(dataDir, { recursive: true });

  // Strip ELECTRON_RUN_AS_NODE — see module doc.
  const cleanEnv = { ...process.env };
  delete cleanEnv.ELECTRON_RUN_AS_NODE;

  // Isolate Electron userData (localStorage, cookies, cache) per session.
  // Without this, usePersistedState in the frontend survives across sessions —
  // e.g. a node selected in a prior "import" test (whose HTML doesn't exist in
  // a fresh seed) gets re-requested on boot, hanging the renderer. --user-data-dir
  // is rejected ONLY when ELECTRON_RUN_AS_NODE is set (we just stripped it).
  const userDataDir = path.join(dataDir, "userData");
  fs.mkdirSync(userDataDir, { recursive: true });

  // DEBUG_TOKEN 注入策略（见 LaunchOptions.debugTokenEnv）：
  //   · 显式字符串 → 强制该 token；
  //   · null       → 不注入，走打包版内置的"生成 + 落盘 userData/debug-token.txt"路径
  //                  （验证「默认构建开箱即可打开 Debug 页」）；
  //   · 缺省       → 沿用 packaged-e2e-debug（外部已设 DEBUG_TOKEN 则尊重外部值）。
  const debugToken = debugTokenEnv === null
    ? undefined
    : (debugTokenEnv ?? cleanEnv.DEBUG_TOKEN ?? "packaged-e2e-debug");
  const spawnEnv = { ...cleanEnv, DATA_DIR: dataDir };
  if (debugToken === undefined) delete spawnEnv.DEBUG_TOKEN;
  else spawnEnv.DEBUG_TOKEN = debugToken;

  const exeProc = spawn(exePath, [
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${userDataDir}`,
  ], {
    env: spawnEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });

  // Forward app logs (tagged) — helps debug packaged-app crashes.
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

    // KnowledgeMap SVG is the canonical "app is alive" signal.
    await page.waitForSelector("svg", { timeout: firstWindowTimeoutMs }).catch(() => {});
    await sleep(renderStabilizeMs);

    const cleanup = async () => {
      try { if (browser) await browser.close(); } catch {}
      try { if (exeProc) exeProc.kill(); } catch {}
      if (process.platform === "win32") {
        // /T kills the whole process TREE — critical: the backend is a forked
        // node child of KnowledgeWorld.exe; without /T it becomes an orphan that
        // keeps holding port 3001, breaking the next freshSession launch.
        try { execSync('taskkill /im KnowledgeWorld.exe /T /F', { stdio: "ignore" }); } catch {}
        // Belt-and-suspenders: free port 3001 in case any orphan backend survived.
        try {
          execSync('for /f "tokens=5" %a in (\'netstat -ano ^| findstr ":3001 " ^| findstr LISTENING\') do taskkill /F /PID %a', { stdio: "ignore", shell: true });
        } catch {}
      }
    };
    return { browser, page, exeProc, cleanup };
  } catch (err) {
    try { if (browser) await browser.close(); } catch {}
    try { if (exeProc) exeProc.kill(); } catch {}
    if (process.platform === "win32") {
      try { execSync('taskkill /im KnowledgeWorld.exe /T /F', { stdio: "ignore" }); } catch {}
      try {
        execSync('for /f "tokens=5" %a in (\'netstat -ano ^| findstr ":3001 " ^| findstr LISTENING\') do taskkill /F /PID %a', { stdio: "ignore", shell: true });
      } catch {}
    }
    throw err;
  }
}

/** Resolve the default packaged exe path under dist-electron/win-unpacked. */
export function defaultExePath(projectRoot) {
  return path.join(projectRoot, "dist-electron", "win-unpacked", "KnowledgeWorld.exe");
}
