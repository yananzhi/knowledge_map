#!/usr/bin/env node

/**
 * test.mjs — Unified cross-platform test runner
 *
 * Runs any test suite in the project with a single command.
 * Auto-starts/stops the backend server for E2E tests.
 *
 * Usage:
 *   node scripts/test.mjs <target> [options]
 *
 * 套件分层（2026-12-23 定稿）：
 *   Smoke（`smoke`，目标 <60s）         = smoke.manifest.json 快用例 + shared/electron/audit/scripts
 *   Pre-Commit（`pre-commit`，目标 <5min）= 全量 mock 去掉 full.manifest.json 长用例
 *   Full Test（`full`）                 = pre-commit 全部 + full-only 长用例 + 真 Chromium
 *                                         + E2E + 真实 LLM real（周度/大版本跑；--no-real 可跳过）
 *
 * Targets:
 *   shared              Shared package schema tests
 *   backend             Backend mock tests (all, incl. long/full-only)
 *   backend:manifest     Backend Smoke subset (smoke.manifest.json)
 *   backend:precommit    Backend mock minus Full-only (Pre-Commit suite)
 *   backend:full-only    Backend long tests from full.manifest.json (Full Test only)
 *   backend:slow         Backend tests NOT in smoke manifest (legacy Smoke Slow)
 *   backend:browser      Real Chromium tests only (project-local runtime, serial)
 *   browser              Browser preflight + real Chromium tests
 *   backend:cases       Backend test-case framework only
 *   backend:real        Backend real LLM tests (mixed-cache-test)
 *   backend:real:record Backend real LLM tests + record
 *   backend:real:force  Backend real LLM tests, no record (force-real)
 *   backend:real:refresh Backend keyless refresh (replay + rewrite prompt_hash, 0 token)
 *   backend:all         Full backend tests (mock + real)
 *   frontend            Frontend component tests (all)
 *   markdown-test       Markdown Test（CommonMark/GFM/markdown-it 数据集渲染回归）
 *   frontend:manifest    Frontend Smoke subset (smoke.manifest.json)
 *   frontend:precommit   Frontend all minus Full-only
 *   frontend:full-only   Frontend long tests from full.manifest.json
 *   frontend:slow        Frontend tests NOT in smoke manifest (legacy Smoke Slow)
 *   e2e                 Frontend E2E tests (Playwright, auto-starts backend)
 *   electron            Electron package tests
 *   audit               node_modules whitelist vs esbuild external
 *   scripts             Test-harness guards (scripts/ *.test.mjs, recursive)
 *   smoke               Smoke suite (<60s target)
 *   pre-commit          Pre-Commit suite (<5min target)
 *   full (full-test)    Full Test suite (weekly / major release; includes long + e2e + real)
 *   smoke-slow          Legacy complement of smoke manifest
 *   all                 Smoke + backend real
 *   release             Full release suite (incl. e2e + packaged-e2e, Windows-only)
 *
 * Options:
 *   --no-stop-backend   Keep backend running after e2e
 *   --no-real           full target: skip backend:real (no LLM config / no token use)
 *   Env: KW_BACKEND_CONCURRENCY / KW_FRONTEND_FORKS override defaults (cores-2 / cores/3)
 *        KW_BACKEND_START_TIMEOUT_MS override E2E backend cold-start timeout (default 300000)
 */

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, "..");
const MANIFEST_PATH = path.join(__dirname, "smoke.manifest.json");
const FULL_MANIFEST_PATH = path.join(__dirname, "full.manifest.json");
const PACKAGES = {
  shared: path.join(PROJECT_ROOT, "packages", "shared"),
  backend: path.join(PROJECT_ROOT, "packages", "backend"),
  frontend: path.join(PROJECT_ROOT, "packages", "frontend"),
  electron: path.join(PROJECT_ROOT, "packages", "electron"),
};

// ---------------------------------------------------------------------------
// Project runtime guards
// ---------------------------------------------------------------------------
//
// All test processes must use:
//   1. the project's Node (v20.19.1, same as Electron's bundled Node)
//   2. the project-local Playwright browser (vendor/ms-playwright)
// Never let a test silently fall back to %LOCALAPPDATA%\ms-playwright.

