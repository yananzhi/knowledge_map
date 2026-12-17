/**
 * merge-findings.mjs — 把各 agent 报出的问题清单汇总、去重、**逐条核实**。
 *
 * 输入：`<skill>/evals/findings-*.json`（每个 agent 产出的小 JSON）
 * 输出：`plan/tmp/audit-merged.md`（去重 + 核实后的修复计划）
 *
 * 核实项（**不采信 agent 自述**，全部实测）：
 *   1. 建议补的前置节点**是否真的存在**（不存在 ⇒ 需新建节点）
 *   2. 该前置**是否真的不在传递闭包内**（在 ⇒ 误报，剔除）
 *   3. 该边**是否已存在**（已存在 ⇒ 剔除）
 *   4. 加这条边**会不会成环**（会 ⇒ 危险，需说明）
 *
 * 用法：node --import tsx packages/backend/scripts/merge-findings.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { loadBuiltinKnowledge, collectPrerequisites } from "../src/services/builtin-knowledge-service.js";

const g = await loadBuiltinKnowledge();
if (!g) { console.error("no graph"); process.exit(1); }

const byName = new Map([...g.nodes.values()].map((n) => [n.name, n]));
const byId = new Map([...g.nodes.values()].map((n) => [n.id, n]));
const nameOf = (id) => g.nodes.get(id)?.name ?? id;

// 邻接（环检测）
const adj = new Map();
for (const [from, list] of g.prerequisites) {
  adj.set(from, [...list]);
}
const reaches = (from, to) => {
  const seen = new Set([from]); const q = [from];
  while (q.length) {
    const cur = q.shift();
    if (cur === to) return true;
    for (const nx of adj.get(cur) ?? []) if (!seen.has(nx)) { seen.add(nx); q.push(nx); }
  }
  return false;
};

const dir = ".agents/skills/prereq-dependency-audit/evals";
const files = fs.readdirSync(dir).filter((f) => /^findings-.*\.json$/.test(f)).sort();
if (files.length === 0) { console.error(`未找到 findings-*.json（放于 ${dir}）`); process.exit(1); }

/** 汇总项：{ target, prereq, type, why, conf, src }[] */
const raw = [];
for (const f of files) {
  let arr;
  try { arr = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")); } catch { continue; }
  for (const it of Array.isArray(arr) ? arr : []) raw.push({ ...it, src: f });
}

// 去重（同 target+prereq 合并，取最高置信度）
const CONF = { high: 3, medium: 2, low: 1 };
const merged = new Map();
for (const it of raw) {
  const k = `${it.target}←${it.prereq}`;
  const prev = merged.get(k);
  if (!prev || (CONF[it.conf] ?? 0) > (CONF[prev.conf] ?? 0)) merged.set(k, it);
}

const ok = [], needNode = [], alreadyCovered = [], edgeExists = [], wouldCycle = [];
for (const it of merged.values()) {
  const D = byName.get(it.target);
  const P = byName.get(it.prereq);
  if (!D) { alreadyCovered.push({ ...it, reason: `目标节点不存在：${it.target}` }); continue; }
  if (!P) { needNode.push(it); continue; }
  // 已在闭包内？
  const closure = new Set(collectPrerequisites(g, D.id, { depth: 10 }).map((h) => h.id));
  if (closure.has(P.id)) { alreadyCovered.push({ ...it, reason: `「${it.prereq}」已在传递闭包内（间接覆盖）` }); continue; }
  // 边已存在？
  if ((g.prerequisites.get(D.id) ?? []).includes(P.id)) { edgeExists.push(it); continue; }
  // 会成环？
  if (reaches(D.id, P.id)) { wouldCycle.push(it); continue; }
  ok.push({ ...it, dId: D.id, pId: P.id });
}

const out = [];
out.push("# 全量审核 — 合并+核实后的修复计划\n");
out.push(`来源 ${files.length} 个 findings 文件，原始 ${raw.length} 条 → 去重 ${merged.size} 条\n`);
out.push(`| 分类 | 条数 | 含义 |`);
out.push(`|---|---|---|`);
out.push(`| ✅ 可执行 | ${ok.length} | 节点存在、不在闭包、边不存在、不成环 |`);
out.push(`| 🆕 需先建节点 | ${needNode.length} | 建议的前置在图中不存在 |`);
out.push(`| ⚪ 已覆盖（误报） | ${alreadyCovered.length} | 已在传递闭包内 |`);
out.push(`| ⚪ 边已存在 | ${edgeExists.length} | |`);
out.push(`| ⚠️ 会成环（危险） | ${wouldCycle.length} | 需人工判断方向 |\n`);

out.push(`\n## ✅ 可执行（${ok.length}）\n`);
out.push(`| 前置 | → 目标 | 类型 | 置信度 | 理由 |`);
out.push(`|---|---|---|---|---|`);
for (const it of ok.sort((a, b) => (CONF[b.conf] ?? 0) - (CONF[a.conf] ?? 0))) {
  out.push(`| ${it.prereq} | ${it.target} | ${it.type} | ${it.conf} | ${(it.why ?? "").slice(0, 60)} |`);
}

if (needNode.length) {
  out.push(`\n## 🆕 需先建节点（${needNode.length}）\n`);
  for (const it of needNode) out.push(`- **${it.prereq}** ← 被 \`${it.target}\` 需要（${it.conf}）：${it.why ?? ""}`);
}
if (wouldCycle.length) {
  out.push(`\n## ⚠️ 会成环（${wouldCycle.length}）\n`);
  for (const it of wouldCycle) out.push(`- ${it.prereq} → ${it.target}：加边会成环，**方向可能反了**（${it.conf}）`);
}
if (alreadyCovered.length) {
  out.push(`\n## ⚪ 已覆盖/无效（${alreadyCovered.length}）\n`);
  for (const it of alreadyCovered) out.push(`- ${it.prereq} → ${it.target}：${it.reason}`);
}
if (edgeExists.length) {
  out.push(`\n## ⚪ 边已存在（${edgeExists.length}）\n`);
  for (const it of edgeExists) out.push(`- ${it.prereq} → ${it.target}`);
}

const outFile = "plan/tmp/audit-merged.md";
fs.writeFileSync(outFile, out.join("\n") + "\n", "utf8");
console.log(out.slice(0, 12).join("\n"));
console.log(`\n完整结果：${outFile}`);
void byId; void nameOf;
