#!/usr/bin/env node

/**
 * test-multi-map.mjs — 多知识地图专项验证入口（I01.3 / 04-验证与发布.md）。
 *
 * 用法：
 *   node scripts/test-multi-map.mjs infra
 *   node scripts/test-multi-map.mjs f01 … f08
 *   node scripts/test-multi-map.mjs release
 *   node scripts/test-multi-map.mjs --list
 *
 * 设计约束：
 *   · 用例以**显式清单**登记（GROUPS），不做目录扫描——新增文件必须手动登记，
 *     登记项对应文件缺失时明确报错。
 *   · 每次运行分配独立临时目录（KW_MULTI_MAP_TMPDIR），不碰 packages/backend/data；
 *     失败时把临时目录复制到 data-test/multi-map-artifacts/ 供诊断。
 *   · 单元组直接跑 node --test；需要真后端/端口的组由后续功能把 `server: true`
 *     打开（本脚本负责端口隔离、ready 检查、超时与收尾）。
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BACKEND = path.join(ROOT, "packages", "backend");
const ARTIFACT_ROOT = path.join(BACKEND, "data-test", "multi-map-artifacts");
const TIMEOUT_MS = Number(process.env.KW_MULTI_MAP_TIMEOUT_MS || 15 * 60 * 1000);

/**
 * 组 → 已登记测试文件（相对 packages/backend）。
 * `server: true` 表示该组后续需要独立后端/前端端口（F01+）。
 */
const GROUPS = {
  infra: [
    "src/services/knowledge-maps/paths.test.ts",
    "src/services/knowledge-maps/locks.test.ts",
    "src/services/knowledge-maps/catalog-service.test.ts",
    "src/services/knowledge-maps/publish-service.test.ts",
    "src/services/knowledge-maps/preview-service.test.ts",
    "src/services/knowledge-maps/snapshot-service.test.ts",
    "src/services/knowledge-maps/revert-impact.test.ts",
    "src/services/knowledge-maps/layout-migration.test.ts",
    "src/services/knowledge-maps/request-scope.test.ts",
    "src/services/knowledge-maps/startup-maintenance.test.ts",
    "src/services/map-structure/structure.test.ts",
    "src/services/map-structure/references.test.ts",
    "src/services/knowledge-maps/preview-review-tdd.test.ts",
    "src/services/knowledge-maps/snapshot-review-tdd.test.ts",
    "src/services/git-state-service-review-tdd.test.ts",
    "src/routes/map-management.test.ts",
    "src/routes/operation-routes.test.ts",
    "src/routes/history-revert-impact.test.ts",
    "src/routes/map-scope.test.ts",
    "src/routes/map-scope-chat.test.ts",
    "src/routes/map-scope-families.test.ts",
    "src/test-cases/_fixtures/multi-map/fixtures.test.ts",
  ],
  f01: [
    "src/services/knowledge-maps/startup-maintenance.test.ts",
    "src/services/knowledge-maps/layout-migration.test.ts",
    "src/routes/map-scope.test.ts",
  ],
  f02: [
    "src/routes/map-management.test.ts",
    "src/routes/map-scope.test.ts",
    "src/routes/map-scope-chat.test.ts",
  ],
  f03: [
    "src/routes/map-management.test.ts",
  ],
  f04: [
    "src/routes/map-scope-history.test.ts",
    "src/routes/history-preview-real.test.ts",
  ],
  f05: [
    "src/services/knowledge-maps/legacy-import.test.ts",
    "src/routes/map-management.test.ts",
  ],
  f06: [
    "src/services/share-service-f06.test.ts",
    "src/services/share-service.test.ts",
    "src/services/share-plan-import.test.ts",
    "src/services/share-plan-package.test.ts",
    "src/routes/share-routes-f06.test.ts",
    // F06 独立评审的怀疑点回归（幂等/状态机/绑定完整性）
    "src/routes/share-routes-f06-review.test.ts",
  ],
  f07: [
    "src/services/map-transfer/transfer-service.test.ts",
    "src/services/map-transfer/transfer-review-tdd.test.ts",
    "src/routes/map-transfer-routes.test.ts",
    "src/routes/map-transfer-routes-review.test.ts",
  ],
  f08: [
    "src/services/map-transfer/transfer-service.test.ts",
    "src/services/map-transfer/transfer-review-tdd.test.ts",
    "src/services/map-transfer/transfer-batch-block.test.ts",
    "src/services/map-transfer/undo-content-compare.test.ts",
    "src/routes/map-transfer-routes.test.ts",
    "src/routes/map-transfer-routes-review.test.ts",
  ],
  // 组合验收（04-验证与发布.md §3）：跨图整理全链路 + 两图发布/快照恢复。
  // R02 的确定性故障注入见 transfer-release.test.ts；真机 UI 链路另由
  // packages/frontend/e2e/multi-map-f07-f08-transfer.spec.ts 在 `test.mjs e2e` 覆盖。
  release: [
    "src/services/map-transfer/transfer-service.test.ts",
    "src/services/map-transfer/transfer-review-tdd.test.ts",
    "src/services/map-transfer/transfer-release.test.ts",
    "src/services/map-transfer/transfer-release-process.test.ts",
    "src/services/map-transfer/transfer-batch-block.test.ts",
    "src/services/map-transfer/undo-content-compare.test.ts",
    "src/routes/map-transfer-routes.test.ts",
    "src/routes/map-transfer-routes-review.test.ts",
    "src/services/knowledge-maps/publish-service.test.ts",
    "src/services/knowledge-maps/snapshot-service.test.ts",
  ],
};