const REQUIRED_NODE = "v20.19.1";
if (process.version !== REQUIRED_NODE && process.env.KW_SKIP_NODE_CHECK !== "1") {
  // PATH may point at v22/v24. Find the project's v20.19.1 and re-exec there
  // instead of silently running tests on the wrong Node.
  const candidates = [
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "nvm", "v20.19.1", "node.exe") : "",
    process.env.APPDATA ? path.join(process.env.APPDATA, "nvm", "v20.19.1", "node.exe") : "",
    process.env.HOME ? path.join(process.env.HOME, ".nvm", "versions", "node", "v20.19.1", "bin", "node") : "",
    "/usr/local/nvm/versions/node/v20.19.1/bin/node",
    "/opt/nvm/versions/node/v20.19.1/bin/node",
  ].filter(Boolean);
  const found = candidates.find((p) => fs.existsSync(p));
  if (found && process.env.KW_NODE_REEXEC !== "1") {
    console.error(`[test.mjs] Node ${process.version} detected; re-exec with ${found}`);
    const result = spawnSync(found, [fileURLToPath(import.meta.url), ...process.argv.slice(2)], {
      stdio: "inherit",
      env: { ...process.env, KW_NODE_REEXEC: "1" },
    });
    process.exit(result.status ?? 1);
  }
  console.error(
    `[test.mjs] ERROR: Node ${REQUIRED_NODE} is required, current is ${process.version}.\n` +
      `[test.mjs]        Use the explicit binary, e.g.:\n` +
      `[test.mjs]        "$LOCALAPPDATA/nvm/v20.19.1/node.exe" scripts/test.mjs ${process.argv.slice(2).join(" ") || "<target>"}\n` +
      `[test.mjs]        (KW_SKIP_NODE_CHECK=1 bypasses this check)`,
  );
  process.exit(1);
}

// Make child `node`/`npm`/`npx` resolve to the same Node.
process.env.PATH = `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ""}`;

const BROWSER_RUNTIME_DIR = path.join(PROJECT_ROOT, "vendor", "ms-playwright");
if (!process.env.KW_PLAYWRIGHT_BROWSERS_PATH) {
  process.env.KW_PLAYWRIGHT_BROWSERS_PATH = BROWSER_RUNTIME_DIR;
}
// Playwright reads this at module load; force it for every child process.
process.env.PLAYWRIGHT_BROWSERS_PATH = process.env.KW_PLAYWRIGHT_BROWSERS_PATH;

// ---------------------------------------------------------------------------
// Argument parsing
// ---------------------------------------------------------------------------

const argv = process.argv.slice(2);
const noStopBackend = argv.includes("--no-stop-backend");
const noReal = argv.includes("--no-real");
const target = argv.find(a => !a.startsWith("--")) || "";

// ---------------------------------------------------------------------------
// Manifest helpers
// ---------------------------------------------------------------------------

function loadManifest() {
  if (!fs.existsSync(MANIFEST_PATH)) {
    throw new Error(`Smoke manifest not found: ${MANIFEST_PATH}`);
  }
  return JSON.parse(fs.readFileSync(MANIFEST_PATH, "utf-8"));
}

function loadFullManifest() {
  if (!fs.existsSync(FULL_MANIFEST_PATH)) {
    throw new Error(`Full Test manifest not found: ${FULL_MANIFEST_PATH}`);
  }
  return JSON.parse(fs.readFileSync(FULL_MANIFEST_PATH, "utf-8"));
}

function availableCores() {
  return os.availableParallelism?.() ?? os.cpus().length;
}

/**
 * Backend `node --test` file concurrency. Defaults to min(8, cores-2) so the
 * suite scales with the machine but never melts down from unbounded spawning.
 * Override: KW_BACKEND_CONCURRENCY=<n>.
 */
function backendConcurrency() {
  const env = parseInt(process.env.KW_BACKEND_CONCURRENCY ?? "", 10);
  if (Number.isFinite(env) && env > 0) return env;
  return Math.max(2, Math.min(8, availableCores() - 2));
}

/**
 * Frontend vitest fork pool size. Defaults to min(6, floor(cores/3)).
 * Override: KW_FRONTEND_FORKS=<n>.
 */
function frontendForks() {
  const env = parseInt(process.env.KW_FRONTEND_FORKS ?? "", 10);
  if (Number.isFinite(env) && env > 0) return env;
  return Math.max(2, Math.min(6, Math.floor(availableCores() / 3)));
}

