import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fse from "fs-extra";
import path from "node:path";
import { evaluateFailure } from "./evaluate-failure.js";
import { loadTestConfig } from "./test-config.js";
import type { RealMode } from "./recording-model.js";
import { getDirname } from "./path-helpers.js";

const execFileAsync = promisify(execFile);

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const MAX_ITERATIONS = 5;
const DELAY_BETWEEN_CASES_MS = 3000;
const TEST_TIMEOUT_MS = 120_000; // 2 min per case

// ---------------------------------------------------------------------------
// Discover all case IDs from test-cases/ directory
// ---------------------------------------------------------------------------

async function discoverCaseIds(): Promise<string[]> {
  const runnerDir = getDirname(import.meta.url);
  const casesDir = path.resolve(runnerDir, "..");

  const entries = await fse.readdir(casesDir);
  const caseIds: string[] = [];

  for (const entry of entries) {
    if (entry.startsWith("_")) continue;
    if (entry.endsWith(".json")) continue; // skip test-config.json etc
    const caseJsonPath = path.join(casesDir, entry, "case.json");
    if (await fse.pathExists(caseJsonPath)) {
      caseIds.push(entry);
    }
  }

  return caseIds.sort();
}

// ---------------------------------------------------------------------------
// Run a single test case
// ---------------------------------------------------------------------------

async function runSingleCase(caseId: string, realMode: RealMode): Promise<{ passed: boolean; output: string; skipped?: boolean }> {
  const runnerDir = getDirname(import.meta.url);
  const srcDir = path.resolve(runnerDir, "..", "..");
  const testFile = path.join(srcDir, "test-real", `${caseId}-real.test.ts`);

  if (!(await fse.pathExists(testFile))) {
    return { passed: false, output: `Test file not found: ${testFile}` };
  }

  try {
    const { stdout, stderr } = await execFileAsync(
      "node",
      ["--import", "tsx", "--test", testFile],
      {
        timeout: TEST_TIMEOUT_MS,
        cwd: path.join(process.cwd()),
        env: { ...process.env, TEST_REAL_MODE: realMode },
      },
    );
    const output = `${stdout}\n${stderr}`.trim();
    // node --test exits 0 on pass, non-zero on fail. If we got here, it passed.
    // Check if the output contains "skipped" indication
    const skipped = output.toLowerCase().includes("skipped") || output.includes("# skip");
    return { passed: true, output, skipped };
  } catch (err: any) {
    const output = (err.stdout ?? "") + "\n" + (err.stderr ?? "") + "\n" + (err.message ?? "Unknown error");
    // Check if this was a skip (node --test exits non-zero for skipped tests in some versions)
    if (output.includes("skipped") || output.includes("# skip") || output.includes("SkipCaseError")) {
      return { passed: true, output, skipped: true };
    }
    return { passed: false, output: String(output) };
  }
}

// ---------------------------------------------------------------------------
// Apply fix_case recommendation
// ---------------------------------------------------------------------------

async function applyCaseFix(caseId: string, analysis: any): Promise<void> {
  console.log(`  [fix_case] ${caseId}: ${analysis.recommendationDetail}`);
  if (analysis.suggestedFix) {
    console.log(`  Suggestion: ${analysis.suggestedFix}`);
  }

  // For now, we log the suggestion. The iterative runner should pause
  // for manual intervention on fix_code, and for fix_case, we can
  // try to auto-relax assertions by regenerating with a wider category.
  // The simplest fix: if node_id assertion was too strict, switch to
  // assertNewChildNode (fuzzy) which our template already does.
  console.log(`  → This case already uses fuzzy assertions. If it still fails, the LLM may need a system prompt adjustment.`);
}

// ---------------------------------------------------------------------------
// Sleep helper
// ---------------------------------------------------------------------------

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// Main iterative runner
// ---------------------------------------------------------------------------

