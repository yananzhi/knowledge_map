/**
 * apply-repairs.mjs — 批量应用修复（可由 agent 生成修复计划后用）。
 *
 * 修复计划格式（JSON）：
 * {
 *   "new_nodes": [
 *     { "id": "...", "name": "...", "type": "experience", "level": "elementary",
 *       "description": "...", "prereq": ["<前置节点名>"] }
 *   ],
 *   "edges": [
 *     { "from": "<前置名>", "to": "<目标名>", "type": "required|helpful", "why": "..." }
 *   ],
 *   "drops": [ { "from": "<前置名>", "to": "<目标名>", "why": "..." } ],
 *   "retype": [ { "from": "...", "to": "...", "type": "required|helpful", "why": "..." } ]
 * }
 *
 * 安全保证：
 *   · 加边前做**环检测**（目标不能已是前置的祖先）
 *   · 节点 id 唯一性检查
 *   · 写盘后调用 validate（调用方负责跑，见 skill §5）
 *
 * 用法：node --import tsx packages/backend/scripts/apply-repairs.mjs <plan.json> [--file <target.yaml>] [--apply]
 *
 * `--file` 指定要改的知识文件（缺省数学）。**跨学科边**的落法：
 * 边由「依赖方所在文件」承载 ⇒ 改物理图就 `--file knowledge/physics/...yaml`，
 * 即使边的另一端是数学节点（节点索引是全图共享的）。
 */
import fs from "node:fs";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

const args = process.argv.slice(2);
const fileIdx = args.indexOf("--file");
const file = fileIdx >= 0 && args[fileIdx + 1] ? args[fileIdx + 1] : "knowledge/mathematics/mathematics.yaml";
const planFile = args.find((a) => !a.startsWith("--") && a !== args[fileIdx + 1]);
const apply = args.includes("--apply");
if (!planFile) { console.error("用法: apply-repairs.mjs <plan.json> [--file <target.yaml>] [--apply]"); process.exit(1); }

const d = parseYaml(fs.readFileSync(file, "utf8"));
const rawPlan = JSON.parse(fs.readFileSync(planFile, "utf8"));
// 接受两种形状：单个 {new_nodes,edges,drops,retype} 对象，或它们的**数组**（按顺序执行）
const planList = Array.isArray(rawPlan) ? rawPlan : [rawPlan];

// 本文件内的节点（可新建/可改）
const byName = new Map(d.nodes.map((n) => [n.name, n]));
const byId = new Map(d.nodes.map((n) => [n.id, n]));

// **全图节点索引**（跨学科边的另一端可能不在本文件里）。
// 例如改物理图时连「任意角的三角函数」——它属于数学文件，必须靠索引解析出 id，
// 否则会被当成"前置不存在"跳过（实测踩过）。
const knowledgeDir = "knowledge";
const globalByName = new Map();
const globalById = new Map();
{
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = `${dir}/${ent.name}`;
      if (ent.isDirectory()) { walk(p); continue; }
      if (!/\.ya?ml$/i.test(ent.name)) continue;
      let doc;
      try { doc = parseYaml(fs.readFileSync(p, "utf8")); } catch { continue; }
      for (const n of doc?.nodes ?? []) {
        if (!n?.id || !n?.name) continue;
        if (!globalByName.has(n.name)) globalByName.set(n.name, n);
        if (!globalById.has(n.id)) globalById.set(n.id, n);
      }
    }
  };
  if (fs.existsSync(knowledgeDir)) walk(knowledgeDir);
}
/** 解析节点：优先本文件（可改），否则用全图索引（跨学科，只读引用）。 */
const resolveNode = (name) => byName.get(name) ?? globalByName.get(name);

// 邻接（用于环检测），随计划执行同步更新
const adj = new Map();
const rebuildAdj = () => {
  adj.clear();
  for (const e of d.edges) {
    if (!adj.has(e.from)) adj.set(e.from, []);
    adj.get(e.from).push(e.to);
  }
};
const reaches = (from, to) => {
  const seen = new Set([from]); const q = [from];
  while (q.length) {
    const cur = q.shift();
    if (cur === to) return true;
    for (const nx of adj.get(cur) ?? []) if (!seen.has(nx)) { seen.add(nx); q.push(nx); }
  }
  return false;
};
rebuildAdj();

const added = [], addedNodes = [], dropped = [], retyped = [], skipped = [];

