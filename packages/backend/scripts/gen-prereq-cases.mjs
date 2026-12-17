/**
 * gen-prereq-cases.mjs —— 生成「前置内容正确性」抽样用例（批量，进 CI）。
 *
 * 思路（用户要求"尽量多补"）：
 *   把数学依赖图里的节点按**分层抽样**铺成 N 个真实 LLM 用例，每个用例让 Agent
 *   回答"学 X 之前必须先会什么"。Agent 走 get_learning_prerequisites 工具（已修好），
 *   断言它**如实转述工具返回的前置**（而不是自己猜）。
 *
 * 为什么这样做能测"前置内容正确性"：
 *   · 工具返回的前置来自内置依赖图 ⇒ 断言"回复里出现工具给的前置名"
 *     等价于断言"依赖图里 X 的前置是这些" —— 数据被改错，录制失配 / 断言失败。
 *   · 录制 (`recorded-responses.json`) 走 header_hash 判定（工具集+schema），
 *     prompt 文案变化不影响回放 ⇒ **能进 CI 且 0 token 复跑**。
 *
 * 抽样策略：按 depth（距最基础节点的层数）分层，每层尽量多取，覆盖
 *   最基础节点 / 中层 / 顶层；学科内各主题族都要有代表。
 *
 * 用法：node --import tsx packages/backend/scripts/gen-prereq-cases.mjs [--count 40]
 */
import fs from "node:fs";
import path from "node:path";
import { loadBuiltinKnowledge, collectPrerequisites } from "../src/services/builtin-knowledge-service.js";

const args = process.argv.slice(2);
const getArg = (f, d) => { const i = args.indexOf(f); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const COUNT = Number(getArg("--count", "40"));
const SUBJECT = getArg("--subject", "mathematics");
const CASE_START = Number(getArg("--start", "200"));

const graph = await loadBuiltinKnowledge();
if (!graph) { console.error("找不到内置知识目录"); process.exit(1); }

const nodes = [...graph.nodes.values()].filter((n) => (graph.fileOf.get(n.id) ?? "").startsWith(SUBJECT));

/** 计算每节点"到最基础节点的最大深度"（用作分层依据）。 */
function depthOf(id) {
  const hits = collectPrerequisites(graph, id, { depth: 12 });
  return hits.length === 0 ? 0 : Math.max(...hits.map((h) => h.depth));
}

const withDepth = nodes.map((n) => ({ n, depth: depthOf(n.id) }));
const byDepth = new Map();
for (const e of withDepth) {
  if (!byDepth.has(e.depth)) byDepth.set(e.depth, []);
  byDepth.get(e.depth).push(e.n);
}
const depths = [...byDepth.keys()].sort((a, b) => a - b);

// 分层轮转抽：depth 0,1,2,… 各取一个，循环直到取满 COUNT —— 保证覆盖各层
const picked = [];
{
  let round = 0;
  while (picked.length < COUNT && round < 100) {
    let added = false;
    for (const dep of depths) {
      const pool = byDepth.get(dep);
      if (round < pool.length) {
        picked.push({ node: pool[round], depth: dep });
        added = true;
        if (picked.length >= COUNT) break;
      }
    }
    if (!added) break;
    round++;
  }
}

const casesDir = path.resolve("packages/backend/src/test-cases");
const created = [];
for (const [i, { node, depth }] of picked.entries()) {
  const id = `${CASE_START + i}-prereq-sample-${node.id.split(".").pop()}`;
  const dir = path.join(casesDir, id);
  // 问题措辞做成"要求给前置"，确保命中工具的触发条件
  const question = `我想学「${node.name}」，在这之前需要先掌握哪些知识？请依据内置依赖树回答。`;
  const caseJson = {
    id,
    name: `前置内容抽样：${node.name}（depth ${depth}）`,
    description: `Removal-test sampling: agent must report the prerequisites of ${node.name} from the built-in graph via get_learning_prerequisites.`,
    mode: "real",
    steps: [{ user_message: question, selected_node_id: "math" }],
  };
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "case.json"), JSON.stringify(caseJson, null, 2) + "\n", "utf8");
  created.push({ id, name: node.name, nodeId: node.id, depth });
}

console.log(`已生成 ${created.length} 个抽样用例（目录前缀 ${CASE_START}）:\n`);
for (const c of created) console.log(`  ${c.id}  ${c.name} (depth ${c.depth})`);
fs.writeFileSync(path.join(casesDir, `_prereq-sample-index-${CASE_START}.json`), JSON.stringify(created, null, 2) + "\n", "utf8");
console.log(`\n索引: packages/backend/src/test-cases/_prereq-sample-index-${CASE_START}.json`);
