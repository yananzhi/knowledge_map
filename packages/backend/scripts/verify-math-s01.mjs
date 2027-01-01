// Node 20.19.1: set TEST_REAL_CONFIG_PATH, then run from the backend package.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const backend = fileURLToPath(new URL("../", import.meta.url));
const root = path.resolve(backend, "../..");
const stages = { before: "f9a52bc4", after: "0ffeb92d", rollback: "f9a52bc4" };
const testFile = path.join(backend, "src/test-real/math-s01-real.test.ts");
const configPath = process.env.TEST_REAL_CONFIG_PATH;
const dir = mkdtempSync(path.join(tmpdir(), "kw-math-s01-"));
function git(...args) {
  return execFileSync("git", args, { cwd: root });
}

try {
  for (const [stage, rev] of Object.entries(stages)) {
    // runCase writes per-session settings under cwd/data-test, including the model credential.
    const workDir = path.join(dir, stage);
    const files = git("ls-tree", "-r", "--name-only", rev, "knowledge").toString().trim().split(/\r?\n/);
    for (const file of files.filter(name => name.endsWith(".yaml"))) {
      const dest = path.join(workDir, file);
      mkdirSync(path.dirname(dest), { recursive: true });
      writeFileSync(dest, git("show", rev + ":" + file));
    }
    const knowledge = path.join(workDir, "knowledge");
    console.log("[S01-stage]", stage, git("rev-parse", rev + ":knowledge").toString().trim());
    const result = spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), "--test", testFile], {
      cwd: workDir,
      stdio: "inherit",
      env: {
        ...process.env,
        TEST_REAL_CONFIG_PATH: configPath ? path.resolve(configPath) : undefined,
        DATA_DIR: path.join(workDir, "data"),
        BUILTIN_KNOWLEDGE_DIR: knowledge,
        BUILTIN_KNOWLEDGE_USER_DIR: knowledge,
        MATH_S01_STAGE: stage,
        TEST_REAL_MODE: stage === "after" ? "force-real-and-record" : "force-real",
      },
    });
    if (result.error) throw result.error;
    if (result.status !== 0) process.exitCode = 1;
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
