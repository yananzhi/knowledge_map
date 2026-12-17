/**
 * references.ts — 跨图整理所需的引用扫描与 ID 重写事实层（I05.3）。
 *
 * 只识别“谁引用了谁、引用在哪、是否跨出选区”，不决定业务政策。
 * 支持：父子、relations、软链接、HTML 页面 URL、错题/测验额外 JSON、学习计划。
 */

import type { KnowledgeNode, LearningPlan } from "@knowledge-world/shared";
import { collectPlanLinks } from "../share/plan-links.js";
import { scanMarkdownNodeLinks } from "../share/note-links.js";

export type ReferenceKind =
  | "parent"
  | "children"
  | "relation"
  | "link"
  | "html"
  | "markdown"
  | "mastery"
  | "wrongbook"
  | "quiz-evaluation"
  | "plan";

export type ReferenceScope = "internal" | "crossing-in" | "crossing-out" | "broken";

export interface ReferenceEdge {
  readonly kind: ReferenceKind;
  readonly from: string;
  readonly to: string;
  /** 可定位来源：`nodes/<id>/node.json#relations[0]`、`html:intro.html`、`plan:<id>` 等。 */
  readonly location: string;
  readonly scope: ReferenceScope;
  /** `from` 是否在选区内；计划来源固定为 false。 */
  readonly from_in_subtree: boolean;
}

export interface NodeReferenceContent {
  readonly nodeId: string;
  /** 页面文件名 → HTML 内容。 */
  readonly html?: Readonly<Record<string, string>>;
  /** 额外 JSON 文件名 → 原始文本（wrongbook.json / quiz-evaluation.json）。 */
  readonly extraJson?: Readonly<Record<string, string>>;
  /** Real note body (`note.md`) scanned for Markdown node links. */
  readonly noteMarkdown?: string;
}

export interface ReferenceScanInput {
  readonly nodes: Readonly<Record<string, KnowledgeNode>>;
  readonly subtreeIds: readonly string[];
  readonly contents?: readonly NodeReferenceContent[];
  readonly plans?: readonly LearningPlan[];
}

export interface ReferenceScanResult {
  readonly edges: readonly ReferenceEdge[];
  readonly warnings: readonly string[];
}

export interface ExtraJsonRef {
  readonly nodeId: string;
  readonly location: string;
}

export interface ExtraJsonScanResult {
  readonly refs: readonly ExtraJsonRef[];
  readonly warning: string | null;
}

export interface ReferenceRewritePolicy {
  /** 选区外引用：保留（复制试用）或丢弃（移入时断开）。 */
  readonly external: "keep" | "drop";
  /** 软链接目标在选区外：保留原目标，或置空成空节点。 */
  readonly danglingLink: "keep" | "null";
}

export interface NodeRewriteResult {
  readonly node: KnowledgeNode;
  readonly changed: boolean;
  readonly dropped: readonly string[];
}

export interface PlanRewriteResult {
  readonly plan: LearningPlan;
  readonly changed: boolean;
  /** 保留但未能映射的外部节点 ID（调用方需提示重新关联）。 */
  readonly unresolved: readonly string[];
}

