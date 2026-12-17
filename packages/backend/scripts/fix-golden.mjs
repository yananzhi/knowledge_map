/**
 * fix-golden.mjs — 用「金标准前置对」校对/修正内置数学依赖图的边方向。
 *
 * 契约（docs/内置依赖树/总纲.md）：边 from→to 表示 **from 依赖 to**（学 from 先学 to）。
 *
 * 背景：原始数据（提交 72d9c4b）的边方向与契约**整体相反**，第六轮已整体翻向修复。
 * 本脚本用一批**教学上无争议**的前置对作为基线做离线校对：
 *   - 存在反向边 → 删除并建立正确方向
 *   - 缺失 → 补上
 * 金标准清单的**单一事实源**是 `src/services/knowledge-golden-pairs.ts`
 * （同一份清单也被 CI 测试 knowledge-golden-pairs.test.ts 守护，避免两处漂移）。
 *
 * 用法：node --import tsx packages/backend/scripts/fix-golden.mjs [--apply]
 */
import fs from "node:fs";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { GOLDEN_PAIRS } from "../src/services/knowledge-golden-pairs.ts";

const file = "knowledge/mathematics/mathematics.yaml";
const apply = process.argv.includes("--apply");
const d = parseYaml(fs.readFileSync(file, "utf8"));
const byName = new Map(d.nodes.map((n) => [n.name, n]));
const GOLDEN = GOLDEN_PAIRS;

const missing = [];
const reversed = [];
for (const [depName, preName] of GOLDEN) {
  const D = byName.get(depName), P = byName.get(preName);
  if (!D) { missing.push(`无节点: ${depName}`); continue; }
  if (!P) { missing.push(`无节点: ${preName}`); continue; }
  // 契约（总纲 §7）：from = 前置，to = 目标 ⇒ 正确的边是 P → D。
  const fwd = d.edges.some((e) => e.from === P.id && e.to === D.id);
  const rev = d.edges.some((e) => e.from === D.id && e.to === P.id);
  if (fwd) continue;
  if (rev) reversed.push({ D, P });
  else missing.push(`${preName} → ${depName}`);
}

console.log(`金标准 ${GOLDEN.length} 对`);
console.log(`  方向正确: ${GOLDEN.length - reversed.length - missing.length}`);
console.log(`  方向反了（将删除反向并建立正向）: ${reversed.length}`);
console.log(`  缺边（将补上）: ${missing.length}`);

if (apply) {
  // 反向边 = D→P（依赖方→前置），删掉；正确的 P→D 补上。
  const revKeys = new Set(reversed.map((r) => `${r.D.id}->${r.P.id}`));
  let edges = d.edges.filter((e) => !revKeys.has(`${e.from}->${e.to}`));
  for (const r of reversed) edges.push({ from: r.P.id, to: r.D.id, type: "required" });
  for (const m of missing) {
    if (m.startsWith("无节点")) continue;
    const [preName, depName] = m.split(" → ");
    const D = byName.get(depName), P = byName.get(preName);
    if (D && P) edges.push({ from: P.id, to: D.id, type: "required" });
  }
  fs.writeFileSync(file, stringifyYaml({ version: 1, nodes: d.nodes, edges }), "utf8");
  console.log(`\n已写回：边 ${d.edges.length} → ${edges.length}`);
} else {
  console.log("\n反向样例（前 12）:");
  for (const r of reversed.slice(0, 12)) console.log(`  ${r.D.name} → ${r.P.name}  ⇒  应为 ${r.P.name} → ${r.D.name}`);
  console.log("\n缺边样例（前 12）:");
  for (const m of missing.slice(0, 12)) console.log(`  + ${m}`);
  console.log("\n（未写盘；加 --apply 生效）");
}
