/**
 * structure.ts — 地图结构读取与选区规范化（I05.3）。
 *
 * 只做“事实”层：读取整图结构、把用户多选收敛为闭合子树根、分配目标图合法 ID。
 * 业务政策（复制/移入分别保留哪些引用）不在这里决定。
 */

import fse from "fs-extra";
import path from "node:path";
import {
  MapRootSchema,
  isLinkNode,
  type KnowledgeNode,
  type MapRoot,
} from "@knowledge-world/shared";
import type { MapScope } from "../knowledge-maps/map-scope.js";
import { findHtmlFiles, pickBoundOrDerivedPrimary } from "../map/html-files.js";
import { MapService } from "../map-service.js";
import { NODE_ID_RE, resolveIdConflicts } from "../node-id-utils.js";

/** 读图时带出的页面/软链接派生信息（MapService.readFullMap 的返回形状）。 */
export interface MapStructureNode extends KnowledgeNode {
  readonly has_html: boolean;
  readonly has_note: boolean;
  readonly note_source_id?: string;
  readonly html_file?: string;
  readonly html_files: string[];
  readonly is_link: boolean;
}

export interface MapStructureSnapshot {
  readonly mapId: string;
  readonly map: MapRoot;
  readonly nodes: Readonly<Record<string, MapStructureNode>>;
}

export interface NormalizeSubtreeRootsResult {
  /** 真正作为跨图源根保留的节点（保持输入顺序）。 */
  readonly roots: readonly string[];
  /** 不在图中的 ID。 */
  readonly missing: readonly string[];
  /** 不能作为源的保留 ID（目前只有地图根 `root`）。 */
  readonly invalid: readonly string[];
  /** 因祖先已被选中而收敛掉的节点。 */
  readonly dedupedDescendants: readonly string[];
}

export interface ClosedSubtree {
  /** DFS 先序，包含根。 */
  readonly ids: readonly string[];
  /** 子节点索引里出现、但图中不存在的 ID。 */
  readonly missingChildren: readonly string[];
}

/**
 * 读取一张地图的完整结构（节点 + 根索引）。
 *
 * readFullMap 以 map.json / children 索引为遍历入口。为迁移修复历史索引漏项时，
 * 还要发现 node.json.parent 指向现存节点、但父节点 children 没登记的子节点；
 * 只把这种有明确父指针的目录纳入快照，不把任意孤儿目录当成地图内容。
 */
