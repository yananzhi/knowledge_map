/**
 * runner.mjs — 长程任务端到端测试框架 CLI 入口。
 *
 * 命令：
 *   node scripts/long-task-e2e/runner.mjs list
 *   node scripts/long-task-e2e/runner.mjs run [--only lt-01,lt-02] [--category basic] [--skip-failed]
 *   node scripts/long-task-e2e/runner.mjs report
 *
 * 单用例流程：
 *   起隔离后端(DATA_DIR=临时 PORT=动态) → 等就绪 → 造初始数据 →
 *   POST /api/chat 发 prompt → 解析 SSE → 评估 → 关后端 → 保留数据 → 报告
 */

import fse from "fs-extra";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { newBatchState, runChatSse } from "./sse-client.mjs";
import { seedInitialData, preserveResult, getResultsRoot, resolveRealLlm, pollBatchUntilDone } from "./data-keeper.mjs";
import { evaluate } from "./evaluator.mjs";
import { writeCaseReport, writeSummaryIndex, printCaseResult } from "./report.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..", "..");
const CASES_DIR = path.join(__dirname, "cases");
const BACKEND_ENTRY = path.join(ROOT, "packages", "backend", "src", "index.ts");
const RESULTS_ROOT = getResultsRoot();

// ---------------------------------------------------------------------------
// 用例加载
// ---------------------------------------------------------------------------

async function listCases() {
  const files = await fse.readdir(CASES_DIR);
  const cases = [];
  for (const f of files) {
    if (!f.endsWith(".json")) continue;
    const def = await fse.readJson(path.join(CASES_DIR, f));
    cases.push(def);
  }
  cases.sort((a, b) => a.id.localeCompare(b.id));
  return cases;
}

function filterCases(cases, args) {
  let filtered = cases;
  if (args.only) {
    const ids = new Set(args.only.split(",").map((s) => s.trim()));
    filtered = filtered.filter((c) => ids.has(c.id));
  }
  if (args.category) {
    filtered = filtered.filter((c) => c.category === args.category);
  }
  return filtered;
}

// ---------------------------------------------------------------------------
// 后端实例管理
// ---------------------------------------------------------------------------

/** 找一个可用端口（从 4000 开始递增试探） */
async function findFreePort(start = 4000) {
  const net = await import("node:net");
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", () => resolve(findFreePort(start + 1)));
    srv.listen(start, () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

/**
 * 启动隔离后端实例。
 * @returns {Promise<{proc, port, dataDir}>}
 */
async function startBackend(caseDef, port) {
  // 启动前清理可能占用该端口的僵尸后端进程（Windows 上 killBackend 偶尔杀不干净）
  killPortOccupants(port);

  // 每用例独立 DATA_DIR（临时目录，跑完保留）
  const dataDir = path.join(RESULTS_ROOT, "_run", caseDef.id, "data");
  await fse.remove(dataDir);
  await fse.ensureDir(dataDir);

  const env = {
    ...process.env,
    DATA_DIR: dataDir,
    PORT: String(port),
    BACKEND_PORT: String(port),
    // 不设 auth 相关 env → isAuthConfigured() 返回 false，chat 无需登录
    // 关掉 seed（避免给 default 用户初始化，干扰）—— seed 由 resolveSeedDir 决定，
    // 测试环境无 seed 目录则跳过
  };

  // Windows 上 spawn("npx") 会 ENOENT（需 npx.cmd）。用 shell:true 让系统找命令。
  // 不用 detached 进程组——Windows + shell 下进程组 kill 不可靠，改用 taskkill /T。
  const proc = spawn("npx", ["tsx", BACKEND_ENTRY], {
    cwd: path.join(ROOT, "packages", "backend"),
    env,
    stdio: ["ignore", "pipe", "pipe"],
    shell: process.platform === "win32", // Windows 需 shell 解析 npx.cmd
  });

  // 收集 stderr/stdout 便于排查启动失败
  const logs = [];
  proc.stdout.on("data", (d) => {
    const s = d.toString();
    logs.push(s);
    if (process.env.LT_E2E_VERBOSE) process.stdout.write(`[backend] ${s}`);
  });
  proc.stderr.on("data", (d) => {
    const s = d.toString();
    logs.push(s);
    if (process.env.LT_E2E_VERBOSE) process.stderr.write(`[backend] ${s}`);
  });

  // 等 /api/health 200，最多 60s
  const deadline = Date.now() + 60000;
  let ready = false;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://localhost:${port}/api/health`);
      if (res.ok) {
        ready = true;
        break;
      }
    } catch {
      // 还没起来
    }
    await sleep(500);
  }

  if (!ready) {
    await killBackend(proc);
    throw new Error(`后端 60s 内未就绪。日志:\n${logs.slice(-50).join("")}`);
  }

  return { proc, port, dataDir, logs };
}

