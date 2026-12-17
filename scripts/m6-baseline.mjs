#!/usr/bin/env node
/**
 * m6-baseline.mjs — M6 基线报告生成（薄包装，只活在脚本+测试，不进生产 bundle）。
 *
 * 设计：docs/全面skill化/4. 基础设施详细设计/M6-实验harness详细设计.md §4.3/§5。
 * 用法：node scripts/m6-baseline.mjs --off <tracesDir> --on <tracesDir> [--out-dir plan/tmp] [--commit <sha>]
 * 纯逻辑复用 cache-hit-report.mjs 的 summarizeTraceDir；本文件只做「OFF/ON 可比性判定 + 三段式报告渲染」。
 *
 * 口径纪律：`0`（测得零命中）与 `null`（无账单字段）必须分开——
 * M0=B（cache_rows=0）时 hitRate 必须是 null，出现 0 即判 red（防"0 冒充测得"）。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { summarizeTraceDir } from "./cache-hit-report.mjs";

const PREFIX_STABLE_TOLERANCE = 0.05;

/** 纯函数：算可比性判定 + 报告双文件内容（人读 md / 机器读 json）。 */
export function buildBaseline(offDir, onDir, meta = {}) {
  const off = summarizeTraceDir(offDir);
  const on = summarizeTraceDir(onDir);
  const checks = {
    structure_same:
      JSON.stringify(Object.keys(off.summary).sort()) === JSON.stringify(Object.keys(on.summary).sort()),
    hitRate_same_kind: (off.summary.hitRate === null) === (on.summary.hitRate === null),
    prefixStable_within_tolerance:
      off.summary.prefixStableRate === null ||
      on.summary.prefixStableRate === null ||
      Math.abs(off.summary.prefixStableRate - on.summary.prefixStableRate) <= PREFIX_STABLE_TOLERANCE,
    off_zero_not_fabricated: !(off.summary.cache_rows === 0 && off.summary.hitRate === 0),
    on_zero_not_fabricated: !(on.summary.cache_rows === 0 && on.summary.hitRate === 0),
  };
  const json = {
    date: meta.date ?? new Date().toISOString().slice(0, 10),
    commit: meta.commit ?? null,
    note: "OFF=纯 TS 定义；ON=同样三 Skill 以文件源形态接入。n/a(null) 是无账单，不是 0。",
    off: off.summary,
    on: on.summary,
    checks,
    m0_entry: off.summary.m0_entry,
  };
  return { json, markdown: renderMarkdown(json, off, on, meta) };
}

function fmtRate(value) {
  return value === null ? "n/a（无账单，不是 0）" : String(value);
}

function renderMarkdown(json, off, on, meta) {
  const lines = [];
  lines.push(`# M6 基线报告：三 Skill 加载-测量-对比闭环（${json.date}）`);
  lines.push("");
  lines.push("## 1. 结论先行");
  lines.push("");
  lines.push(`1. 基线命中率：OFF ${fmtRate(off.summary.hitRate)} / ON ${fmtRate(on.summary.hitRate)}（M0 结论 ${json.m0_entry}）。**这是下阶段每一刀前后的比较起点，不是成绩单。**`);
  lines.push(`2. 理论可命中率（prefixStableRate）：OFF ${fmtRate(off.summary.prefixStableRate)} / ON ${fmtRate(on.summary.prefixStableRate)}；M0=B 时它才是主指标。`);
  lines.push(`3. 文件源等价性：${Object.values(json.checks).every(Boolean) ? "等价（OFF/ON 可比性五项全过）" : "不等价 → 列出未过项并打回 M3"}`);
  lines.push("");
  lines.push("## 2. 双遍一致性证据（输入×字节×序列判定表）");
  lines.push("");
  lines.push("| 输入 | systemHash 序列 | toolsHash 序列 | 首步完整三元组 | 激活序列 | done | assistant |");
  lines.push("|---|---|---|---|---|---|---|");
  for (const row of meta.rows ?? []) {
    lines.push(
      `| ${row.id} | ${row.systemOk ? "一致" : "**不一致**"} | ${row.toolsOk ? "一致" : "**不一致**"} | ${row.firstStepOk ? "一致" : "**不一致**"} | ${row.activation} | ${row.done} | ${row.assistant} |`,
    );
  }
  lines.push("");
  lines.push("## 3. 两组命中率数字（report 原样粘贴 + 口径声明）");
  lines.push("");
  lines.push("| 遍 | requests | cacheRead | input | hitRate | prefixStableRate | cache_rows | parse_errors |");
  lines.push("|---|---|---|---|---|---|---|---|");
  for (const [label, s] of [["OFF", off.summary], ["ON", on.summary]]) {
    lines.push(
      `| ${label} | ${s.requests} | ${s.cacheRead} | ${s.input} | ${fmtRate(s.hitRate)} | ${fmtRate(s.prefixStableRate)} | ${s.cache_rows} | ${s.parse_errors} |`,
    );
  }
  lines.push("");
  lines.push(`可比性判定：${Object.entries(json.checks).map(([k, v]) => `${k}=${v ? "pass" : "FAIL"}`).join(" / ")}`);
  lines.push(`denominator：as-reported input total（M1 口径，disjointness unconfirmed）；容差 |ΔprefixStableRate| ≤ ${PREFIX_STABLE_TOLERANCE}。`);
  lines.push("");
  lines.push("## 4. 环境与复现");
  lines.push("");
  lines.push(`- commit：${json.commit ?? "(未提供)"}`);
  lines.push("- 前置：M1 测量 plumbing + M3 文件源 loader 已落盘（本报告由 mock 门产出，OFF/ON 各 3 turns）");
  lines.push("- 复现：`node --import tsx --test src/agents/skills/m6-infra-harness.test.ts`（门）；`node scripts/m6-baseline.mjs --off <dir> --on <dir>`（重算本报告）");
  lines.push("- 回滚 M6（删实验脚本/哨兵）**不等于基础设施失效**：M1–M5 保留，report 仍可用。");
  lines.push("");
  return lines.join("\n");
}

function main() {
  const args = process.argv.slice(2);
  const get = (flag) => {
    const i = args.indexOf(flag);
    return i >= 0 && i + 1 < args.length ? args[i + 1] : null;
  };
  const off = get("--off");
  const on = get("--on");
  if (!off || !on) {
    process.stderr.write("usage: node scripts/m6-baseline.mjs --off <tracesDir> --on <tracesDir> [--out-dir <dir>] [--commit <sha>]\n");
    process.exit(2);
  }
  const { json, markdown } = buildBaseline(path.resolve(off), path.resolve(on), {
    commit: get("--commit"),
    date: get("--date"),
  });
  const outDir = get("--out-dir");
  if (!outDir) {
    process.stdout.write(markdown + "\n" + JSON.stringify(json, null, 2) + "\n");
    return;
  }
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, `${json.date}-m6-baseline.md`), markdown, "utf8");
  fs.writeFileSync(path.join(outDir, "m6-baseline.json"), JSON.stringify(json, null, 2) + "\n", "utf8");
  process.stdout.write(`wrote ${path.join(outDir, `${json.date}-m6-baseline.md`)} + m6-baseline.json\n`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) main();
