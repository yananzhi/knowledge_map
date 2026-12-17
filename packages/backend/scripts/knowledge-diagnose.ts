/**
 * knowledge-diagnose.ts — 内置依赖图的**确定性**结构诊断（零 LLM 调用）。
 *
 * 只做机器能判的硬事实，不猜语义：
 *   1. 无前置节点清单（出度 0）——区分"真基础"与"疑似漏边"
 *   2. 孤立节点（无出边且无入边）
 *   3. skill 断档：同族 concept 有 skill、而邻居没有（用 id 前缀聚类）
 *   4. 可疑缺边候选：**同前缀族内**、语义上"该指向"却没连的（给出候选供人/LLM 复核）
 *   5. 学段倒挂：前置的 level 比自身更靠后（如小学节点依赖高中节点）
 *   6. 统计：层级深度分布、skill 占比、边密度
 *
 * 用法：node --import tsx packages/backend/scripts/knowledge-diagnose.ts [subject]
 */
import { loadBuiltinKnowledge, collectPrerequisites, type BuiltinKnowledgeGraph } from "../src/services/builtin-knowledge-service.js";

const LEVEL_ORDER: Record<string, number> = {
  elementary: 0,
  "middle-school": 1,
  "high-school": 2,
};

function levelRank(level: string | undefined): number {
  return LEVEL_ORDER[level ?? ""] ?? 9;
}

/** id 的"族前缀"：math.ms.fraction-div → math.ms.fraction（去掉最后一段）。 */
function familyOf(id: string): string {
  const segs = id.split(".");
  return segs.length > 2 ? segs.slice(0, -1).join(".") : id;
}