async function killBackend(proc) {
  if (!proc || proc.exitCode !== null) return;
  const pid = proc.pid;
  if (process.platform === "win32") {
    // Windows: taskkill /T 杀进程树（shell 启动的 npx 会派生 tsx → tsx 派生 node）
    // 经验：taskkill /T 偶尔杀不干净 shell 启动的进程树，留僵尸占端口。
    // 故多杀几轮 + 按 PID 直接杀。
    for (let i = 0; i < 3; i++) {
      try {
        spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
      } catch { /* 忽略 */ }
      // 也杀可能的子 node/tsx 进程（按进程名，谨慎：只杀本会话派生的）
      try {
        spawnSync("taskkill", ["/PID", String(pid), "/F"], { stdio: "ignore" });
      } catch { /* 忽略 */ }
      await sleep(1000);
      if (proc.exitCode !== null) break;
    }
    return;
  } else {
    try { process.kill(-pid, "SIGTERM"); } catch { /* 退出了 */ }
    await sleep(3000);
    try { process.kill(-pid, "SIGKILL"); } catch { /* 退出了 */ }
    return;
  }
}

/** 杀掉占用指定端口的进程（Windows，防僵尸后端占端口致 EADDRINUSE） */
function killPortOccupants(port) {
  if (process.platform !== "win32") return;
  try {
    const { execSync } = require("node:child_process");
    // netstat 找占用 port 的 PID
    let out;
    try {
      out = execSync(`netstat -ano | findstr ":${port} "`, { encoding: "utf-8" });
    } catch { return; } // netstat 无匹配返回非0
    const pids = new Set();
    for (const line of out.split("\n")) {
      const m = line.match(/\s(\d+)\s*$/);
      if (m && m[1] !== "0") pids.add(m[1]);
    }
    for (const p of pids) {
      try {
        spawnSync("taskkill", ["/PID", p, "/T", "/F"], { stdio: "ignore" });
        console.log(`  (清理占用端口 ${port} 的僵尸进程 PID=${p})`);
      } catch { /* 忽略 */ }
    }
  } catch { /* 忽略 */ }
}

// ---------------------------------------------------------------------------
// 单用例执行
// ---------------------------------------------------------------------------

