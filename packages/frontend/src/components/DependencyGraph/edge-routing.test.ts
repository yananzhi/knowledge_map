/**
 * edge-routing.test.ts — anchorPoints / nearestAnchor / routeEdge 纯函数单测。
 */
import { describe, it, expect } from "vitest";
import { anchorPoints, nearestAnchor, routeEdge, resolvePositions, screenToWorld, fitViewToNodes, duplicateNode, dependencyClosure, BOX_W, BOX_H, ARROW_GAP } from "./edge-routing.js";
import type { BoxPos } from "./edge-routing.js";
import type { DepEdge, DepNode } from "../../services/api/dependency-graph.js";

function node(id: string): DepNode {
  return { id, name: id, type: "concept" };
}

function edge(from: string, to: string, type: DepEdge["type"] = "required"): DepEdge {
  return { from, to, type };
}

describe("anchorPoints", () => {
  it("返回上下左右四个中点", () => {
    const pts = anchorPoints(10, 20);
    expect(pts).toEqual([
      { side: "top", x: 10 + BOX_W / 2, y: 20 },
      { side: "bottom", x: 10 + BOX_W / 2, y: 20 + BOX_H },
      { side: "left", x: 10, y: 20 + BOX_H / 2 },
      { side: "right", x: 10 + BOX_W, y: 20 + BOX_H / 2 },
    ]);
  });
});

describe("nearestAnchor", () => {
  it("右侧的点吸附到 right", () => {
    expect(nearestAnchor(0, 0, 1000, 22).side).toBe("right");
  });

  it("上方的点吸附到 top", () => {
    expect(nearestAnchor(0, 0, 70, -100).side).toBe("top");
  });

  it("下方的点吸附到 bottom", () => {
    expect(nearestAnchor(0, 0, 70, 1000).side).toBe("bottom");
  });

  it("左侧的点吸附到 left", () => {
    expect(nearestAnchor(0, 0, -1000, 22).side).toBe("left");
  });
});

describe("routeEdge", () => {
  it("A 在左：A 右边 → B 左边（终点内缩给箭头留位）", () => {
    const r = routeEdge({ x: 0, y: 0 }, { x: 500, y: 0 });
    expect(r.fromX).toBe(BOX_W);
    expect(r.toX).toBe(500 - ARROW_GAP);
    expect(r.fromY).toBe(r.toY);
  });

  it("A 在右（依赖指向左）：A 左边 → B 右边", () => {
    const r = routeEdge({ x: 500, y: 0 }, { x: 0, y: 0 });
    expect(r.fromX).toBe(500);
    expect(r.toX).toBe(BOX_W + ARROW_GAP);
  });

  it("A 在上：A 下边 → B 上边", () => {
    const r = routeEdge({ x: 0, y: 0 }, { x: 0, y: 500 });
    expect(r.fromY).toBe(BOX_H);
    expect(r.toY).toBe(500 - ARROW_GAP);
  });

  it("A 在下：A 上边 → B 下边", () => {
    const r = routeEdge({ x: 0, y: 500 }, { x: 0, y: 0 });
    expect(r.fromY).toBe(500);
    expect(r.toY).toBe(BOX_H + ARROW_GAP);
  });

  it("对角线按主轴走水平", () => {
    const r = routeEdge({ x: 0, y: 0 }, { x: 400, y: 50 });
    expect(r.fromX).toBe(BOX_W);
    expect(r.toX).toBe(400 - ARROW_GAP);
  });
});

