#!/usr/bin/env node

/**
 * flaky-detect.mjs — Flaky test detection via repeated full-suite runs.
 *
 * Runs a test suite N rounds at a given concurrency, records per-round results
 * (pass/fail, failed files, error summary, duration) to a JSON artifact, and
 * supports resume (skips already-completed rounds).
 *
 * Usage:
 *   node scripts/flaky-detect.mjs --suite backend --rounds 10 --concurrency 4
 *   node scripts/flaky-detect.mjs --suite frontend --rounds 10 --concurrency 2
 *
 * Artifacts (in plan/tmp/2026-08-25-flaky-cleanup-and-smoke-under-60s/artifacts/):
 *   flaky-{suite}-rounds.json   — structured per-round results
 *   raw/{suite}-round-{n}.log   — full raw stdout+stderr per round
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
const RAW_DIR = path.join(ARTIFACTS_DIR, "raw");

const PACKAGES = {
  backend: path.join(PROJECT_ROOT, "packages", "backend"),
  frontend: path.join(PROJECT_ROOT, "packages", "frontend"),
};

// ---------------------------------------------------------------------------
// Argument parsing
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const args = { suite: null, rounds: 10, concurrency: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--suite") args.suite = argv[++i];
    else if (argv[i] === "--rounds") args.rounds = parseInt(argv[++i], 10);
    else if (argv[i] === "--concurrency") args.concurrency = parseInt(argv[++i], 10);
  }
  if (!args.suite || !["backend", "frontend"].includes(args.suite)) {
    console.error("Error: --suite must be 'backend' or 'frontend'");
    process.exit(1);
  }
  if (!args.rounds || args.rounds < 1) {
    console.error("Error: --rounds must be >= 1");
    process.exit(1);
  }
  return args;
}

// ---------------------------------------------------------------------------
// Backend test file discovery (mirrors run-tests.ts mock scope)
// ---------------------------------------------------------------------------

function discoverBackendTestFiles() {
  const BACKEND_ROOT = PACKAGES.backend;
  const dirs = ["src/agents", "src/routes", "src/services", "src/test-cases", "src"];
  const exclude = ["src/test-real"];
  const maxDepth = 2;
  const files = new Set();
  const backendSrcDepth = path.join(BACKEND_ROOT, "src").split(path.sep).length;

  function walk(dir, currentDepth) {
    if (currentDepth > backendSrcDepth + maxDepth) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        const normalized = fullPath.split(path.sep).join("/");
        if (exclude.some((ex) => normalized.includes(ex))) continue;
        walk(fullPath, currentDepth + 1);
      } else if (entry.isFile() && entry.name.endsWith(".test.ts")) {
        const rel = path.relative(BACKEND_ROOT, fullPath).split(path.sep).join("/");
        files.add(rel);
      }
    }
  }

  for (const dir of dirs) {
    walk(path.join(BACKEND_ROOT, dir), backendSrcDepth);
  }
  return [...files].sort();
}

// ---------------------------------------------------------------------------
// Run a command and capture full output
// ---------------------------------------------------------------------------

function runCommand(cmd, args, cwd, env, timeoutMs = 600000) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd,
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
      shell: process.platform === "win32",
    });
    let stdout = "";
    let stderr = "";
    let killed = false;
    const timer = setTimeout(() => {
      killed = true;
      try { child.kill("SIGKILL"); } catch { /* ignore */ }
    }, timeoutMs);
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: killed ? -1 : code, stdout, stderr, killed });
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ code: 1, stdout, stderr: stderr + "\n" + err.message, killed: false });
    });
  });
}

// ---------------------------------------------------------------------------
// Output parsing
// ---------------------------------------------------------------------------

/**
 * Parse backend TAP output to extract failed test file paths.
 *
 * Node --test TAP format has two levels of "not ok":
 *   1. Top-level (no indentation): "not ok N - <suite name>" — a test FILE failed.
 *      The file path appears in the `location:` field a few lines below:
 *        location: '/abs/path/to/file.test.ts:1:2345'
 *   2. Indented (4+ spaces): "    not ok N - <test name>" — a subtest failed.
 *      The file path also appears in the `location:` field below it.
 *
 * We track "not ok" blocks and extract the file path from the nearest
 * `location:` line within the block. This correctly handles both file-level
 * failures and subtest failures, and avoids false positives from test log
 * output that happens to contain file paths.
 */
function parseBackendFailures(output, testFiles) {
  const failedFiles = new Set();
  const lines = output.split("\n");
  const testFileSet = new Set(testFiles);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    // Match both top-level and indented "not ok"
    if (/^(\s*)not ok \d+ - /.test(line)) {
      // Look ahead for a "location:" line within the next 15 lines
      for (let j = i + 1; j < Math.min(i + 15, lines.length); j++) {
        const locMatch = lines[j].match(/location:\s*'([^']+\.test\.ts)/);
        if (locMatch) {
          const absPath = locMatch[1];
          const rel = path.relative(PACKAGES.backend, absPath).split(path.sep).join("/");
          if (testFileSet.has(rel)) {
            failedFiles.add(rel);
          }
          break;
        }
        // If we hit the next "ok" or "not ok" at same or lower indent, stop
        if (/^\S/.test(lines[j]) && lines[j].startsWith("ok") || lines[j].startsWith("not ok")) {
          if (j > i + 1) break;
        }
      }
    }
  }

  // Also handle file-level crashes: "Cannot find module" errors that mention
  // a test file path (no TAP block at all).
  for (const line of lines) {
    if (line.includes("Cannot find module")) {
      for (const f of testFiles) {
        if (line.includes(f)) failedFiles.add(f);
      }
    }
  }

  return [...failedFiles].sort();
}