function usage() {
  console.log(`用法: node scripts/test-multi-map.mjs <group> [--keep] [--timeout-ms N]

可选组: ${Object.keys(GROUPS).join(", ")}
  --list          列出各组登记的测试文件
  --keep          运行结束后保留临时目录
`);
}

function listGroups() {
  for (const [group, files] of Object.entries(GROUPS)) {
    console.log(`\n${group} (${files.length})`);
    for (const file of files) console.log(`  ${file}`);
  }
}

function fail(message) {
  console.error(`\n[test-multi-map] ${message}\n`);
  process.exit(1);
}

function copyArtifacts(from, group, stamp) {
  try {
    const entries = fs.existsSync(from) ? fs.readdirSync(from) : [];
    if (entries.length === 0) return null;
    const dest = path.join(ARTIFACT_ROOT, `${group}-${stamp}`);
    fs.mkdirSync(dest, { recursive: true });
    fs.cpSync(from, dest, { recursive: true });
    return dest;
  } catch (err) {
    console.error(`[test-multi-map] 诊断副本复制失败: ${err.message}`);
    return null;
  }
}

async function runFiles(group, files, tmpDir) {
  const missing = files.filter((file) => !fs.existsSync(path.join(BACKEND, file)));
  if (missing.length > 0) {
    fail(`组 ${group} 登记的文件不存在：\n  ${missing.join("\n  ")}`);
  }
  if (files.length === 0) {
    fail(`组 ${group} 还没有登记任何测试（功能实现后在此登记）。`);
  }

  const args = ["--import", "tsx", "--test", "--test-reporter=spec", ...files];
  const child = spawn(process.execPath, args, {
    cwd: BACKEND,
    stdio: "inherit",
    env: {
      ...process.env,
      KW_MULTI_MAP_TMPDIR: tmpDir,
      // 防止子测试误用开发数据目录
      DATA_DIR: path.join(tmpDir, "data"),
      NODE_ENV: "test",
    },
  });

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    console.error(`\n[test-multi-map] 组 ${group} 超时（${TIMEOUT_MS}ms），终止进程。`);
    child.kill("SIGTERM");
    setTimeout(() => child.kill("SIGKILL"), 5_000).unref();
  }, TIMEOUT_MS);
  timer.unref();

  const code = await new Promise((resolve) => {
    child.on("error", (err) => {
      console.error(`[test-multi-map] 启动测试失败: ${err.message}`);
      resolve(1);
    });
    child.on("exit", (exitCode, signal) => resolve(exitCode ?? (signal ? 1 : 0)));
  });
  clearTimeout(timer);
  return { code, timedOut };
}

const argv = process.argv.slice(2);
const flags = new Set(argv.filter((a) => a.startsWith("--")));
const positional = argv.filter((a) => !a.startsWith("--"));

if (flags.has("--list")) {
  listGroups();
  process.exit(0);
}
if (flags.has("--help") || positional.length === 0) {
  usage();
  process.exit(positional.length === 0 ? 1 : 0);
}
const timeoutFlagIndex = argv.indexOf("--timeout-ms");
if (timeoutFlagIndex >= 0 && argv[timeoutFlagIndex + 1]) {
  // 允许覆盖：把值传给子进程环境
  process.env.KW_MULTI_MAP_TIMEOUT_MS = argv[timeoutFlagIndex + 1];
}

const group = positional[0];
if (!(group in GROUPS)) {
  fail(`未知组 "${group}"。可选：${Object.keys(GROUPS).join(", ")}`);
}

const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `kw-multi-map-${group}-`));
console.log(`[test-multi-map] group=${group} tmp=${tmpDir}`);

try {
  const { code, timedOut } = await runFiles(group, GROUPS[group], tmpDir);
  const keep = flags.has("--keep");
  if (code !== 0) {
    const artifacts = copyArtifacts(tmpDir, group, stamp);
    if (artifacts) console.error(`[test-multi-map] 诊断副本: ${artifacts}`);
    fail(`组 ${group} 失败（exit=${code}${timedOut ? ", timeout" : ""}）。`);
  }
  console.log(`[test-multi-map] 组 ${group} 通过。`);
  if (!keep) fs.rmSync(tmpDir, { recursive: true, force: true });
  process.exit(0);
} catch (err) {
  const artifacts = copyArtifacts(tmpDir, group, stamp);
  if (artifacts) console.error(`[test-multi-map] 诊断副本: ${artifacts}`);
  fail(err instanceof Error ? err.message : String(err));
}
