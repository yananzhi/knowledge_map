#!/usr/bin/env node
/**
 * cache-hit-report.mjs — M1 测量 plumbing：读 trace 目录，输出缓存命中报表。
 *
 * 用法：node scripts/cache-hit-report.mjs [--dir <trace根>] [--format table|json] [--out <path>]
 *   [--group-by trace|agent|session]（缺省 trace；trace=按文件，即 M1 原行为）
 * 缺省扫描 packages/backend/data/ 下各用户 traces/ + packages/backend/data-test/（递归）。
 * 纯 Node ESM，仅 node:fs/node:path/os，零第三方依赖。
 * denominator 注记：as-reported input total（M7 T5 已确认含 cacheRead，见 M7 设计 §10-1；
 * 下方打印的 "(disjointness unconfirmed)" 字样为 T10 冻结文案——默认输出必须与改动前逐字节一致，
 * 故保留原文；最新口径文案以设计文档 §2.4 为准）。
 * hitRate 无有效行时为 null（显示 n/a），禁止输出 0 冒充"测得零命中"。
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_DIRS = [
  ...globDirs(path.join(REPO_ROOT, "packages", "backend", "data")),
  path.join(REPO_ROOT, "packages", "backend", "data-test"),
];

function globDirs(dataDir) {
  try {
    return fs.readdirSync(dataDir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => path.join(dataDir, e.name, "traces"))
      .filter((p) => fs.existsSync(p));
  } catch {
    return [];
  }
}

function walkJsonl(dir, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    process.stderr.write(`warn: unreadable dir ${dir}: ${e.message}\n`);
    return;
  }
  const names = entries.map((e) => e.name).sort();
  for (const name of names) {
    const p = path.join(dir, name);
    if (entries.find((e) => e.name === name).isDirectory()) {
      walkJsonl(p, out);
    } else if (name.endsWith(".jsonl")) {
      out.push(p);
    }
  }
}

function finiteNum(v) {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
}

/** T10：从文件首个 trace_header 行取分组名（读不到 fail-open 回落）。 */
function groupNameFor(filePath, groupBy) {
  try {
    const content = fs.readFileSync(filePath, "utf8");
    for (const line of content.split("\n")) {
      if (line.length === 0) continue;
      let row;
      try {
        row = JSON.parse(line);
      } catch {
        return groupBy === "session" ? "unattributed" : path.basename(filePath, ".jsonl");
      }
      if (row && row.type === "trace_header") {
        if (groupBy === "agent") {
          return typeof row.agent_id === "string" ? row.agent_id : path.basename(filePath, ".jsonl");
        }
        return typeof row.session_id === "string" ? row.session_id : "unattributed";
      }
      return groupBy === "session" ? "unattributed" : path.basename(filePath, ".jsonl");
    }
  } catch {
    // 读不到按回落处理
  }
  return groupBy === "session" ? "unattributed" : path.basename(filePath, ".jsonl");
}

/** 聚合一批 step_finish 行。返回 session 行对象。 */
function summarizeRows(name, rows) {
  let requests = 0;
  let cacheRead = 0;
  let input = 0;
  let cacheRows = 0;
  let parseErrors = 0;
  const prefixHashes = [];
  for (const line of rows) {
    let d;
    try {
      d = JSON.parse(line);
    } catch {
      parseErrors++;
      continue;
    }
    if (d?.event !== "step_finish") continue;
    requests++;
    const cr = finiteNum(d.usage_cache_read);
    const it = finiteNum(d.usage_input_total);
    if (cr !== null) {
      cacheRows++;
      cacheRead += cr;
    }
    if (it !== null) input += it;
    if (typeof d.assembly_prefix_hash === "string") prefixHashes.push(d.assembly_prefix_hash);
  }
  // prefixStable：同文件内退化口径——全等为 1，有分歧为相邻相等占比，单行 n/a。
  let prefixStable = null;
  if (prefixHashes.length > 1) {
    let same = 0;
    for (let i = 1; i < prefixHashes.length; i++) {
      if (prefixHashes[i] === prefixHashes[i - 1]) same++;
    }
    prefixStable = same / (prefixHashes.length - 1);
  }
  return {
    session: name,
    requests,
    cacheRead,
    input,
    hitRate: cacheRows > 0 && input > 0 ? cacheRead / input : null,
    prefixStable,
    cache_rows: cacheRows,
    parse_errors: parseErrors,
  };
}