async function runOne(caseDef) {
  console.log(`\n${"=".repeat(60)}`);
  console.log(`▶ ${caseDef.id} [${caseDef.category}] ${caseDef.title}`);
  console.log(`${"=".repeat(60)}`);

  const t0 = Date.now();
  const realLlm = await resolveRealLlm();
  const port = await findFreePort();

  let backend;
  try {
    console.log(`启动后端 (port=${port})...`);
    backend = await startBackend(caseDef, port);

    console.log(`造初始数据 (userId=${caseDef.userId})...`);
    await seedInitialData(backend.dataDir, caseDef, realLlm);

    console.log(`发长程任务 (timeout=${caseDef.timeoutSec ?? 600}s)...`);
    console.log(`  prompt: ${caseDef.prompt.slice(0, 80)}...`);

    const state = newBatchState();
    await runChatSse({
      url: `http://localhost:${port}/api/chat/${caseDef.userId}`,
      prompt: caseDef.prompt,
      selectedNodeId: caseDef.selected_node_id ?? undefined,
      timeoutSec: caseDef.timeoutSec ?? 600,
      state,
    });

    // 实时报告 SSE 收到的情况
    console.log(`  batch: ${state.batchId ?? "(无)"} 子任务: ${state.subtasks.length} done状态: ${state.batchDoneStatus ?? "(无)"}`);

    // SSE 中途断连兜底：长程任务 planner turn 期间 SSE 长时间无数据，
    // 连接可能被网络层断开，但后端任务仍在跑。转轮询 batch.json 状态直到完成。
    if (state.disconnected && !state.streamClosed) {
      console.log(`  ⚠️ SSE 断连（${state.disconnectError}），转轮询兜底等任务完成...`);
      try {
        const timeoutMs = (caseDef.timeoutSec ?? 600) * 1000;
        const remainingMs = Math.max(60000, timeoutMs - (Date.now() - t0));
        console.log(`  轮询中（剩余 ${Math.round(remainingMs / 1000)}s）...`);
        const polled = await pollBatchUntilDone(backend.dataDir, caseDef.userId, {
          totalTimeoutMs: remainingMs,
          pollIntervalMs: 3000,
        });
        console.log(`  轮询返回: batchId=${polled.batchId ?? "(无)"} status=${polled.batchJson?.status ?? "(无)"} timedOut=${polled.timedOut}`);
        if (polled.batchId) {
          if (!state.batchId) state.batchId = polled.batchId;
          if (polled.batchJson) {
            state.batchDoneStatus = polled.batchJson.status;
            state.batchDoneSummary = polled.batchJson.status;
          }
          if (!state.traceId) state.traceId = polled.traceId;
        }
        if (polled.timedOut) {
          state.timedOut = true;
        } else {
          // 任务已完成，清掉之前的 SSE 断连错误（那是传输层问题，任务本身完成了）
          state.errors = state.errors.filter(
            (e) => e.errorType !== "fetch_error",
          );
          state.disconnected = false;
        }
        console.log(`  轮询结果: batch=${state.batchId ?? "(无)"} status=${state.batchDoneStatus ?? "(无)"} trace=${state.traceId ?? "(无)"}`);
      } catch (pollErr) {
        console.log(`  轮询异常: ${pollErr instanceof Error ? pollErr.message : String(pollErr)}`);
        console.log(`  轮询异常 stack: ${pollErr instanceof Error ? pollErr.stack : "(无)"}`);
      }
    }

    // 评估
    console.log(`评估...`);
    const evalResult = await evaluate(backend.dataDir, caseDef, state, caseDef.expect ?? {});
    evalResult.durationSec = Math.round((Date.now() - t0) / 1000);

    // 保留数据目录
    const preservedDir = await preserveResult(backend.dataDir, caseDef, RESULTS_ROOT);
    evalResult.preservedDataDir = `results/${caseDef.id}/${caseDef.userId}/`;

    // 写单用例报告
    await writeCaseReport(RESULTS_ROOT, evalResult);
    printCaseResult(evalResult);

    return evalResult;
  } finally {
    if (backend) await killBackend(backend.proc);
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--only") args.only = argv[++i];
    else if (a === "--category") args.category = argv[++i];
    else if (a === "--skip-failed") args.skipFailed = true;
    else if (a === "run" || a === "list" || a === "report") args.command = a;
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.command === "list" || !args.command) {
    const cases = await listCases();
    console.log(`共 ${cases.length} 个用例:\n`);
    for (const c of cases) {
      console.log(`  ${c.id} [${c.category}] ${c.title}`);
    }
    return;
  }

  if (args.command === "report") {
    const indexPath = path.join(RESULTS_ROOT, "INDEX.md");
    if (await fse.pathExists(indexPath)) {
      console.log(await fse.readFile(indexPath, "utf-8"));
    } else {
      console.log("无汇总报告。先跑 run。");
    }
    return;
  }

  if (args.command === "run") {
    const allCases = await listCases();
    const toRun = filterCases(allCases, args);
    if (toRun.length === 0) {
      console.log("无匹配用例。");
      return;
    }
    console.log(`将运行 ${toRun.length} 个用例（串行）`);

    const results = [];
    for (const c of toRun) {
      try {
        const r = await runOne(c);
        results.push(r);
      } catch (err) {
        const r = {
          caseId: c.id, title: c.title, category: c.category, userId: c.userId,
          status: "fail", failReasons: ["exception"],
          durationSec: null, layers: {}, batchId: null, traceId: null,
          subtaskSummary: [], preservedDataDir: null,
          error: err instanceof Error ? err.message : String(err),
        };
        results.push(r);
        await writeCaseReport(RESULTS_ROOT, r);
        console.log(`\n❌ ${c.id} 异常: ${r.error}`);
      }
      // 更新汇总（每跑一个都更新，便于中途查看）
      await writeSummaryIndex(results, RESULTS_ROOT);
    }

    console.log(`\n${"=".repeat(60)}`);
    const pass = results.filter((r) => r.status === "pass").length;
    const fail = results.filter((r) => r.status !== "pass").length;
    console.log(`完成: ✅pass ${pass}  ❌fail/timeout ${fail}  共 ${results.length}`);
    console.log(`汇总报告: ${path.join(RESULTS_ROOT, "INDEX.md")}`);
    return;
  }
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
