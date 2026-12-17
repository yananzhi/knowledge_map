/**
 * gen-audit-batches.mjs — 为全量审核生成**分批输入**（5 批，每批给一个 agent）。
 *
 * 输入：knowledge/ 下**全部学科**的节点（默认数学，可用 --subject 换）。
 * 输出：`.agents/skills/prereq-dependency-audit/evals/batch-N.json`
 *   每批含若干节点，每个节点给：名称/类型/描述/直接前置/全部前置闭包/后置/所属文件。
 *
 * 与 evals/cases.json 的区别：那是"测试集"（有答案），这是"生产审核输入"（无答案）。
 *
 * 用法：node --import tsx packages/backend/scripts/gen-audit-batches.mjs [--subject mathematics] [--batches 5]
 */
import fs from "node:fs";
import path from "node:path";
import { loadBuiltinKnowledge, collectPrerequisites } from "../src/services/builtin-knowledge-service.js";

const args = process.argv.slice(2);
const getArg = (f, d) => { const i = args.indexOf(f); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const SUBJECT = getArg("--subject", "mathematics");
const BATCHES = Number(getArg("--batches", "5"));

const g = await loadBuiltinKnowledge();
if (!g) { console.error("no graph"); process.exit(1); }

const nameOf = (id) => g.nodes.get(id)?.name ?? id;
const edgeType = (pre, target) => {
  for (const f of g.files) {
    for (const e of f.edges) if (e.from === pre && e.to === target) return e.type;
  }
  return "required";
};

const nodes = [...g.nodes.values()].filter((n) => (g.fileOf.get(n.id) ?? "").startsWith(SUBJECT));
console.log(`学科 ${SUBJECT}：${nodes.length} 个节点 → 分 ${BATCHES} 批`);

// 按 id 排序后轮转分配，保证每批覆盖各主题族（而不是把同族的都塞进一批）
nodes.sort((a, b) => a.id.localeCompare(b.id));

const batches = Array.from({ length: BATCHES }, () => []);
nodes.forEach((n, i) => batches[i % BATCHES].push(n));

const outDir = path.resolve(`.agents/skills/prereq-dependency-audit/evals`);
fs.mkdirSync(outDir, { recursive: true });

for (const [i, group] of batches.entries()) {
  const payload = group.map((n) => {
    const preIds = g.prerequisites.get(n.id) ?? [];
    const depIds = g.dependents.get(n.id) ?? [];
    const closure = collectPrerequisites(g, n.id, { depth: 10 }).map((h) => ({ name: h.name, depth: h.depth }));
    return {
      id: n.id,
      node: { name: n.name, type: n.type, level: n.level, description: n.description },
      prerequisites: preIds.map((id) => ({ name: nameOf(id), type: edgeType(id, n.id) })),
      all_prerequisites: closure,
      dependents: depIds.map((id) => ({ name: nameOf(id), type: edgeType(n.id, id) })),
    };
  });
  const file = path.join(outDir, `batch-${i + 1}.json`);
  fs.writeFileSync(file, JSON.stringify(payload, null, 2) + "\n", "utf8");
  const roots = payload.filter((p) => p.prerequisites.length === 0).length;
  console.log(`  batch-${i + 1}.json  ${payload.length} 个节点（其中无前置 ${roots} 个）`);
}
console.log(`\n输出目录：${outDir}`);
