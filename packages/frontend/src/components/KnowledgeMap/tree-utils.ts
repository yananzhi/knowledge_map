import type { TFunction } from "i18next";
import type { KnowledgeNode } from "@knowledge-world/shared";
import { isLinkNode } from "@knowledge-world/shared";
import type { FullMapData, LinkInfo } from "../../services/api/index.js";

// --- Clipboard types ---

export interface ClipboardState {
  mode: "cut" | "copy";
  nodeIds: string[];
  /**
   * 来源地图（V1 跨图粘贴用）。缺席/null = 同图剪贴板（V0 行为）。
   * 跨图粘贴只认“双方都有 mapId 且不同”，见 isCrossMapPaste。
   */
  sourceMapId?: string | null;
}

/**
 * 会话剪贴板键（F07.1“窗口剪贴板”）。sessionStorage：页签重载保留、
 * 关闭页签/退出登录即清；按用户隔离，防 ?user= 切换串数据。
 */
export function clipboardStorageKey(userId: string): string {
  return `knowledge-world:clipboard:${userId}`;
}

/** 写入会话剪贴板（null = 清除）。存储不可用时静默跳过（隐私模式）。 */
export function saveClipboard(userId: string, clipboard: ClipboardState | null): void {
  try {
    if (!clipboard) {
      sessionStorage.removeItem(clipboardStorageKey(userId));
      return;
    }
    sessionStorage.setItem(clipboardStorageKey(userId), JSON.stringify(clipboard));
  } catch {
    // ignore quota/privacy errors
  }
}