describe("dependencyClosure", () => {
  // 除法 → 乘法 → 加法，另有一条 分数 → 加法（与除法无关）
  const nodes = [node("add"), node("mul"), node("div"), node("frac")];
  const edges = [edge("div", "mul"), edge("mul", "add"), edge("frac", "add")];

  it("null focus 返回 null（不聚焦）", () => {
    expect(dependencyClosure(nodes, edges, null)).toBeNull();
  });

  it("未知节点返回 null", () => {
    expect(dependencyClosure(nodes, edges, "ghost")).toBeNull();
  });

  it("聚焦中间节点：含自身 + 间接前置 + 间接后继，不含无关分支", () => {
    const c = dependencyClosure(nodes, edges, "mul");
    expect(c).not.toBeNull();
    expect([...c!].sort()).toEqual(["add", "div", "mul"]);
    expect(c!.has("frac")).toBe(false);
  });

  it("聚焦叶子：沿反向拿到全部依赖它的节点", () => {
    const c = dependencyClosure(nodes, edges, "add");
    expect([...c!].sort()).toEqual(["add", "div", "frac", "mul"]);
  });

  it("忽略悬空边", () => {
    const c = dependencyClosure([node("a")], [edge("a", "ghost")], "a");
    expect([...c!]).toEqual(["a"]);
  });
});

describe("resolvePositions", () => {
  const auto = new Map<string, BoxPos>([
    ["a", { x: 0, y: 0 }],
    ["b", { x: 100, y: 100 }],
  ]);

  it("无 overrides 返回自动布局", () => {
    expect(resolvePositions(auto, {})).toEqual(auto);
  });

  it("override 覆盖对应节点，其余走自动", () => {
    const pos = resolvePositions(auto, { b: { x: 5, y: 6 } });
    expect(pos.get("a")).toEqual({ x: 0, y: 0 });
    expect(pos.get("b")).toEqual({ x: 5, y: 6 });
  });

  it("未知 id 与非法数字被忽略", () => {
    const pos = resolvePositions(auto, {
      ghost: { x: 1, y: 1 },
      a: { x: Number.NaN, y: 0 },
      b: undefined,
    });
    expect(pos.get("a")).toEqual({ x: 0, y: 0 });
    expect(pos.get("b")).toEqual({ x: 100, y: 100 });
    expect(pos.has("ghost")).toBe(false);
  });
});

describe("screenToWorld", () => {
  it("单位变换下坐标不变", () => {
    expect(screenToWorld(10, 20, { x: 0, y: 0, k: 1 })).toEqual({ x: 10, y: 20 });
  });

  it("平移+缩放逆变换", () => {
    // world(100,50) 经 k=2,t=(10,20) → screen(210,120)，逆算回去
    expect(screenToWorld(210, 120, { x: 10, y: 20, k: 2 })).toEqual({ x: 100, y: 50 });
  });
});

describe("duplicateNode", () => {
  it("字段全拷、边不碰、新 ID 为 -copy", () => {
    const src = { id: "mul", name: "乘法", type: "skill" as const, domain: "math", description: "d" };
    const r = duplicateNode([src], "mul");
    expect(r?.newId).toBe("mul-copy");
    expect(r?.nodes).toHaveLength(2);
    expect(r?.nodes[1]).toEqual({ ...src, id: "mul-copy" });
  });

  it("ID 冲突时递增 -copy-2/-copy-3", () => {
    const nodes = [{ id: "a", name: "a", type: "concept" as const }, { id: "a-copy", name: "c", type: "concept" as const }];
    expect(duplicateNode(nodes, "a")?.newId).toBe("a-copy-2");
  });

  it("找不到原节点返回 null", () => {
    expect(duplicateNode([], "ghost")).toBeNull();
  });
});

describe("fitViewToNodes", () => {
  it("空图返回单位变换", () => {
    expect(fitViewToNodes([], 800, 600)).toEqual({ x: 0, y: 0, k: 1 });
  });

  it("小图不放大（k 封顶 1）且居中", () => {
    const v = fitViewToNodes([{ x: 0, y: 0 }], 800, 600);
    expect(v.k).toBe(1);
    expect(v.x).toBe((800 - BOX_W) / 2);
    expect(v.y).toBe((600 - BOX_H) / 2);
  });

  it("大图按比例缩小以包住", () => {
    const v = fitViewToNodes([{ x: 0, y: 0 }, { x: 2000, y: 0 }], 800, 600);
    expect(v.k).toBeLessThan(1);
    expect(v.k).toBeGreaterThanOrEqual(0.2);
    // 缩放后内容左右边距对称
    expect(Math.abs(v.x - (800 - (2000 + BOX_W) * v.k - v.x))).toBeLessThan(1e-6);
  });
});
