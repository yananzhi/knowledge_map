import type { DepEdge, DepNode } from "../../services/api/dependency-graph.js";

// ---------------------------------------------------------------------------
// 跨学科引用（方案 B）：把"外部学科节点"聚合成**虚拟节点**再画进画布。
//
// 背景：编辑器一次只加载一个文件，而 `graph-layout.computeNodeDepths` 对
// `!ids.has(...)` 的边直接 continue（静默丢弃）—— 物理→数学的边在 UI 里
// 会凭空消失且不报错。这里把外部节点收拢成按学科聚合的虚拟节点，
// 使跨学科边**可见**；展开后可查看/编辑具体的外部节点。
//
// 虚拟节点 id 约定：`__subject__<file>`（双下划线前缀，真实 id 不允许），
// 这样不会与任何真实节点冲突，也便于识别与过滤。
// ---------------------------------------------------------------------------

/** 虚拟节点 id 前缀（真实节点 id 不允许 `_` 开头，见 DEP_NODE_ID_PATTERN）。 */
export const SUBJECT_NODE_PREFIX = "__subject__";

/** node-index 接口返回的外部节点条目。 */
export interface ExternalNode {
  id: string;
  name: string;
  type: string;
  level?: string;
  file: string;
}

/** 一个虚拟聚合节点（代表某个外部文件的全部被引用节点）。 */
export interface SubjectGroup {
  /** 虚拟节点 id（`__subject__<file>`）。 */
  virtualId: string;
  /** 外部文件的相对路径（如 `mathematics/mathematics.yaml`）。 */
  file: string;
  /** 学科名（取路径首段，如 `mathematics`）。 */
  subject: string;
  /** 被引用的外部节点（按名字排序）。 */
  nodes: ExternalNode[];
}

export function subjectNodeId(file: string): string {
  return `${SUBJECT_NODE_PREFIX}${file}`;
}

export function isSubjectNodeId(id: string): boolean {
  return id.startsWith(SUBJECT_NODE_PREFIX);
}

/** 从虚拟节点 id 还原文件路径。 */
export function subjectFileOf(virtualId: string): string {
  return virtualId.slice(SUBJECT_NODE_PREFIX.length);
}

/** 取学科名：路径首段（`mathematics/mathematics.yaml` → `mathematics`）。 */
export function subjectOf(file: string): string {
  return file.split("/")[0] ?? file;
}

/** 学科显示名（用于虚拟节点标题）。 */
export const SUBJECT_LABELS: Record<string, string> = {
  mathematics: "数学",
  physics: "物理",
  chemistry: "化学",
  biology: "生物",
};

export function subjectLabel(subject: string): string {
  return SUBJECT_LABELS[subject] ?? subject;
}

/**
 * 把「本文件之外的边」聚合成虚拟节点 + 虚拟边。
 *
 * @param nodes        当前文件已加载的节点
 * @param edges        当前文件已加载的边（可能含指向外部节点的悬空边）
 * @param externalById 外部节点索引（来自 `/node-index`，含**全部**文件；
 *                     本文件自己的节点会被排除）
 * @returns `{ virtualNodes, virtualEdges, groups }`
 *   - `virtualNodes`：每个被引用的外部文件一个虚拟节点
 *   - `virtualEdges`：`外部虚拟节点 → 本文件节点`（from 为虚拟节点，符合 from=前置 契约）
 *   - `groups`：展开面板用的明细
 */
export function buildCrossSubjectLayer(
  nodes: DepNode[],
  edges: DepEdge[],
  externalById: Map<string, ExternalNode>,
): { virtualNodes: DepNode[]; virtualEdges: DepEdge[]; groups: SubjectGroup[] } {
  const localIds = new Set(nodes.map((n) => n.id));

  // 找出所有"一端在外部"的边里，外部那一端的 id
  const referencedExternal = new Set<string>();
  for (const e of edges) {
    if (!localIds.has(e.from) && externalById.has(e.from)) referencedExternal.add(e.from);
    if (!localIds.has(e.to) && externalById.has(e.to)) referencedExternal.add(e.to);
  }
  if (referencedExternal.size === 0) return { virtualNodes: [], virtualEdges: [], groups: [] };

  // 按文件分组
  const byFile = new Map<string, ExternalNode[]>();
  for (const id of referencedExternal) {
    const ext = externalById.get(id);
    if (!ext) continue;
    const list = byFile.get(ext.file) ?? [];
    list.push(ext);
    byFile.set(ext.file, list);
  }

  const virtualNodes: DepNode[] = [];
  const virtualEdges: DepEdge[] = [];
  const groups: SubjectGroup[] = [];

  for (const [file, list] of [...byFile.entries()].sort()) {
    const virtualId = subjectNodeId(file);
    const subject = subjectOf(file);
    const sorted = [...list].sort((a, b) => a.name.localeCompare(b.name, "zh"));
    groups.push({ virtualId, file, subject, nodes: sorted });
    virtualNodes.push({
      id: virtualId,
      name: `${subjectLabel(subject)} · ${sorted.length} 个前置`,
      type: "concept",
      description: `跨学科引用（${file}）：${sorted.map((n) => n.name).join("、")}`,
    });

    // 外部 → 本地：外部是前置，本地是目标 ⇒ from=虚拟节点, to=本地节点
    const seen = new Set<string>();
    for (const e of edges) {
      if (localIds.has(e.from)) continue; // 本地作为前置的边不归这里管
      const ext = externalById.get(e.from);
      if (!ext || ext.file !== file) continue;
      if (!localIds.has(e.to)) continue;
      const key = `${virtualId}->${e.to}`;
      if (seen.has(key)) continue;
      seen.add(key);
      virtualEdges.push({ from: virtualId, to: e.to, type: e.type });
    }
  }

  return { virtualNodes, virtualEdges, groups };
}

/**
 * 判断一条边是否为跨学科边（任一端是外部节点）。
 * 编辑器保存时必须**剔除**这些边——它们借用虚拟节点渲染，
 * 真实边仍存在各学科自己的文件里，不应被写回当前文件。
 */
export function isCrossSubjectEdge(
  e: DepEdge,
  localIds: Set<string>,
  externalById: Map<string, ExternalNode>,
): boolean {
  const outsideFrom = !localIds.has(e.from) && externalById.has(e.from);
  const outsideTo = !localIds.has(e.to) && externalById.has(e.to);
  return outsideFrom || outsideTo;
}