/** Frontend Pre-Commit files = all discovered − Full-only manifest list + sanity guards. */
function frontendPrecommitFiles() {
  const smoke = loadManifest();
  const full = loadFullManifest();
  const all = discoverFrontendFiles();
  const allSet = new Set(all);
  const fullList = Array.isArray(full.frontend) ? full.frontend : [];
  const missing = fullList.filter((f) => !allSet.has(f));
  if (missing.length > 0) {
    throw new Error(`Full manifest frontend references missing file(s):\n  ${missing.join("\n  ")}`);
  }
  const fullSet = new Set(fullList);
  const overlap = (smoke.frontend ?? []).filter((f) => fullSet.has(f));
  if (overlap.length > 0) {
    throw new Error(`Frontend smoke/full manifests overlap (${overlap.length} file(s)):\n  ${overlap.join("\n  ")}`);
  }
  return all.filter((f) => !fullSet.has(f));
}

/** Discover all frontend test files (same logic as vitest config). */
function discoverFrontendFiles() {
  const files = [];
  const srcDir = path.join(PACKAGES.frontend, "src");
  (function walk(dir) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "e2e") continue;
        walk(fullPath);
      } else if (/\.(test|spec)\.(ts|tsx)$/.test(entry.name)) {
        files.push(path.relative(PACKAGES.frontend, fullPath).split(path.sep).join("/"));
      }
    }
  })(srcDir);
  return files.sort();
}

/** Complement of manifest files within all discovered files. */
function complement(allFiles, manifestFiles) {
  const manifestSet = new Set(manifestFiles.map(f => f.split(path.sep).join("/")));
  return allFiles.filter(f => !manifestSet.has(f.split(path.sep).join("/")));
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function formatDuration(ms) {
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// ---------------------------------------------------------------------------
// Command runner
// ---------------------------------------------------------------------------

/**
 * Run a command via spawn and return result.
 * @returns {Promise<{name:string,passed:boolean,durationMs:number,stderr?:string}>}
 */
function runCommand(name, cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const start = Date.now();
    let stderr = "";

    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: { ...process.env },
      stdio: ["ignore", "inherit", "pipe"],
      shell: opts.shell ?? (process.platform === "win32"),
    });

    child.stderr?.on("data", (d) => { stderr += d; });

    child.on("close", (code) => {
      resolve({ name, passed: code === 0, durationMs: Date.now() - start, stderr });
    });
    child.on("error", (err) => {
      resolve({ name, passed: false, durationMs: Date.now() - start, stderr: err.message });
    });
  });
}

// ---------------------------------------------------------------------------
// Individual test targets
// ---------------------------------------------------------------------------

function runShared() {
  return runCommand("shared", process.execPath, ["scripts/run-tests-glob.mjs"], {
    cwd: PACKAGES.shared,
    shell: false,
  });
}

function runBackend(scope = "mock", concurrency) {
  const args = ["--import", "tsx", "scripts/run-tests.ts", "--scope", scope];
  if (concurrency) args.push("--test-concurrency", String(concurrency));
  return runCommand(`backend:${scope}`, process.execPath, args, {
    cwd: PACKAGES.backend,
    shell: false,
  });
}

/** Fail-closed browser runtime preflight (no network, no writes). */
function runBrowserPreflight() {
  return runCommand(
    "browser:preflight",
    process.execPath,
    ["scripts/provision-playwright-runtime.mjs", "--target", "vendor/ms-playwright", "--check-only"],
    { cwd: PROJECT_ROOT, shell: false },
  );
}

/** Run the preflight as a suite row; callers stop early when it fails. */
function runBrowserPreflightSuite() {
  return runSuites([{ name: "browser:preflight", run: runBrowserPreflight }]);
}

function preflightFailed(results) {
  return !results.every((r) => r.passed);
}