export async function readMapStructure(scope: MapScope): Promise<MapStructureSnapshot> {
  const service = new MapService(scope.mapDataRoot);
  const full = await service.readFullMap(scope.mapId);
  const { nodes: loadedNodes, ...root } = full;
  let map = MapRootSchema.parse(root);
  const nodes: Record<string, MapStructureNode> = { ...loadedNodes };
  const nodeRoot = path.join(scope.mapDir, "nodes");
  const entries = await fse.readdir(nodeRoot, { withFileTypes: true }).catch(() => []);
  const candidates = new Map<string, KnowledgeNode>();

  for (const entry of entries) {
    if (!entry.isDirectory() || !NODE_ID_RE.test(entry.name) || nodes[entry.name]) continue;
    try {
      const candidate = await service.readNode(scope.mapId, entry.name);
      if (candidate.id === entry.name) candidates.set(entry.name, candidate);
    } catch {
      // 不可读的孤儿目录不进入迁移快照；其余结构仍可操作。
    }
  }

  let addedCandidate = true;
  while (addedCandidate) {
    addedCandidate = false;
    for (const [id, candidate] of candidates) {
      const parentId = candidate.parent;
      if (parentId === "root") {
        const htmlFiles = await findHtmlFiles(path.join(nodeRoot, id));
        const primary = pickBoundOrDerivedPrimary(candidate, htmlFiles, id);
        nodes[id] = {
          ...candidate,
          has_html: htmlFiles.length > 0,

          has_note: candidate.node_type === "page:note",
          ...(candidate.node_type === "page:note" ? { note_source_id: candidate.id } : {}),
          html_file: primary ?? undefined,
          html_files: htmlFiles,
          is_link: isLinkNode(candidate),
        };
        if (!map.children.some((child) => child.id === id)) {
          map = {
            ...map,
            children: [...map.children, { id, label: candidate.label, ref: `nodes/${id}/node.json` }],
          };
        }
        candidates.delete(id);
        addedCandidate = true;
        continue;
      }
      if (!parentId) continue;
      const parent = nodes[parentId];
      if (!parent || isLinkNode(parent)) continue;

      const htmlFiles = await findHtmlFiles(path.join(nodeRoot, id));
      const primary = pickBoundOrDerivedPrimary(candidate, htmlFiles, id);
      nodes[id] = {
        ...candidate,
        has_html: htmlFiles.length > 0,

        has_note: candidate.node_type === "page:note",
        ...(candidate.node_type === "page:note" ? { note_source_id: candidate.id } : {}),
        html_file: primary ?? undefined,
        html_files: htmlFiles,
        is_link: isLinkNode(candidate),
      };
      if (!parent.children.includes(id)) {
        nodes[parentId] = { ...parent, children: [...parent.children, id] };
      }
      candidates.delete(id);
      addedCandidate = true;
    }
  }

  // parent 字段若比 children 索引更完整，以 parent 指针补齐快照中的子索引。
  // 多个不同父节点都声称拥有同一子节点时保留所有索引，移入层会拒绝这种脏结构。
  for (const node of Object.values(nodes)) {
    const parentId = node.parent;
    if (!parentId) continue;
    if (parentId === "root") {
      if (!map.children.some((child) => child.id === node.id)) {
        map = {
          ...map,
          children: [...map.children, { id: node.id, label: node.label, ref: `nodes/${node.id}/node.json` }],
        };
      }
      continue;
    }
    const parent = nodes[parentId];
    if (parent && !parent.children.includes(node.id)) {
      nodes[parentId] = { ...parent, children: [...parent.children, node.id] };
    }
  }

  // 补入的软链接也需要与 readFullMap 保持相同的页面派生语义。
  for (const [id, node] of Object.entries(nodes)) {
    if (!isLinkNode(node)) continue;
    const target = node.link_target ? nodes[node.link_target] : undefined;
    nodes[id] = target && !isLinkNode(target)
      ? {
          ...node,
          has_html: target.has_html,
          has_note: target.has_note,
          note_source_id: target.has_note ? (target.note_source_id ?? target.id) : undefined,
          note_uid: target.has_note ? target.note_uid : undefined,
          html_file: target.html_file,
          html_files: [...target.html_files],
        }
      : { ...node, has_html: false, has_note: false, note_source_id: undefined, note_uid: undefined, html_file: undefined, html_files: [] };
  }

  return {
    mapId: scope.mapId,
    map,
    nodes,
  };
}

/** 由 children 索引反推父节点（parent 字段可能缺失或失真）。 */
function buildChildParentIndex(
  nodes: Readonly<Record<string, KnowledgeNode>>,
): Map<string, string> {
  const parentOf = new Map<string, string>();
  for (const node of Object.values(nodes)) {
    for (const childId of node.children) {
      if (!parentOf.has(childId)) parentOf.set(childId, node.id);
    }
  }
  return parentOf;
}

/**
 * 合并 parent 字段与 children 索引：parent 字段指向真实节点时优先，
 * 否则回落到 children 索引。用于选区去重（不能只看单边索引）。
 */
function buildParentIndex(
  nodes: Readonly<Record<string, KnowledgeNode>>,
): Map<string, string> {
  const parentOf = buildChildParentIndex(nodes);
  for (const node of Object.values(nodes)) {
    const declared = node.parent;
    if (
      typeof declared === "string" &&
      declared.length > 0 &&
      declared !== "root" &&
      nodes[declared]
    ) {
      parentOf.set(node.id, declared);
    }
  }
  return parentOf;
}

