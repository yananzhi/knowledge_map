/**
 * apply-repair-01.mjs — 第一个修复：圆的周长与面积 补「小数乘法」前置。
 *
 * 依据：skill 审核（v1 首轮即报出，v2/v3 复核一致）——
 * 圆周率取 3.14，半径/直径在题里常是小数（d=2.5 ⇒ C=3.14×2.5；r=1.5 ⇒ S=3.14×1.5×1.5），
 * 必须会小数乘法。实测该节点的传递闭包中**没有**「小数乘法」，
 * 而节点 math.ms.decimal-mul 已存在（第十三轮建的）——只是从未连上。
 *
 * 契约：from = 前置，to = 目标。
 * 用法：node --import tsx packages/backend/scripts/apply-repair-01.mjs [--apply]
 */
import fs from "node:fs";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

const file = "knowledge/mathematics/mathematics.yaml";
const apply = process.argv.includes("--apply");
const d = parseYaml(fs.readFileSync(file, "utf8"));
const byName = new Map(d.nodes.map((n) => [n.name, n]));

// [前置, 目标, 类型, 理由]
const EDGES = [
  ["小数乘法", "圆的周长与面积", "required",
    "圆周率取 3.14，3.14×直径/半径² 都是小数乘法；缺它算不出任何一道实际题"],
];

// 环检测：加边前确认 target 不是 prereq 的祖先
const adj = new Map();
for (const e of d.edges) {
  if (!adj.has(e.from)) adj.set(e.from, []);
  adj.get(e.from).push(e.to);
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

const plan = [];
for (const [preName, targetName, type, why] of EDGES) {
  const P = byName.get(preName), D = byName.get(targetName);
  if (!P) { console.log(`✗ 前置节点不存在：${preName}`); continue; }
  if (!D) { console.log(`✗ 目标节点不存在：${targetName}`); continue; }
  if (d.edges.some((e) => e.from === P.id && e.to === D.id)) { console.log(`· 边已存在：${preName} → ${targetName}`); continue; }
  if (reaches(D.id, P.id)) { console.log(`✗ 会成环，跳过：${preName} → ${targetName}`); continue; }
  plan.push({ P, D, type, why });
}

console.log(`拟补 ${plan.length} 条边:`);
for (const p of plan) console.log(`  + ${p.P.name} → ${p.D.name} [${p.type}]\n      ${p.why}`);

if (apply) {
  for (const p of plan) d.edges.push({ from: p.P.id, to: p.D.id, type: p.type });
  fs.writeFileSync(file, stringifyYaml({ version: 1, nodes: d.nodes, edges: d.edges }), "utf8");
  console.log(`\n已写回：边 ${d.edges.length}`);
} else {
  console.log("\n（未写盘；加 --apply 生效）");
}
