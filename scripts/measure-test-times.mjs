#!/usr/bin/env node

/**
 * measure-test-times.mjs — Serial per-file test timing for smoke manifest bin-packing.
 *
 * Spawns each backend/frontend test file serially (no concurrency), measures
 * wall time over N rounds (default 5), and writes a CSV with per-round times
 * and average. Supports resume (already-measured files are skipped).
 *
 * Usage:
 *   node scripts/measure-test-times.mjs [--rounds 5] [--pkg backend|frontend|all]
 *
 * Output:
 *   plan/tmp/2026-08-25-flaky-cleanup-and-smoke-under-60s/artifacts/timing.csv
 *
 * CSV columns: pkg,file,round1_ms,round2_ms,...,avg_ms
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, "..");
const PLAN_DIR = path.join(
  PROJECT_ROOT,
  "plan", "tmp", "2026-08-25-flaky-cleanup-and-smoke-under-60s"
);
const ARTIFACTS_DIR = path.join(PLAN_DIR, "artifacts");
const TIMING_CSV = path.join(ARTIFACTS_DIR, "timing.csv");

const PACKAGES = {
  backend: path.join(PROJECT_ROOT, "packages", "backend"),
  frontend: path.join(PROJECT_ROOT, "packages", "frontend"),
};

// ---------------------------------------------------------------------------
// Args
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const args = { rounds: 5, pkg: "all" };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--rounds") args.rounds = parseInt(argv[++i], 10);
    else if (argv[i] === "--pkg") args.pkg = argv[++i];
  }
  return args;
}

// ---------------------------------------------------------------------------
// File discovery
// ---------------------------------------------------------------------------

function discoverBackendFiles() {
  const root = PACKAGES.backend;
  const dirs = ["src/agents", "src/routes", "src/services", "src/test-cases", "src"];
  const exclude = ["src/test-real"];
  const maxDepth = 2;
  const files = new Set();
  const srcDepth = path.join(root, "src").split(path.sep).length;

  function walk(dir, depth) {
    if (depth > srcDepth + maxDepth) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        const norm = full.split(path.sep).join("/");
        if (exclude.some((x) => norm.includes(x))) continue;
        walk(full, depth + 1);
      } else if (e.isFile() && e.name.endsWith(".test.ts")) {
        files.add(path.relative(root, full).split(path.sep).join("/"));
      }
    }
  }
  for (const d of dirs) walk(path.join(root, d), srcDepth);
  return [...files].sort();
}

function discoverFrontendFiles() {
  const root = PACKAGES.frontend;
  const files = [];
  function walk(dir) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name === "node_modules" || e.name === "e2e" || e.name === "dist") continue;
        walk(full);
      } else if (e.isFile() && /\.test\.(ts|tsx)$/.test(e.name)) {
        files.push(path.relative(root, full).split(path.sep).join("/"));
      }
    }
  }
  walk(path.join(root, "src"));
  return files.sort();
}

// ---------------------------------------------------------------------------
// Timing
// ---------------------------------------------------------------------------

function runTimed(cmd, args, cwd, timeoutMs = 120000) {
  return new Promise((resolve) => {
    const start = Date.now();
    const child = spawn(cmd, args, {
      cwd,
      env: { ...process.env },
      stdio: ["ignore", "pipe", "pipe"],
      shell: process.platform === "win32",
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; try { child.kill("SIGKILL"); } catch {} }, timeoutMs);
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ ms: Date.now() - start, code, timedOut, stdout, stderr });
    });
    child.on("error", () => { clearTimeout(timer); resolve({ ms: Date.now() - start, code: 1, timedOut: false, stdout, stderr: "spawn error" }); });
  });
}

async function timeBackendFile(file, rounds) {
  const root = PACKAGES.backend;
  const times = [];
  for (let r = 0; r < rounds; r++) {
    const { ms, code, timedOut } = await runTimed(
      "node", ["--import", "tsx", "--test", file], root, 120000
    );
    times.push(ms);
    if (code !== 0) {
      // Still record time but mark failure in stderr
      process.stderr.write(`    [warn] ${file} round ${r + 1} exited ${code}${timedOut ? " (TIMEOUT)" : ""}\n`);
    }
  }
  return times;
}

async function timeFrontendFile(file, rounds) {
  const root = PACKAGES.frontend;
  const times = [];
  for (let r = 0; r < rounds; r++) {
    const { ms, code, timedOut } = await runTimed(
      "npx", ["vitest", "run", file, "--poolOptions.forks.maxForks=1", "--poolOptions.forks.minForks=1"],
      root, 120000
    );
    times.push(ms);
    if (code !== 0) {
      process.stderr.write(`    [warn] ${file} round ${r + 1} exited ${code}${timedOut ? " (TIMEOUT)" : ""}\n`);
    }
  }
  return times;
}

// ---------------------------------------------------------------------------
// CSV persistence (with resume)
// ---------------------------------------------------------------------------

function loadTimedFiles() {
  if (!fs.existsSync(TIMING_CSV)) return new Map();
  const text = fs.readFileSync(TIMING_CSV, "utf-8").trim();
  if (!text) return new Map();
  const lines = text.split("\n");
  const map = new Map();
  for (let i = 1; i < lines.length; i++) { // skip header
    const cols = lines[i].split(",");
    if (cols.length >= 3) {
      map.set(`${cols[0]}:${cols[1]}`, lines[i]);
    }
  }
  return map;
}

function appendCsvLine(line) {
  fs.mkdirSync(ARTIFACTS_DIR, { recursive: true });
  if (!fs.existsSync(TIMING_CSV)) {
    fs.writeFileSync(TIMING_CSV, "pkg,file,rounds,avg_ms,round1_ms,round2_ms,round3_ms,round4_ms,round5_ms\n");
  }
  fs.appendFileSync(TIMING_CSV, line + "\n");
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const args = parseArgs(process.argv.slice(2));
  fs.mkdirSync(ARTIFACTS_DIR, { recursive: true });

  const allFiles = [];
  if (args.pkg === "all" || args.pkg === "backend") {
    const files = discoverBackendFiles();
    console.log(`Discovered ${files.length} backend test files.`);
    for (const f of files) allFiles.push({ pkg: "backend", file: f });
  }
  if (args.pkg === "all" || args.pkg === "frontend") {
    const files = discoverFrontendFiles();
    console.log(`Discovered ${files.length} frontend test files.`);
    for (const f of files) allFiles.push({ pkg: "frontend", file: f });
  }

  const done = loadTimedFiles();
  console.log(`Already measured: ${done.size} files. Resuming...`);

  const pending = allFiles.filter(({ pkg, file }) => !done.has(`${pkg}:${file}`));
  console.log(`Pending: ${pending.length} files × ${args.rounds} rounds.`);

  let totalMs = 0;
  for (let i = 0; i < pending.length; i++) {
    const { pkg, file } = pending[i];
    process.stdout.write(`[${i + 1}/${pending.length}] ${pkg}: ${file} ... `);
    const start = Date.now();
    const times = pkg === "backend"
      ? await timeBackendFile(file, args.rounds)
      : await timeFrontendFile(file, args.rounds);
    const avg = Math.round(times.reduce((a, b) => a + b, 0) / times.length);
    totalMs += Date.now() - start;
    process.stdout.write(`avg ${avg}ms (${(times.map(t => (t / 1000).toFixed(1) + "s").join(", "))})\n`);
    while (times.length < 5) times.push("");
    appendCsvLine([pkg, file, args.rounds, avg, ...times.map(t => t || "")].join(","));
  }

  console.log("");
  console.log(`Done. ${pending.length} files measured in ${(totalMs / 1000 / 60).toFixed(1)} min.`);
  console.log(`CSV: ${path.relative(PROJECT_ROOT, TIMING_CSV)}`);
}

main().catch((err) => {
  console.error("measure-test-times.mjs error:", err);
  process.exit(1);
});
