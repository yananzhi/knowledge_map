import assert from "node:assert/strict";
import { it } from "node:test";
import {
  findKnowledgeNodes, loadBuiltinKnowledge, type BuiltinKnowledgeGraph,
} from "../services/builtin-knowledge-service.js";
import { resolvePlanPrerequisitesFromGraph } from "../services/plan-prereq-resolver.js";
import type { CaseResult } from "../test-cases/_runner/run-case.js";
import { runRealCaseAndSaveOnPass, SkipCaseError, type RealMode } from "./_helpers.js";
import { allAiText, allToolCalls, GRAPH_MISS_MARKER, PREREQ_TOOL, readLatestPlan } from "./_prereq-graph-helpers.js";

const stage = process.env.MATH_S01_STAGE ?? "current";
const baseline = stage === "before" || stage === "rollback";
const additions = [
  { id: "math-ms-equal-area-triangles", name: "等积变形：同底等高判等积", parent: "math-ms-triangle-area" },
  { id: "math-ms-addition-elimination", name: "加减消元法", parent: "math.ms.equation.linear-one" },
  { id: "math-ms-substitution-elimination", name: "代入消元法", parent: "math.ms.equation.linear-one" },
  { id: "math-hs-shifted-sum", name: "错位相减法求数列和", parent: "math.hs.sequence.geometric-sum" },
] as const;
const [area, addition, substitution, shifted] = additions;
const scenarios = {
  b: [addition.id],
  a: [area.id, area.parent, "phys-hs-vt-displacement"],
  natural: [],
  app: ["math.ms.equation.system-two-app", substitution.id],
  c: [shifted.parent, shifted.id],
  d: ["math.ms.completing-square", "math.ms.vertex-form"],
  reverse: [substitution.id],
  "area-control": [area.parent],
};

function checkSnapshot(graph: BuiltinKnowledgeGraph): void {
  const edges = graph.files.flatMap(file => file.edges);
  if (stage !== "current") {
    assert.deepEqual([graph.nodes.size, edges.length], baseline ? [618, 1158] : [622, 1162]);
  }
  for (const { id, name, parent } of additions) {
    assert.equal(graph.nodes.has(id), !baseline, id);
    assert.equal(findKnowledgeNodes(graph, name).exact?.id, baseline ? undefined : id, name);
    if (!baseline) {
      const required = edges.filter(e => e.to === id && e.type === "required");
      assert.deepEqual(required.map(e => e.from), [parent], name);
    }
  }
  // A/B/C 的新方法不得经间接路径反过来限制普通目标；工具的 depth 有上限。
  const seen = new Set<string>();
  const queue = [area.parent, "phys-hs-vt-displacement", "math.ms.equation.system-two-app", shifted.parent];
  const parents = new Map<string, string[]>();
  for (const { from, to, type } of edges) {
    if (type !== "required") continue;
    const ids = parents.get(to) ?? [];
    ids.push(from);
    parents.set(to, ids);
  }
  for (const id of queue) {
    if (seen.has(id)) continue;
    seen.add(id);
    queue.push(...parents.get(id) ?? []);
  }
  for (const { id } of additions) assert.ok(!seen.has(id), `普通路线误拦：${id}`);
}

async function checkPlan(graph: BuiltinKnowledgeGraph, result: CaseResult, reverse: boolean): Promise<void> {
  const calls = allToolCalls(result);
  assert.ok(calls.some(c => c.tool_name === "create_learning_plan" && c.result === "success"), "未成功创建计划");
  const plan = await readLatestPlan(result);
  assert.ok(plan?.goal_concept, "缺少落盘计划或目标");
  const target = reverse ? substitution : addition;
  const alternative = reverse ? /加减消元|加减法/ : /代入消元|代入法/;
  assert.match(plan.goal_concept, reverse ? /代入消元/ : /加减消元/);
  const names = plan.prerequisites.map(p => p.concept);
  const resolved = resolvePlanPrerequisitesFromGraph(graph, plan.goal_concept, []);
  console.log("[S01-plan]", JSON.stringify({ goal: plan.goal_concept, names, source: resolved.source, id: resolved.matchedNodeId }));
  assert.equal(resolved.source, baseline ? "graph-absent" : "builtin-graph");
  assert.equal(resolved.matchedNodeId, baseline ? null : target.id);
  assert.ok(names.length > 0, "未保存任何前置");
  if (!baseline) assert.ok(names.includes("一元一次方程解法"), "计划未落入直接前置");
  assert.ok(!names.some(n => alternative.test(n)), "计划把另一种消元法列为前置");
  assert.ok(!plan.concepts.some(c => c.is_prerequisite && alternative.test(c.concept)), "概念骨架误列另一种消元法为前置");
}