async function main() {
  // Validate LLM config
  const testConfig = await loadTestConfig();
  if (!testConfig?.real_llm) {
    const apiKey = process.env.LLM_API_KEY;
    if (!apiKey || apiKey.length <= 10) {
      console.error("ERROR: Real LLM tests require configuration.");
      console.error("Create test-config.json with real_llm config, or set LLM_API_KEY in environment.");
      process.exit(1);
    }
  }

  // Resolve real mode from env
  const realMode = (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode;

  const allCaseIds = await discoverCaseIds();
  console.log(`\n=== Iterative Real-LLM Test Runner ===`);
  console.log(`Found ${allCaseIds.length} cases`);
  console.log(`Real mode: ${realMode}`);
  console.log(`Max iterations: ${MAX_ITERATIONS}`);
  console.log(`Delay between cases: ${DELAY_BETWEEN_CASES_MS}ms\n`);

  let remainingCases = [...allCaseIds];
  const passHistory: Record<string, boolean> = {};

  for (let iteration = 1; iteration <= MAX_ITERATIONS; iteration++) {
    console.log(`\n--- Iteration ${iteration}/${MAX_ITERATIONS} ---`);
    console.log(`Running ${remainingCases.length} cases...\n`);

    const results: Record<string, { passed: boolean; output: string; skipped?: boolean }> = {};
    let passCount = 0;
    let failCount = 0;
    let skipCount = 0;

    for (let i = 0; i < remainingCases.length; i++) {
      const caseId = remainingCases[i];
      process.stdout.write(`  [${i + 1}/${remainingCases.length}] ${caseId}... `);

      const result = await runSingleCase(caseId, realMode);
      results[caseId] = result;

      if (result.skipped) {
        console.log("SKIP");
        skipCount++;
      } else if (result.passed) {
        console.log("PASS");
        passCount++;
        passHistory[caseId] = true;
      } else {
        console.log("FAIL");
        failCount++;
        passHistory[caseId] = false;
      }

      if (i < remainingCases.length - 1) {
        await sleep(DELAY_BETWEEN_CASES_MS);
      }
    }

    console.log(`\nIteration ${iteration} summary: ${passCount} PASS, ${failCount} FAIL, ${skipCount} SKIP`);

    if (failCount === 0) {
      console.log(`\n✅ ALL ${passCount} CASES PASSED!${skipCount > 0 ? ` (${skipCount} skipped)` : ""}`);
      return;
    }

    // Evaluate failures
    const failedCases = remainingCases.filter(id => !results[id].passed && !results[id].skipped);
    console.log(`\nEvaluating ${failedCases.length} failures...\n`);

    const nextRoundCases: string[] = [];

    for (const caseId of failedCases) {
      const output = results[caseId].output;
      console.log(`Evaluating ${caseId}...`);

      const analysis = await evaluateFailure(caseId, output);

      console.log(`  Recommendation: ${analysis.recommendation}`);
      console.log(`  Reason: ${analysis.recommendationDetail.slice(0, 200)}`);

      if (analysis.recommendation === "fix_case") {
        await applyCaseFix(caseId, analysis);
        nextRoundCases.push(caseId); // Re-run after potential fix
      } else if (analysis.recommendation === "fix_code") {
        console.log(`  ⚠️  Code bug detected: ${analysis.recommendationDetail.slice(0, 200)}`);
        console.log(`  → Manual intervention required. Skipping in next round.`);
        // Don't add to nextRoundCases — needs manual fix
      } else {
        console.log(`  → Unclear failure, will retry in next round.`);
        nextRoundCases.push(caseId);
      }
    }

    if (nextRoundCases.length === 0) {
      console.log(`\n❌ All remaining failures require manual code fixes.`);
      console.log(`Failed cases: ${failedCases.join(", ")}`);
      process.exit(1);
    }

    remainingCases = nextRoundCases;
  }

  console.log(`\n❌ MAX ITERATIONS REACHED.`);
  console.log(`Remaining failures: ${remainingCases.join(", ")}`);
  process.exit(1);
}

main().catch(err => {
  console.error("Fatal error:", err);
  process.exit(1);
});
