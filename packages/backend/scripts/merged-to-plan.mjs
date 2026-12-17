/**
 * merged-to-plan.mjs — 把 audit-merged.md 里的「✅ 可执行」表转成 apply-repairs 的计划 JSON。
 *
 * 用法：node --import tsx packages/backend/scripts/merged-to-plan.mjs <out.json>
 */
import fs from "node:fs";

const md = fs.readFileSync("plan/tmp/audit-merged.md", "utf8");
const section = md.match(/## ✅ 可执行（\d+）\n\n([\s\S]*?)(?=\n## |$)/);
if (!section) { console.error("找不到「可执行」小节"); process.exit(1); }

const edges = [];
for (const line of section[1].split("\n")) {
  // | 前置 | → 目标 | 类型 | 置信度 | 理由 |
  const m = line.match(/^\|\s*(.+?)\s*\|\s*(.+?)\s*\|\s*(required|helpful)\s*\|\s*(\w+)\s*\|\s*(.*?)\s*\|$/);
  if (!m) continue;
  const [, from, to, type, conf, why] = m;
  if (from === "前置" || from.includes("---")) continue;
  edges.push({ from, to, type, conf, why });
}

const out = [{ name: "物理修复组 P8：按审核结论补 51 条边", edges }];
const dest = process.argv[2] ?? "plan/tmp/repair-P8-edges.json";
fs.writeFileSync(dest, JSON.stringify(out, null, 2) + "\n", "utf8");
console.log(`已生成 ${edges.length} 条边 → ${dest}`);
for (const e of edges.slice(0, 5)) console.log(`  ${e.from} → ${e.to} [${e.type}]`);
if (edges.length > 5) console.log(`  … 其余 ${edges.length - 5} 条`);