/** 匹配 `/api/pages/{user}/{nodeId}`，nodeId 允许数字与连字符；不靠尾部斜杠。 */
const HTML_PAGE_URL_RE =
  /(?:https?:\/\/[^\s"'<>]+)?\/api\/pages\/([^/\s"'<>]+)\/([a-z][a-z0-9]*(?:-[a-z][a-z0-9]*)*)(?=[/?#"'\`\s>)|]|$)/g;

/** 抽取 HTML 中引用的节点 ID（去重保序）。 */
export function scanHtmlNodeIds(html: string): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const match of html.matchAll(HTML_PAGE_URL_RE)) {
    const id = match[2];
    if (id === undefined || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

/**
 * 抽取 wrongbook.json / quiz-evaluation.json 中的节点引用。
 * 坏 JSON 只返回 warning，由预览层决定是否阻断。
 */
export function scanExtraJsonNodeIds(raw: string, filename: string): ExtraJsonScanResult {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return { refs: [], warning: `额外 JSON 解析失败：${filename}` };
  }
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    return { refs: [], warning: `额外 JSON 顶层不是对象：${filename}` };
  }

  const refs: ExtraJsonRef[] = [];
  const record = data as Record<string, unknown>;
  if (typeof record.parent_node_id === "string") {
    refs.push({ nodeId: record.parent_node_id, location: "parent_node_id" });
  }

  if (Array.isArray(record.entries)) {
    record.entries.forEach((entry, entryIndex) => {
      if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return;
      const item = entry as Record<string, unknown>;
      if (Array.isArray(item.source_exam_nodes)) {
        item.source_exam_nodes.forEach((nodeId, sourceIndex) => {
          if (typeof nodeId === "string") {
            refs.push({
              nodeId,
              location: `entries[${entryIndex}].source_exam_nodes[${sourceIndex}]`,
            });
          }
        });
      }
      if (Array.isArray(item.wrong_records)) {
        item.wrong_records.forEach((wrongRecord, recordIndex) => {
          if (wrongRecord === null || typeof wrongRecord !== "object") return;
          const examNodeId = (wrongRecord as Record<string, unknown>).exam_node_id;
          if (typeof examNodeId === "string") {
            refs.push({
              nodeId: examNodeId,
              location: `entries[${entryIndex}].wrong_records[${recordIndex}].exam_node_id`,
            });
          }
        });
      }
    });
  }

  if (filename === "mastery.json" && Array.isArray(record.concepts)) {
    record.concepts.forEach((concept, conceptIndex) => {
      if (concept === null || typeof concept !== "object" || Array.isArray(concept)) return;
      const sourceExamNode = (concept as Record<string, unknown>).source_exam_node;
      if (typeof sourceExamNode === "string" && sourceExamNode.length > 0) {
        refs.push({ nodeId: sourceExamNode, location: `concepts[${conceptIndex}].source_exam_node` });
      }
    });
  }

  return { refs, warning: null };
}

function kindForExtraJson(filename: string): ReferenceKind | null {
  if (filename === "mastery.json") return "mastery";
  if (filename === "wrongbook.json") return "wrongbook";
  if (filename === "quiz-evaluation.json") return "quiz-evaluation";
  return null;
}

/**
 * 扫描选区相关引用。
 *
 * 父子/关系/软链接扫描**全图**（能看到外部节点指向选区的 incoming 边）；
 * HTML 与额外 JSON 只扫描 `contents` 显式提供的节点（避免无界读盘）。
 */
export function scanReferences(input: ReferenceScanInput): ReferenceScanResult {
  const nodeIds = new Set(Object.keys(input.nodes));
  const subtree = new Set(input.subtreeIds);
  const edges: ReferenceEdge[] = [];
  const warnings: string[] = [];

  const add = (kind: ReferenceKind, from: string, to: string, location: string): void => {
    const fromIn = subtree.has(from);
    const toInSubtree = subtree.has(to);
    const toExists = nodeIds.has(to);
    if (!toExists) {
      edges.push({
        kind,
        from,
        to,
        location,
        scope: "broken",
        from_in_subtree: fromIn,
      });
      return;
    }
    if (fromIn && toInSubtree) {
      edges.push({ kind, from, to, location, scope: "internal", from_in_subtree: true });
      return;
    }
    if (!fromIn && toInSubtree) {
      edges.push({ kind, from, to, location, scope: "crossing-in", from_in_subtree: false });
      return;
    }
    if (fromIn && !toInSubtree) {
      edges.push({ kind, from, to, location, scope: "crossing-out", from_in_subtree: true });
    }
    // 两端都在选区外：与本次整理无关，不登记。
  };

  for (const node of Object.values(input.nodes)) {
    if (typeof node.parent === "string" && node.parent.length > 0 && node.parent !== "root") {
      add("parent", node.id, node.parent, `nodes/${node.id}/node.json#parent`);
    }
    for (const childId of node.children) {
      add("children", node.id, childId, `nodes/${node.id}/node.json#children`);
    }
    for (const relation of node.relations) {
      add("relation", node.id, relation, `nodes/${node.id}/node.json#relations`);
    }
    if (typeof node.link_target === "string" && node.link_target.length > 0) {
      add("link", node.id, node.link_target, `nodes/${node.id}/node.json#link_target`);
    }
  }

  for (const content of input.contents ?? []) {
    if (!input.nodes[content.nodeId]) {
      warnings.push(`引用了不存在的节点内容：${content.nodeId}`);
      continue;
    }
    for (const [filename, html] of Object.entries(content.html ?? {})) {
      for (const targetId of scanHtmlNodeIds(html)) {
        add("html", content.nodeId, targetId, `html:${filename}`);
      }
    }
    if (typeof content.noteMarkdown === "string") {
      for (const targetId of scanMarkdownNodeLinks(content.noteMarkdown, nodeIds).targetIds) {
        add("markdown", content.nodeId, targetId, "note.md");
      }
    }
    for (const [filename, raw] of Object.entries(content.extraJson ?? {})) {
      const kind = kindForExtraJson(filename);
      if (kind === null) {
        warnings.push(`未识别的额外 JSON：${filename}`);
        continue;
      }
      const scanned = scanExtraJsonNodeIds(raw, filename);
      if (scanned.warning !== null) warnings.push(scanned.warning);
      for (const ref of scanned.refs) {
        add(kind, content.nodeId, ref.nodeId, `${filename}:${ref.location}`);
      }
    }
  }

  for (const plan of input.plans ?? []) {
    for (const nodeId of collectPlanLinks(plan)) {
      add("plan", `plan:${plan.id}`, nodeId, `plan:${plan.id}`);
    }
  }

  return { edges, warnings };
}

