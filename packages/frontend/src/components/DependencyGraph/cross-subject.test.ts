// 前端只有 vitest 一个测试入口（`test` 脚本 = `vitest run`）。本文件原先从 `node:test` 引入
// describe/it，vitest 能收集到文件却找不到自己的用例，整个文件报 "No test suite found" ——
// 等于这个测试从落地起就没跑过。断言继续用 `node:assert/strict`（在 vitest 下可正常运行）。
import { describe, it } from "vitest";
import assert from "node:assert/strict";
import {
  buildCrossSubjectLayer,
  isCrossSubjectEdge,
  isSubjectNodeId,
  subjectFileOf,
  subjectLabel,
  subjectNodeId,
  subjectOf,
  type ExternalNode,
} from "./cross-subject.js";
import type { DepEdge, DepNode } from "../../services/api/dependency-graph.js";

const PHYS: DepNode[] = [
  { id: "phys.work", name: "功", type: "concept" },
  { id: "phys.vt", name: "v-t图像分析", type: "skill" },
];

const EXT: ExternalNode[] = [
  { id: "math.trig", name: "任意角的三角函数", type: "concept", file: "mathematics/mathematics.yaml" },
  { id: "math.graph", name: "函数图像", type: "concept", file: "mathematics/mathematics.yaml" },
  { id: "chem.x", name: "化学节点", type: "concept", file: "chemistry/high-school.yaml" },
];
const extMap = new Map(EXT.map((n) => [n.id, n]));

describe("cross-subject 虚拟节点 id", () => {
  it("虚拟 id 带约定前缀，且可还原文件", () => {
    const id = subjectNodeId("mathematics/mathematics.yaml");
    assert.equal(id, "__subject__mathematics/mathematics.yaml");
    assert.equal(isSubjectNodeId(id), true);
    assert.equal(subjectFileOf(id), "mathematics/mathematics.yaml");
  });

  it("真实节点 id 不会被误判为虚拟节点", () => {
    assert.equal(isSubjectNodeId("phys.hs.math.trig"), false);
    assert.equal(isSubjectNodeId("math.ms.length-unit"), false);
  });

  it("取学科名与显示名", () => {
    assert.equal(subjectOf("mathematics/mathematics.yaml"), "mathematics");
    assert.equal(subjectLabel("mathematics"), "数学");
    assert.equal(subjectLabel("physics"), "物理");
    // 未知学科回退为原名，不崩
    assert.equal(subjectLabel("astronomy"), "astronomy");
  });
});

describe("buildCrossSubjectLayer", () => {
  it("没有跨学科边时不产生虚拟节点（不干扰普通文件）", () => {
    const edges: DepEdge[] = [{ from: "phys.vt", to: "phys.work", type: "required" }];
    const r = buildCrossSubjectLayer(PHYS, edges, extMap);
    assert.deepEqual(r.virtualNodes, []);
    assert.deepEqual(r.virtualEdges, []);
    assert.deepEqual(r.groups, []);
  });

  it("外部前置聚合成一个虚拟节点，并连出虚拟边", () => {
    const edges: DepEdge[] = [
      { from: "math.trig", to: "phys.work", type: "required" },
      { from: "math.graph", to: "phys.work", type: "helpful" },
    ];
    const r = buildCrossSubjectLayer(PHYS, edges, extMap);
    assert.equal(r.virtualNodes.length, 1);
    assert.equal(r.virtualNodes[0]!.id, subjectNodeId("mathematics/mathematics.yaml"));
    assert.match(r.virtualNodes[0]!.name, /数学 · 2 个前置/);
    // 两条外部前置都指向同一个本文件节点 ⇒ 去重成一条虚拟边
    assert.equal(r.virtualEdges.length, 1);
    assert.equal(r.virtualEdges[0]!.to, "phys.work");
    assert.equal(r.virtualEdges[0]!.from, subjectNodeId("mathematics/mathematics.yaml"));
    // 明细里两个数学节点都在（按中文名排序后「函数图像」在前）
    assert.deepEqual(r.groups[0]!.nodes.map((n) => n.name), ["函数图像", "任意角的三角函数"]);
  });

  it("虚拟边方向遵循契约：外部是被引用的前置 ⇒ from 为虚拟节点", () => {
    const edges: DepEdge[] = [{ from: "math.trig", to: "phys.vt", type: "required" }];
    const r = buildCrossSubjectLayer(PHYS, edges, extMap);
    assert.equal(r.virtualEdges[0]!.from, subjectNodeId("mathematics/mathematics.yaml"));
    assert.equal(r.virtualEdges[0]!.to, "phys.vt");
  });

  it("多个学科各自聚合（按学科，不混在一起）", () => {
    const edges: DepEdge[] = [
      { from: "math.trig", to: "phys.work", type: "required" },
      { from: "chem.x", to: "phys.vt", type: "helpful" },
    ];
    const r = buildCrossSubjectLayer(PHYS, edges, extMap);
    assert.equal(r.virtualNodes.length, 2);
    const subjects = r.groups.map((g) => g.subject).sort();
    assert.deepEqual(subjects, ["chemistry", "mathematics"]);
  });

  it("本文件节点之间的边不产生虚拟节点", () => {
    const edges: DepEdge[] = [{ from: "phys.vt", to: "phys.work", type: "required" }];
    const r = buildCrossSubjectLayer(PHYS, edges, extMap);
    assert.equal(r.virtualEdges.length, 0);
  });

  it("指向外部节点的**后置**边也不误当成跨学科前置", () => {
    // 本地是前置、外部是目标 ⇒ 不是"外部前置"，不应产生虚拟边
    const edges: DepEdge[] = [{ from: "phys.work", to: "math.trig", type: "required" }];
    const r = buildCrossSubjectLayer(PHYS, edges, extMap);
    assert.equal(r.virtualEdges.length, 0);
  });

  it("索引里没有的悬空 id 不会被画出来（保持既有的静默忽略语义）", () => {
    const edges: DepEdge[] = [{ from: "ghost.unknown", to: "phys.work", type: "required" }];
    const r = buildCrossSubjectLayer(PHYS, edges, extMap);
    assert.equal(r.virtualNodes.length, 0);
  });
});

describe("isCrossSubjectEdge", () => {
  const localIds = new Set(PHYS.map((n) => n.id));

  it("外部→本地 判为跨学科", () => {
    assert.equal(
      isCrossSubjectEdge({ from: "math.trig", to: "phys.work", type: "required" }, localIds, extMap),
      true,
    );
  });

  it("本地→外部 判为跨学科", () => {
    assert.equal(
      isCrossSubjectEdge({ from: "phys.work", to: "math.trig", type: "required" }, localIds, extMap),
      true,
    );
  });

  it("本地↔本地 不是跨学科", () => {
    assert.equal(
      isCrossSubjectEdge({ from: "phys.vt", to: "phys.work", type: "required" }, localIds, extMap),
      false,
    );
  });

  it("两端都不认识（悬空边）不算跨学科", () => {
    assert.equal(
      isCrossSubjectEdge({ from: "ghost.a", to: "ghost.b", type: "required" }, localIds, extMap),
      false,
    );
  });
});
