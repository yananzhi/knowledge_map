// ---------------------------------------------------------------------------
// 纯函数：节点锚点 + 边选侧路由 + 位置合并 + 视图变换 + 节点复制
// （无第三方依赖，可单测）。
// 边只存 {from, to}（不存锚点侧），渲染时按两框中心连线的主轴自动选侧，
// 任意方向的边都有稳定的附着点，无需持久化视图信息。
// ---------------------------------------------------------------------------

import type { DepEdge, DepNode } from "../../services/api/dependency-graph.js";
import { computeNodeDepths } from "./graph-layout.js";

// 布局度量（紧凑框 + 宽间距）：框变小、列/行间距变大。
//
// 为什么不能只拉间距：原来 BOX_W=140 / COL_GAP=170 → 列间空隙仅 30px，
// 却要同时容纳框描边、四边锚点（直径 14）和箭头占位（ARROW_GAP=9），
// 必然糊在一起；而数学图最深 20 级 × 170 = 3540px 又太宽。
// 因此两个方向一起调：框收窄到 120，列距拉到 260（空隙 140，是原来的 4.7 倍），
// 行距 76（框高 40 → 行间 36），整图宽度同时从 3540 降到 120*? 量级。
export const BOX_W = 120;
export const BOX_H = 40;
export const COL_GAP = 260;
export const ROW_GAP = 76;
/** 线终点相对目标框边线的内缩量（给箭头留位）。 */
export const ARROW_GAP = 10;
/** 画布内边距（左/上起点）。 */
export const PAD_X = 24;
export const PAD_Y = 24;

export interface BoxPos { x: number; y: number; }

export type AnchorSide = "top" | "bottom" | "left" | "right";

export interface AnchorPoint { side: AnchorSide; x: number; y: number; }

/** 节点四边的锚点（上/下/左/右中点）。 */
export function anchorPoints(x: number, y: number, w: number = BOX_W, h: number = BOX_H): AnchorPoint[] {
  return [
    { side: "top", x: x + w / 2, y },
    { side: "bottom", x: x + w / 2, y: y + h },
    { side: "left", x, y: y + h / 2 },
    { side: "right", x: x + w, y: y + h / 2 },
  ];
}

/** 四个锚点中离 (px, py) 最近的一个（平局按 top/bottom/left/right 顺序）。 */
export function nearestAnchor(
  x: number, y: number, px: number, py: number,
  w: number = BOX_W, h: number = BOX_H,
): AnchorPoint {
  const pts = anchorPoints(x, y, w, h);
  let best = pts[0]!;
  let bestDist = Number.POSITIVE_INFINITY;
  for (const p of pts) {
    const d = (p.x - px) * (p.x - px) + (p.y - py) * (p.y - py);
    if (d < bestDist) {
      bestDist = d;
      best = p;
    }
  }
  return best;
}

export interface EdgeEnds { fromX: number; fromY: number; toX: number; toY: number; }

/**
 * 自动布局位置 + 用户手动 overrides 合并（拖动后的位置）。
 * 未知 id / 非有限数字一律忽略，保证坏数据不炸布局。
 */
export function resolvePositions(
  auto: Map<string, BoxPos>,
  overrides: Record<string, { x: number; y: number } | undefined | null>,
): Map<string, BoxPos> {
  const pos = new Map(auto);
  for (const [id, o] of Object.entries(overrides)) {
    if (!pos.has(id) || !o) continue;
    if (typeof o.x !== "number" || typeof o.y !== "number") continue;
    if (!Number.isFinite(o.x) || !Number.isFinite(o.y)) continue;
    pos.set(id, { x: o.x, y: o.y });
  }
  return pos;
}

/** 画布视图变换（与 d3 ZoomTransform 同构：screen = world * k + t）。 */
export interface ScreenTransform { x: number; y: number; k: number; }

export const DEP_ZOOM_MIN = 0.2;
export const DEP_ZOOM_MAX = 3;

/** 屏幕坐标（相对 svg 左上）→ 世界坐标。 */
export function screenToWorld(sx: number, sy: number, view: ScreenTransform): BoxPos {
  return { x: (sx - view.x) / view.k, y: (sy - view.y) / view.k };
}

/**
 * fitted 视图：把全部节点包进 vw×vh，留 pad 边距；小图不放大超过 1。
 * 空图 / 零尺寸返回单位变换。
 */
export function fitViewToNodes(
  boxes: BoxPos[], vw: number, vh: number,
  w: number = BOX_W, h: number = BOX_H, pad = 40,
): ScreenTransform {
  if (boxes.length === 0 || vw <= 0 || vh <= 0) return { x: 0, y: 0, k: 1 };
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const b of boxes) {
    minX = Math.min(minX, b.x);
    minY = Math.min(minY, b.y);
    maxX = Math.max(maxX, b.x + w);
    maxY = Math.max(maxY, b.y + h);
  }
  const bw = Math.max(1, maxX - minX);
  const bh = Math.max(1, maxY - minY);
  const k = Math.max(
    DEP_ZOOM_MIN,
    Math.min(DEP_ZOOM_MAX, 1, (vw - pad * 2) / bw, (vh - pad * 2) / bh),
  );
  return {
    k,
    x: (vw - bw * k) / 2 - minX * k,
    y: (vh - bh * k) / 2 - minY * k,
  };
}