function runFrontend(files, label, forks = frontendForks()) {
  if (!files || files.length === 0) {
    return Promise.resolve({ name: label, passed: true, durationMs: 0 });
  }
  // 直接 spawn vitest 入口（shell:false）而不是 npx + cmd.exe：Windows 的
  // CreateProcess 命令行上限是 32767（cmd.exe 只有 8191），因此 213 个文件的
  // 全量套件基本能装进一个进程，省掉多次 vitest 冷启动。
  const vitestBin = path.join(PROJECT_ROOT, "node_modules", "vitest", "vitest.mjs");
  const direct = fs.existsSync(vitestBin);
  const cmd = direct ? process.execPath : "npx";
  const baseArgs = direct ? [vitestBin, "run"] : ["vitest", "run"];
  const chunkLimit = direct ? 24000 : 6000;
  const chunks = [];
  let cur = [];
  let curLen = 0;
  for (const f of files) {
    if (curLen + f.length + 1 > chunkLimit && cur.length > 0) {
      chunks.push(cur);
      cur = [];
      curLen = 0;
    }
    cur.push(f);
    curLen += f.length + 1;
  }
  if (cur.length > 0) chunks.push(cur);
  return (async () => {
    const start = Date.now();
    for (let i = 0; i < chunks.length; i++) {
      const tag = chunks.length > 1 ? `${label}[${i + 1}/${chunks.length}]` : label;
      const r = await runCommand(
        tag,
        cmd,
        [
          ...baseArgs,
          ...chunks[i],
          "--poolOptions.forks.maxForks=" + forks,
          "--poolOptions.forks.minForks=" + forks,
        ],
        { cwd: PACKAGES.frontend, shell: !direct },
      );
      if (!r.passed) {
        return { name: label, passed: false, durationMs: Date.now() - start, stderr: r.stderr };
      }
    }
    return { name: label, passed: true, durationMs: Date.now() - start };
  })();
}

function runElectron() {
  return runCommand("electron", "node", ["scripts/run-tests-glob.mjs"], { cwd: PACKAGES.electron });
}

function runAudit() {
  return runCommand("audit", "node", ["scripts/check-node-modules-consistency.mjs"], {
    cwd: PROJECT_ROOT,
  });
}

/** Discover scripts-level test files (guards for the test harness itself). */
function discoverScriptTestFiles() {
  const files = [];
  (function walk(dir) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === "tmp") continue;
        walk(fullPath);
      } else if (/\.test\.mjs$/.test(entry.name)) {
        files.push(path.relative(PROJECT_ROOT, fullPath).split(path.sep).join("/"));
      }
    }
  })(path.join(PROJECT_ROOT, "scripts"));
  return files.sort();
}

/**
 * scripts/ 下的测试守的是「测试基础设施自身」（test.mjs 的 npm 调用形态、
 * packaged-e2e 的打包结果判定等），不属于任何包的 mock 套件，但必须进发版门禁：
 * e2e target 曾因 `npm test:e2e`（缺 run）静默空转了整条 Playwright 套件。
 */
function runScriptTests() {
  const files = discoverScriptTestFiles();
  if (files.length === 0) {
    return Promise.resolve({ name: "scripts", passed: true, durationMs: 0 });
  }
  return runCommand("scripts", "node", ["--test", ...files], { cwd: PROJECT_ROOT });
}

// ---------------------------------------------------------------------------
// Backend lifecycle (for future E2E use)
// ---------------------------------------------------------------------------

const BACKEND_PORT = parseInt(process.env.BACKEND_PORT || "3001", 10);
/** 自动拉起后端时的日志落点（不能丢弃：e2e 红了要靠它排查）。 */
const BACKEND_LOG_PATH = path.join(PROJECT_ROOT, "data", "logs", "e2e-backend.log");
let backendProcess = null;