function main(graph: BuiltinKnowledgeGraph, subject: string): void {
  const nodes = [...graph.nodes.values()];
  const outDeg = (id: string): number => (graph.prerequisites.get(id) ?? []).length;
  const inDeg = (id: string): number => (graph.dependents.get(id) ?? []).length;

  console.log("=".repeat(60));
  console.log(`内置依赖图结构诊断 — 学科 ${subject}`);
  console.log("=".repeat(60));
  console.log(`节点 ${nodes.length}，边 ${nodes.reduce((a, n) => a + outDeg(n.id), 0)}`);
  const byType: Record<string, number> = {};
  for (const n of nodes) byType[n.type] = (byType[n.type] ?? 0) + 1;
  console.log(`类型：concept ${byType.concept ?? 0} / skill ${byType.skill ?? 0}（skill 占 ${(((byType.skill ?? 0) / nodes.length) * 100).toFixed(0)}%）`);
  const byLevel: Record<string, number> = {};
  for (const n of nodes) byLevel[n.level ?? "?"] = (byLevel[n.level ?? "?"] ?? 0) + 1;
  console.log(`学段：${JSON.stringify(byLevel)}`);

  // 1. 无前置
  const noPrereq = nodes.filter((n) => outDeg(n.id) === 0);
  console.log(`\n【1】无前置节点 ${noPrereq.length} 个（${((noPrereq.length / nodes.length) * 100).toFixed(0)}%）`);
  const elementaryNoPrereq = noPrereq.filter((n) => levelRank(n.level) === 0);
  console.log(`  其中小学段 ${elementaryNoPrereq.length} 个（小学基础多，属正常）`);
  const upperNoPrereq = noPrereq.filter((n) => levelRank(n.level) > 0);
  console.log(`  初中/高中段 ${upperNoPrereq.length} 个（**这些最可疑，通常应有前置**）:`);
  for (const n of upperNoPrereq) {
    console.log(`    [${n.type}] ${n.name}  (${n.id}, ${n.level}, 入度${inDeg(n.id)})`);
  }

  // 2. 孤立
  const isolated = nodes.filter((n) => outDeg(n.id) === 0 && inDeg(n.id) === 0);
  console.log(`\n【2】孤立节点（无进无出）${isolated.length} 个`);
  for (const n of isolated) console.log(`    ${n.name} (${n.id})`);

  // 3. 学段倒挂
  console.log("\n【3】学段倒挂（前置比自身学段更靠后，通常是错边）");
  let inversions = 0;
  for (const n of nodes) {
    for (const pid of graph.prerequisites.get(n.id) ?? []) {
      const p = graph.nodes.get(pid);
      if (!p) continue;
      if (levelRank(p.level) > levelRank(n.level)) {
        inversions++;
        console.log(`    ${n.name}(${n.level}) → 依赖 ${p.name}(${p.level})`);
      }
    }
  }
  if (inversions === 0) console.log("    无");

  // 4. skill 族断档：同族里既有 concept 又有 skill 才算是"配对"；只有 concept 无 skill 的族
  console.log("\n【4】concept 族缺配对 skill（同族内 concept 有、skill 无）");
  const familyType = new Map<string, Set<string>>();
  const familyNodes = new Map<string, typeof nodes>();
  for (const n of nodes) {
    const fam = familyOf(n.id);
    if (!familyType.has(fam)) familyType.set(fam, new Set());
    familyType.get(fam)!.add(n.type);
    if (!familyNodes.has(fam)) familyNodes.set(fam, []);
    familyNodes.get(fam)!.push(n);
  }
  const conceptOnlyFamilies: string[] = [];
  for (const [fam, types] of familyType) {
    if (types.has("concept") && !types.has("skill") && (familyNodes.get(fam)?.length ?? 0) >= 1) {
      conceptOnlyFamilies.push(fam);
    }
  }
  console.log(`    共 ${conceptOnlyFamilies.length} 个族只有 concept 没有 skill：`);
  for (const fam of conceptOnlyFamilies.slice(0, 40)) {
    const names = (familyNodes.get(fam) ?? []).map((n) => n.name).join("、");
    console.log(`      ${fam}: ${names}`);
  }
  if (conceptOnlyFamilies.length > 40) console.log(`      ...还有 ${conceptOnlyFamilies.length - 40} 个族`);

  // 5. 同族内"疑似该连未连"的边候选（确定性启发式，供 LLM 复核）
  console.log("\n【5】疑似缺边候选：同名族内互为前后、却没连边");
  const candidates: string[] = [];
  for (const [, members] of familyNodes) {
    if (members.length < 2) continue;
    for (const a of members) {
      for (const b of members) {
        if (a.id === b.id) continue;
        // 同族内：A 的出边里没有 B，但 B 是 concept/skill 且名字相关的组合
        const has = (graph.prerequisites.get(a.id) ?? []).includes(b.id);
        if (has) continue;
        // 只在"名字有明显从属关系"时提示（如「分数除法」vs「分数乘法」不提示；「分数」vs「分数除法」提示）
        if (b.name.length >= 2 && a.name.startsWith(b.name) && a.name !== b.name) {
          candidates.push(`    ${a.name}(${a.id}) 可能应依赖 ${b.name}(${b.id})`);
        }
      }
    }
  }
  console.log(`    候选 ${candidates.length} 条（前缀从属启发，需人工/LLM 复核）:`);
  for (const c of candidates.slice(0, 30)) console.log(c);
  if (candidates.length > 30) console.log(`    ...还有 ${candidates.length - 30} 条`);

  // 6. 深度分布
  console.log("\n【6】依赖链深度分布（按最大前置深度）");
  const depthHist: Record<number, number> = {};
  for (const n of nodes) {
    const hits = collectPrerequisites(graph, n.id, { depth: 10 });
    const d = hits.length > 0 ? Math.max(...hits.map((h) => h.depth)) : 0;
    depthHist[d] = (depthHist[d] ?? 0) + 1;
  }
  const keys = Object.keys(depthHist).map(Number).sort((a, b) => a - b);
  for (const k of keys) console.log(`    depth ${k}: ${depthHist[k]} 个节点`);
}

const subject = process.argv[2] ?? "mathematics";
const graph = await loadBuiltinKnowledge();
if (!graph) {
  console.error("找不到内置知识目录");
  process.exit(1);
}
// 过滤到指定学科的文件
const kept = graph.files.filter((f) => f.subject === subject);
const sub = {
  files: kept,
  nodes: new Map([...graph.nodes].filter(([id]) => kept.some((f) => f.nodes.some((n) => n.id === id)))),
  prerequisites: graph.prerequisites,
  dependents: graph.dependents,
  fileOf: graph.fileOf,
};
main(sub as BuiltinKnowledgeGraph, subject);