function mapIdList(
  ids: readonly string[],
  idMap: ReadonlyMap<string, string>,
  policy: ReferenceRewritePolicy,
  dropped: string[],
): string[] {
  const out: string[] = [];
  for (const id of ids) {
    const mapped = idMap.get(id);
    if (mapped !== undefined) {
      out.push(mapped);
      continue;
    }
    if (policy.external === "drop") {
      dropped.push(id);
      continue;
    }
    out.push(id);
  }
  return out;
}

function sameIds(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

/**
 * 重写 node.json 里的节点 ID 引用。
 *
 * - `parent` / `children` / `relations`：内部按 idMap；外部按 policy.external；
 * - `link_target`：内部按 idMap；外部按 policy.danglingLink（keep/null）；
 * - 空 idMap 是 no-op（无法区分本站引用与外部同名 ID）。
 */
export function rewriteNodeReferences(
  node: KnowledgeNode,
  idMap: ReadonlyMap<string, string>,
  policy: ReferenceRewritePolicy,
): NodeRewriteResult {
  if (idMap.size === 0) return { node, changed: false, dropped: [] };

  const dropped: string[] = [];
  const newId = idMap.get(node.id) ?? node.id;
  const children = mapIdList(node.children, idMap, policy, dropped);
  const relations = mapIdList(node.relations, idMap, policy, dropped);

  let parent = node.parent;
  if (typeof parent === "string" && parent.length > 0) {
    const mapped = idMap.get(parent);
    if (mapped !== undefined) parent = mapped;
    else if (policy.external === "drop") {
      dropped.push(parent);
      parent = undefined;
    }
  }

  let linkTarget = node.link_target;
  if (typeof linkTarget === "string" && linkTarget.length > 0) {
    const mapped = idMap.get(linkTarget);
    if (mapped !== undefined) linkTarget = mapped;
    else if (policy.danglingLink === "null") {
      dropped.push(linkTarget);
      linkTarget = null;
    }
  }

  const changed =
    newId !== node.id ||
    parent !== node.parent ||
    linkTarget !== node.link_target ||
    !sameIds(children, node.children) ||
    !sameIds(relations, node.relations);

  if (!changed) return { node, changed: false, dropped };

  const next: KnowledgeNode = {
    ...node,
    id: newId,
    children,
    relations,
    link_target: linkTarget,
  };
  if (parent === undefined) delete next.parent;
  else next.parent = parent;

  return { node: next, changed: true, dropped };
}

function withNodeId<T extends { node_id?: string }>(entry: T, nodeId: string | undefined): T {
  if (nodeId === undefined) {
    const copy = { ...entry };
    delete copy.node_id;
    return copy;
  }
  return { ...entry, node_id: nodeId };
}

/**
 * 重写学习计划里的节点直链。计划本身不随内容移动；这里只生成“改写后的计划”，
 * 是否落盘、哪些条目重新关联由 F08 的业务政策决定。
 */
export function rewritePlanNodeRefs(
  plan: LearningPlan,
  idMap: ReadonlyMap<string, string>,
  policy: ReferenceRewritePolicy,
): PlanRewriteResult {
  if (idMap.size === 0) return { plan, changed: false, unresolved: [] };

  const unresolved = new Set<string>();
  const next = structuredClone(plan);

  const rewriteId = (nodeId: string | undefined): { id: string | undefined; drop: boolean } => {
    if (nodeId === undefined) return { id: undefined, drop: false };
    const mapped = idMap.get(nodeId);
    if (mapped !== undefined) return { id: mapped, drop: false };
    if (policy.external === "drop") return { id: undefined, drop: true };
    unresolved.add(nodeId);
    return { id: nodeId, drop: false };
  };

  next.prerequisites = next.prerequisites.flatMap((entry) => {
    const result = rewriteId(entry.node_id);
    return result.drop ? [] : [withNodeId(entry, result.id)];
  });

  next.concepts = next.concepts.flatMap((entry) => {
    const result = rewriteId(entry.node_id);
    if (result.drop) return [];
    const tasks = entry.tasks.flatMap((task) => {
      const taskResult = rewriteId(task.node_id);
      return taskResult.drop ? [] : [withNodeId(task, taskResult.id)];
    });
    return [{ ...withNodeId(entry, result.id), tasks }];
  });

  next.applications = next.applications.flatMap((entry) => {
    const result = rewriteId(entry.node_id);
    return result.drop ? [] : [withNodeId(entry, result.id)];
  });

  next.extensions = next.extensions.flatMap((entry) => {
    const result = rewriteId(entry.node_id);
    return result.drop ? [] : [withNodeId(entry, result.id)];
  });

  const changed = JSON.stringify(plan) !== JSON.stringify(next);
  return { plan: next, changed, unresolved: [...unresolved] };
}