// 按 plans 顺序执行（数组时逐组应用，便于分批回退）
for (const plan of planList) {

// ---- 1) 新增节点 ----
for (const n of plan.new_nodes ?? []) {
  if (byId.has(n.id)) { skipped.push(`节点已存在: ${n.id}`); continue; }
  if (byName.has(n.name)) { skipped.push(`节点名已存在: ${n.name}`); continue; }
  const node = { id: n.id, name: n.name, type: n.type, level: n.level, domain: "mathematics", description: n.description };
  d.nodes.push(node);
  byId.set(n.id, node); byName.set(n.name, node);
  addedNodes.push(`${n.name} (${n.id}, ${n.type})`);
  // 新节点自带的前置
  for (const pn of n.prereq ?? []) {
    const P = byName.get(pn);
    if (!P) { skipped.push(`新节点 ${n.name} 的前置不存在: ${pn}`); continue; }
    if (reaches(n.id, P.id)) { skipped.push(`成环: ${n.name} → ${pn}`); continue; }
    d.edges.push({ from: P.id, to: n.id, type: "helpful" });
    if (!adj.has(P.id)) adj.set(P.id, []);
    adj.get(P.id).push(n.id);
    added.push(`${pn} → ${n.name} [helpful]`);
  }
}

// ---- 2) 删边（**必须在加边之前**）----
// 为什么：方向反转 = 删旧边 + 加反向边。若先加边，环检测会看到旧的反向边仍在，
// 误判"会成环"而拒绝。实测踩过：4 条方向反转全被误判成成环。
for (const x of plan.drops ?? []) {
  const P = resolveNode(x.from), D = resolveNode(x.to);
  if (!P || !D) { skipped.push(`删边：节点不存在 ${x.from} → ${x.to}`); continue; }
  const before = d.edges.length;
  d.edges = d.edges.filter((e) => !(e.from === P.id && e.to === D.id));
  if (d.edges.length < before) { dropped.push(`${x.from} → ${x.to}`); rebuildAdj(); }
  else skipped.push(`删边：边不存在 ${x.from} → ${x.to}`);
}

// ---- 3) 加边 ----
for (const e of plan.edges ?? []) {
  const P = resolveNode(e.from), D = resolveNode(e.to);
  if (!P) { skipped.push(`前置不存在: ${e.from}`); continue; }
  if (!D) { skipped.push(`目标不存在: ${e.to}`); continue; }
  if (d.edges.some((x) => x.from === P.id && x.to === D.id)) { skipped.push(`边已存在: ${e.from} → ${e.to}`); continue; }
  if (reaches(D.id, P.id)) { skipped.push(`会成环: ${e.from} → ${e.to}`); continue; }
  const type = e.type === "helpful" ? "helpful" : "required";
  d.edges.push({ from: P.id, to: D.id, type });
  if (!adj.has(P.id)) adj.set(P.id, []);
  adj.get(P.id).push(D.id);
  added.push(`${e.from} → ${e.to} [${type}]`);
}

// ---- 4) 改类型 ----
for (const x of plan.retype ?? []) {
  const P = resolveNode(x.from), D = resolveNode(x.to);
  if (!P || !D) { skipped.push(`改类型：节点不存在 ${x.from} → ${x.to}`); continue; }
  let hit = false;
  for (const e of d.edges) {
    if (e.from === P.id && e.to === D.id) { e.type = x.type; hit = true; retyped.push(`${x.from} → ${x.to} ⇒ ${x.type}`); }
  }
  if (!hit) skipped.push(`改类型：边不存在 ${x.from} → ${x.to}`);
}

} // end for (const plan of planList)

console.log(`新增节点 ${addedNodes.length} 个:`);
for (const n of addedNodes) console.log("  + " + n);
console.log(`新增边 ${added.length} 条:`);
for (const a of added) console.log("  + " + a);
console.log(`删边 ${dropped.length} 条:`);
for (const x of dropped) console.log("  - " + x);
console.log(`改类型 ${retyped.length} 条:`);
for (const x of retyped) console.log("  ~ " + x);
if (skipped.length) {
  console.log(`\n跳过 ${skipped.length} 项:`);
  for (const s of skipped) console.log("  ! " + s);
}

if (apply) {
  fs.writeFileSync(file, stringifyYaml({ version: 1, nodes: d.nodes, edges: d.edges }), "utf8");
  console.log(`\n已写回：节点 ${d.nodes.length}，边 ${d.edges.length}`);
} else {
  console.log("\n（未写盘；加 --apply 生效）");
}