/** 读取会话剪贴板。缺失/损坏/形状非法返回 null（fail-open，不炸渲染）。 */
export function loadClipboard(userId: string): ClipboardState | null {
  try {
    const raw = sessionStorage.getItem(clipboardStorageKey(userId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<ClipboardState>;
    if ((parsed.mode !== "cut" && parsed.mode !== "copy") || !Array.isArray(parsed.nodeIds)) {
      return null;
    }
    const nodeIds = parsed.nodeIds.filter((id): id is string => typeof id === "string");
    if (nodeIds.length === 0) return null;
    return {
      mode: parsed.mode,
      nodeIds,
      sourceMapId: typeof parsed.sourceMapId === "string" ? parsed.sourceMapId : null,
    };
  } catch {
    return null;
  }
}

/** 是否跨图粘贴：剪贴板与当前图都有 mapId 且不同。V0（任一缺席）恒 false。 */
export function isCrossMapPaste(
  clipboard: ClipboardState | null,
  currentMapId: string | null,
): boolean {
  return Boolean(
    clipboard?.sourceMapId && currentMapId && clipboard.sourceMapId !== currentMapId,
  );
}

/** 跨图粘贴目标校验：存在且非软链接叶子（设计 F07：目标是软链接时禁用）。 */
export function canCrossMapPaste(
  targetNodeId: string,
  nodesMap: Record<string, MapNodeEntry>,
): boolean {
  if (targetNodeId === "root") return true;
  const target = nodesMap[targetNodeId];
  if (!target) return false;
  return !isLinkNode(target);
}

/** Node entry shape used by the map, including note and soft-link projections. */
export type MapNodeEntry = KnowledgeNode & {
  has_html: boolean;
  has_note: boolean;
  html_file?: string;
  is_link: boolean;
  target_label?: string;
  note_source_id?: string;
};

/** Compute effective selection: separate explicit vs implicit (ancestor-descendant) selection.
 *  Effective nodes = selected nodes whose ancestor is NOT also selected (top-level).
 *  Implicit nodes = selected nodes whose ancestor IS also selected.
 */
export function computeEffectiveSelection(
  selectedIds: Set<string>,
  nodesMap: Record<string, MapNodeEntry>,
): { effectiveIds: Set<string>; implicitIds: Set<string> } {
  const effectiveIds = new Set<string>();
  const implicitIds = new Set<string>();

  for (const id of selectedIds) {
    // Walk up the ancestor chain; if any ancestor is also selected, this node is implicit
    let current: string | undefined = nodesMap[id]?.parent;
    let hasAncestorInSelection = false;
    const visited = new Set<string>();
    while (current) {
      if (selectedIds.has(current)) {
        hasAncestorInSelection = true;
        break;
      }
      if (visited.has(current)) break;
      visited.add(current);
      current = nodesMap[current]?.parent;
    }

    if (hasAncestorInSelection) {
      implicitIds.add(id);
    } else {
      effectiveIds.add(id);
    }
  }

  return { effectiveIds, implicitIds };
}

/** Status priority: unvisited < need_review < mastered */
const STATUS_PRIORITY: Record<string, number> = {
  unvisited: 0,
  need_review: 1,
  mastered: 2,
};

const STATUS_LABEL_KEYS: Record<string, string> = {
  unvisited: "map.statusUnvisited",
  need_review: "map.statusNeedReview",
  mastered: "map.statusMastered",
};

export function getStatusLabel(t: TFunction, status: string): string {
  return t(STATUS_LABEL_KEYS[status] ?? "map.statusUnvisited");
}

/** Check if pasting would create a status inconsistency (child > parent). */
export function shouldPromptParentStatusUpdate(childStatus: string, parentStatus: string): boolean {
  return (STATUS_PRIORITY[childStatus] ?? 0) > (STATUS_PRIORITY[parentStatus] ?? 0);
}

/** Check if paste is allowed (no cycle, not pasting to self/descendant, target must not be a link leaf). */
export function canPaste(targetNodeId: string, clipboard: ClipboardState | null, nodesMap: Record<string, MapNodeEntry>): boolean {
  if (!clipboard) return false;
  // V15: 软链接是叶子，不能在其下粘贴
  if (targetNodeId !== "root" && isLinkNode(nodesMap[targetNodeId] ?? {})) return false;
  // Check each source node — none should be the target or an ancestor of the target
  for (const sourceId of clipboard.nodeIds) {
    if (targetNodeId === sourceId) return false;
    // Walk up from target — if we reach a source node, target is a descendant of source
    let current: string | undefined = targetNodeId;
    const visited = new Set<string>();
    while (current) {
      if (current === sourceId) return false;
      if (visited.has(current)) break; // break existing cycle
      visited.add(current);
      current = nodesMap[current]?.parent;
    }
  }
  return true;
}

export interface TreeNode {
  id: string;
  label: string;
  status: string;
  has_html?: boolean;
  has_note?: boolean;
  note_uid?: string;
  note_source_id?: string;
  html_file?: string;
  node_type?: string;
  /** V15: 软链接标识 + 目标名 + 目标 id（UI 显示 🔗 前缀与 banner 跳转） */
  is_link?: boolean;
  target_label?: string;
  link_target?: string;
  children?: TreeNode[];
  _children?: TreeNode[];
}

/** 从节点数据构造 PageViewer 横幅信息；非 link 返回 undefined。 */
export function linkInfoOf(node: { id: string; label: string; is_link?: boolean | null; link_target?: string | null; target_label?: string | null } | undefined): LinkInfo | undefined {
  if (!node || !node.is_link || !node.link_target) return undefined;
  return {
    linkId: node.id,
    linkLabel: node.label,
    targetId: node.link_target,
    targetLabel: node.target_label ?? node.link_target,
  };
}

export interface ContextMenuState {
  x: number;
  y: number;
  nodeId: string;
  /** On mobile, render as bottom sheet instead of positioned overlay */
  isBottomSheet?: boolean;
}

export function buildTree(data: FullMapData): TreeNode {
  function buildNode(nodeId: string): TreeNode {
    const node = data.nodes[nodeId];
    if (!node) return { id: nodeId, label: nodeId, status: "unvisited" };

    const children: TreeNode[] = [];
    for (const childId of node.children) {
      if (data.nodes[childId]) {
        children.push(buildNode(childId));
      }
    }

    return {
      id: node.id,
      label: node.label,
      status: node.status,
      has_html: node.has_html ?? false,
      has_note: node.has_note ?? false,
      note_uid: node.note_uid,
      note_source_id: node.note_source_id,
      html_file: node.html_file ?? undefined,
      node_type: (node as KnowledgeNode & { node_type?: string }).node_type,
      is_link: node.is_link ?? false,
      target_label: node.target_label,
      link_target: node.link_target ?? undefined,
      children: children.length > 0 ? children : undefined,
    };
  }

  const rootChildren: TreeNode[] = [];
  for (const child of data.children) {
    if (data.nodes[child.id]) {
      rootChildren.push(buildNode(child.id));
    }
  }

  return {
    id: data.id,
    label: data.label,
    status: "unvisited",
    children: rootChildren,
  };
}

export function extractCollapsedNodeIds(node: TreeNode): string[] {
  const ids: string[] = [];
  function walk(n: TreeNode) {
    if (n._children && !n.children) {
      ids.push(n.id);
    }
    if (n.children) {
      for (const child of n.children) walk(child);
    }
    if (n._children) {
      for (const child of n._children) walk(child);
    }
  }
  walk(node);
  return ids;
}

export function applyCollapsedNodeIds(tree: TreeNode, ids: string[]): void {
  const idSet = new Set(ids);
  function walk(n: TreeNode) {
    if (idSet.has(n.id) && n.children && !n._children) {
      n._children = n.children;
      n.children = undefined;
    }
    if (n.children) {
      for (const child of n.children) walk(child);
    }
  }
  walk(tree);
}
