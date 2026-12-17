/**
 * split-findings-by-plan.mjs — 把 merge 结果按**目标节点所属学科**拆成多个 apply 计划。
 *
 * 为什么需要：`apply-repairs.mjs --file X` 一次只改一个文件，
 * 而跨学科边应写在**依赖方**所在文件（如 化学→物理 的边写在 chemistry.yaml）。
 * 所以按"目标节点所在学科"分组，各生成一个计划文件。
 *
 * 用法：node --import tsx packages/backend/scripts/split-findings-by-plan.mjs
 */
import fs from "node:fs";
import { loadBuiltinKnowledge } from "../src/services/builtin-knowledge-service.js";

const g = await loadBuiltinKnowledge();
const byName = new Map([...g.nodes.values()].map((n) => [n.name, n]));
const subjectOf = (id) => (g.fileOf.get(id) ?? "").split("/")[0] || "unknown";

const md = fs.readFileSync("plan/tmp/audit-merged.md", "utf8");
const section = md.match(/## ✅ 可执行（\d+）\n\n([\s\S]*?)(?=\n## |$)/);
if (!section) { console.error("找不到「可执行」小节"); process.exit(1); }

/** subject → edges[] */
const bySubject = new Map();
let skipped = 0;
for (const line of section[1].split("\n")) {
  const m = line.match(/^\|\s*(.+?)\s*\|\s*(.+?)\s*\|\s*(required|helpful)\s*\|\s*(\w+)\s*\|\s*(.*?)\s*\|$/);
  if (!m) continue;
  const [, from, to, type, conf, why] = m;
  if (from === "前置" || from.includes("---")) continue;
  const target = byName.get(to);
  if (!target) { skipped++; continue; } // 目标节点不存在（如误名）⇒ 跳过
  const subj = subjectOf(target.id);
  const list = bySubject.get(subj) ?? [];
  list.push({ from, to, type, conf, why });
  bySubject.set(subj, list);
}

fs.mkdirSync("plan/tmp/repairs", { recursive: true });
for (const [subj, edges] of [...bySubject.entries()].sort()) {
  const dest = `plan/tmp/repairs/${subj}.json`;
  fs.writeFileSync(
    dest,
    JSON.stringify([{ name: `${subj} 修复：按审核结论补边`, edges }], null, 2) + "\n",
    "utf8",
  );
  console.log(`${subj.padEnd(12)} ${String(edges.length).padStart(3)} 条 → ${dest}`);
}
if (skipped) console.log(`\n跳过 ${skipped} 条（目标节点不存在）`);
