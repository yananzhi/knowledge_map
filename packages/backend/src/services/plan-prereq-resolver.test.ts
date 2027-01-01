/**
 * plan-prereq-resolver.test.ts — 建计划前置的**确定性来源**单测。
 *
 * 锁住三档规则（图里有 / 图里零前置 / 图里没有），以及"多义不下结论"。
 * 这些规则是"隐式前置探测"能否落地的核心：图覆盖的学科必须与图一致，
 * 图没覆盖的必须保留 LLM 自推（不能因为查不到就把前置清空）。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  resolvePlanPrerequisitesFromGraph,
  resolvePlanPrerequisites,
} from "./plan-prereq-resolver.js";
import {
  loadBuiltinKnowledge,
  buildKnowledgeGraph,
  type KnowledgeFile,
} from "./builtin-knowledge-service.js";
import type { PlanPrerequisite } from "@knowledge-world/shared";

function llmPrereq(concept: string): PlanPrerequisite {
  return { id: concept, concept, ref: null, probe_type: "chat", status: "pending" } as PlanPrerequisite;
}

/** 造一个最小图，避免依赖真实数据的具体内容。 */
function miniGraph(): ReturnType<typeof buildKnowledgeGraph> {
  const file: KnowledgeFile = {
    file: "mathematics/mini.yaml",
    subject: "mathematics",
    level: "mini",
    nodes: [
      { id: "m.base", name: "基础概念", type: "concept" },
      { id: "m.mid", name: "中间概念", type: "concept" },
      { id: "m.top", name: "目标概念", type: "concept" },
      { id: "m.lonely", name: "孤立基础节点", type: "concept" },
    ],
    edges: [
      { from: "m.base", to: "m.mid", type: "required" },
      { from: "m.mid", to: "m.top", type: "required" },
      { from: "m.lonely", to: "m.top", type: "helpful" },
    ],
  };
  return buildKnowledgeGraph([file]);
}

describe("resolvePlanPrerequisitesFromGraph", () => {
  const graph = miniGraph();

  it("撤回等积技巧后，不能把自然句中的普通三角形面积当成建计划目标", () => {
    const old = buildKnowledgeGraph([{
      file: "math.yaml", subject: "mathematics", level: "elementary",
      nodes: [{ id: "area", name: "三角形的面积", type: "concept" }], edges: [],
    }]);
    const result = resolvePlanPrerequisitesFromGraph(old, "同底等高的三角形面积相等", [llmPrereq("三角形的面积")]);
    assert.equal(result.source, "graph-absent");
    assert.equal(result.prerequisites[0]?.concept, "三角形的面积");
  });

  it("图命中 → 图的前置在前，且**并集**保留 LLM 的额外发现", () => {
    const r = resolvePlanPrerequisitesFromGraph(graph, "目标概念", [llmPrereq("LLM额外发现的")]);
    assert.equal(r.source, "builtin-graph");
    assert.equal(r.matchedNodeId, "m.top");
    const names = r.prerequisites.map((p) => p.concept);
    // 图的前置必在
    assert.ok(names.includes("中间概念"), "图给的 required 必须在");
    assert.ok(names.includes("孤立基础节点"), "图给的 helpful 必须在");
    // LLM 的额外发现补在后（不抹掉合法前置——图只是"已登记"的一部分，不是完备集合）
    assert.ok(names.includes("LLM额外发现的"), "LLM 自推中图没提到的应补在后");
    assert.equal(names[0], "中间概念", "图的前置应排在最前（权威优先）");
    assert.equal(r.llmExtras, 1);
  });

  it("并集去重：LLM 重复图里已有的概念不会产生重复条目", () => {
    const r = resolvePlanPrerequisitesFromGraph(graph, "目标概念", [
      llmPrereq("中间概念"),
      llmPrereq("孤立基础节点"),
    ]);
    const names = r.prerequisites.map((p) => p.concept);
    assert.equal(names.filter((n) => n === "中间概念").length, 1);
    assert.equal(names.filter((n) => n === "孤立基础节点").length, 1);
    assert.equal(r.llmExtras, 0);
  });

  it("required 排在 helpful 前面（学习顺序）", () => {
    const r = resolvePlanPrerequisitesFromGraph(graph, "目标概念", []);
    const names = r.prerequisites.map((p) => p.concept);
    assert.equal(names[0], "中间概念", "required 应先于 helpful");
    assert.ok(names.includes("孤立基础节点"), "helpful 也应保留（建议一起学）");
  });

  it("includeHelpful=false → 只回 required", () => {
    const r = resolvePlanPrerequisitesFromGraph(graph, "目标概念", [], { includeHelpful: false });
    assert.deepEqual(r.prerequisites.map((p) => p.concept), ["中间概念"]);
  });

  it("基础节点（图里有、零前置）→ 空数组，且不允许 LLM 自推顶上来", () => {
    const r = resolvePlanPrerequisitesFromGraph(graph, "孤立基础节点", [llmPrereq("编造的前置")]);
    assert.equal(r.source, "graph-base");
    assert.deepEqual(r.prerequisites, [], "基础节点必须为空——保留 LLM 自推等于纵容编造");
  });

  it("图里没有 → 保留 LLM 自推（B 类场景）", () => {
    const r = resolvePlanPrerequisitesFromGraph(graph, "完全不存在的知识点", [llmPrereq("函数"), llmPrereq("极限")]);
    assert.equal(r.source, "graph-absent");
    assert.deepEqual(r.prerequisites.map((p) => p.concept), ["函数", "极限"]);
  });

  it("多义（多个候选）→ 不下结论，保留 LLM 自推", () => {
    const amb = buildKnowledgeGraph([{
      file: "mathematics/amb.yaml",
      subject: "mathematics",
      level: "amb",
      nodes: [
        { id: "a.one", name: "重复名", type: "concept" },
        { id: "a.two", name: "重复名", type: "concept" },
      ],
      edges: [],
    }]);
    const r = resolvePlanPrerequisitesFromGraph(amb, "重复名", [llmPrereq("LLM给的前置")]);
    assert.equal(r.source, "graph-absent");
    assert.deepEqual(r.prerequisites.map((p) => p.concept), ["LLM给的前置"]);
  });

  it("图不可用（null）→ 返回 graph-unavailable 并保留 LLM 结果（不阻断建计划）", () => {
    const r = resolvePlanPrerequisitesFromGraph(null, "任意", [llmPrereq("函数")]);
    assert.equal(r.source, "graph-unavailable");
    assert.deepEqual(r.prerequisites.map((p) => p.concept), ["函数"]);
  });

  it("maxItems 生效（防计划膨胀）", () => {
    const r = resolvePlanPrerequisitesFromGraph(graph, "目标概念", [], { maxItems: 1 });
    assert.equal(r.prerequisites.length, 1);
  });
});

