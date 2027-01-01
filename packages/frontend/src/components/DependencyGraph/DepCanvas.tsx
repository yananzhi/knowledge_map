import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import * as d3 from "d3";
import type { DepNode } from "../../services/api/dependency-graph.js";
import type { DependencyGraph } from "../../services/api/dependency-graph.js";
import { anchorPoints, nearestAnchor, routeEdge, resolvePositions, screenToWorld, fitViewToNodes, layoutColumnPositions, dependencyClosure, DEP_ZOOM_MIN, DEP_ZOOM_MAX, BOX_W, BOX_H } from "./edge-routing.js";
import type { BoxPos, ScreenTransform } from "./edge-routing.js";
import { isSubjectNodeId } from "./cross-subject.js";

const ANCHOR_R = 6;
const DRAG_THRESHOLD_PX = 4;

/** 超长文本截断加省略号（框变窄后比硬切更易读）。 */
function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export interface DepCanvasProps {
  active?: boolean;
  graph: DependencyGraph;
  selectedId: string | null;
  onSelect: (id: string | null) => void;
  /** 从锚点拖拽建边：返回 null 表示成功，否则返回 self/dup/cycle。 */
  onCreateEdge: (from: string, to: string) => "self" | "dup" | "cycle" | null;
  onSetType: (id: string, type: DepNode["type"]) => void;
  /** Alt+拖拽复制：返回新节点 id，失败返回 null。 */
  onDuplicateNode: (id: string) => string | null;
  /** 双击改名提交（空名由调用方忽略）。 */
  onRenameNode: (id: string, name: string) => void;
  /** 删除选中的依赖边（graph.edges 下标）。 */
  onDeleteEdge: (index: number) => void;
  /** 手动拖动后的位置覆盖（localStorage 持久化，YAML 不动）。 */
  overrides: Record<string, { x: number; y: number }>;
  onMoveNode: (id: string, pos: { x: number; y: number }) => void;
  /** 节点拖动开始（编辑器据此压一次撤销栈）。 */
  onMoveStart: () => void;
  /**
   * 请求把某节点居中并闪两下（搜索命中后用）。
   * 传 `{ id, nonce }`：`nonce` 每次自增 ⇒ 同一个节点再次搜索也能重新触发动画。
   */
  focusRequest?: { id: string; nonce: number } | null;
  /**
   * 点击**跨学科聚合节点**（虚拟节点，id 以 `__subject__` 开头）。
   * 虚拟节点不是真实知识节点，不能改名/连边/删除 ⇒ 点击只切换展开明细。
   */
  onClickSubjectNode?: (virtualId: string) => void;
  /** 当前展开明细的虚拟节点 id（高亮用）。 */
  expandedSubjectId?: string | null;
}

interface CtxMenu { id: string; x: number; y: number; }
interface DragState { from: string; x: number; y: number; }

