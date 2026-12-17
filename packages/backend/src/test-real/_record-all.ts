/**
 * Real-LLM 录制驱动器（force-real-and-record）
 *
 * 目的：把所有 real LLM 用例用真实 LLM 跑一遍并录制 recorded-responses.json。
 *
 * 设计：
 * - 逐个用 `node --test` 跑 `{caseId}-real.test.ts`，设 TEST_REAL_MODE=force-real-and-record
 * - 单用例失败（含 503、断言失败、超时）不中断整体，记录到失败队列
 * - 每轮结束后对失败用例循环重试，直到全部成功或达到 MAX_ROUNDS
 * - 503 在单次请求级别已由 llm-retry.ts 透明重试 5 次；脚本层做用例级重试兜底
 *
 * Run: cd packages/backend && npx tsx src/test-real/_record-all.ts [--filter <substr>] [--rounds <n>] [--timeout <ms>]
 *
 * 可选参数：
 *   --filter <substr>   只跑 caseId 含该子串的用例（用于补录单个用例）
 *   --rounds <n>        最大重试轮数（默认 8）
 *   --timeout <ms>      单用例超时毫秒（默认 600000 = 10min）
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fse from "fs-extra";
import path from "node:path";
import { getDirname } from "../test-cases/_runner/path-helpers.js";

const execFileAsync = promisify(execFile);
const __dirname = getDirname(import.meta.url);

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------
const DEFAULT_MAX_ROUNDS = 8;
const DEFAULT_TIMEOUT_MS = 600_000; // 10 min per case
const DELAY_BETWEEN_CASES_MS = 2000;

// 这些 test 文件不走 runRealCase + 录制机制（独立实验脚本），跳过
const SKIP_FILES = new Set([
  "50-intro-html-experiment",
  "e2e-create-fraction",
]);

interface Args {
  filter?: string;
  maxRounds: number;
  timeoutMs: number;
}

function parseArgs(): Args {
  const args: Args = { maxRounds: DEFAULT_MAX_ROUNDS, timeoutMs: DEFAULT_TIMEOUT_MS };
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--filter" && argv[i + 1]) {
      args.filter = argv[++i];
    } else if (argv[i] === "--rounds" && argv[i + 1]) {
      args.maxRounds = Math.max(1, parseInt(argv[++i], 10));
    } else if (argv[i] === "--timeout" && argv[i + 1]) {
      args.timeoutMs = Math.max(60_000, parseInt(argv[++i], 10));
    }
  }
  return args;
}

// ---------------------------------------------------------------------------
// Discover all real test case IDs
// ---------------------------------------------------------------------------
async function discoverCaseIds(filter?: string): Promise<string[]> {
  const testRealDir = __dirname;
  const entries = await fse.readdir(testRealDir);
  const caseIds: string[] = [];

  for (const entry of entries) {
    if (!entry.endsWith("-real.test.ts")) continue;
    const caseId = entry.slice(0, -"-real.test.ts".length);
    if (SKIP_FILES.has(caseId)) continue;
    // 确认有 case.json
    const caseJson = path.join(testRealDir, "..", "test-cases", caseId, "case.json");
    if (!(await fse.pathExists(caseJson))) continue;
    if (filter && !caseId.includes(filter)) continue;
    caseIds.push(caseId);
  }

  return caseIds.sort();
}

// ---------------------------------------------------------------------------
// Run a single test case
// ---------------------------------------------------------------------------
interface SingleResult {
  passed: boolean;
  output: string;
  durationMs: number;
  timedOut: boolean;
}

async function runSingleCase(caseId: string, timeoutMs: number): Promise<SingleResult> {
  const testFile = path.join(__dirname, `${caseId}-real.test.ts`);
  const start = Date.now();
  try {
    const { stdout, stderr } = await execFileAsync(
      "node",
      ["--import", "tsx", "--test", testFile],
      {
        timeout: timeoutMs,
        cwd: process.cwd(),
        env: { ...process.env, TEST_REAL_MODE: "force-real-and-record" },
        maxBuffer: 20 * 1024 * 1024,
      },
    );
    const output = `${stdout}\n${stderr}`.trim();
    return { passed: true, output, durationMs: Date.now() - start, timedOut: false };
  } catch (err: any) {
    const output = (err.stdout ?? "") + "\n" + (err.stderr ?? "") + "\n" + (err.message ?? "");
    const timedOut = err.signal === "SIGTERM" || /ETIMEDOUT|timed out/i.test(err.message ?? "");
    return { passed: false, output: String(output), durationMs: Date.now() - start, timedOut };
  }
}

// ---------------------------------------------------------------------------
// 录制文件大小（确认录制是否真的写了）
// ---------------------------------------------------------------------------
async function recordingSize(caseId: string): Promise<number> {
  const recPath = path.join(__dirname, "..", "test-cases", caseId, "recorded-responses.json");
  try {
    const stat = await fse.stat(recPath);
    return stat.size;
  } catch {
    return 0;
  }
}

// 提取失败输出末尾的关键错误行，便于汇总
function extractErrorSummary(output: string): string {
  const lines = output.split("\n").map(l => l.trim()).filter(Boolean);
  // 找包含 error/Error/✖/not ok/AI_RetryError/503/10310 的行
  const keyLines = lines.filter(l =>
    /✖|not ok|Error|error|503|10310|AI_RetryError|AssertionError|Throwed|failed/i.test(l)
  );
  // 取最后 3 条关键行
  const tail = keyLines.slice(-3);
  if (tail.length === 0) {
    // 退化：取最后 2 行非空
    return lines.slice(-2).join(" | ").slice(0, 200);
  }
  return tail.join(" | ").slice(0, 300);
}

function sleep(ms: number): Promise<void> {
  return new Promise(r => setTimeout(r, ms));
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function main() {
  const args = parseArgs();
  const allCaseIds = await discoverCaseIds(args.filter);

  console.log("=== Real-LLM 录制驱动器 (force-real-and-record) ===");
  console.log(`LLM: ${process.env.LLM_MODEL ?? "test-config.json real_llm"}`);
  console.log(`用例数: ${allCaseIds.length}`);
  console.log(`最大轮数: ${args.maxRounds}`);
  console.log(`单用例超时: ${args.timeoutMs}ms\n`);

  let remaining = [...allCaseIds];
  const succeeded = new Set<string>();
  const failReasons = new Map<string, string>();

  for (let round = 1; round <= args.maxRounds && remaining.length > 0; round++) {
    console.log(`\n--- 第 ${round} 轮 / 剩余 ${remaining.length} 个用例 ---`);
    const stillFailing: string[] = [];

    for (let i = 0; i < remaining.length; i++) {
      const caseId = remaining[i];
      const beforeSize = await recordingSize(caseId);
      process.stdout.write(`  [${i + 1}/${remaining.length}] ${caseId}... `);

      const result = await runSingleCase(caseId, args.timeoutMs);
      const afterSize = await recordingSize(caseId);
      const recorded = afterSize > 0 && afterSize >= beforeSize;

      if (result.passed) {
        console.log(`PASS (${result.durationMs}ms, rec=${afterSize}B)`);
        succeeded.add(caseId);
        failReasons.delete(caseId);
      } else {
        const summary = extractErrorSummary(result.output);
        const tag = result.timedOut ? "TIMEOUT" : "FAIL";
        console.log(`${tag} (${result.durationMs}ms, rec=${afterSize}B) ${summary}`);
        failReasons.set(caseId, `${tag}: ${summary}`);
        // 录制文件已存在且本次没变小 → 保留，但用例断言失败仍需重试
        stillFailing.push(caseId);
      }

      if (i < remaining.length - 1) {
        await sleep(DELAY_BETWEEN_CASES_MS);
      }
    }

    remaining = stillFailing;
    console.log(`\n第 ${round} 轮结束: 累计成功 ${succeeded.size}/${allCaseIds.length}, 仍失败 ${remaining.length}`);

    if (remaining.length > 0 && round < args.maxRounds) {
      console.log(`失败用例将在下一轮重试: ${remaining.join(", ")}`);
      // 轮间稍长休眠，给讯飞服务端喘息（503 繁忙时尤其有用）
      const pauseMs = 5000;
      console.log(`等待 ${pauseMs}ms 后开始下一轮...`);
      await sleep(pauseMs);
    }
  }

  // 汇总
  console.log("\n=== 录制汇总 ===");
  console.log(`总计: ${allCaseIds.length}`);
  console.log(`成功: ${succeeded.size}`);
  console.log(`失败: ${remaining.length}`);
  if (remaining.length > 0) {
    console.log("\n未录制成功的用例:");
    for (const caseId of remaining) {
      console.log(`  - ${caseId}: ${failReasons.get(caseId) ?? "unknown"}`);
    }
    process.exit(1);
  } else {
    console.log("\n✅ 全部用例录制成功！");
    process.exit(0);
  }
}

main().catch(err => {
  console.error("Fatal:", err);
  process.exit(1);
});
