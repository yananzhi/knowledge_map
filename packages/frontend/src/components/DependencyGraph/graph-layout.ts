import type { DepEdge, DepNode } from "../../services/api/dependency-graph.js";

// ---------------------------------------------------------------------------
// 纯函数：依赖图分层布局 + 环检测（无第三方依赖，可单测）。
// 边方向约定：from = 前置知识，to = 目标知识（学完 from 才能学 to，
// 如 加法 → 乘法）。depth 定义：无前置的根节点 depth=0；其余
// depth = 前置最大 depth + 1。画布左侧是最基础的知识。
// ---------------------------------------------------------------------------

function nodeIds(nodes: DepNode[]): Set<string> {
  return new Set(nodes.map((n) => n.id));
}

/**
 * BFS（Kahn 拓扑）最长路分层（沿 from → to 方向展开）。
 * - 空图返回空 Map；
 * - from/to 任一端悬空的边直接忽略；
 * - 自环边参与环检测但不贡献 depth（避免自环把自己顶到无穷大）；
 * - 环上节点无法拓扑定序，统一落到 depth 0，保证布局不崩。
 */
export function computeNodeDepths(nodes: DepNode[], edges: DepEdge[]): Map<string, number> {
  const depths = new Map<string, number>();
  if (nodes.length === 0) return depths;
  const ids = nodeIds(nodes);
  const outgoing = new Map<string, string[]>();
  const indegree = new Map<string, number>();
  for (const n of nodes) {
    outgoing.set(n.id, []);
    indegree.set(n.id, 0);
  }
  for (const e of edges) {
    if (!ids.has(e.from) || !ids.has(e.to)) continue;
    if (e.from === e.to) continue;
    outgoing.get(e.from)!.push(e.to);
    indegree.set(e.to, (indegree.get(e.to) ?? 0) + 1);
  }
  const queue: string[] = [];
  for (const n of nodes) {
    if ((indegree.get(n.id) ?? 0) === 0) {
      queue.push(n.id);
      depths.set(n.id, 0);
    }
  }
  let head = 0;
  while (head < queue.length) {
    const cur = queue[head++]!;
    const curDepth = depths.get(cur) ?? 0;
    for (const next of outgoing.get(cur) ?? []) {
      const prev = depths.get(next);
      const candidate = curDepth + 1;
      if (prev === undefined || candidate > prev) depths.set(next, candidate);
      indegree.set(next, (indegree.get(next) ?? 1) - 1);
      if (indegree.get(next) === 0) queue.push(next);
    }
  }
  for (const n of nodes) {
    if (!depths.has(n.id)) depths.set(n.id, 0);
  }
  return depths;
}

/** 有向环检测（含自环；悬空边忽略；空图返回 false）。 */
export function hasCycle(nodes: DepNode[], edges: DepEdge[]): boolean {
  if (nodes.length === 0) return false;
  const ids = nodeIds(nodes);
  for (const e of edges) {
    if (e.from === e.to && ids.has(e.from)) return true;
  }
  const outgoing = new Map<string, string[]>();
  const indegree = new Map<string, number>();
  for (const n of nodes) {
    outgoing.set(n.id, []);
    indegree.set(n.id, 0);
  }
  let edgeCount = 0;
  for (const e of edges) {
    if (!ids.has(e.from) || !ids.has(e.to)) continue;
    if (e.from === e.to) continue;
    outgoing.get(e.from)!.push(e.to);
    indegree.set(e.to, (indegree.get(e.to) ?? 0) + 1);
    edgeCount++;
  }
  if (edgeCount === 0) return false;
  const queue: string[] = [];
  for (const n of nodes) {
    if ((indegree.get(n.id) ?? 0) === 0) queue.push(n.id);
  }
  let visited = 0;
  let head = 0;
  while (head < queue.length) {
    const cur = queue[head++]!;
    visited++;
    for (const next of outgoing.get(cur) ?? []) {
      indegree.set(next, (indegree.get(next) ?? 1) - 1);
      if (indegree.get(next) === 0) queue.push(next);
    }
  }
  return visited < nodes.length;
}
