import { execSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import net from "node:net";
import fse from "fs-extra";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runCase, type RunResultSnapshot } from "./run-case.js";
import { loadTestConfig } from "./test-config.js";
import type { RealMode } from "./recording-model.js";
import { getRecordedResponsesPath } from "./recording-model.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CASES_DIR = path.resolve(__dirname, "..");
const BACKEND_ROOT = path.resolve(__dirname, "../../..");
const MONOREPO_ROOT = path.resolve(__dirname, "../../../../..");
const DEFAULT_DATA_DIR = path.join(BACKEND_ROOT, "data-test");

// ---------------------------------------------------------------------------
// Argument parsing
// ---------------------------------------------------------------------------

interface ParsedArgs {
  command: string;
  caseId?: string;
  mode?: "mock" | "real";
  realMode?: RealMode;
}

function parseArgs(argv: string[]): ParsedArgs {
  const args = argv.slice(2);
  const command = args[0] ?? "";
  const caseId = args[1];

  const modeIdx = args.indexOf("--mode");
  const mode = modeIdx !== -1 ? args[modeIdx + 1] as "mock" | "real" : undefined;

  const realModeIdx = args.indexOf("--real-mode");
  const realMode = realModeIdx !== -1 ? args[realModeIdx + 1] as RealMode : undefined;

  // Convenience: `record <caseId>` = `run <caseId> --mode real --real-mode force-real-and-record`
  if (command === "record" && caseId) {
    return { command: "run", caseId, mode: "real", realMode: "force-real-and-record" };
  }

  return { command, caseId, mode, realMode };
}

