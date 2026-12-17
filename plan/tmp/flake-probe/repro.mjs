/**
 * repro.mjs — 高负载复现 task-batch-concurrency flake（临时诊断脚本，不入库）。
 *
 * 用法：
 *   node plan/tmp/flake-probe/repro.mjs [--copies 10] [--rounds 3] [--file <testFile>]
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const argv = process.argv.slice(2);
function arg(name, dflt) {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : dflt;
}
const COPIES = Number(arg("copies", "10"));
const ROUNDS = Number(arg("rounds", "3"));
const FILE = arg("file", "src/services/task-batch-concurrency.test.ts");
const TAG = path.basename(FILE).replace(/[^\w.-]/g, "_");
const NODE = process.env.NODE20 ?? "C:\\Users\\HONOR\\AppData\\Local\\nvm\\v20.19.1\\node.exe";
const BACKEND = path.resolve("packages/backend");
const OUT_DIR = path.resolve("plan/tmp/flake-probe/out");
fs.mkdirSync(OUT_DIR, { recursive: true });

function runOne(round, idx) {
  return new Promise((resolve) => {
    const child = spawn(NODE, ["--import", "tsx", "--test", FILE], {
      cwd: BACKEND,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, FORCE_COLOR: "0" },
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d.toString()));
    child.stderr.on("data", (d) => (err += d.toString()));
    const started = Date.now();
    child.on("close", (code) => {
      const log = `${out}\n--- STDERR ---\n${err}`;
      fs.writeFileSync(path.join(OUT_DIR, `${TAG}.r${round}-c${idx}.log`), log, "utf-8");
      resolve({ round, idx, code, ms: Date.now() - started, log });
    });
  });
}

function extractFailure(log) {
  const lines = [];
  for (const line of log.split(/\r?\n/)) {
    if (/TORN SAMPLE/.test(line)) lines.push(line.trim());
    if (/not ok \d+ - /.test(line) && lines.length < 12) lines.push(line.trim().slice(0, 200));
    if (/^\s*error:/.test(line)) lines.push(line.trim().slice(0, 300));
  }
  return lines.slice(0, 14);
}

let totalFail = 0;
for (let r = 1; r <= ROUNDS; r++) {
  const started = Date.now();
  const results = await Promise.all(Array.from({ length: COPIES }, (_, i) => runOne(r, i)));
  const failed = results.filter((x) => x.code !== 0);
  totalFail += failed.length;
  console.log(
    `[round ${r}] copies=${COPIES} pass=${results.length - failed.length} fail=${failed.length} ` +
      `wall=${Date.now() - started}ms maxChild=${Math.max(...results.map((x) => x.ms))}ms`,
  );
  for (const f of failed) {
    console.log(`  FAIL r${f.round}c${f.idx} exit=${f.code} ${f.ms}ms`);
    for (const l of extractFailure(f.log)) console.log(`    | ${l}`);
  }
}
console.log(`TOTAL FAIL=${totalFail}`);
process.exit(totalFail > 0 ? 0 : 0);
