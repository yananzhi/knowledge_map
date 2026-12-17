/**
 * graph-layout.test.ts — computeNodeDepths / hasCycle 的纯函数单测。
 * 风格仿照 search-open-target.test.ts（表驱动 + 中文用例名）。
 */
import { describe, it, expect } from "vitest";
import { computeNodeDepths, hasCycle } from "./graph-layout.js";
import type { DepEdge, DepNode } from "../../services/api/dependency-graph.js";

function node(id: string): DepNode {
  return { id, name: id, type: "concept" };
}

function edge(from: string, to: string, type: DepEdge["type"] = "required"): DepEdge {
  return { from, to, type };
}

describe("computeNodeDepths", () => {
  it("空图返回空 Map", () => {
    expect(computeNodeDepths([], []).size).toBe(0);
  });

  it("链式 加法→乘法→除法 depth 为 0/1/2", () => {
    const depths = computeNodeDepths(
      [node("add"), node("mul"), node("div")],
      [edge("add", "mul"), edge("mul", "div")],
    );
    expect(depths.get("add")).toBe(0);
    expect(depths.get("mul")).toBe(1);
    expect(depths.get("div")).toBe(2);
  });

  it("菱形 DAG：汇点取最长路，同层节点同深度", () => {
    const depths = computeNodeDepths(
      [node("add"), node("mul"), node("frac"), node("frac-mul")],
      [edge("add", "mul"), edge("add", "frac"), edge("mul", "frac-mul"), edge("frac", "frac-mul")],
    );
    expect(depths.get("add")).toBe(0);
    expect(depths.get("mul")).toBe(1);
    expect(depths.get("frac")).toBe(1);
    expect(depths.get("frac-mul")).toBe(2);
  });

  it("悬空边忽略，不影响 depth", () => {
    const depths = computeNodeDepths([node("a"), node("b")], [edge("a", "ghost"), edge("ghost", "b")]);
    expect(depths.get("a")).toBe(0);
    expect(depths.get("b")).toBe(0);
  });

  it("孤立节点 depth 为 0", () => {
    const depths = computeNodeDepths([node("solo")], []);
    expect(depths.get("solo")).toBe(0);
  });
});

describe("hasCycle", () => {
  it("空图无环", () => {
    expect(hasCycle([], [])).toBe(false);
  });

  it("链式无环", () => {
    expect(hasCycle(
      [node("a"), node("b"), node("c")],
      [edge("a", "b"), edge("b", "c")],
    )).toBe(false);
  });

  it("A→B→C→A 有环", () => {
    expect(hasCycle(
      [node("a"), node("b"), node("c")],
      [edge("a", "b"), edge("b", "c"), edge("c", "a")],
    )).toBe(true);
  });

  it("自环算环", () => {
    expect(hasCycle([node("a")], [edge("a", "a")])).toBe(true);
  });

  it("悬空边不算环", () => {
    expect(hasCycle([node("a")], [edge("a", "ghost"), edge("ghost", "a")])).toBe(false);
  });
});
