/**
 * gen-audit-cases.mjs — 生成「依赖关系审核」的测试集（**只给节点+前后置，不给答案**）。
 *
 * 用户要求：测试集只给被审节点及其前置/后置，**不含期望答案**，
 * 这样才能检验 skill 的推理能力（而不是让它背答案）。
 * 期望答案单独写在 expected.json，**不给 skill 看**。
 *
 * 用法：node --import tsx packages/backend/scripts/gen-audit-cases.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { loadBuiltinKnowledge, collectPrerequisites } from "../src/services/builtin-knowledge-service.js";

const g = await loadBuiltinKnowledge();
if (!g) { console.error("no graph"); process.exit(1); }

const nameOf = (id) => g.nodes.get(id)?.name ?? id;
const edgeType = (prereqId, targetId) => {
  for (const f of g.files) {
    for (const e of f.edges) {
      if (e.from === prereqId && e.to === targetId) return e.type;
    }
  }
  return "required";
};

/** 被审节点（按名字指定；顺序即用例顺序） */
const TARGETS = [
  // ---- 正例：当前数据里有错，skill 应当报出来 ----
  { id: "case-01", name: "因数与倍数", kind: "positive" },
  { id: "case-02", name: "可能性", kind: "positive" },
  { id: "case-03", name: "随机事件", kind: "positive" },
  { id: "case-04", name: "数据收集", kind: "positive" },
  { id: "case-05", name: "两个计数原理", kind: "positive" },
  { id: "case-06", name: "集合的概念", kind: "positive" },
  { id: "case-07", name: "命题与真假", kind: "positive" },
  // ---- 负例：零前置但合法（经验节点），skill **不该**报错 ----
  { id: "case-08", name: "物体的辨别与分类", kind: "negative" },
  { id: "case-09", name: "点线射线线段", kind: "negative" },
  // ---- 回归：此前修好的，不该再报 ----
  { id: "case-10", name: "圆的周长与面积", kind: "regression" },
  { id: "case-11", name: "二次函数最值", kind: "regression" },
];

const cases = [];
for (const t of TARGETS) {
  const node = [...g.nodes.values()].find((n) => n.name === t.name);
  if (!node) { console.error(`找不到节点：${t.name}`); continue; }
  const preIds = g.prerequisites.get(node.id) ?? [];
  const depIds = g.dependents.get(node.id) ?? [];
  // 完整传递闭包（带深度）：避免"缺 X"其实是**已被间接覆盖**的误报
  // （只给直接前置时，skill 看不到某个直接前置自己还依赖什么）。
  const closure = collectPrerequisites(g, node.id, { depth: 10 })
    .map((h) => ({ name: h.name, depth: h.depth }));
  cases.push({
    id: t.id,
    // ⚠️ 只给"看得到的事实"，不给任何评价/期望
    node: {
      name: node.name,
      type: node.type,
      level: node.level,
      description: node.description,
    },
    prerequisites: preIds.map((id) => ({ name: nameOf(id), type: edgeType(id, node.id) })),
    /** 全部祖先（含间接），depth=1 即直接前置。报"缺前置"前必须先查这里。 */
    all_prerequisites: closure,
    dependents: depIds.map((id) => ({ name: nameOf(id), type: edgeType(node.id, id) })),
  });
}

const outDir = path.resolve(".agents/skills/prereq-dependency-audit/evals");
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, "cases.json"), JSON.stringify(cases, null, 2) + "\n", "utf8");

console.log(`已生成 ${cases.length} 个用例 → ${path.join(outDir, "cases.json")}\n`);
for (const c of cases) {
  console.log(`【${c.id}】${c.node.name} (${c.node.type}/${c.node.level})`);
  console.log(`   前置: ${c.prerequisites.map((p) => p.name + (p.type === "helpful" ? "(helpful)" : "")).join("、") || "（无）"}`);
  console.log(`   后置: ${c.dependents.map((p) => p.name).join("、") || "（无）"}`);
}