function isBackendRunning() {
  return new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${BACKEND_PORT}/api/health`, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on("error", () => resolve(false));
    req.setTimeout(2000, () => { req.destroy(); resolve(false); });
  });
}

async function startBackend(
  timeoutMs = parseInt(process.env.KW_BACKEND_START_TIMEOUT_MS ?? "300000", 10),
) {
  if (await isBackendRunning()) {
    console.log(`[test.mjs] Backend already running on port ${BACKEND_PORT}`);
    return;
  }
  console.log(`[test.mjs] Starting backend on port ${BACKEND_PORT}...`);
  // ⚠️ 严禁 `stdio: "pipe"` 却不读取：Windows 上管道写入是同步的，后端日志写满
  // ~64KB 缓冲后整个进程卡死（TCP 仍能 accept、/api/health 永不响应、CPU 0%），
  // 后续 e2e 会集体 20s/6min 超时，且现象像是"产品坏了"。实测 A/B 已验证该机制。
  // 改为重定向到文件：既不阻塞，又保留后端日志供排查。
  fs.mkdirSync(path.dirname(BACKEND_LOG_PATH), { recursive: true });
  const backendLogFd = fs.openSync(BACKEND_LOG_PATH, "w");
  backendProcess = spawn("npm", ["run", "dev"], {
    cwd: PACKAGES.backend, stdio: ["ignore", backendLogFd, backendLogFd], shell: true,
    // detached 让子进程自成进程组，stopBackend 才能用 -pid 杀掉整棵树（非 Windows）
    detached: process.platform !== "win32",
    env: { ...process.env, BACKEND_PORT: String(BACKEND_PORT) },
  });
  // 子进程已继承句柄副本，父进程这份要关掉（否则 fd 泄漏）。
  fs.closeSync(backendLogFd);
  console.log(`[test.mjs] Backend logs -> ${path.relative(PROJECT_ROOT, BACKEND_LOG_PATH)}`);
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await isBackendRunning()) {
      console.log(`[test.mjs] Backend ready (${((Date.now() - start) / 1000).toFixed(1)}s)`);
      return;
    }
    await sleep(500);
  }
  throw new Error(`Backend failed to start within ${timeoutMs / 1000}s`);
}

async function stopBackend() {
  if (noStopBackend) {
    console.log("[test.mjs] Keeping backend running (--no-stop-backend)");
    return;
  }
  if (!backendProcess) return;

  console.log("[test.mjs] Stopping backend...");
  const pid = backendProcess.pid;
  // ⚠️ 只杀 backendProcess.pid 杀的是 npm/cmd 外壳，tsx→node 真后端会活下来继续占着
  // 端口（实测：e2e 打印 "Stopping backend..." 后 PID 仍在 listen，下一轮 e2e 会
  // 因为 isBackendRunning() 为真而"静默复用"上一轮的旧后端）。必须整棵进程树一起杀。
  try {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      // 非 Windows 下 spawn 时用 detached 让子进程自成进程组，负号即可杀整组
      try { process.kill(-pid, "SIGTERM"); } catch { process.kill(pid, "SIGTERM"); }
    }
  } catch { /* already exited */ }
  backendProcess = null;

  // 断言端口真的空出来；没杀掉就显式报警，别让下一轮静默复用旧后端掩盖问题。
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (!(await isBackendRunning())) return;
    await sleep(500);
  }
  console.warn(`[test.mjs] WARNING: backend still responding on port ${BACKEND_PORT} after stop — process tree not reaped (pid ${pid})`);
}

// ---------------------------------------------------------------------------
// Suite orchestration
// ---------------------------------------------------------------------------

async function runSuites(suites) {
  const results = [];
  for (const suite of suites) {
    process.stdout.write(`[test.mjs] > ${suite.name}\n`);
    const result = await suite.run();
    results.push(result);
    const status = result.passed ? "PASS" : "FAIL";
    process.stdout.write(`[test.mjs]   ${status} ${suite.name} (${formatDuration(result.durationMs)})\n`);
    if (!result.passed && result.stderr) {
      const lines = result.stderr.trim().split("\n");
      process.stderr.write(lines.slice(-20).join("\n") + "\n");
    }
  }
  return results;
}

/**
 * Smoke — 最快门禁（目标 <60s）：只跑 smoke.manifest.json 圈定的快用例 +
 * shared/electron/audit/scripts。不含真浏览器用例，故不跑 browser preflight。
 */
async function runSmokeSuite() {
  const manifest = loadManifest();
  return runSuites([
    { name: "shared", run: runShared },
    { name: "backend:manifest", run: () => runBackend("manifest", backendConcurrency()) },
    { name: "frontend:manifest", run: () => runFrontend(manifest.frontend, "frontend:manifest") },
    { name: "electron", run: runElectron },
    { name: "audit", run: runAudit },
    { name: "scripts", run: runScriptTests },
  ]);
}

/**
 * Smoke Slow — 兼容旧入口：smoke 之外的全部 mock 文件（含 Full-only）。
 * 新代码请用 pre-commit（不含 Full-only）或 full（含全部）。
 */
async function runSmokeSlowSuite() {
  const manifest = loadManifest();
  const frontendSlow = complement(discoverFrontendFiles(), manifest.frontend);
  const preflight = await runBrowserPreflightSuite();
  if (preflightFailed(preflight)) return preflight;
  const rest = await runSuites([
    { name: "backend:slow", run: () => runBackend("mock-slow", backendConcurrency()) },
    { name: "frontend:slow", run: () => runFrontend(frontendSlow, "frontend:slow") },
  ]);
  return [...preflight, ...rest];
}

/**
 * Pre-Commit — 提交前全量回归（目标 <5min）：smoke ⊆ pre-commit，
 * 但排除 scripts/full.manifest.json 里的长耗时用例（它们只在 Full Test 跑）。
 */
async function runPreCommitSuite() {
  return runSuites([
    { name: "shared", run: runShared },
    { name: "backend:precommit", run: () => runBackend("precommit", backendConcurrency()) },
    { name: "frontend:precommit", run: () => runFrontend(frontendPrecommitFiles(), "frontend:precommit") },
    { name: "electron", run: runElectron },
    { name: "audit", run: runAudit },
    { name: "scripts", run: runScriptTests },
  ]);
}

/**
 * Full Test — 周度/大版本全量（耗时长但都必须保留的用例）：
 * pre-commit 全部 + Full-only 长用例 + 真浏览器 + 前端 E2E + 真 LLM real 套件。
 * 可用 --no-real 跳过真实 LLM 部分（CI/无模型配置时）。
 */
async function runFullSuite() {
  const full = loadFullManifest();
  const preflight = await runBrowserPreflightSuite();
  if (preflightFailed(preflight)) return preflight;
  const main = await runSuites([
    { name: "shared", run: runShared },
    { name: "backend:precommit", run: () => runBackend("precommit", backendConcurrency()) },
    { name: "backend:full-only", run: () => runBackend("full-only", backendConcurrency()) },
    { name: "frontend:precommit", run: () => runFrontend(frontendPrecommitFiles(), "frontend:precommit") },
    { name: "frontend:full-only", run: () => runFrontend(full.frontend ?? [], "frontend:full-only") },
    { name: "electron", run: runElectron },
    { name: "audit", run: runAudit },
    { name: "scripts", run: runScriptTests },
  ]);
  const longSuites = [
    { name: "e2e", run: runE2E },
    { name: "e2e:note-editor", run: runNoteEditorE2E },
  ];
  if (!noReal) longSuites.push({ name: "backend:real", run: () => runBackend("real") });
  const longResults = await runSuites(longSuites);
  return [...preflight, ...main, ...longResults];
}

// ---------------------------------------------------------------------------
// E2E and release targets
// ---------------------------------------------------------------------------

/** Run frontend Playwright E2E tests (auto-starts/stops backend). */
async function runE2E() {
  const start = Date.now();
  try {
    await startBackend();
    const result = await runCommand("e2e", "npm", ["run", "test:e2e"], {
      cwd: PACKAGES.frontend, shell: true,
    });
    await stopBackend();
    return result;
  } catch (err) {
    await stopBackend();
    return { name: "e2e", passed: false, durationMs: Date.now() - start, stderr: String(err) };
  }
}

/** Run the self-contained note-editor fixture suite with its dedicated Vite config. */
function runNoteEditorE2E() {
  return runCommand("e2e:note-editor", "npm", ["run", "test:e2e:note-editor"], {
    cwd: PACKAGES.frontend,
    shell: true,
  });
}

/** Run packaged-app E2E (Windows-only, requires build). */
function runPackagedE2E() {
  return runCommand("packaged-e2e", "node",
    ["scripts/packaged-e2e/run.mjs", "--build", "--linger=0"],
    { cwd: PROJECT_ROOT });
}

/** Full release suite: shared→backend→frontend→electron→audit→e2e→packaged-e2e. */
async function runReleaseSuite() {
  const preflight = await runBrowserPreflightSuite();
  if (preflightFailed(preflight)) return preflight;
  const results = await runSuites([
    { name: "shared", run: runShared },
    { name: "backend", run: () => runBackend("mock", backendConcurrency()) },
    { name: "frontend", run: () => runFrontend(discoverFrontendFiles(), "frontend") },
    { name: "electron", run: runElectron },
    { name: "audit", run: runAudit },
    { name: "scripts", run: runScriptTests },
  ]);
  const e2eResults = await runSuites([
    { name: "e2e", run: runE2E },
    { name: "e2e:note-editor", run: runNoteEditorE2E },
    { name: "packaged-e2e", run: runPackagedE2E },
  ]);
  return [...preflight, ...results, ...e2eResults];
}

// ---------------------------------------------------------------------------
// Summary table
// ---------------------------------------------------------------------------

function printSummary(results) {
  const totalDuration = results.reduce((sum, r) => sum + r.durationMs, 0);
  const allPassed = results.every(r => r.passed);
  const nameWidth = Math.max(20, ...results.map(r => r.name.length));

  console.log("");
  console.log("-".repeat(nameWidth + 3 + 8 + 3 + 10));
  console.log(" ".repeat(nameWidth) + "   " + "Status".padEnd(8) + "   " + "Duration");
  console.log("-".repeat(nameWidth + 3 + 8 + 3 + 10));
  for (const r of results) {
    console.log(r.name.padEnd(nameWidth) + "   " + (r.passed ? "PASS" : "FAIL").padEnd(8) + "   " + formatDuration(r.durationMs));
  }
  console.log("-".repeat(nameWidth + 3 + 8 + 3 + 10));
  console.log("TOTAL".padEnd(nameWidth) + "   " + (allPassed ? "PASS" : "FAIL").padEnd(8) + "   " + formatDuration(totalDuration));
  console.log("-".repeat(nameWidth + 3 + 8 + 3 + 10));
  console.log("");
  return allPassed;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  if (!target) { printUsage(); process.exit(0); }

  let results;
  try {
    switch (target) {
      case "shared":
        results = await runSuites([{ name: "shared", run: runShared }]); break;
      case "backend":
        results = await runSuites([{ name: "backend", run: () => runBackend("mock", backendConcurrency()) }]); break;
      case "backend:manifest":
        results = await runSuites([{ name: "backend:manifest", run: () => runBackend("manifest", backendConcurrency()) }]); break;
      case "backend:precommit":
        results = await runSuites([{ name: "backend:precommit", run: () => runBackend("precommit", backendConcurrency()) }]); break;
      case "backend:full-only":
        results = await runSuites([{ name: "backend:full-only", run: () => runBackend("full-only", backendConcurrency()) }]); break;
      case "backend:slow":
        results = await runSuites([{ name: "backend:slow", run: () => runBackend("mock-slow", backendConcurrency()) }]); break;
      case "backend:browser":
        results = await runSuites([{ name: "backend:browser", run: () => runBackend("browser", 1) }]); break;
      case "browser": {
        const preflight = await runBrowserPreflightSuite();
        if (preflightFailed(preflight)) {
          results = preflight;
          break;
        }
        const browser = await runSuites([
          { name: "backend:browser", run: () => runBackend("browser", 1) },
        ]);
        results = [...preflight, ...browser];
        break;
      }
      case "backend:cases":
        results = await runSuites([{ name: "backend:cases", run: () => runBackend("cases") }]); break;
      case "backend:real":
        results = await runSuites([{ name: "backend:real", run: () => runBackend("real") }]); break;
      case "backend:real:record":
        results = await runSuites([{ name: "backend:real:record", run: () => runCommand("backend:real:record", "npm", ["run", "test:real:record"], { cwd: PACKAGES.backend, shell: true }) }]); break;
      case "backend:real:force":
        results = await runSuites([{ name: "backend:real:force", run: () => runCommand("backend:real:force", "npm", ["run", "test:real:force"], { cwd: PACKAGES.backend, shell: true }) }]); break;
      case "backend:real:refresh":
        results = await runSuites([{ name: "backend:real:refresh", run: () => runCommand("backend:real:refresh", "npm", ["run", "test:real:refresh"], { cwd: PACKAGES.backend, shell: true }) }]); break;
      case "backend:all":
        results = await runSuites([{ name: "backend:all", run: () => runBackend("all") }]); break;
      case "frontend":
        results = await runSuites([{ name: "frontend", run: () => runFrontend(discoverFrontendFiles(), "frontend") }]); break;
      case "markdown-test":
        results = await runSuites([{ name: "markdown-test", run: () => runFrontend(["src/markdown-test/markdown-test.test.tsx"], "markdown-test") }]); break;
      case "frontend:manifest": {
        const m = loadManifest();
        results = await runSuites([{ name: "frontend:manifest", run: () => runFrontend(m.frontend, "frontend:manifest") }]);
        break;
      }
      case "frontend:precommit": {
        results = await runSuites([{ name: "frontend:precommit", run: () => runFrontend(frontendPrecommitFiles(), "frontend:precommit") }]);
        break;
      }
      case "frontend:full-only": {
        const full = loadFullManifest();
        results = await runSuites([{ name: "frontend:full-only", run: () => runFrontend(full.frontend ?? [], "frontend:full-only") }]);
        break;
      }
      case "frontend:slow": {
        const m = loadManifest();
        results = await runSuites([{ name: "frontend:slow", run: () => runFrontend(complement(discoverFrontendFiles(), m.frontend), "frontend:slow") }]);
        break;
      }
      case "electron":
        results = await runSuites([{ name: "electron", run: runElectron }]); break;
      case "audit":
        results = await runSuites([{ name: "audit", run: runAudit }]); break;
      case "scripts":
        results = await runSuites([{ name: "scripts", run: runScriptTests }]); break;
      case "e2e":
        results = await runSuites([
          { name: "e2e", run: runE2E },
          { name: "e2e:note-editor", run: runNoteEditorE2E },
        ]); break;
      case "smoke":
        results = await runSmokeSuite(); break;
      case "smoke-slow":
        results = await runSmokeSlowSuite(); break;
      case "full":
      case "full-test":
        results = await runFullSuite(); break;
      case "pre-commit":
        results = await runPreCommitSuite(); break;
      case "all": {
        const smoke = await runSmokeSuite();
        const real = await runSuites([{ name: "backend-real", run: () => runBackend("real") }]);
        results = [...smoke, ...real];
        break;
      }
      case "release":
        results = await runReleaseSuite();
        break;
      default:
        console.error(`Unknown target: "${target}"\n`);
        printUsage();
        process.exit(1);
    }
  } catch (err) {
    console.error("test.mjs error:", err);
    process.exit(1);
  } finally {
    await stopBackend();
  }

  const allPassed = printSummary(results);
  process.exit(allPassed ? 0 : 1);
}

function printUsage() {
  console.log(`Usage: node scripts/test.mjs <target> [options]

分层套件:
  smoke               Smoke (<60s)：smoke.manifest 快用例 + shared/electron/audit/scripts
  pre-commit          Pre-Commit (<5min)：全量 mock 去掉 full.manifest 长用例
  full, full-test     Full Test（周度/大版本）：pre-commit + full-only + 真 Chromium + E2E + real

单套件:
  shared              Shared package schema tests
  backend             Backend mock tests (all)
  backend:manifest    Backend Smoke subset
  backend:precommit   Backend mock minus Full-only
  backend:full-only   Backend Full-only long tests
  backend:slow        Backend complement of smoke manifest (legacy)
  backend:browser     Real Chromium tests only (project-local runtime, serial)
  browser             Browser preflight + real Chromium tests
  backend:cases       Test-case framework only
  backend:real        Real LLM tests (mixed-cache)
  backend:real:record Real LLM tests + record
  backend:real:force  Real LLM tests, no record (force-real)
  backend:real:refresh Keyless: replay recordings + rewrite prompt_hash (0 token)
  backend:all         All backend tests (mock + real)
  frontend            Frontend component tests (all)
  markdown-test       Markdown Test (CommonMark/GFM/markdown-it rendering suite)
  frontend:manifest   Frontend Smoke subset
  frontend:precommit  Frontend all minus Full-only
  frontend:full-only  Frontend Full-only long tests
  frontend:slow       Frontend complement of smoke manifest (legacy)
  e2e                 Frontend E2E tests (Playwright, auto-starts backend)
  electron            Electron package tests
  audit               node_modules consistency check
  scripts             Test-harness guards (scripts/ *.test.mjs, recursive)
  smoke-slow          Legacy: smoke manifest complement (backend+frontend)
  all                 Smoke + backend real
  release             Full release suite (incl. e2e + packaged-e2e, Windows-only)

Options:
  --no-stop-backend   Keep backend running after e2e
  --no-real           full: skip backend:real (no LLM config / no token use)
  Env: KW_BACKEND_CONCURRENCY / KW_FRONTEND_FORKS override defaults.
`);
}

main().catch((err) => {
  console.error("test.mjs error:", err);
  process.exit(1);
});
