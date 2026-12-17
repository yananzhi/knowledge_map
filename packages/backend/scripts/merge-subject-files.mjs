/**
 * merge-subject-files.mjs — 把 <subject>/{high-school,middle-school}.yaml
 * 合并成单个 <subject>/<subject>.yaml（对齐 mathematics/mathematics.yaml）。
 *
 * 用户决策（2026-10-03）：
 *   · 一个学科 = 一个文件；跨文件 = 跨学科（语义纯粹化）
 *   · 文件名 <subject>.yaml，不再区分 High school / Middle school
 *   · **level 字段保留**（节点仍带学段标签，只是文件不按学段拆）
 *
 * 安全保证：
 *   1. 合并前后 **节点数 / 边数必须守恒**（少一个就报错退出）
 *   2. id 冲突检测（同学科内不应有重复 id；有则报错）
 *   3. 合并后做**环检测**（两文件各自的边合起来可能成环）
 *   4. 原文件保留为 .bak-merged（可回退），确认无误后再手动删
 *
 * 用法：node --import tsx packages/backend/scripts/merge-subject-files.mjs [--apply]
 */
import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

const apply = process.argv.includes("--apply");
const SUBJECTS = ["physics", "chemistry", "biology"];
const PARTS = ["high-school", "middle-school"];

/** 有向环检测（返回环路径或 null）。 */
function findCycle(ids, edges) {
  const adj = new Map(ids.map((id) => [id, []]));
  for (const e of edges) {
    if (adj.has(e.from) && adj.has(e.to)) adj.get(e.from).push(e.to);
  }
  const state = new Map(); // 0=未访问 1=在栈上 2=完成
  const stack = [];
  let cycle = null;
  const dfs = (u) => {
    if (cycle) return;
    state.set(u, 1);
    stack.push(u);
    for (const v of adj.get(u) ?? []) {
      if (cycle) return;
      const s = state.get(v) ?? 0;
      if (s === 1) {
        const i = stack.indexOf(v);
        cycle = [...stack.slice(i), v];
        return;
      }
      if (s === 0) dfs(v);
    }
    stack.pop();
    state.set(u, 2);
  };
  for (const id of ids) if ((state.get(id) ?? 0) === 0) dfs(id);
  return cycle;
}

let failed = false;
const summary = [];

for (const subject of SUBJECTS) {
  const dir = path.join("knowledge", subject);
  const parts = PARTS.map((p) => path.join(dir, `${p}.yaml`)).filter((p) => fs.existsSync(p));
  if (parts.length === 0) {
    console.log(`· ${subject}: 没有可合并的分片，跳过`);
    continue;
  }

  const nodes = [];
  const edges = [];
  const seenIds = new Map(); // id -> 来源文件
  let beforeNodes = 0;
  let beforeEdges = 0;

  for (const p of parts) {
    const d = parseYaml(fs.readFileSync(p, "utf8"));
    beforeNodes += d.nodes.length;
    beforeEdges += (d.edges ?? []).length;
    for (const n of d.nodes) {
      if (seenIds.has(n.id)) {
        console.error(`✗ ${subject}: id 冲突 "${n.id}"（${seenIds.get(n.id)} 与 ${p}）`);
        failed = true;
        continue;
      }
      seenIds.set(n.id, p);
      nodes.push(n);
    }
    for (const e of d.edges ?? []) edges.push(e);
  }

  // 守恒检查
  if (nodes.length !== beforeNodes) {
    console.error(`✗ ${subject}: 节点数不守恒（${beforeNodes} → ${nodes.length}）`);
    failed = true;
  }
  if (edges.length !== beforeEdges) {
    console.error(`✗ ${subject}: 边数不守恒（${beforeEdges} → ${edges.length}）`);
    failed = true;
  }

  // 环检测（合并后可能新出现环）
  const cycle = findCycle(nodes.map((n) => n.id), edges);
  if (cycle) {
    console.error(`✗ ${subject}: 合并后存在环 ${cycle.join(" → ")}`);
    failed = true;
  }

  const outFile = path.join(dir, `${subject}.yaml`);
  const levels = {};
  for (const n of nodes) levels[String(n.level)] = (levels[String(n.level)] ?? 0) + 1;

  summary.push({
    subject, outFile, parts: parts.map((p) => path.basename(p)),
    nodes: nodes.length, edges: edges.length, levels,
  });

  if (apply) {
    for (const p of parts) {
      const bak = `${p}.bak-merged`;
      if (!fs.existsSync(bak)) fs.copyFileSync(p, bak);
    }
    fs.writeFileSync(outFile, stringifyYaml({ version: 1, nodes, edges }), "utf8");
    for (const p of parts) fs.unlinkSync(p);
  }
}

console.log("\n学科      分片                  → 合并文件              节点   边   level 分布");
console.log("─".repeat(96));
for (const s of summary) {
  console.log(
    `${s.subject.padEnd(9)} ${s.parts.join("+").padEnd(21)} → ${s.outFile.padEnd(20)} ${String(s.nodes).padStart(4)} ${String(s.edges).padStart(5)}   ${JSON.stringify(s.levels)}`,
  );
}
console.log("─".repeat(96));
console.log(apply ? "✅ 已写盘（原文件保留为 *.bak-merged）" : "（dry-run；加 --apply 生效）");
if (failed) { console.error("\n❌ 有检查未通过，未写盘"); process.exit(1); }
