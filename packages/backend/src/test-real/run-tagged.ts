/**
 * Run E2E tests filtered by tag (smoke / slow / all).
 *
 * Usage:
 *   node --import tsx src/test-real/run-tagged.ts smoke
 *   node --import tsx src/test-real/run-tagged.ts slow
 *   node --import tsx src/test-real/run-tagged.ts all
 */
import fse from "fs-extra";
import path from "node:path";
import { execSync } from "node:child_process";
import { getDirname } from "../test-cases/_runner/path-helpers.js";

const __dirname = getDirname(import.meta.url);
const tagFile = path.join(__dirname, "test-tags.json");
const testRealDir = __dirname;

type Tag = "smoke" | "slow" | "all";

const tag = (process.argv[2] ?? "all") as Tag;
if (!["smoke", "slow", "all"].includes(tag)) {
  console.error(`Usage: node run-tagged.ts [smoke|slow|all]`);
  console.error(`  smoke — fast tests (node creation, structural ops, no HTML gen)`);
  console.error(`  slow  — slow tests (HTML generation, error recovery)`);
  console.error(`  all   — run everything`);
  process.exit(1);
}

const realMode = process.env.TEST_REAL_MODE ?? "mixed-cache-test";

interface TestTags {
  e2e_slow: string[];
}

const tags: TestTags = await fse.readJson(tagFile);
const slowSet = new Set(tags.e2e_slow);

// Discover all real test files
const allFiles = (await fse.readdir(testRealDir)).filter(f => f.endsWith("-real.test.ts"));
const allCaseIds = allFiles.map(f => f.replace(/-real\.test\.ts$/, "")).sort();

let caseIds: string[];
if (tag === "slow") {
  caseIds = allCaseIds.filter(id => slowSet.has(id));
} else if (tag === "smoke") {
  caseIds = allCaseIds.filter(id => !slowSet.has(id));
} else {
  caseIds = allCaseIds;
}

// Map case IDs to test file names
const testFiles: string[] = [];
for (const caseId of caseIds) {
  // Standard naming: {caseId}-real.test.ts
  const standardFile = path.join(testRealDir, `${caseId}-real.test.ts`);
  if (await fse.pathExists(standardFile)) {
    testFiles.push(standardFile);
    continue;
  }
  // Also check for e2e-{caseId}.test.ts pattern
  const e2eFile = path.join(testRealDir, `e2e-${caseId}.test.ts`);
  if (await fse.pathExists(e2eFile)) {
    testFiles.push(e2eFile);
    continue;
  }
  console.warn(`[warn] No test file found for case ${caseId}`);
}

if (testFiles.length === 0) {
  console.error("No test files matched. Check test-tags.json and test file naming.");
  process.exit(1);
}

console.log(`\n[run-tagged] tag=${tag} mode=${realMode} tests=${testFiles.length}`);
console.log(`  Cases: ${caseIds.join(", ")}\n`);

// Run with node test runner
const cmd = `TEST_REAL_MODE=${realMode} node --import tsx --test --test-concurrency=1 ${testFiles.map(f => `"${f}"`).join(" ")}`;
try {
  execSync(cmd, { stdio: "inherit", cwd: path.resolve(__dirname, "../..") });
} catch (err: any) {
  // node test runner exits non-zero on test failure — let it propagate
  process.exit(err.status ?? 1);
}