/**
 * 按两框中心连线的主轴选附着侧：
 * 水平为主 → 右→左（A 在左）或 左→右（A 在右）；
 * 垂直为主 → 下→上（A 在上）或 上→下（A 在下）。
 *
 * 终点沿轴向**内缩 ARROW_GAP**，给实心箭头留出空间——否则箭头尖端正好落在
 * 目标方框边线上被框盖住，看起来"没有箭头"（2026-09-30 实测）。
 */
export function routeEdge(
  a: BoxPos, b: BoxPos,
  w: number = BOX_W, h: number = BOX_H,
): EdgeEnds {
  const acx = a.x + w / 2;
  const acy = a.y + h / 2;
  const bcx = b.x + w / 2;
  const bcy = b.y + h / 2;
  const dx = bcx - acx;
  const dy = bcy - acy;
  const g = ARROW_GAP;
  if (Math.abs(dx) >= Math.abs(dy)) {
    if (dx >= 0) return { fromX: a.x + w, fromY: acy, toX: b.x - g, toY: bcy };
    return { fromX: a.x, fromY: acy, toX: b.x + w + g, toY: bcy };
  }
  if (dy >= 0) return { fromX: acx, fromY: a.y + h, toX: bcx, toY: b.y - g };
  return { fromX: acx, fromY: a.y, toX: bcx, toY: b.y + h + g };
}

/**
 * 聚焦闭包：选中节点的「所有前置（间接）」∪「所有后继（间接）」∪ 自身。
 * 用于"只看这个节点的依赖关系"视图。找不到该节点返回 null（= 不聚焦）。
 */
export function dependencyClosure(
  nodes: DepNode[],
  edges: DepEdge[],
  focusId: string | null,
): Set<string> | null {
  if (!focusId) return null;
  const ids = new Set(nodes.map((n) => n.id));
  if (!ids.has(focusId)) return null;
  // 正向：from → to（依赖方 → 被依赖方，即"我依赖谁"）
  const out = new Map<string, string[]>();
  const inc = new Map<string, string[]>();
  for (const e of edges) {
    if (!ids.has(e.from) || !ids.has(e.to)) continue;
    if (!out.has(e.from)) out.set(e.from, []);
    out.get(e.from)!.push(e.to);
    if (!inc.has(e.to)) inc.set(e.to, []);
    inc.get(e.to)!.push(e.from);
  }
  const reach = (start: string, adj: Map<string, string[]>): Set<string> => {
    const seen = new Set<string>([start]);
    const queue = [start];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      for (const next of adj.get(cur) ?? []) {
        if (!seen.has(next)) { seen.add(next); queue.push(next); }
      }
    }
    return seen;
  };
  const result = new Set<string>([
    ...reach(focusId, out),
    ...reach(focusId, inc),
  ]);
  return result;
}

export interface DuplicateResult { nodes: DepNode[]; newId: string; }

/**
 * 复制节点（Alt+拖拽 / Ctrl+C/V 用）：字段全拷、边不拷，
 * 新 ID 为 `<原id>-copy`（冲突则 `-copy-2`…递增），恒符合 ID 格式。
 * 找不到原节点返回 null。
 */
export function duplicateNode(nodes: DepNode[], id: string): DuplicateResult | null {
  const src = nodes.find((n) => n.id === id);
  if (!src) return null;
  const taken = new Set(nodes.map((n) => n.id));
  let newId = `${id}-copy`;
  let i = 2;
  while (taken.has(newId)) {
    newId = `${id}-copy-${i}`;
    i++;
  }
  return { nodes: [...nodes, { ...src, id: newId }], newId };
}

export interface ColumnLayout { pos: Map<string, BoxPos>; width: number; height: number; }

/**
 * 按 depth 分列的自动布局（画布初始位置；手动拖动覆盖它）。
 * 同 depth 按节点顺序分行。
 */
export function layoutColumnPositions(
  nodes: DepNode[],
  edges: DepEdge[],
): ColumnLayout {
  const depths = computeNodeDepths(nodes, edges);
  const byDepth = new Map<number, DepNode[]>();
  for (const n of nodes) {
    const d = depths.get(n.id) ?? 0;
    if (!byDepth.has(d)) byDepth.set(d, []);
    byDepth.get(d)!.push(n);
  }
  const pos = new Map<string, BoxPos>();
  let maxRows = 1;
  for (const [d, list] of byDepth) {
    list.forEach((n, i) => pos.set(n.id, { x: PAD_X + d * COL_GAP, y: PAD_Y + i * ROW_GAP }));
    maxRows = Math.max(maxRows, list.length);
  }
  const maxDepth = byDepth.size === 0 ? 0 : Math.max(...byDepth.keys());
  return {
    pos,
    width: PAD_X * 2 + maxDepth * COL_GAP + BOX_W,
    height: PAD_Y * 2 + (maxRows - 1) * ROW_GAP + BOX_H,
  };
}
