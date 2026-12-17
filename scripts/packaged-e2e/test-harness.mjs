/**
 * test-harness.mjs — Shared test runner for packaged-app E2E specs.
 *
 * A minimal expect-based runner (we don't use `playwright test` because the
 * CDP-attach model doesn't fit Playwright's default browser fixture).
 *
 * Each test launches a FRESH app instance (state isolation) — the correct E2E
 * architecture, and it sidesteps the "close settings panel" reliability problem.
 *
 * Flags:
 *   --interactive   After each step, pause and wait for Enter before closing the
 *                   app + moving on. Lets you look at the screen.
 *   --linger=<ms>   After each step, keep the app open for <ms> before closing
 *                   (default 3000). Set 0 to skip. Ignored when --interactive.
 */

import { expect } from "@playwright/test";
import path from "node:path";
import fs from "node:fs";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { launchPackagedApp, defaultExePath } from "./launch-packaged-app.mjs";

export { expect };

export const PROJECT_ROOT = path.resolve(import.meta.dirname, "../..");
export const EXE = process.env.EXE_PATH
  ? path.resolve(process.env.EXE_PATH)
  : defaultExePath(PROJECT_ROOT);
export const BASE_DATA = path.join(PROJECT_ROOT, "scripts/packaged-e2e/.data");
export const SHOTS = path.join(PROJECT_ROOT, "scripts/packaged-e2e/.shots");
export const DOWNLOAD_DIR = path.join(PROJECT_ROOT, "scripts/packaged-e2e/.downloads");
fs.mkdirSync(SHOTS, { recursive: true });
fs.mkdirSync(DOWNLOAD_DIR, { recursive: true });

// --- CLI flags ---
const INTERACTIVE = process.argv.includes("--interactive");
const LINGER_ARG = process.argv.find((a) => a.startsWith("--linger="));
const LINGER_MS = INTERACTIVE ? 0 : (LINGER_ARG ? parseInt(LINGER_ARG.slice(9), 10) : 3000);

let portCounter = 9280;
/** Launch a fresh isolated app session for one test. */
export async function freshSession(testName, opts = {}) {
  const dataDir = path.join(BASE_DATA, testName);
  fs.rmSync(dataDir, { recursive: true, force: true });
  return launchPackagedApp({
    exePath: EXE,
    dataDir,
    cdpPort: portCounter++,
    renderStabilizeMs: 7000,
    ...opts,
  });
}

export const results = [];
/** Run one test step; record pass/fail. Linger / pause afterward so you can see. */
export async function step(name, fn) {
  const t0 = Date.now();
  let session = null;
  try {
    session = await fn();
    results.push({ name, passed: true, ms: Date.now() - t0 });
    console.log(`  \x1b[32m✓\x1b[0m ${name}`);
  } catch (err) {
    results.push({ name, passed: false, ms: Date.now() - t0, err: err?.message ?? String(err) });
    console.log(`  \x1b[31m✗\x1b[0m ${name} — ${err?.message ?? err}`);
  }
  // Linger so the user can see the final state of the app before it closes.
  // `fn` may return the session object (the {page, cleanup} from freshSession)
  // so we know what to keep alive; otherwise there's nothing to linger on.
  if (session && typeof session.cleanup === "function") {
    if (INTERACTIVE) {
      const rl = readline.createInterface({ input, output });
      await rl.question(`  [interactive] step done. press Enter to close app and continue...`);
      rl.close();
    } else if (LINGER_MS > 0) {
      await new Promise((r) => setTimeout(r, LINGER_MS));
    }
    await session.cleanup();
  } else {
    // fn threw BEFORE returning the session (or didn't return it) — the app it
    // launched is still running. Force-clean so the next step can bind port 3001.
    await forceCleanProcesses();
  }
  // Give Windows a moment to release port 3001 + file handles after the
  // process tree is killed, so the next freshSession can bind cleanly.
  await new Promise((r) => setTimeout(r, 1500));
}

/** Kill any lingering KnowledgeWorld.exe tree + free port 3001. */
async function forceCleanProcesses() {
  if (process.platform !== "win32") return;
  const { execSync } = await import("node:child_process");
  try { execSync('taskkill /im KnowledgeWorld.exe /T /F', { stdio: "ignore" }); } catch {}
  try {
    execSync('for /f "tokens=5" %a in (\'netstat -ano ^| findstr ":3001 " ^| findstr LISTENING\') do taskkill /F /PID %a', { stdio: "ignore", shell: true });
  } catch {}
}

/**
 * Poll a predicate until it returns truthy or timeout. Use for assertions on
 * async state (e.g. node count changing after a delete — the frontend refreshes
 * via mapVersion polling, which can take a few seconds).
 * @param {() => Promise<any>|any} fn
 * @param {number} timeoutMs
 * @param {number} intervalMs
 */
export async function waitFor(fn, timeoutMs = 15000, intervalMs = 500) {
  const start = Date.now();
  let lastErr = null;
  while (Date.now() - start < timeoutMs) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      lastErr = e;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms${lastErr ? ` (last error: ${lastErr.message})` : ""}`);
}

/** Print summary. Call once, after all specs have run. */
export function summarize() {
  console.log("\n--- summary ---");
  for (const r of results) console.log(`  ${r.passed ? "PASS" : "FAIL"}  ${r.name}`);
  const allPassed = results.every((r) => r.passed);
  console.log(`\n${allPassed ? "ALL PASSED" : "SOME FAILED"}`);
  return allPassed;
}