export function DepCanvas({ active = true, graph, selectedId, onSelect, onCreateEdge, onSetType, onDuplicateNode, onRenameNode, onDeleteEdge, overrides, onMoveNode, onMoveStart, focusRequest, onClickSubjectNode, expandedSubjectId }: DepCanvasProps) {
  const { t } = useTranslation();
  const containerRef = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const [hoverId, setHoverId] = useState<string | null>(null);
  const [drag, setDrag] = useState<DragState | null>(null);
  const [dragError, setDragError] = useState<string | null>(null);
  const [menu, setMenu] = useState<CtxMenu | null>(null);
  const [nodeDragId, setNodeDragId] = useState<string | null>(null);
  /** 双击改名中的节点 id（null = 不在编辑）。 */
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renamingValue, setRenamingValue] = useState("");
  /** 选中的依赖边下标（null = 未选中）。 */
  const [selectedEdge, setSelectedEdge] = useState<number | null>(null);
  /** 聚焦节点：只显示它（间接）依赖的与（间接）依赖它的节点。 */
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const nodeDragRef = useRef<{ id: string; dx: number; dy: number; ox: number; oy: number; alt: boolean; dupId: string | null } | null>(null);
  const justDraggedRef = useRef(false);
  // 视图变换（d3.zoom 管手势，React 管渲染；手势与 state 经 zoom 事件同步）。
  const [view, setView] = useState<ScreenTransform>({ x: 0, y: 0, k: 1 });
  const viewRef = useRef(view);
  viewRef.current = view;
  const zoomRef = useRef<d3.ZoomBehavior<SVGSVGElement, unknown> | null>(null);

  const layout = useMemo(() => {
    const base = layoutColumnPositions(graph.nodes, graph.edges);
    const pos = resolvePositions(base.pos, overrides);
    let width = base.width;
    let height = base.height;
    for (const p of pos.values()) {
      width = Math.max(width, p.x + BOX_W + 40);
      height = Math.max(height, p.y + BOX_H + 40);
    }
    return { pos, width, height };
  }, [graph, overrides]);
  const nodeById = useMemo(() => new Map(graph.nodes.map((n) => [n.id, n])), [graph.nodes]);
  const layoutPosRef = useRef(layout.pos);
  layoutPosRef.current = layout.pos;

  /** 聚焦闭包（null = 不聚焦，全部显示）。 */
  const closure = useMemo(
    () => dependencyClosure(graph.nodes, graph.edges, focusedId),
    [graph.nodes, graph.edges, focusedId],
  );
  const visibleNodeIds = useMemo<Set<string>>(
    () => closure ?? new Set(graph.nodes.map((n) => n.id)),
    [closure, graph.nodes],
  );
  /** 可见边：聚焦时只留两端都在闭包内的边（下标保持原始序，删除用）。 */
  const visibleEdges = useMemo(
    () => graph.edges.filter((e) => visibleNodeIds.has(e.from) && visibleNodeIds.has(e.to)),
    [graph.edges, visibleNodeIds],
  );
  const focusedNode = focusedId ? nodeById.get(focusedId) : undefined;

  const toSvgPoint = useCallback((clientX: number, clientY: number): BoxPos => {
    const r = svgRef.current?.getBoundingClientRect();
    if (!r) return { x: 0, y: 0 };
    return screenToWorld(clientX - r.left, clientY - r.top, viewRef.current);
  }, []);

  // d3.zoom 接管滚轮缩放 + 空白拖动画布。节点上的 mousedown 由节点拖拽
  // 接管（filter 把 [data-dep-node] 内的按下排除）。
  // 注意：dblclick 必须整体排除——d3.zoom 会在双击时把 dblclick 事件吃掉
  // （native stopImmediatePropagation），节点上的双击改名永远收不到。
  useEffect(() => {
    const svgEl = svgRef.current;
    if (!svgEl) return;
    const zb = d3.zoom<SVGSVGElement, unknown>()
      .scaleExtent([DEP_ZOOM_MIN, DEP_ZOOM_MAX])
      .filter((event) => {
        if (event.type === "dblclick") return false;
        if (event.ctrlKey || event.button) return false;
        if (event.type === "wheel") return true;
        const el = event.target as Element | null;
        if (el && typeof el.closest === "function" && el.closest("[data-dep-node]")) return false;
        return true;
      })
      .on("zoom", (event) => {
        const tr = event.transform as d3.ZoomTransform;
        setView({ x: tr.x, y: tr.y, k: tr.k });
      });
    zoomRef.current = zb;
    d3.select(svgEl).call(zb);
    return () => {
      d3.select(svgEl).on(".zoom", null);
      zoomRef.current = null;
    };
  }, []);

  /** 程序化改视图（按钮）：同步 d3 内部状态，避免下一次滚轮跳变。 */
  const applyView = useCallback((v: ScreenTransform) => {
    const svgEl = svgRef.current;
    const zb = zoomRef.current;
    if (svgEl && zb) {
      d3.select(svgEl).call(zb.transform, d3.zoomIdentity.translate(v.x, v.y).scale(v.k));
    } else {
      setView(v);
    }
  }, []);

  const zoomBy = useCallback((factor: number) => {
    const rect = containerRef.current?.getBoundingClientRect();
    const cx = (rect?.width ?? 800) / 2;
    const cy = (rect?.height ?? 600) / 2;
    const v = viewRef.current;
    const k = Math.min(DEP_ZOOM_MAX, Math.max(DEP_ZOOM_MIN, v.k * factor));
    const wx = (cx - v.x) / v.k;
    const wy = (cy - v.y) / v.k;
    applyView({ k, x: cx - wx * k, y: cy - wy * k });
  }, [applyView]);

  const fitAll = useCallback(() => {
    const rect = containerRef.current?.getBoundingClientRect();
    const boxes = graph.nodes
      .map((n) => layoutPosRef.current.get(n.id))
      .filter((p): p is BoxPos => p !== undefined);
    applyView(fitViewToNodes(boxes, rect?.width ?? 0, rect?.height ?? 0));
    // 依赖 graph.nodes 而非 graph（overrides 变化不该触发重新 fit）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [applyView, graph.nodes]);

  /** 把节点移到视口正中（保持当前缩放）。 */
  const centerOnNode = useCallback((id: string) => {
    const p = layoutPosRef.current.get(id);
    const rect = containerRef.current?.getBoundingClientRect();
    if (!p || !rect) return;
    const v = viewRef.current;
    // 世界坐标 → 屏幕：screen = world * k + offset。要让节点中心落在视口中心。
    const nodeCx = p.x + BOX_W / 2;
    const nodeCy = p.y + BOX_H / 2;
    applyView({
      k: v.k,
      x: rect.width / 2 - nodeCx * v.k,
      y: rect.height / 2 - nodeCy * v.k,
    });
  }, [applyView]);

  /**
   * 搜索命中：居中 + 闪两下。
   *
   * 闪动用 `flashId` state 驱动（渲染时给该节点加高亮样式），
   * 定时器把 nonce 推进到 2（亮→暗→亮→暗 共两轮）后清空。
   * 用 `focusRequest.nonce` 作依赖：同一节点重复搜索也能重新触发。
   */
  const [flashId, setFlashId] = useState<string | null>(null);
  const flashTimerRef = useRef<number | null>(null);
  useEffect(() => {
    if (!focusRequest) return;
    const { id } = focusRequest;
    if (!layoutPosRef.current.get(id)) return; // 节点不在当前图里，忽略
    centerOnNode(id);
    // 两轮闪烁：0ms 亮 → 180ms 暗 → 360ms 亮 → 540ms 暗（结束）
    let on = true;
    setFlashId(id);
    const tick = (step: number) => {
      flashTimerRef.current = window.setTimeout(() => {
        if (step >= 3) { setFlashId(null); return; }
        on = !on;
        setFlashId(on ? id : null);
        tick(step + 1);
      }, 180);
    };
    tick(0);
    return () => {
      if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
    };
    // 依赖 nonce（而非 id）：同一节点再次搜索要能重新闪
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusRequest?.nonce, centerOnNode]);

  const onMoveNodeRef = useRef(onMoveNode);
  onMoveNodeRef.current = onMoveNode;
  const onDuplicateNodeRef = useRef(onDuplicateNode);
  onDuplicateNodeRef.current = onDuplicateNode;
  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;

  // 换图后自动「适应窗口」一次：新布局列距拉大，数学图宽达 ~5400px，
  // 不自动 fit 的话打开一个文件只会看到左上角一个框。只在节点集合变化时
  // 触发（拖动/改名的坐标变化不该把视图拽回来）。
  const nodeIdsKey = useMemo(() => graph.nodes.map((n) => n.id).join("\n"), [graph.nodes]);
  const fittedKeyRef = useRef<string>("");
  useEffect(() => {
    if (!active || nodeIdsKey === fittedKeyRef.current) return;
    // 后台加载完成时容器尺寸为 0，切回后再按实际尺寸定位。
    const raf = window.requestAnimationFrame(() => {
      fitAll();
      fittedKeyRef.current = nodeIdsKey;
    });
    return () => window.cancelAnimationFrame(raf);
  }, [active, nodeIdsKey, fitAll]);

  // 拖拽中途在空白处松开则取消（节点上的 mouseup 会 stopPropagation 先处理）。
  useEffect(() => {
    if (!drag) return;
    const cancel = () => setDrag(null);
    window.addEventListener("mouseup", cancel);
    return () => window.removeEventListener("mouseup", cancel);
  }, [drag]);

  // 节点本体拖动：超过阈值才算拖动（否则按点击选中处理）。
  useEffect(() => {
    if (!nodeDragId) return;
    const move = (e: MouseEvent) => {
      const d = nodeDragRef.current;
      const svg = svgRef.current;
      if (!d || !svg) return;
      // 世界坐标（缩放/平移下与 beginNodeDrag 的 toSvgPoint 一致）。
      const r = svg.getBoundingClientRect();
      const v = viewRef.current;
      const px = (e.clientX - r.left - v.x) / v.k;
      const py = (e.clientY - r.top - v.y) / v.k;
      const nx = Math.max(0, px - d.dx);
      const ny = Math.max(0, py - d.dy);
      if (Math.hypot(nx - d.ox, ny - d.oy) < DRAG_THRESHOLD_PX) return;
      justDraggedRef.current = true;
      // Alt+拖：第一次越过阈值时复制，被拖的换成副本（落在原地，无跳变）。
      if (d.alt && !d.dupId) {
        const copyId = onDuplicateNodeRef.current(d.id);
        if (!copyId) { nodeDragRef.current = { ...d, alt: false }; return; }
        onMoveNodeRef.current(copyId, { x: d.ox, y: d.oy });
        onSelectRef.current(copyId);
        nodeDragRef.current = { ...d, id: copyId, dupId: copyId };
      }
      const cur = nodeDragRef.current;
      if (cur) onMoveNodeRef.current(cur.id, { x: nx, y: ny });
    };
    const up = () => {
      nodeDragRef.current = null;
      setNodeDragId(null);
      window.setTimeout(() => { justDraggedRef.current = false; }, 0);
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
    return () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
    };
  }, [nodeDragId]);

  const beginNodeDrag = useCallback((id: string, e: React.MouseEvent) => {
    if (drag || e.button !== 0) return;
    const p = layoutPosRef.current.get(id);
    if (!p) return;
    e.preventDefault(); // 避免拖动时选中框内文字
    const pt = toSvgPoint(e.clientX, e.clientY);
    nodeDragRef.current = { id, dx: pt.x - p.x, dy: pt.y - p.y, ox: p.x, oy: p.y, alt: e.altKey, dupId: null };
    setNodeDragId(id);
    onMoveStart();
  }, [drag, toSvgPoint, onMoveStart]);

  const finishDragOnNode = useCallback((targetId: string, e: React.MouseEvent) => {
    // 注意：只有真正处理锚点落边时才 stopPropagation。无条件拦截会连
    // window 上的 mouseup 一起吞掉，导致节点拖拽永远收不到松开事件、
    // 格子一直跟着鼠标跑（2026-09-30 实测故障）。
    if (!drag) return;
    e.stopPropagation();
    const err = onCreateEdge(drag.from, targetId);
    if (err === null) {
      setDragError(null);
    } else if (err === "self") {
      setDragError(t("dependencyGraph.errSelfLoop", { id: targetId }));
    } else if (err === "dup") {
      setDragError(t("dependencyGraph.errEdgeExists", { from: drag.from, to: targetId }));
    } else {
      setDragError(t("dependencyGraph.errCycle"));
    }
    setDrag(null);
  }, [drag, onCreateEdge, t]);

  /** 双击名字进改名：先选中（抵消双击的两次 toggle），再开输入框。 */
  const beginRename = useCallback((node: DepNode) => {
    // 只选中，不改选中态：双击的两次 click 会 toggle 两次（净效果=不变），
    // 强行 onSelect 反而会把已选中的节点取消选中。
    setRenamingId(node.id);
    setRenamingValue(node.name);
  }, []);

  const commitRename = useCallback(() => {
    if (renamingId) {
      const name = renamingValue.trim();
      if (name) onRenameNode(renamingId, name);
    }
    setRenamingId(null);
  }, [renamingId, renamingValue, onRenameNode]);

  const openMenu = useCallback((id: string, e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    onSelect(id);
    setSelectedEdge(null);
    const rect = containerRef.current?.getBoundingClientRect();
    const x = rect ? Math.min(e.clientX - rect.left, Math.max(0, rect.width - 190)) : e.clientX;
    const y = rect ? e.clientY - rect.top : e.clientY;
    setMenu({ id, x, y });
  }, [onSelect]);

  // Del/Backspace 删除选中的依赖边（节点删除由编辑器层处理，两者互不抢）。
  useEffect(() => {
    if (!active) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key !== "Delete" && e.key !== "Backspace") return;
      if (e.target instanceof Element && e.target.closest("dialog")) return;
      const el = e.target as HTMLElement | null;
      const tag = el?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || el?.isContentEditable) return;
      if (selectedEdge === null) return;
      e.preventDefault();
      e.stopPropagation();
      onDeleteEdge(selectedEdge);
      setSelectedEdge(null);
    };
    // 捕获阶段：抢在编辑器的 Del 处理之前，避免同时删掉选中节点。
    window.addEventListener("keydown", handler, true);
    return () => window.removeEventListener("keydown", handler, true);
  }, [active, selectedEdge, onDeleteEdge]);

  const menuNode = menu ? nodeById.get(menu.id) : undefined;
  const dragFromPos = drag ? layout.pos.get(drag.from) : undefined;

  return (
    <div
      ref={containerRef}
      data-testid="dep-canvas"
      aria-label={t("dependencyGraph.canvasLabel")}
      style={{ flex: 1, overflow: "auto", minWidth: 0, position: "relative" }}
      onMouseMove={(e) => {
        if (drag) {
          const cur = toSvgPoint(e.clientX, e.clientY);
          if (hoverId && hoverId !== drag.from) {
            const tp = layout.pos.get(hoverId);
            if (tp) {
              const snap = nearestAnchor(tp.x, tp.y, cur.x, cur.y);
              setDrag({ ...drag, x: snap.x, y: snap.y });
              return;
            }
          }
          setDrag({ ...drag, ...cur });
        }
      }}
      onContextMenu={(e) => { e.preventDefault(); setMenu(null); }}
      onClick={() => setMenu(null)}
    >
      {graph.nodes.length === 0 ? (
        <div style={{ padding: 24, color: "#999" }}>{t("dependencyGraph.empty")}</div>
      ) : (
        <svg ref={svgRef} width={layout.width} height={layout.height} viewBox={`0 0 ${layout.width} ${layout.height}`} style={{ display: "block" }}>
          <defs>
            {/* 实心三角箭头：refX 放在尖端，配合 routeEdge 的端点内缩，
                箭头才不会被目标方框压住（2026-09-30：原来空心描边 + 端点
                正好落在框边线上，看上去"没有箭头"）。 */}
            <marker id="dep-arrow" viewBox="0 0 10 10" markerWidth="9" markerHeight="9" refX="9" refY="5" orient="auto-start-reverse" markerUnits="userSpaceOnUse">
              <path d="M0,0 L10,5 L0,10 z" fill="#666" />
            </marker>
            <marker id="dep-arrow-helpful" viewBox="0 0 10 10" markerWidth="9" markerHeight="9" refX="9" refY="5" orient="auto-start-reverse" markerUnits="userSpaceOnUse">
              <path d="M0,0 L10,5 L0,10 z" fill="#999" />
            </marker>
            <marker id="dep-arrow-drag" viewBox="0 0 10 10" markerWidth="9" markerHeight="9" refX="9" refY="5" orient="auto-start-reverse" markerUnits="userSpaceOnUse">
              <path d="M0,0 L10,5 L0,10 z" fill="#4a90d9" />
            </marker>
          </defs>
          <g data-testid="dep-world" transform={`translate(${view.x} ${view.y}) scale(${view.k})`}>
          {visibleEdges.map((e, i) => {
            const a = layout.pos.get(e.from);
            const b = layout.pos.get(e.to);
            if (!a || !b) return null;
            const ends = routeEdge(a, b);
            const isSel = selectedEdge === i;
            const color = e.type === "helpful" ? "#999" : "#4a90d9";
            const dim = focusedId !== null && !visibleNodeIds.has(e.from);
            return (
              <g key={`${e.from}->${e.to}:${i}`}>
                {/* 透明加粗点击层：1.5px 的线根本点不中（P1-a）。 */}
                <line
                  data-testid={`dep-edge-${i}`}
                  x1={ends.fromX} y1={ends.fromY} x2={ends.toX} y2={ends.toY}
                  stroke="transparent" strokeWidth={12}
                  style={{ cursor: "pointer" }}
                  onClick={(ev) => {
                    ev.stopPropagation();
                    setSelectedEdge(isSel ? null : i);
                    onSelect(null);
                  }}
                />
                <line
                  x1={ends.fromX} y1={ends.fromY} x2={ends.toX} y2={ends.toY}
                  stroke={isSel ? "#ff9800" : color}
                  strokeWidth={isSel ? 3 : 1.5}
                  strokeDasharray={e.type === "helpful" ? "5,4" : undefined}
                  opacity={dim ? 0.25 : 1}
                  markerEnd={`url(#${e.type === "helpful" ? "dep-arrow-helpful" : "dep-arrow"})`}
                  pointerEvents="none"
                />
              </g>
            );
          })}
          {drag && dragFromPos && (() => {
            const start = nearestAnchor(dragFromPos.x, dragFromPos.y, drag.x, drag.y);
            return (
              <line
                x1={start.x} y1={start.y}
                x2={drag.x} y2={drag.y}
                stroke="#4a90d9" strokeWidth={1.5} strokeDasharray="5,4" markerEnd="url(#dep-arrow-drag)"
              />
            );
          })()}
          {graph.nodes.map((n) => {
            const p = layout.pos.get(n.id);
            if (!p) return null;
            // 聚焦模式：闭包外的节点直接不渲染。
            if (closure && !visibleNodeIds.has(n.id)) return null;
            const isSel = n.id === selectedId;
            const isFocused = n.id === focusedId;
            const showAnchor = hoverId === n.id || drag?.from === n.id;
            const isRenaming = renamingId === n.id;
            // 跨学科聚合节点：只读虚拟节点（不能改名/连边/拖动/删除），点击切换明细
            const isSubject = isSubjectNodeId(n.id);
            if (isSubject) {
              return (
                <g
                  key={n.id}
                  data-testid={`dep-node-${n.id}`}
                  data-dep-subject-node="1"
                  onClick={() => {
                    setMenu(null); setSelectedEdge(null);
                    onClickSubjectNode?.(n.id);
                  }}
                  onMouseEnter={() => setHoverId(n.id)}
                  onMouseLeave={() => setHoverId((v) => (v === n.id ? null : v))}
                  style={{ cursor: "pointer" }}
                >
                  <rect
                    x={p.x} y={p.y} width={BOX_W} height={BOX_H} rx={6}
                    fill="#fff3e0"
                    stroke={expandedSubjectId === n.id ? "#e65100" : "#ff9800"}
                    strokeWidth={expandedSubjectId === n.id ? 3 : 2}
                    strokeDasharray="6 3"
                  />
                  <text
                    x={p.x + BOX_W / 2} y={p.y + BOX_H / 2 + 4}
                    textAnchor="middle" fontSize={12}
                    fill="#e65100" fontWeight={500}
                    style={{ pointerEvents: "none" }}
                  >
                    {n.name}
                  </text>
                </g>
              );
            }
            return (
              <g
                key={n.id}
                data-testid={`dep-node-${n.id}`}
                data-dep-node="1"
                onClick={() => {
                  if (justDraggedRef.current) { justDraggedRef.current = false; return; }
                  if (isRenaming) return;
                  setMenu(null); setSelectedEdge(null); onSelect(isSel ? null : n.id);
                }}
                onMouseDown={(e) => { if (!isRenaming) beginNodeDrag(n.id, e); }}
                onMouseEnter={() => setHoverId(n.id)}
                onMouseLeave={() => setHoverId((v) => (v === n.id ? null : v))}
                onMouseUp={(e) => finishDragOnNode(n.id, e)}
                onDoubleClick={(e) => {
                  if (isRenaming) return;
                  e.stopPropagation();
                  beginRename(n);
                }}
                onContextMenu={(e) => openMenu(n.id, e)}
                style={{ cursor: isRenaming ? "default" : nodeDragId === n.id ? "grabbing" : "pointer" }}
              >
                <rect
                  data-testid={flashId === n.id ? "dep-node-flash" : undefined}
                  x={p.x} y={p.y} width={BOX_W} height={BOX_H} rx={6}
                  fill={flashId === n.id ? "#fff59d" : n.type === "skill" ? "#e8f5e9" : "#e3f2fd"}
                  stroke={flashId === n.id ? "#f57f17" : isFocused ? "#7b1fa2" : isSel ? "#ff9800" : n.type === "skill" ? "#2e7d32" : "#4a90d9"}
                  strokeWidth={flashId === n.id ? 4 : isFocused ? 3 : isSel ? 3 : 2}
                  opacity={focusedId !== null && !isFocused && !closure ? 0.25 : 1} />
                {isRenaming ? (
                  <foreignObject x={p.x + 6} y={p.y + 2} width={BOX_W - 12} height={22} style={{ background: "#fff" }}>
                    <input
                      data-testid="dep-rename-input"
                      value={renamingValue}
                      autoFocus
                      onChange={(e) => setRenamingValue(e.target.value)}
                      onMouseDown={(e) => e.stopPropagation()}
                      onClick={(e) => e.stopPropagation()}
                      onDoubleClick={(e) => e.stopPropagation()}
                      onBlur={() => commitRename()}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") commitRename();
                        else if (e.key === "Escape") setRenamingId(null);
                      }}
                      style={{ width: "100%", fontSize: 11, padding: "0 3px", boxSizing: "border-box" }}
                    />
                  </foreignObject>
                ) : (
                  <text x={p.x + BOX_W / 2} y={p.y + 17} textAnchor="middle" fontSize={11} fill="#333" style={{ cursor: "text" }}>{truncate(n.name, 12)}</text>
                )}
                <text x={p.x + BOX_W / 2} y={p.y + 31} textAnchor="middle" fontSize={9} fill="#999">{truncate(n.id, 20)}</text>
                {showAnchor && anchorPoints(p.x, p.y).map((ap) => (
                  <circle
                    key={ap.side}
                    cx={ap.x} cy={ap.y} r={ANCHOR_R}
                    fill="#fff" stroke="#4a90d9" strokeWidth={2}
                    onMouseDown={(e) => {
                      e.stopPropagation();
                      e.preventDefault();
                      setMenu(null);
                      setDragError(null);
                      setDrag({ from: n.id, x: ap.x, y: ap.y });
                    }}
                    style={{ cursor: "crosshair" }}
                  >
                    <title>{t("dependencyGraph.anchorTitle")}</title>
                  </circle>
                ))}
              </g>
            );
          })}
          </g>
        </svg>
      )}
      <div style={{ position: "absolute", right: 12, bottom: 12, display: "flex", gap: 4, zIndex: 5 }}>
        <button data-testid="dep-zoom-out" onClick={() => zoomBy(1 / 1.25)} title={t("dependencyGraph.zoomOut")} style={{ width: 28, height: 28, fontSize: 15 }}>−</button>
        <button data-testid="dep-zoom-reset" onClick={() => applyView({ x: 0, y: 0, k: 1 })} title={t("dependencyGraph.zoomReset")} style={{ height: 28, fontSize: 12, padding: "0 8px" }}>1:1</button>
        <button data-testid="dep-zoom-in" onClick={() => zoomBy(1.25)} title={t("dependencyGraph.zoomIn")} style={{ width: 28, height: 28, fontSize: 15 }}>+</button>
        <button data-testid="dep-zoom-fit" onClick={fitAll} title={t("dependencyGraph.zoomFit")} style={{ height: 28, fontSize: 12, padding: "0 8px" }}>{t("dependencyGraph.zoomFit")}</button>
      </div>
      {/*
        图例：线的两种含义。用户看到有的线是虚线会问"虚线是什么意思"，
        直接在画布上说明，不必去翻文档。
      */}
      <div
        data-testid="dep-legend"
        style={{
          position: "absolute", left: 12, bottom: 12, zIndex: 5,
          background: "rgba(255,255,255,0.94)", border: "1px solid #e0e0e0",
          borderRadius: 6, padding: "6px 10px", fontSize: 11, color: "#555",
          display: "flex", flexDirection: "column", gap: 4, pointerEvents: "none",
        }}
      >
        <span style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <svg width="34" height="10" aria-hidden="true">
            <line x1="1" y1="5" x2="33" y2="5" stroke="#4a90d9" strokeWidth="2" />
          </svg>
          {t("dependencyGraph.legendRequired")}
        </span>
        <span style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <svg width="34" height="10" aria-hidden="true">
            <line x1="1" y1="5" x2="33" y2="5" stroke="#999" strokeWidth="2" strokeDasharray="5,4" />
          </svg>
          {t("dependencyGraph.legendHelpful")}
        </span>
      </div>
      {/* 左上角操作条：聚焦 + 删边（选中边/节点时出现） */}
      <div style={{ position: "absolute", top: 8, right: 12, display: "flex", gap: 6, zIndex: 5 }}>
        {selectedId && (
          <button
            data-testid="dep-focus-toggle"
            onClick={() => setFocusedId(focusedId ? null : selectedId)}
            title={t("dependencyGraph.focusHint")}
            style={{ padding: "4px 10px", fontSize: 12, borderRadius: 4, border: "1px solid " + (focusedId ? "#7b1fa2" : "#ccc"), background: focusedId ? "#f3e5f5" : "#fff", cursor: "pointer" }}
          >
            {focusedId ? t("dependencyGraph.focusOff") : t("dependencyGraph.focusOn")}
          </button>
        )}
        {selectedEdge !== null && graph.edges[selectedEdge] && (
          <button
            data-testid="dep-delete-edge"
            onClick={() => { onDeleteEdge(selectedEdge); setSelectedEdge(null); }}
            style={{ padding: "4px 10px", fontSize: 12, borderRadius: 4, border: "1px solid #d32f2f", background: "#fdecea", color: "#d32f2f", cursor: "pointer" }}
          >
            {t("dependencyGraph.deleteEdge")}
          </button>
        )}
      </div>
      {focusedNode && (
        <div data-testid="dep-focus-badge" style={{ position: "absolute", top: 8, left: 12, padding: "4px 10px", background: "#f3e5f5", color: "#7b1fa2", fontSize: 12, borderRadius: 4 }}>
          {t("dependencyGraph.focusBadge", { name: focusedNode.name, count: visibleNodeIds.size })}
        </div>
      )}
      {dragError && (
        <div style={{ position: "absolute", top: 8, left: 12, padding: "4px 10px", background: "#fdecea", color: "#d32f2f", fontSize: 12, borderRadius: 4 }}>
          {dragError}
        </div>
      )}
      {menu && menuNode && (
        <div
          style={{ position: "absolute", left: menu.x, top: menu.y, background: "#fff", border: "1px solid #ddd", borderRadius: 6, boxShadow: "0 4px 12px rgba(0,0,0,0.15)", padding: "4px 0", minWidth: 140, zIndex: 10 }}
          onClick={(e) => e.stopPropagation()}
          onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); }}
        >
          <div style={{ padding: "4px 12px", fontSize: 12, color: "#999", borderBottom: "1px solid #eee" }}>{menuNode.name}</div>
          <button
            data-testid="dep-menu-focus"
            onClick={() => { setFocusedId(focusedId === menu.id ? null : menu.id); setMenu(null); }}
            style={{ display: "block", width: "100%", textAlign: "left", padding: "6px 12px", fontSize: 13, border: "none", background: "transparent", cursor: "pointer" }}
          >
            {focusedId === menu.id ? `✓ ${t("dependencyGraph.focusOff")}` : `　${t("dependencyGraph.focusOn")}`}
          </button>
          {(["concept", "skill"] as const).map((tp) => (
            <button
              key={tp}
              onClick={() => { onSetType(menu.id, tp); setMenu(null); }}
              style={{ display: "block", width: "100%", textAlign: "left", padding: "6px 12px", fontSize: 13, border: "none", background: "transparent", cursor: "pointer" }}
            >
              {menuNode.type === tp ? "✓ " : "　"}
              {tp === "concept" ? t("dependencyGraph.setConcept") : t("dependencyGraph.setSkill")}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