describe("resolvePlanPrerequisites（真实内置图）", () => {
  it("真实图：密度能找到体积和除法，无需先算圆柱体积", async () => {
    const r = await resolvePlanPrerequisites("密度", []);
    assert.equal(r.source, "builtin-graph");
    assert.equal(r.matchedNodeId, "phys.ms.mass.density");
    const names = r.prerequisites.map((p) => p.concept);
    assert.ok(names.includes("正比例"));
    assert.ok(names.includes("体积与容积"));
    assert.ok(names.includes("小数除法"));
    assert.ok(!names.includes("圆柱的体积"));
  });

  it("真实图：分子热运动可从扩散观察直接开始", async () => {
    const r = await resolvePlanPrerequisites("分子热运动", []);
    assert.equal(r.source, "graph-base");
    assert.deepEqual(r.prerequisites, []);
  });

  it("真实图：结合温度解释分子热运动时，找得到两项前置", async () => {
    const r = await resolvePlanPrerequisites("温度与分子热运动的关系", []);
    assert.equal(r.source, "builtin-graph");
    assert.deepEqual(r.prerequisites.map((item) => item.concept).sort(), ["分子热运动", "温度与温标"]);
  });

  it("真实图：空间向量可以直接查到，也可进入坐标运算", async () => {
    const intro = await resolvePlanPrerequisites("空间向量", []);
    assert.equal(intro.matchedNodeId, "math-hs-spatial-vector-concept");
    const coordinates = await resolvePlanPrerequisites("空间向量的坐标与运算", []);
    assert.ok(coordinates.prerequisites.some((item) => item.concept === "空间向量"));
  });

  it("真实图：微积分（未收录）→ 保留 LLM 自推", async () => {
    const r = await resolvePlanPrerequisites("微积分", [llmPrereq("极限"), llmPrereq("导数")]);
    assert.equal(r.source, "graph-absent");
    assert.deepEqual(r.prerequisites.map((p) => p.concept), ["极限", "导数"]);
  });

  it("每条前置条目都符合 PlanPrerequisite 形状（id/concept/probe_type/status）", async () => {
    const graph = await loadBuiltinKnowledge();
    assert.ok(graph);
    const r = resolvePlanPrerequisitesFromGraph(graph!, "一元二次方程解法", []);
    assert.ok(r.prerequisites.length > 0);
    for (const p of r.prerequisites) {
      assert.equal(p.id, p.concept, "id 与 concept 同名（复用合并按 id 对齐）");
      assert.equal(p.probe_type, "chat");
      assert.equal(p.status, "pending");
    }
  });
});

/**
 * 命名变体归一（**基线实测驱动**）：LLM 给计划起的 goal_concept 常与图里的节点名差一两个虚词，
 * 导致精确匹配失败、回填失效。矩阵实测样例：
 *   "一元一次方程的解法" vs 图 "一元一次方程解法"
 *   "圆的周长和面积"     vs 图 "圆的周长与面积"
 */
describe("resolvePlanPrerequisites：LLM 命名变体也能命中图", () => {
  const cases: Array<[string, string, string]> = [
    ["一元一次方程的解法", "math.ms.equation.linear-one", "最小公倍数"],
    ["一元二次方程的解法", "math.ms.equation.quadratic-one", "完全平方公式"],
    ["圆的周长和面积", "math.ms.circle-perimeter-area", "整数除法计算"],
    ["学习分数乘法", "math.ms.fraction-mul", "倒数"],
    ["相似三角形", "math.ms.triangle-similar", "全等三角形"],
  ];
  for (const [variant, expectId, expectPrereq] of cases) {
    it(`「${variant}」→ 命中 ${expectId} 且含「${expectPrereq}」`, async () => {
      const r = await resolvePlanPrerequisites(variant, []);
      assert.equal(r.source, "builtin-graph", `应命中图，实际 source=${r.source}`);
      assert.equal(r.matchedNodeId, expectId);
      assert.ok(
        r.prerequisites.some((p) => p.concept === expectPrereq),
        `前置应含「${expectPrereq}」，实际=[${r.prerequisites.map((p) => p.concept).join("、")}]`,
      );
    });
  }

  it("图里确实没有的概念仍然走 LLM 自推（归一不能把不存在的概念硬塞进图）", async () => {
    const r = await resolvePlanPrerequisites("定积分", [llmPrereq("极限"), llmPrereq("导数")]);
    assert.equal(r.source, "graph-absent");
    assert.deepEqual(r.prerequisites.map((p) => p.concept), ["极限", "导数"]);
  });
});