/**
 * Parse vitest output to extract failed test file paths.
 */
function parseFrontendFailures(output) {
  const failedFiles = new Set();
  const lines = output.split("\n");

  for (const line of lines) {
    // Vitest failed file format: "❯ src/path/to/file.test.ts" or "× src/path/to/file.test.ts"
    if (line.includes("❯") || line.includes("×") || line.includes("FAIL")) {
      const match = line.match(/(?:src\/[^\s()"]+\.test\.(?:ts|tsx))/);
      if (match) failedFiles.add(match[1]);
    }
  }

  // Also parse the "Test Files" summary line: "Test Files  1 failed | 66 passed"
  // and the failed files section
  let inFailedSection = false;
  for (const line of lines) {
    if (line.includes("Failed Tests") || line.includes("❯") || line.includes("⎯⎯⎯⎯")) {
      inFailedSection = true;
    }
    if (inFailedSection) {
      const match = line.match(/(?:src\/[^\s()"]+\.test\.(?:ts|tsx))/);
      if (match) failedFiles.add(match[1]);
    }
  }

  return [...failedFiles].sort();
}

/**
 * Extract error summary from output — capture the last N lines that contain
 * error indicators (the TAP summary is at the end of output).
 */
function extractErrorSummary(output, maxLen = 8000) {
  const lines = output.split("\n");
  // Collect lines from the end that look like errors/summary
  const tailLines = [];
  for (let i = lines.length - 1; i >= 0 && tailLines.length < 100; i--) {
    const line = lines[i];
    if (
      line.startsWith("not ok") ||
      line.startsWith("# fail") ||
      line.startsWith("# pass") ||
      line.startsWith("# tests") ||
      line.includes("Error:") ||
      line.includes("error:") ||
      line.includes("AssertionError") ||
      line.includes("ERR_") ||
      line.includes("FAIL") ||
      line.includes("⎯") ||
      line.includes("❯") ||
      line.includes("✗") ||
      line.includes("×") ||
      line.trim().startsWith("at ") ||
      line.includes("expected") ||
      line.includes("actual")
    ) {
      tailLines.unshift(line);
    }
  }
  const summary = tailLines.join("\n").trim();
  return summary.length > maxLen
    ? "... [truncated] ...\n" + summary.slice(-maxLen)
    : summary;
}

// ---------------------------------------------------------------------------
// Round runners
// ---------------------------------------------------------------------------

async function runBackendRound(roundNum, concurrency, testFiles) {
  const nodeArgs = ["--import", "tsx", "--test"];
  if (concurrency) {
    nodeArgs.push("--test-concurrency", String(concurrency));
  }
  nodeArgs.push(...testFiles);

  console.log(`  [backend] round ${roundNum}: running ${testFiles.length} files, concurrency=${concurrency}...`);
  const start = Date.now();
  const { code, stdout, stderr, killed } = await runCommand(
    "node", nodeArgs, PACKAGES.backend, {}, 600000
  );
  const durationMs = Date.now() - start;
  const output = stdout + "\n" + stderr;

  // Save full raw output
  saveRawLog("backend", roundNum, `=== Round ${roundNum} (exit=${code}, ${durationMs}ms) ===\n${output}`);

  const failedFiles = code !== 0 ? parseBackendFailures(output, testFiles) : [];
  const errorSummary = code !== 0 ? extractErrorSummary(output) : "";

  return {
    round: roundNum,
    timestamp: new Date().toISOString(),
    exitCode: code,
    timedOut: killed,
    passed: code === 0,
    durationMs,
    totalFiles: testFiles.length,
    failedFiles,
    failedCount: failedFiles.length,
    errorSummary,
  };
}

async function runFrontendRound(roundNum, concurrency) {
  const args = [
    "vitest", "run",
    `--poolOptions.forks.maxForks=${concurrency}`,
    `--poolOptions.forks.minForks=${concurrency}`,
  ];

  console.log(`  [frontend] round ${roundNum}: running vitest, forks=${concurrency}...`);
  const start = Date.now();
  const { code, stdout, stderr, killed } = await runCommand(
    "npx", args, PACKAGES.frontend, {}, 300000
  );
  const durationMs = Date.now() - start;
  const output = stdout + "\n" + stderr;

  // Save full raw output
  saveRawLog("frontend", roundNum, `=== Round ${roundNum} (exit=${code}, ${durationMs}ms) ===\n${output}`);

  const failedFiles = code !== 0 ? parseFrontendFailures(output) : [];
  const errorSummary = code !== 0 ? extractErrorSummary(output) : "";

  return {
    round: roundNum,
    timestamp: new Date().toISOString(),
    exitCode: code,
    timedOut: killed,
    passed: code === 0,
    durationMs,
    failedFiles,
    failedCount: failedFiles.length,
    errorSummary,
  };
}

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

function getArtifactPath(suite) {
  return path.join(ARTIFACTS_DIR, `flaky-${suite}-rounds.json`);
}

function getRawLogPath(suite, roundNum) {
  return path.join(RAW_DIR, `${suite}-round-${roundNum}.log`);
}

function loadExistingRounds(suite) {
  const p = getArtifactPath(suite);
  if (!fs.existsSync(p)) return { suite, totalRounds: 0, concurrency: null, rounds: [] };
  try {
    return JSON.parse(fs.readFileSync(p, "utf-8"));
  } catch {
    return { suite, totalRounds: 0, concurrency: null, rounds: [] };
  }
}

function saveRounds(suite, data) {
  fs.mkdirSync(ARTIFACTS_DIR, { recursive: true });
  fs.writeFileSync(getArtifactPath(suite), JSON.stringify(data, null, 2));
}

function saveRawLog(suite, roundNum, content) {
  fs.mkdirSync(RAW_DIR, { recursive: true });
  fs.writeFileSync(getRawLogPath(suite, roundNum), content);
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const args = parseArgs(process.argv.slice(2));
  fs.mkdirSync(ARTIFACTS_DIR, { recursive: true });
  fs.mkdirSync(RAW_DIR, { recursive: true });

  // Set default concurrency
  if (!args.concurrency) {
    if (args.suite === "backend") {
      const os = await import("node:os");
      args.concurrency = os.availableParallelism?.() ?? os.cpus().length;
    } else {
      args.concurrency = 2;
    }
  }

  console.log(`Flaky detection: suite=${args.suite}, rounds=${args.rounds}, concurrency=${args.concurrency}`);

  // Discover test files (for backend)
  let testFiles = [];
  if (args.suite === "backend") {
    testFiles = discoverBackendTestFiles();
    console.log(`Discovered ${testFiles.length} backend test files.`);
  }

  // Load existing rounds for resume
  const data = loadExistingRounds(args.suite);
  data.suite = args.suite;
  data.totalRounds = args.rounds;
  data.concurrency = args.concurrency;
  if (args.suite === "backend") {
    data.testFileCount = testFiles.length;
  }

  const completedRounds = new Set(data.rounds.map((r) => r.round));
  console.log(`Already completed: ${completedRounds.size} round(s). Resuming from round ${completedRounds.size + 1}.`);

  for (let round = completedRounds.size + 1; round <= args.rounds; round++) {
    let result;
    if (args.suite === "backend") {
      result = await runBackendRound(round, args.concurrency, testFiles);
    } else {
      result = await runFrontendRound(round, args.concurrency);
    }

    data.rounds.push(result);
    saveRounds(args.suite, data);

    const status = result.passed
      ? "PASS"
      : `FAIL (${result.failedCount} files${result.timedOut ? ", TIMEOUT" : ""})`;
    console.log(`  round ${round}: ${status} in ${(result.durationMs / 1000).toFixed(1)}s`);
    if (!result.passed && result.failedFiles.length > 0) {
      console.log(`    failed files: ${result.failedFiles.join(", ")}`);
    }
    if (!result.passed && result.failedFiles.length === 0) {
      console.log(`    WARNING: exit code ${result.exitCode} but no failed files parsed. Check raw log.`);
    }
  }

  // Summary
  const passed = data.rounds.filter((r) => r.passed).length;
  const failed = data.rounds.filter((r) => !r.passed).length;
  const flakyFiles = new Map(); // file -> failed rounds
  for (const r of data.rounds) {
    if (!r.passed) {
      for (const f of r.failedFiles) {
        if (!flakyFiles.has(f)) flakyFiles.set(f, []);
        flakyFiles.get(f).push(r.round);
      }
    }
  }

  console.log("");
  console.log("=== Flaky Detection Summary ===");
  console.log(`Suite:       ${args.suite}`);
  console.log(`Rounds:      ${passed} passed / ${failed} failed (of ${data.rounds.length})`);
  console.log(`Concurrency: ${args.concurrency}`);
  console.log(`Flaky files: ${flakyFiles.size}`);
  if (flakyFiles.size > 0) {
    console.log("");
    for (const [f, rounds] of [...flakyFiles.entries()].sort()) {
      console.log(`  - ${f} (failed rounds: ${rounds.join(", ")})`);
    }
  }
  console.log("");
  console.log(`Results saved to: ${path.relative(PROJECT_ROOT, getArtifactPath(args.suite))}`);
  console.log(`Raw logs in: ${path.relative(PROJECT_ROOT, RAW_DIR)}/`);
}

main().catch((err) => {
  console.error("flaky-detect.mjs error:", err);
  process.exit(1);
});