function printHelp() {
  console.log(`
Test Case CLI

Usage:
  cli.ts list                                            List all test cases
  cli.ts run <caseId> [--mode mock|real] [--real-mode <mode>]   Run a test case
  cli.ts record <caseId>                                  Record LLM responses (shorthand for run --mode real --real-mode force-real-and-record)
  cli.ts show <caseId>                                    Show last run result
  cli.ts view <caseId>                                    Start servers and view test data in browser
  cli.ts stopview                                         Stop servers started by view

Real modes (only for --mode real):
  force-real              Real LLM, no recording
  force-real-and-record   Real LLM + record, save on test pass
  mixed-cache-test        Use cached recording if available, otherwise real LLM + record (default)
  only-cached             Use cached recording if available, otherwise skip
`);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function resolveDataRootDir(): Promise<string> {
  const config = await loadTestConfig();
  return config?.data_dir ?? DEFAULT_DATA_DIR;
}

function isValidCaseDir(name: string): boolean {
  return name !== "_runner" && !name.startsWith(".");
}

// ---------------------------------------------------------------------------
// list command
// ---------------------------------------------------------------------------

async function listCommand(): Promise<void> {
  const dataRootDir = await resolveDataRootDir();
  const entries = await fse.readdir(CASES_DIR, { withFileTypes: true });
  const cases: Array<{
    id: string;
    name: string;
    mode: string;
    status: string;
    ranAt: string;
    recording: string;
  }> = [];

  for (const entry of entries) {
    if (!entry.isDirectory() || !isValidCaseDir(entry.name)) continue;

    const caseJsonPath = path.join(CASES_DIR, entry.name, "case.json");
    if (!(await fse.pathExists(caseJsonPath))) continue;

    try {
      const caseDef = await fse.readJson(caseJsonPath);
      const resultPath = path.resolve(dataRootDir, entry.name, "run-result.json");
      let status = "not run";
      let ranAt = "";

      if (await fse.pathExists(resultPath)) {
        const result: RunResultSnapshot = await fse.readJson(resultPath);
        status = `ran (${result.mode})`;
        ranAt = result.ran_at ?? "";
      }

      // Check for recorded responses（多档案时带后缀，按当前 TEST_REAL_LLM_PROFILE 解析）
      const recordingPath = getRecordedResponsesPath(path.join(CASES_DIR, entry.name));
      const hasRecording = await fse.pathExists(recordingPath);
      const recording = hasRecording ? "cached" : "-";

      cases.push({
        id: caseDef.id ?? entry.name,
        name: caseDef.name ?? entry.name,
        mode: caseDef.mode ?? "mock",
        status,
        ranAt: ranAt ? new Date(ranAt).toLocaleString() : "",
        recording,
      });
    } catch {
      // skip unreadable case.json
    }
  }

  if (cases.length === 0) {
    console.log("No test cases found.");
    return;
  }

  // Print aligned table
  const idWidth = Math.max(...cases.map(c => c.id.length), 10);
  const modeWidth = 6;
  const statusWidth = Math.max(...cases.map(c => c.status.length), 8);
  const recWidth = 7;

  console.log(
    "CASE ID".padEnd(idWidth) + "  " +
    "MODE".padEnd(modeWidth) + "  " +
    "STATUS".padEnd(statusWidth) + "  " +
    "RECORD".padEnd(recWidth) + "  " +
    "LAST RUN"
  );
  console.log("-".repeat(idWidth + modeWidth + statusWidth + recWidth + 35));

  for (const c of cases) {
    console.log(
      c.id.padEnd(idWidth) + "  " +
      c.mode.padEnd(modeWidth) + "  " +
      c.status.padEnd(statusWidth) + "  " +
      c.recording.padEnd(recWidth) + "  " +
      c.ranAt
    );
  }
}

// ---------------------------------------------------------------------------
// run command
// ---------------------------------------------------------------------------

async function runCommand(caseId: string, mode?: "mock" | "real", realMode?: RealMode): Promise<void> {
  const caseDir = path.join(CASES_DIR, caseId);
  if (!(await fse.pathExists(path.join(caseDir, "case.json")))) {
    console.error(`Error: Case "${caseId}" not found.`);
    console.error(`Looked in: ${caseDir}`);
    process.exit(1);
  }

  // Read case.json to determine default mode
  const caseDef = await fse.readJson(path.join(caseDir, "case.json"));
  const effectiveMode = mode ?? caseDef.mode ?? "mock";
  const effectiveRealMode = realMode ?? "mixed-cache-test";

  console.log(`Running case: ${caseId} (mode: ${effectiveMode}${effectiveMode === "real" ? `, realMode: ${effectiveRealMode}` : ""})\n`);

  try {
    const result = await runCase(caseDir, { forceMode: effectiveMode, realMode: effectiveRealMode });

    // P0-3：refresh 在 runCase 内默认推迟写盘，而手动 CLI 没有"断言通过"这一 gate，
    // 故这里的 saveRecording 永远不会被调用（否则等于给未经断言的回放发合格证）。
    // 明确告诉用户，避免"我跑了 refresh 怎么 hash 没变"的困惑。
    if (effectiveMode === "real" && effectiveRealMode === "refresh" && result.saveRecording) {
      console.log(`\n[refresh] 回放结束，prompt_hash 未改写（手动 CLI 无断言门，不写盘）。`);
      console.log(`[refresh] 要刷新 hash 请跑对应的 test 文件（断言全过后自动写回），或 npm run test:real:refresh。`);
    }

    for (let i = 0; i < result.steps.length; i++) {
      const step = result.steps[i];
      console.log(`Step ${i + 1}: "${step.userMessage}"`);

      const eventTypes = step.sseEvents.map(e => e.type).join(" -> ");
      console.log(`  SSE events: ${eventTypes}`);

      const toolSummary = step.toolCalls
        .map(tc => `${tc.tool_name} -> ${tc.result}`)
        .join(", ");
      if (toolSummary) {
        console.log(`  Tool calls: ${toolSummary}`);
      }

      if (step.aiText) {
        const preview = step.aiText.length > 80
          ? step.aiText.slice(0, 80) + "..."
          : step.aiText;
        console.log(`  AI text: ${preview}`);
      }

      console.log();
    }

    console.log(`Completed. Data at: ${path.resolve(result.dataDir)}`);
    console.log(`User ID: ${result.userId}`);
  } catch (err) {
    if (err instanceof Error && err.name === "SkipCaseError") {
      console.log(`Skipped: ${err.message}`);
      return;
    }
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

// ---------------------------------------------------------------------------
// show command
// ---------------------------------------------------------------------------

async function showCommand(caseId: string): Promise<void> {
  const dataRootDir = await resolveDataRootDir();
  const resultPath = path.resolve(dataRootDir, caseId, "run-result.json");

  if (!(await fse.pathExists(resultPath))) {
    console.error(`No run result found for case "${caseId}".`);
    console.error(`Looked in: ${resultPath}`);
    console.error(`Run the case first: node --import tsx src/test-cases/_runner/cli.ts run ${caseId}`);
    process.exit(1);
  }

  const result: RunResultSnapshot = await fse.readJson(resultPath);

  console.log(`=== Run Result: ${caseId} ===\n`);
  console.log(JSON.stringify(result, null, 2));

  const userDir = path.resolve(dataRootDir, caseId, result.user_id);
  if (await fse.pathExists(userDir)) {
    console.log(`\nData directory: ${userDir}`);
    try {
      const files = await fse.readdir(userDir);
      console.log(`Files: ${files.join(", ")}`);
    } catch {
      // skip
    }
  }

  // Show recording status
  const recordingPath = getRecordedResponsesPath(path.join(CASES_DIR, caseId));
  if (await fse.pathExists(recordingPath)) {
    const recording = await fse.readJson(recordingPath);
    console.log(`\nRecording: exists (model: ${recording.llm_model}, recorded: ${recording.recorded_at})`);
  } else {
    console.log(`\nRecording: none`);
  }
}

// ---------------------------------------------------------------------------
// Process management helpers
// ---------------------------------------------------------------------------

const BACKEND_PORT = parseInt(process.env.BACKEND_PORT || "3001", 10);
const FRONTEND_PORT = parseInt(process.env.FRONTEND_PORT || "5173", 10);

function killPort(port: number): void {
  const isWin = process.platform === "win32";
  try {
    if (isWin) {
      // Windows: netstat -ano to find PID on port, then taskkill
      const output = execSync(
        `netstat -ano | findstr :${port} | findstr LISTENING`,
        { encoding: "utf-8" },
      ).trim();
      if (output) {
        for (const line of output.split("\n")) {
          const parts = line.trim().split(/\s+/);
          const pid = parts[parts.length - 1];
          if (pid && !isNaN(Number(pid))) {
            try { execSync(`taskkill /pid ${pid} /f`, { stdio: "ignore" }); } catch { /* already dead */ }
          }
        }
        console.log(`  Killed processes on port ${port}`);
      }
    } else {
      // Linux/macOS: lsof
      const pids = execSync(`lsof -ti:${port} 2>/dev/null`, { encoding: "utf-8" }).trim();
      if (pids) {
        // Kill all PIDs on this port (parent shell + child node process)
        for (const pidStr of pids.split("\n")) {
          const pid = Number(pidStr.trim());
          if (pid && !isNaN(pid)) {
            try { process.kill(pid, "SIGKILL"); } catch { /* already dead */ }
          }
        }
        console.log(`  Killed processes on port ${port}`);
      }
    }
  } catch {
    // no process on that port
  }
}

function waitPortClear(port: number, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  return new Promise((resolve) => {
    function check() {
      const socket = net.createConnection({ port, host: "127.0.0.1" });
      socket.on("error", () => { socket.destroy(); resolve(); });
      socket.on("connect", () => {
        socket.destroy();
        if (Date.now() - start > timeoutMs) { resolve(); return; }
        setTimeout(check, 200);
      });
    }
    check();
  });
}

function waitForPort(port: number, timeoutMs = 15000): Promise<void> {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    function check() {
      const socket = net.createConnection({ port, host: "127.0.0.1" });
      socket.on("connect", () => { socket.destroy(); resolve(); });
      socket.on("error", () => { socket.destroy(); retry(); });
      function retry() {
        if (Date.now() - start > timeoutMs) {
          reject(new Error(`Port ${port} did not become ready within ${timeoutMs}ms`));
          return;
        }
        setTimeout(check, 500);
      }
    }
    check();
  });
}

function spawnBackground(cmd: string, cwd: string, env?: Record<string, string>): void {
  const isWin = process.platform === "win32";
  const tsxPath = path.join(MONOREPO_ROOT, "node_modules", ".bin", isWin ? "tsx.cmd" : "tsx");
  const resolvedCmd = cmd.replace(/^npx tsx\b/, `node "${tsxPath}"`);

  if (isWin) {
    // Windows: use spawn detached + shell for .cmd resolution
    const mergedEnv = { ...process.env, ...env };
    const child = spawn(resolvedCmd, [], {
      cwd,
      env: mergedEnv,
      detached: true,
      stdio: "ignore",
      shell: true,
    });
    child.unref();
  } else {
    // Linux/macOS: write a temp shell script and exec it.
    // When running under tsx's import hook, execSync with shell:true
    // silently kills backgrounded child processes.
    // A script file avoids this — the child detaches properly from the shell.
    const envExports = env
      ? Object.entries(env).map(([k, v]) => `export ${k}="${v}"`).join("; ") + "; "
      : "";
    const id = crypto.randomBytes(4).toString("hex");
    const scriptPath = path.join(BACKEND_ROOT, `.tmp-spawn-${id}.sh`);
    const scriptContent = `#!/bin/bash\n${envExports}${resolvedCmd} &\n`;
    fse.writeFileSync(scriptPath, scriptContent, { mode: 0o755 });
    try {
      execSync(scriptPath, { cwd, stdio: "ignore", timeout: 5000 });
    } catch {
      // Background processes may cause non-zero exit — waitForPort confirms success
    } finally {
      fse.removeSync(scriptPath);
    }
  }
}

// ---------------------------------------------------------------------------
// view command
// ---------------------------------------------------------------------------

async function viewCommand(caseId: string): Promise<void> {
  const dataRootDir = await resolveDataRootDir();
  const caseDataDir = path.resolve(dataRootDir, caseId);
  const resultPath = path.join(caseDataDir, "run-result.json");

  let userId = `case-${caseId}`;

  if (await fse.pathExists(resultPath)) {
    const result: RunResultSnapshot = await fse.readJson(resultPath);
    userId = result.user_id;
  }

  const mapPath = path.join(caseDataDir, userId, "map.json");
  if (!(await fse.pathExists(mapPath))) {
    console.error(`No test data found for case "${caseId}".`);
    console.error(`Run the case first: node --import tsx src/test-cases/_runner/cli.ts run ${caseId}`);
    process.exit(1);
  }

  console.log(`=== View Test Data: ${caseId} ===\n`);
  console.log(`Data directory: ${caseDataDir}`);
  console.log(`User ID:        ${userId}\n`);

  // Kill existing processes on both ports
  console.log("Stopping existing processes...");
  killPort(BACKEND_PORT);
  killPort(FRONTEND_PORT);

  // Wait for ports to clear before spawning new processes
  await waitPortClear(BACKEND_PORT);
  await waitPortClear(FRONTEND_PORT);

  // Start backend with test data (background, detached)
  console.log("\nStarting backend...");
  spawnBackground("npx tsx src/index.ts", BACKEND_ROOT, { DATA_DIR: caseDataDir });

  try {
    await waitForPort(BACKEND_PORT);
    console.log("  Backend ready on port " + BACKEND_PORT);
  } catch (err) {
    console.error(`  ${err instanceof Error ? err.message : String(err)}`);
  }

  // Start frontend (background, detached)
  console.log("\nStarting frontend...");
  spawnBackground("npx vite", path.join(MONOREPO_ROOT, "packages/frontend"));

  try {
    await waitForPort(FRONTEND_PORT);
    console.log("  Frontend ready on port " + FRONTEND_PORT);
  } catch (err) {
    console.error(`  ${err instanceof Error ? err.message : String(err)}`);
  }

  const url = `http://localhost:${FRONTEND_PORT}/?user=${userId}`;
  console.log(`\nOpen in browser:`);
  console.log(`  ${url}`);

  // Try to open browser
  try {
    const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "start" : "xdg-open";
    execSync(`${opener} "${url}"`, { timeout: 3000, stdio: "ignore" });
    console.log("\nBrowser opened automatically.");
  } catch {
    console.log("\n(Could not open browser automatically — open the URL manually)");
  }

  console.log("\nPress Ctrl+C to stop the servers.");
}

// ---------------------------------------------------------------------------
// stopview command
// ---------------------------------------------------------------------------

async function stopViewCommand(): Promise<void> {
  console.log("Stopping test servers...");
  killPort(BACKEND_PORT);
  killPort(FRONTEND_PORT);
  await waitPortClear(BACKEND_PORT);
  await waitPortClear(FRONTEND_PORT);
  console.log("Done. Backend and frontend stopped.");
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

const { command, caseId, mode, realMode } = parseArgs(process.argv);

switch (command) {
  case "list":
    await listCommand();
    break;
  case "run":
    if (!caseId) {
      console.error("Error: caseId required. Usage: cli.ts run <caseId> [--mode mock|real] [--real-mode <mode>]");
      process.exit(1);
    }
    await runCommand(caseId, mode, realMode);
    break;
  case "record":
    // Already resolved by parseArgs to run --mode real --real-mode force-real-and-record
    if (!caseId) {
      console.error("Error: caseId required. Usage: cli.ts record <caseId>");
      process.exit(1);
    }
    await runCommand(caseId, mode, realMode);
    break;
  case "show":
    if (!caseId) {
      console.error("Error: caseId required. Usage: cli.ts show <caseId>");
      process.exit(1);
    }
    await showCommand(caseId);
    break;
  case "view":
    if (!caseId) {
      console.error("Error: caseId required. Usage: cli.ts view <caseId>");
      process.exit(1);
    }
    await viewCommand(caseId);
    break;
  case "stopview":
    await stopViewCommand();
    break;
  default:
    printHelp();
    process.exit(1);
}
