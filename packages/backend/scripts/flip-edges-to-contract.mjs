/**
 * flip-edges-to-contract.mjs — 把某个学科文件的边方向翻到**产品契约**。
 *
 * 契约（docs/内置依赖树/总纲.md §7 + dependency-graph-service.ts + graph-layout.ts）：
 *   from = **前置知识**，to = 目标知识（学完 from 才能学 to）。
 *
 * 背景：`builtin-knowledge-service` 曾把方向写反（当成 from=依赖方），
 * 我在重建数学图时按那个错误方向**整体翻过向**，导致只有数学是反的。
 * 实测其它学科（物理/化学/生物）本来就是契约方向：
 *   物理「声音的产生 → 声音的传播」、化学「原子结构 → 核外电子排布式书写」、
 *   生物「显微镜的结构 → 显微镜的使用」——都是"前者是后者前置"的正确读法。
 *
 * 服务已按契约修正 ⇒ **只需翻数学**，其它学科不要动。
 *
 * 安全性：翻转是 from↔to 互换，边集合结构不变 ⇒ 环/悬空边/合法性都不受影响。
 *
 * 用法：node --import tsx packages/backend/scripts/flip-edges-to-contract.mjs [--apply] [file...]
 *   缺省只处理 knowledge/mathematics/*.yaml
 */
import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const files = args.filter((a) => !a.startsWith("--"));

/** 缺省：只处理数学（其它学科已是契约方向）。 */
function defaultTargets() {
  const dir = "knowledge/mathematics";
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => /\.ya?ml$/i.test(f)).map((f) => path.join(dir, f));
}
const targets = files.length > 0 ? files : defaultTargets();

let totalEdges = 0;
for (const f of targets) {
  const doc = parseYaml(fs.readFileSync(f, "utf8"));
  const edges = Array.isArray(doc.edges) ? doc.edges : [];
  if (edges.length === 0) { console.log(`跳过（无边）: ${f}`); continue; }
  const flipped = edges.map((e) => ({ ...e, from: e.to, to: e.from }));
  const seen = new Set();
  const dedup = flipped.filter((e) => {
    const k = `${e.from}->${e.to}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  console.log(`${f}: ${edges.length} 条边 → 翻向${dedup.length < flipped.length ? ` + 去重 ${flipped.length - dedup.length}` : ""}`);
  totalEdges += edges.length;
  if (apply) {
    fs.writeFileSync(f, stringifyYaml({ ...doc, edges: dedup }), "utf8");
  }
}
console.log(`\n共 ${targets.length} 个文件 / ${totalEdges} 条边。${apply ? "已写盘。" : "（未写盘；加 --apply 生效）"}`);
