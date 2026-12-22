#!/usr/bin/env node
/**
 * Runs the backend concurrency benchmark once in compat mode and once in
 * domain mode (same machine, same graph size, sequential processes) and writes
 * a combined comparison JSON + full per-mode logs under data/logs.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const backendDir = path.join(root, "packages", "backend");
const logsDir = path.join(root, "data", "logs");
fs.mkdirSync(logsDir, { recursive: true });
const tag = process.argv[2] ?? new Date().toISOString().slice(0, 10).replaceAll("-", "");
const benchScript = path.join(backendDir, "scripts", "concurrency-perf-bench.ts");

const results = {};
for (const mode of ["compat", "domain"]) {
  const out = path.join(logsDir, `perf-${mode}-${tag}.json`);
  const log = path.join(logsDir, `perf-${mode}-${tag}.log`);
  const run = spawnSync(
    process.execPath,
    ["--import", "tsx", benchScript, out],
    {
      cwd: backendDir,
      env: {
        ...process.env,
        KW_CONCURRENCY_MODE: mode,
        CODEBUDDY_SAFE_DELETE_ENABLED: "0",
      },
      encoding: "utf-8",
    },
  );
  fs.writeFileSync(log, `${run.stdout ?? ""}${run.stderr ?? ""}`, "utf-8");
  if (run.status !== 0) {
    console.error(`[perf] ${mode} failed exit=${run.status} log=${log}`);
    process.exit(run.status ?? 1);
  }
  results[mode] = JSON.parse(fs.readFileSync(out, "utf-8"));
  console.log(`[perf] ${mode}: ${JSON.stringify(results[mode])}`);
}

const report = {
  tag,
  backendNode: process.version,
  results,
  ordinaryP50RatioDomainOverCompat:
    Number((results.domain.ordinaryCommit.p50 / results.compat.ordinaryCommit.p50).toFixed(2)),
  ordinaryP95RatioDomainOverCompat:
    Number((results.domain.ordinaryCommit.p95 / results.compat.ordinaryCommit.p95).toFixed(2)),
  maintenanceP50RatioDomainOverCompat:
    Number((results.domain.exclusiveMaintenance.p50 / results.compat.exclusiveMaintenance.p50).toFixed(2)),
  lockWaitP50RatioDomainOverCompat:
    Number((results.domain.lockWait.p50 / results.compat.lockWait.p50).toFixed(2)),
};
const reportPath = path.join(logsDir, `perf-compare-${tag}.json`);
fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf-8");
console.log(`[perf] report=${reportPath}`);