/** 父节点判定：优先 node.parent（非空且不是 `root`），否则回落到 children 索引。 */
export function findParentId(
  nodes: Readonly<Record<string, KnowledgeNode>>,
  nodeId: string,
): string | null {
  const declared = nodes[nodeId]?.parent;
  if (
    typeof declared === "string" &&
    declared.length > 0 &&
    declared !== "root" &&
    nodes[declared]
  ) {
    return declared;
  }
  return buildChildParentIndex(nodes).get(nodeId) ?? null;
}

/** Return every distinct parent location declared by pointers or indexes. */
export function findParentIds(
  snapshot: MapStructureSnapshot,
  nodeId: string,
): string[] {
  const parents = new Set<string>();
  const node = snapshot.nodes[nodeId];
  if (node?.parent) parents.add(node.parent);
  if (snapshot.map.children.some((child) => child.id === nodeId)) parents.add("root");
  for (const parent of Object.values(snapshot.nodes)) {
    if (parent.children.includes(nodeId)) parents.add(parent.id);
  }
  return [...parents];
}

/**
 * 多选收敛：父与子同时选中时只保留父；重复项去重；保持输入顺序。
 *
 * 地图根 `root` 不是普通节点，不能作为跨图源；不存在的 ID 单独上报，
 * 由调用方决定是拒绝还是忽略。
 */
export function normalizeSubtreeRoots(
  nodes: Readonly<Record<string, KnowledgeNode>>,
  selectedIds: readonly string[],
): NormalizeSubtreeRootsResult {
  const roots: string[] = [];
  const missing: string[] = [];
  const invalid: string[] = [];
  const dedupedDescendants: string[] = [];
  const selected = new Set(selectedIds);
  const seen = new Set<string>();
  const parentIndex = buildParentIndex(nodes);

  for (const id of selectedIds) {
    if (seen.has(id)) continue;
    seen.add(id);
    if (id === "root") {
      invalid.push(id);
      continue;
    }
    if (!nodes[id]) {
      missing.push(id);
      continue;
    }

    let ancestorSelected = false;
    let cursor = parentIndex.get(id) ?? null;
    const guard = new Set<string>([id]);
    while (cursor !== null && !guard.has(cursor)) {
      guard.add(cursor);
      if (selected.has(cursor)) {
        ancestorSelected = true;
        break;
      }
      cursor = parentIndex.get(cursor) ?? null;
    }

    if (ancestorSelected) dedupedDescendants.push(id);
    else roots.push(id);
  }

  return { roots, missing, invalid, dedupedDescendants };
}

/** 收集闭合子树（迭代 DFS，避免深链递归爆栈）。 */
export function collectClosedSubtree(
  nodes: Readonly<Record<string, KnowledgeNode>>,
  roots: readonly string[],
): ClosedSubtree {
  const ids: string[] = [];
  const missing = new Set<string>();
  const visited = new Set<string>();
  const stack: string[] = [...roots].reverse();

  while (stack.length > 0) {
    const id = stack.pop() as string;
    if (visited.has(id)) continue;
    visited.add(id);
    const node = nodes[id];
    if (!node) {
      missing.add(id);
      continue;
    }
    ids.push(id);
    for (let i = node.children.length - 1; i >= 0; i--) {
      stack.push(node.children[i] as string);
    }
  }

  return { ids, missingChildren: [...missing] };
}

/**
 * 为目标图分配节点 ID。`occupiedIds` 是目标图已占用的集合（含保留给旧地址的 ID）。
 * 目标图自身节点总是算占用；冲突用 `-n2`、`-n3`… 后缀。
 */
export function allocateSubtreeIds(
  nodes: Readonly<Record<string, KnowledgeNode>>,
  subtreeIds: readonly string[],
  occupiedIds: Iterable<string> = [],
): Map<string, string> {
  const occupied = new Set<string>(Object.keys(nodes));
  for (const id of occupiedIds) occupied.add(id);
  return resolveIdConflicts(subtreeIds, occupied);
}