export function summarizeTraceDir(dir, groupBy = "trace") {
  const files = [];
  walkJsonl(dir, files);
  const sessions = [];
  let parseErrors = 0;
  if (groupBy === "trace") {
    // 原循环逐字保留（T10 字节一致性：同名文件也不合并，各占一行）。
    for (const f of files) {
      const content = fs.readFileSync(f, "utf8").split("\n").filter((l) => l.length > 0);
      const row = summarizeRows(path.basename(f, ".jsonl"), content);
      parseErrors += row.parse_errors;
      delete row.parse_errors;
      sessions.push(row);
    }
  } else {
    // T10：group-by 把多文件的行并到同一组（agent/session 读首个
    // trace_header 行归属，读不到时 agent 回落 basename、session 回落 "unattributed"）。
    const groups = new Map(); // name → string[]
    const order = [];
    for (const f of files) {
      const content = fs.readFileSync(f, "utf8").split("\n").filter((l) => l.length > 0);
      const name = groupNameFor(f, groupBy);
      if (!groups.has(name)) {
        groups.set(name, []);
        order.push(name);
      }
      groups.get(name).push(...content);
    }
    for (const name of order) {
      const row = summarizeRows(name, groups.get(name));
      parseErrors += row.parse_errors;
      delete row.parse_errors;
      sessions.push(row);
    }
  }
  const total = (rows, k) => rows.reduce((s, r) => s + r[k], 0);
  const requests = total(sessions, "requests");
  const cacheRead = total(sessions, "cacheRead");
  const input = total(sessions, "input");
  const cacheRows = total(sessions, "cache_rows");
  const stables = sessions.map((s) => s.prefixStable).filter((v) => v !== null);
  return {
    sessions,
    summary: {
      requests,
      cacheRead,
      input,
      hitRate: cacheRows > 0 && input > 0 ? cacheRead / input : null,
      prefixStableRate: stables.length > 0 ? stables.reduce((a, b) => a + b, 0) / stables.length : null,
      cache_rows: cacheRows,
      parse_errors: parseErrors,
      m0_entry: cacheRows > 0 ? "A" : "B",
    },
  };
}

function toTable(report) {
  const lines = [];
  lines.push("| session | requests | cacheRead | input | hitRate | prefixStable | cache_rows |");
  lines.push("|---|---|---|---|---|---|---|");
  for (const s of report.sessions) {
    lines.push(`| ${s.session} | ${s.requests} | ${s.cacheRead} | ${s.input} | ${s.hitRate === null ? "n/a" : s.hitRate.toFixed(4)} | ${s.prefixStable === null ? "n/a" : s.prefixStable.toFixed(4)} | ${s.cache_rows} |`);
  }
  const m = report.summary;
  lines.push("");
  lines.push(`summary: requests=${m.requests} cacheRead=${m.cacheRead} input=${m.input} hitRate=${m.hitRate === null ? "n/a (M0=B: no-cache-field)" : m.hitRate.toFixed(4)} prefixStableRate=${m.prefixStableRate === null ? "n/a" : m.prefixStableRate.toFixed(4)} m0_entry=${m.m0_entry} parse_errors=${m.parse_errors}`);
  lines.push("denominator: as-reported input total (disjointness unconfirmed)");
  return lines.join("\n");
}

function main() {
  const args = process.argv.slice(2);
  const get = (flag) => {
    const i = args.indexOf(flag);
    return i >= 0 && i + 1 < args.length ? args[i + 1] : null;
  };
  const dirArg = get("--dir");
  const format = get("--format") ?? "table";
  const groupBy = get("--group-by") ?? "trace";
  const out = get("--out");
  const dirs = dirArg ? [path.resolve(dirArg)] : DEFAULT_DIRS.filter((d) => fs.existsSync(d));
  if (dirs.length === 0) {
    process.stderr.write("error: no trace dirs found\n");
    process.exit(2);
  }
  const merged = { sessions: [], summary: null };
  const agg = { requests: 0, cacheRead: 0, input: 0, cacheRows: 0, parseErrors: 0, stables: [] };
  for (const d of dirs) {
    const r = summarizeTraceDir(d, groupBy);
    for (const s of r.sessions) {
      merged.sessions.push(s);
      agg.requests += s.requests;
      agg.cacheRead += s.cacheRead;
      agg.input += s.input;
      agg.cacheRows += s.cache_rows;
      if (s.prefixStable !== null) agg.stables.push(s.prefixStable);
    }
    agg.parseErrors += r.summary.parse_errors;
  }
  merged.summary = {
    requests: agg.requests,
    cacheRead: agg.cacheRead,
    input: agg.input,
    hitRate: agg.cacheRows > 0 && agg.input > 0 ? agg.cacheRead / agg.input : null,
    prefixStableRate: agg.stables.length > 0 ? agg.stables.reduce((a, b) => a + b, 0) / agg.stables.length : null,
    cache_rows: agg.cacheRows,
    parse_errors: agg.parseErrors,
    m0_entry: agg.cacheRows > 0 ? "A" : "B",
  };
  const text = format === "json" ? JSON.stringify(merged, null, 1) : toTable(merged);
  if (out) {
    fs.writeFileSync(path.resolve(out), text, "utf8");
  } else {
    process.stdout.write(text + "\n");
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === new URL(import.meta.url).pathname;
if (isMain || process.argv[1]?.endsWith("cache-hit-report.mjs")) {
  main();
}
