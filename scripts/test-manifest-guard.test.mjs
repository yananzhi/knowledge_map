/**
 * test-manifest-guard.test.mjs — Smoke / Pre-Commit / Full Test 分组清单守卫。
 *
 * 分层（2026-12-23）：
 *   Smoke        = smoke.manifest.json（<60s）
 *   Pre-Commit   = 全部 mock 用例 − full.manifest.json（<5min）
 *   Full Test    = Pre-Commit ∪ full.manifest.json（+ 真 Chromium / E2E / real）
 *
 * 规则：
 *  1. 两份清单的每一项都必须是真实存在的测试文件（改名/删除后忘同步即红）。
 *  2. smoke 与 full 互斥（同一个文件不能既在快速冒烟又在 Full-only）。
 *  3. 真 Chromium 文件（run-tests.ts 的 BROWSER_TEST_FILES 清单）不得留在 smoke，
 *     且必须全部落进 full.manifest.json（Full Test 才跑真浏览器）。
 *  4. 清单不得退化为空（防误写空数组让 pre-commit 静默跑零用例）。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

function readJson(rel) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, rel), "utf8"));
}

function walk(dir, out, re, skipSubstr = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const rel = path.relative(ROOT, full).split(path.sep).join("/");
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || skipSubstr.some((s) => rel.includes(s))) continue;
      walk(full, out, re, skipSubstr);
    } else if (re.test(entry.name)) {
      out.push(rel);
    }
  }
  return out;
}

const backendMock = walk(
  path.join(ROOT, "packages/backend/src"),
  [],
  /\.test\.ts$/,
  ["/test-real"],
).map((f) => f.replace(/^packages\/backend\//, ""));
const frontendAll = walk(
  path.join(ROOT, "packages/frontend/src"),
  [],
  /\.test\.(ts|tsx)$/,
).map((f) => f.replace(/^packages\/frontend\//, ""));

const smoke = readJson("scripts/smoke.manifest.json");
const full = readJson("scripts/full.manifest.json");

const runnerSource = fs.readFileSync(
  path.join(ROOT, "packages/backend/scripts/run-tests.ts"),
  "utf8",
);
// 复用既有守卫的提取口径：BROWSER_TEST_FILES 数组里的全部条目。
const browserStart = runnerSource.indexOf("export const BROWSER_TEST_FILES");
assert.ok(browserStart !== -1, "run-tests.ts 缺少 BROWSER_TEST_FILES");
const browserBlock = runnerSource.slice(browserStart, runnerSource.indexOf("];", browserStart));
const browserFiles = [...browserBlock.matchAll(/"(src\/[^"]+\.test\.ts)"/g)].map((m) => m[1]);

describe("smoke / full manifest guard", () => {
  it("smoke backend/frontend 条目全部存在", () => {
    const b = new Set(backendMock);
    const fe = new Set(frontendAll);
    const missingB = smoke.backend.filter((f) => !b.has(f));
    const missingF = smoke.frontend.filter((f) => !fe.has(f));
    assert.deepEqual(missingB, [], `smoke backend 引用了不存在的文件: ${missingB.join(", ")}`);
    assert.deepEqual(missingF, [], `smoke frontend 引用了不存在的文件: ${missingF.join(", ")}`);
  });

  it("full-only backend/frontend 条目全部存在且非空", () => {
    const b = new Set(backendMock);
    const fe = new Set(frontendAll);
    const missingB = (full.backend ?? []).filter((f) => !b.has(f));
    const missingF = (full.frontend ?? []).filter((f) => !fe.has(f));
    assert.deepEqual(missingB, [], `full backend 引用了不存在的文件: ${missingB.join(", ")}`);
    assert.deepEqual(missingF, [], `full frontend 引用了不存在的文件: ${missingF.join(", ")}`);
    assert.ok((full.backend ?? []).length > 0, "full backend 不能为空");
    assert.ok((full.frontend ?? []).length > 0, "full frontend 不能为空");
  });

  it("smoke 与 full 互斥（backend 与 frontend）", () => {
    const smokeB = new Set(smoke.backend);
    const smokeF = new Set(smoke.frontend);
    const overlapB = (full.backend ?? []).filter((f) => smokeB.has(f));
    const overlapF = (full.frontend ?? []).filter((f) => smokeF.has(f));
    assert.deepEqual(overlapB, [], `backend 同时在 smoke 与 full: ${overlapB.join(", ")}`);
    assert.deepEqual(overlapF, [], `frontend 同时在 smoke 与 full: ${overlapF.join(", ")}`);
  });

  it("真 Chromium 文件全部归 Full-only，不得留在 smoke", () => {
    assert.ok(browserFiles.length >= 12, `BROWSER_TEST_FILES 解析异常（${browserFiles.length} 个）`);
    const fullSet = new Set(full.backend ?? []);
    const smokeSet = new Set(smoke.backend);
    const notInFull = browserFiles.filter((f) => !fullSet.has(f) && !smokeSet.has(f));
    // smoke 里也不允许有真浏览器文件（Full-only 才能跑真 Chromium）。
    const inSmoke = browserFiles.filter((f) => smokeSet.has(f));
    assert.deepEqual(inSmoke, [], `真 Chromium 文件不应在 smoke: ${inSmoke.join(", ")}`);
    assert.deepEqual(
      notInFull,
      [],
      `真 Chromium 文件既不在 smoke 也不在 full（必漏跑）: ${notInFull.join(", ")}`,
    );
  });
});
