/**
 * knowledge-suspects.ts — 内置依赖图的「可疑边」筛查（零 LLM，产复核清单）。
 *
 * 已修的确定性缺陷（方向整体反向、学段倒挂、环、重复概念、helpful 误标）之外，
 * 还剩一类只能**语义判断**的怀疑对象：跨话题的"桥边"。本脚本把它们筛出来，
 * 缩小 LLM/人工复核的范围（207 个节点、266 条边逐条看不现实）。
 *
 * 判据（两条同时满足才算可疑）：
 *   1. 两端节点名**无 2-gram 重合**（词面上毫无关系）
 *   2. 去掉该边后两端**不连通**（它是连接两个话题簇的唯一通路）
 *      —— 唯一通路一旦连错，"学 X 要先学 Y"就会把学生引到错误的领域
 *
 * ⚠️ 本脚本只**筛查**，不判定对错：列表里大部分是名称不重合但语义正确的前置
 *（如 `顶点式 → 配方法`、`方差 → 平均数中位数众数`）。是否真错，需 LLM/人工复核。
 *
 * 用法：node --import tsx packages/backend/scripts/knowledge-suspects.ts [subject]
 */
import { loadBuiltinKnowledge } from "../src/services/builtin-knowledge-service.js";

const subject = process.argv[2] ?? "mathematics";

function bigrams(s: string): Set<string> {
  const out = new Set<string>();
  const t = s.replace(/[（()）·、，,]/g, "");
  for (let i = 0; i < t.length - 1; i++) out.add(t.slice(i, i + 2));
  return out;
}

function overlap(a: string, b: string): number {
  const A = bigrams(a);
  const B = bigrams(b);
  let n = 0;
  for (const g of A) if (B.has(g)) n++;
  return n;
}

const g = await loadBuiltinKnowledge();
if (!g) {
  console.error("找不到内置知识目录");
  process.exit(1);
}
const isSubject = (id: string): boolean => (g.fileOf.get(id) ?? "").startsWith(subject);
const nodes = [...g.nodes.values()].filter((n) => isSubject(n.id));

// 无向邻接（只在本学科内）
const adj = new Map<string, string[]>();
for (const [from, list] of g.prerequisites) {
  if (!isSubject(from)) continue;
  for (const to of list) {
    if (!isSubject(to)) continue;
    if (!adj.has(from)) adj.set(from, []);
    if (!adj.has(to)) adj.set(to, []);
    adj.get(from)!.push(to);
    adj.get(to)!.push(from);
  }
}

/** 去掉 from→to 这条边后，from 还能到 to 吗？ */
function stillConnected(from: string, to: string): boolean {
  const seen = new Set([from]);
  const q = [from];
  while (q.length > 0) {
    const cur = q.shift()!;
    for (const nx of adj.get(cur) ?? []) {
      if (cur === from && nx === to) continue; // 跳过这条边
      if (nx === to) return true;
      if (!seen.has(nx)) { seen.add(nx); q.push(nx); }
    }
  }
  return false;
}

const suspects: { from: string; to: string; fromName: string; toName: string; fromLevel: string; toLevel: string }[] = [];
for (const [from, list] of g.prerequisites) {
  if (!isSubject(from)) continue;
  const A = g.nodes.get(from);
  if (!A) continue;
  for (const to of list) {
    if (!isSubject(to)) continue;
    const B = g.nodes.get(to);
    if (!B) continue;
    if (overlap(A.name, B.name) > 0) continue;
    if (stillConnected(from, to)) continue;
    suspects.push({
      from, to,
      fromName: A.name, toName: B.name,
      fromLevel: A.level ?? "?", toLevel: B.level ?? "?",
    });
  }
}

suspects.sort((a, b) => a.fromName.localeCompare(b.fromName, "zh"));
console.log(`学科 ${subject}：${nodes.length} 个节点，可疑桥边 ${suspects.length} 条（需 LLM/人工复核，非自动判错）\n`);
for (const s of suspects) {
  console.log(`  ${s.fromName}(${s.fromLevel}) → ${s.toName}(${s.toLevel})   [${s.from} → ${s.to}]`);
}