async function verify(key: string, targets: readonly string[], graph: BuiltinKnowledgeGraph, result: CaseResult): Promise<void> {
  assert.equal(result.mode, "real");
  const queries = allToolCalls(result).filter(c => c.tool_name === PREREQ_TOOL);
  const reply = allAiText(result);
  // SSE 不透传知识工具的 data。按本轮实参在同一快照定位，交叉验证工具实际返回的目标名和前置。
  const hits = new Set<string>();
  const misses = new Set<string>();
  for (const call of queries) {
    const query = String(call.args.concept ?? "");
    const node = findKnowledgeNodes(graph, query).exact;
    const display = call.display ?? "";
    if (call.result === "success" && node && display.includes(`「${node.name}」`)) {
      hits.add(node.id);
      const added = additions.find(n => n.id === node.id);
      if (added) assert.ok(display.includes(`【必须先学】${graph.nodes.get(added.parent)?.name}`), display);
    }
    if (call.result === "error" && !node && display.includes(GRAPH_MISS_MARKER)) misses.add(query);
  }
  console.log("[S01]", JSON.stringify({
    stage, key, queries: queries.map(c => c.args.concept), hits: [...hits], misses: [...misses],
    reply: reply.slice(-350),
  }));
  assert.ok(reply.trim(), "没有回复");
  assert.ok(queries.length, "未查前置");
  if (key === "b" || key === "reverse") await checkPlan(graph, result, key === "reverse");
  for (const id of targets) {
    const added = additions.find(n => n.id === id);
    if (baseline && added) {
      assert.ok(misses.has(added.name), `未观测到原名未收录：${added.name}`);
    } else {
      assert.ok(hits.has(id), `未命中：${id}`);
    }
  }
  if (key === "natural") {
    assert.match(reply, /等高|高相等|高相同|同高|平行/);
    if (!baseline) assert.ok(hits.has(area.id), "自然问法未命中等积技巧");
  }
  if (key === "area-control") {
    const phrase = "同底等高三角形等积";
    for (const [query, id] of [["三角形面积", area.parent], [phrase, area.id]] as const) {
      if (baseline && id === area.id) {
        assert.ok(misses.has(query), "撤回后未观察到等积别名未收录");
      } else {
        assert.ok(queries.some(c => c.args.concept === query && c.result === "success"
          && c.display?.includes(`「${graph.nodes.get(id)?.name}」`)), "未按原词命中：" + query);
      }
    }
  }
  if (key === "d") {
    assert.match(reply.replace(/[−–]/g, "-"), /-\s*25|负二十五/);
    assert.match(reply, /[xｘ]\s*[=＝]\s*0|左端点|取\s*0/);
  }
}

for (const [key, targets] of Object.entries(scenarios)) {
  const id = "math-s01-" + key;
  it("real: " + id, { timeout: 900_000 }, async t => {
    const realMode = (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode;
    if (stage !== "current") assert.equal(realMode, baseline ? "force-real" : "force-real-and-record");
    const graph = await loadBuiltinKnowledge();
    assert.ok(graph);
    checkSnapshot(graph);
    try {
      await runRealCaseAndSaveOnPass(id, { realMode }, result => verify(key, targets, graph, result));
    } catch (err) {
      if (err instanceof SkipCaseError && stage === "current") return t.skip(err.message);
      throw err;
    }
  });
}
