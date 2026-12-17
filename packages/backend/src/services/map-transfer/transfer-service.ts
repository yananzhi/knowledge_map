/**
 * transfer-service.ts — F07 跨图复制 / F08 跨图移入（含撤销）的事实层。
 *
 * 通过 I03 的 handler 注册表复用“预览 → 确认 → 操作记录”：
 *   copy / move            → 目标图新增子树（move 同时摘除源图）
 *   copy-undo / move-undo  → 仅在两图快照未变时反向发布
 *
 * 发布使用 I03 的 `PublishChange`：节点目录先写 operations/<opId>.staging/，
 * 再整目录 rename；目标先写、源后删，保证中断时可续做而不会先丢源。
 */

import { createHash, randomUUID } from "node:crypto";
import fse from "fs-extra";
import path from "node:path";
import { z } from "zod";
import {
  CURRENT_DATA_VERSION,
  KnowledgeNodeSchema,
  isLinkNode,
  type KnowledgeNode,
  type MapOperation,
  type MapOperationPreview,
  type MapPreviewDifference,
  type MapPreviewEffect,
  type MapPreviewFact,
  type MapRoot,
} from "@knowledge-world/shared";
import { MapScopeError } from "../knowledge-maps/errors.js";
import {
  getMapOperationHandler,
  readOperationPreview,
  registerMapOperationHandler,
  type MapOperationPreviewContext,
  type MapOperationPreviewDraft,
} from "../knowledge-maps/preview-service.js";
import { digestOfFile, type PublishChange } from "../knowledge-maps/publish-service.js";
import { readOperation } from "../knowledge-maps/operation-service.js";
import type { MapScope } from "../knowledge-maps/map-scope.js";
import { MapService } from "../map-service.js";
import {
  allocateSubtreeIds,
  collectClosedSubtree,
  findParentId,
  findParentIds,
  normalizeSubtreeRoots,
  readMapStructure,
  scanReferences,
  type MapStructureNode,
  type MapStructureSnapshot,
  type ReferenceEdge,
} from "../map-structure/index.js";
import { remapExtraJsonIds, remapMasteryJsonIds, remapNotePackageLinks } from "../share/remap.js";
import {
  collectNotePackage,
  computeNotePackageDigest,
  writeNotePackageToDirectory,
  type NotePackage,
} from "../notes/note-package.js";
import { remapTransferHtmlUrls } from "./html-remap.js";
import {
  batchBlockedMessage,
  batchCopyWarning,
  findIntersectingBatches,
} from "./batch-intersect.js";

export type TransferMode = "copy" | "move";

export interface TransferPolicy {
  readonly external_refs: "keep" | "drop";
  readonly dangling_link: "keep" | "null";
}

export interface TransferInput {
  readonly roots: readonly string[];
  readonly policy?: Partial<TransferPolicy>;
}

const DEFAULT_POLICY: TransferPolicy = { external_refs: "drop", dangling_link: "null" };

function normalizePolicy(policy: Partial<TransferPolicy> | undefined): TransferPolicy {
  return { ...DEFAULT_POLICY, ...(policy ?? {}) };
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function digestJson(value: unknown): string {
  return sha256(JSON.stringify(value));
}

function requireScopes(context: MapOperationPreviewContext): {
  source: MapScope;
  target: MapScope;
} {
  if (
    !context.sourceScope ||
    !context.targetScope ||
    context.sourceMapId === null ||
    context.targetMapId === null
  ) {
    throw new MapScopeError("INVALID_REQUEST", "跨图操作必须同时指定源图与目标图");
  }
  if (context.sourceMapId === context.targetMapId) {
    throw new MapScopeError("INVALID_REQUEST", "源图与目标图不能相同；同图复制请用原入口");
  }
  return { source: context.sourceScope, target: context.targetScope };
}

function mapServiceOf(scope: MapScope): MapService {
  return new MapService(scope.mapDataRoot);
}

function nodeDirOf(scope: MapScope, nodeId: string): string {
  return path.join(scope.mapDir, "nodes", nodeId);
}

function moveSourceBackupDirOf(
  space: MapOperationPreviewContext["space"],
  operationId: string,
  nodeId: string,
): string {
  return path.join(space.operationsDir, `${operationId}.transfer`, "source-original", nodeId);
}

function mapJsonOf(scope: MapScope): string {
  return path.join(scope.mapDir, "map.json");
}

function parentStateDigest(snapshot: MapStructureSnapshot, parentId: string): string {
  if (parentId === "root") {
    return digestJson({ children: snapshot.map.children, parent: null });
  }
  const parent = snapshot.nodes[parentId];
  if (!parent) {
    throw new MapScopeError("TARGET_UNAVAILABLE", `目标父节点不存在：${parentId}`, { parentId });
  }
  return digestJson({
    children: snapshot.map.children,
    parent: {
      id: parent.id,
      label: parent.label,
      children: parent.children,
      link_target: parent.link_target,
    },
  });
}

async function subtreeDigest(
  scope: MapScope,
  source: MapStructureSnapshot,
  ids: readonly string[],
  mode: TransferMode,
): Promise<string> {
  const selected = new Set(ids);
  const nodes: Array<Record<string, unknown>> = [];
  for (const id of ids) {
    const node = source.nodes[id];
    const dir = nodeDirOf(scope, id);
    const notePackage = isRealNoteStructure(node)
      ? await collectTransferNotePackage(scope, node)
      : null;
    const html = await Promise.all(
      (node?.html_files ?? []).map(async (filename) => [filename, await digestOfFile(path.join(dir, filename))]),
    );
    const personal = mode === "move"
      ? await Promise.all(
          ["mastery.json", "wrongbook.json", "quiz-evaluation.json"].map(async (filename) =>
            [filename, await digestOfFile(path.join(dir, filename))],
          ),
        )
      : [];
    nodes.push({
      id,
      structure: {
        parent: node?.parent ?? null,
        children: node?.children ?? [],
        relations: node?.relations ?? [],
        link_target: node?.link_target ?? null,
        html_files: node?.html_files ?? [],
      },
      node_json: await digestOfFile(path.join(dir, "node.json")),
      html,
      personal,
      note: notePackage
        ? {
            digest: computeNotePackageDigest(notePackage),
            markdownSha256: notePackage.markdownSha256,
            missingAssets: notePackage.missingAssetCount,
            externalImages: notePackage.externalImageCount,
          }
        : null,
    });
  }
  const sourceParents = new Set(
    ids.map((id) => findParentId(source.nodes, id)).filter(
      (parentId): parentId is string => parentId !== null && !selected.has(parentId),
    ),
  );
  const parentFiles = await Promise.all(
    [...sourceParents].map(async (parentId) => ({
      id: parentId,
      node_json: await digestOfFile(path.join(nodeDirOf(scope, parentId), "node.json")),
    })),
  );
  const rootPositions = source.map.children.flatMap((child, index) =>
    selected.has(child.id) ? [[child.id, index]] : [],
  );
  return digestJson({ nodes, parentFiles, rootPositions });
}

function isRealNoteStructure(node: MapStructureNode | undefined): node is MapStructureNode {
  return node !== undefined && node.node_type === "page:note" && !node.is_link;
}

async function collectTransferNotePackage(
  scope: MapScope,
  node: MapStructureNode,
): Promise<NotePackage> {
  try {
    return await collectNotePackage(nodeDirOf(scope, node.id));
  } catch (error) {
    throw new MapScopeError(
      "INVALID_REQUEST",
      `笔记正文或图片无法安全读取：${node.id}（${error instanceof Error ? error.message : String(error)}）`,
      { nodeId: node.id },
    );
  }
}

async function readNodeHtml(scope: MapScope, node: MapStructureNode): Promise<Map<string, string>> {
  const dir = nodeDirOf(scope, node.id);
  const files = new Map<string, string>();
  for (const filename of node.html_files) {
    try {
      files.set(filename, await fse.readFile(path.join(dir, filename), "utf-8"));
    } catch {
      // 页面缺失不阻断结构预览；导入时按无页处理。
    }
  }
  return files;
}

async function collectReferenceEdges(
  source: MapScope,
  sourceSnapshot: MapStructureSnapshot,
  subtreeIds: readonly string[],
): Promise<ReferenceEdge[]> {
  const contents = [];
  for (const id of subtreeIds) {
    const node = sourceSnapshot.nodes[id];
    if (!node) continue;
    const html = await readNodeHtml(source, node);
    const extraJson: Record<string, string> = {};
    for (const filename of ["mastery.json", "wrongbook.json", "quiz-evaluation.json"]) {
      try {
        extraJson[filename] = await fse.readFile(path.join(nodeDirOf(source, id), filename), "utf-8");
      } catch {
        // 无个人记录
      }
    }
    let noteMarkdown: string | undefined;
    if (isRealNoteStructure(node)) {
      try {
        noteMarkdown = await fse.readFile(path.join(nodeDirOf(source, id), "note.md"), "utf-8");
      } catch {
        // Missing body is reported by the package digest/read path.
      }
    }
    contents.push({
      nodeId: id,
      html: Object.fromEntries(html),
      extraJson,
      ...(noteMarkdown !== undefined ? { noteMarkdown } : {}),
    });
  }
  return [...scanReferences({ nodes: sourceSnapshot.nodes, subtreeIds, contents }).edges];
}

interface TransferPlan {
  readonly mode: TransferMode;
  readonly policy: TransferPolicy;
  readonly sourceScope: MapScope;
  readonly targetScope: MapScope;
  readonly roots: readonly string[];
  readonly subtreeIds: readonly string[];
  readonly idMap: ReadonlyMap<string, string>;
  readonly source: MapStructureSnapshot;
  readonly target: MapStructureSnapshot;
  readonly edges: readonly ReferenceEdge[];
}

async function buildPlan(
  context: MapOperationPreviewContext,
  mode: TransferMode,
): Promise<TransferPlan> {
  const { source, target } = requireScopes(context);
  const sourceSnapshot = await readMapStructure(source);
  const targetSnapshot = await readMapStructure(target);
  const normalized = normalizeSubtreeRoots(sourceSnapshot.nodes, inputRoots(context));
  if (normalized.missing.length > 0) {
    throw new MapScopeError("INVALID_REQUEST", `源节点不存在：${normalized.missing.join("、")}`, {
      missing: normalized.missing.join("、"),
    });
  }
  if (normalized.invalid.length > 0) {
    throw new MapScopeError("INVALID_REQUEST", "地图根不能作为跨图源", {
      invalid: normalized.invalid.join("、"),
    });
  }
  const subtree = collectClosedSubtree(sourceSnapshot.nodes, normalized.roots);
  if (subtree.ids.length === 0) {
    throw new MapScopeError("INVALID_REQUEST", "选区为空");
  }
  const ambiguousParents = subtree.ids.filter((id) => findParentIds(sourceSnapshot, id).length > 1);
  if (ambiguousParents.length > 0) {
    throw new MapScopeError(
      "INVALID_REQUEST",
      `源节点存在多个父位置：${ambiguousParents.join("、")}`,
      { nodeIds: ambiguousParents.join("、") },
    );
  }
  const parentId = context.parentId ?? "root";
  if (parentId !== "root") {
    const parent = targetSnapshot.nodes[parentId];
    if (!parent) {
      throw new MapScopeError("TARGET_UNAVAILABLE", `目标父节点不存在：${parentId}`, { parentId });
    }
    if (isLinkNode(parent)) {
      throw new MapScopeError("INVALID_REQUEST", `目标父节点「${parent.label}」是软链接，不能挂载`);
    }
  }
  const idMap = allocateSubtreeIds(targetSnapshot.nodes, subtree.ids);
  const targetNoteUids = new Map<string, string>();
  if (mode === "move") {
    for (const targetNode of Object.values(targetSnapshot.nodes)) {
      if (isRealNoteStructure(targetNode) && targetNode.note_uid) {
        targetNoteUids.set(targetNode.note_uid, targetNode.id);
      }
    }
  }
  for (const sourceId of subtree.ids) {
    const sourceNode = sourceSnapshot.nodes[sourceId];
    if (!isRealNoteStructure(sourceNode)) continue;
    if (!sourceNode.note_uid) {
      throw new MapScopeError("INVALID_REQUEST", `笔记节点缺少 note_uid：${sourceId}`, { nodeId: sourceId });
    }
    if (mode === "move") {
      const occupiedBy = targetNoteUids.get(sourceNode.note_uid);
      if (occupiedBy) {
        throw new MapScopeError(
          "INVALID_REQUEST",
          `目标图已有相同笔记 UID，不能移入：${sourceId}（占用节点 ${occupiedBy}）`,
          { nodeId: sourceId, occupiedBy },
        );
      }
    }
  }
  const edges = await collectReferenceEdges(source, sourceSnapshot, subtree.ids);
  return {
    mode,
    policy: normalizePolicy((context.input as { policy?: Partial<TransferPolicy> }).policy),
    sourceScope: source,
    targetScope: target,
    roots: normalized.roots,
    subtreeIds: subtree.ids,
    idMap,
    source: sourceSnapshot,
    target: targetSnapshot,
    edges,
  };
}

function inputRoots(context: MapOperationPreviewContext): string[] {
  const roots = (context.input as { roots?: unknown }).roots;
  if (!Array.isArray(roots) || roots.length === 0 || roots.some((id) => typeof id !== "string")) {
    throw new MapScopeError("INVALID_REQUEST", "roots 必须是非空节点 ID 数组");
  }
  return roots as string[];
}

function referencesCrossingOut(edges: readonly ReferenceEdge[]): ReferenceEdge[] {
  return edges.filter(
    (edge) => edge.scope === "crossing-out" || edge.scope === "broken",
  );
}

function effectsOf(plan: TransferPlan, pageCount: number, personalFiles: number): MapPreviewEffect[] {
  const effects: MapPreviewEffect[] = [
    { kind: "create", label: `目标新增 ${plan.subtreeIds.length} 个节点`, count: plan.subtreeIds.length, details: [] },
    { kind: "create", label: `复制 ${pageCount} 个页面`, count: pageCount, details: [] },
  ];
  if (plan.mode === "move") {
    effects.push({
      kind: "remove",
      label: `源图摘除 ${plan.subtreeIds.length} 个节点`,
      count: plan.subtreeIds.length,
      details: [],
    });
    if (personalFiles > 0) {
      effects.push({
        kind: "move",
        label: `随迁 ${personalFiles} 个个人学习记录文件`,
        count: personalFiles,
        details: [],
      });
    }
  }
  const conflicts = [...plan.idMap.entries()].filter(([from, to]) => from !== to);
  if (conflicts.length > 0) {
    effects.push({
      kind: "update",
      label: `${conflicts.length} 个同名对象将分配新 ID`,
      count: conflicts.length,
      details: conflicts.slice(0, 10).map(([from, to]) => `${from} → ${to}`),
    });
  }
  const crossing = referencesCrossingOut(plan.edges);
  if (crossing.length > 0) {
    effects.push({
      kind: "reference",
      label: `${crossing.length} 条包外引用将断开`,
      count: crossing.length,
      details: crossing.slice(0, 10).map((edge) => `${edge.kind}: ${edge.from} → ${edge.to}`),
    });
  }
  return effects;
}

async function countPersonalFiles(source: MapScope, nodeIds: readonly string[]): Promise<number> {
  let count = 0;
  for (const id of nodeIds) {
    for (const filename of ["mastery.json", "wrongbook.json", "quiz-evaluation.json"]) {
      if (await fse.pathExists(path.join(nodeDirOf(source, id), filename))) count++;
    }
  }
  return count;
}

async function pageCountOf(source: MapScope, ids: readonly string[]): Promise<number> {
  let count = 0;
  for (const id of ids) {
    try {
      const node = KnowledgeNodeSchema.parse(
        await fse.readJson(path.join(nodeDirOf(source, id), "node.json")),
      );
      count += node.html_files.length;
    } catch {
      // 缺失按无页
    }
  }
  return count;
}

/** 预览：读取一致状态、收敛选区、分配 ID、扫描引用。 */
export async function buildTransferPreview(
  context: MapOperationPreviewContext,
  mode: TransferMode,
): Promise<MapOperationPreviewDraft> {
  const { source, target } = requireScopes(context);
  const plan = await buildPlan(context, mode);
  const pages = await pageCountOf(source, plan.subtreeIds);
  const personal = mode === "move" ? await countPersonalFiles(source, plan.subtreeIds) : 0;
  const policy = digestJson(plan.policy);
  const parentId = context.parentId ?? "root";

  const warnings: string[] = [];
  const crossing = referencesCrossingOut(plan.edges);
  if (crossing.length > 0) {
    warnings.push(`${crossing.length} 条包外引用将按策略${plan.policy.external_refs === "drop" ? "断开" : "保留"}`);
  }

  // R04：源图运行中批次触及移出/复制子树 → move 拦、copy 警告（confirm 重校验同样拦）。
  const intersecting = await findIntersectingBatches(context.space, source.mapId, plan.subtreeIds);
  if (intersecting.length > 0) {
    if (mode === "move") {
      throw new MapScopeError("BATCH_INTERSECT", batchBlockedMessage(intersecting), {
        batchIds: intersecting.map((hit) => hit.batchId).join("、"),
        nodeIds: [...new Set(intersecting.flatMap((hit) => hit.nodeIds))].join("、"),
      });
    }
    warnings.push(batchCopyWarning(intersecting));
  }

  return {
    summary:
      mode === "copy"
        ? `从「${source.entry.name}」复制 ${plan.subtreeIds.length} 个节点到「${target.entry.name}」`
        : `从「${source.entry.name}」移入 ${plan.subtreeIds.length} 个节点到「${target.entry.name}」`,
    effects: effectsOf(plan, pages, personal),
    facts: [
      { key: "source.map", digest: source.mapId },
      { key: "target.map", digest: target.mapId },
      { key: "source.subtree", digest: await subtreeDigest(source, plan.source, plan.subtreeIds, mode) },
      { key: "target.parent", digest: parentStateDigest(plan.target, parentId) },
      { key: "transfer.policy", digest: policy },
      // 目标图任何新增的占用 ID 都会改变分配结果。不绑定这一项，确认阶段
      // buildPlan 重算出的 idMap 会与 preview.objects / 用户看到的预览不一致，
      // 撤销将按旧 ID 删除，留下孤儿节点。
      { key: "target.id_map", digest: digestJson([...plan.idMap.entries()]) },
    ],
    warnings,
    handler_input: {
      roots: plan.roots,
      order: plan.subtreeIds,
      policy: plan.policy,
    },
    objects: [...plan.idMap.entries()].map(([sourceId, targetId]) => {
      const sourceParentId = findParentId(plan.source.nodes, sourceId);
      const siblings = sourceParentId
        ? plan.source.nodes[sourceParentId]?.children ?? []
        : plan.source.map.children.map((child) => child.id);
      const sourceParentIndex = siblings.indexOf(sourceId);
      return {
        source_id: sourceId,
        target_id: targetId,
        pages: {},
        // parent 字段可能失真，用合并 children 索引后的父判定，撤销才能挂回原位。
        source_parent_id: sourceParentId,
        ...(sourceParentIndex >= 0 ? { source_parent_index: sourceParentIndex } : {}),
      };
    }),
  };
}

function targetNodeOf(
  sourceNode: MapStructureNode,
  sourceId: string,
  plan: TransferPlan,
  parentId: string,
  rootIds: ReadonlySet<string>,
): KnowledgeNode {
  const newId = plan.idMap.get(sourceId) as string;
  const isRoot = rootIds.has(sourceId);
  const mapped = (id: string): string | null => plan.idMap.get(id) ?? null;
  const children = sourceNode.children
    .map((id) => mapped(id))
    .filter((id): id is string => id !== null);
  const relations: string[] = [];
  for (const relation of sourceNode.relations) {
    const next = mapped(relation);
    if (next) relations.push(next);
    else if (plan.policy.external_refs === "keep") relations.push(relation);
  }
  let linkTarget: string | null = null;
  if (sourceNode.link_target) {
    linkTarget = mapped(sourceNode.link_target) ?? null;
    if (!linkTarget && plan.policy.dangling_link === "keep") linkTarget = sourceNode.link_target;
  }
  const parent = isRoot ? (parentId === "root" ? undefined : parentId) : (sourceNode.parent ? mapped(sourceNode.parent) ?? undefined : undefined);
  const htmlFiles = [...sourceNode.html_files];
  const primary = sourceNode.primary_html_file && htmlFiles.includes(sourceNode.primary_html_file)
    ? sourceNode.primary_html_file
    : null;
  const noteUid = isRealNoteStructure(sourceNode)
    ? (plan.mode === "copy" ? randomUUID() : sourceNode.note_uid)
    : undefined;
  if (isRealNoteStructure(sourceNode) && !noteUid) {
    throw new MapScopeError("INVALID_REQUEST", `笔记节点缺少 note_uid：${sourceId}`, { nodeId: sourceId });
  }
  return KnowledgeNodeSchema.parse({
    ...sourceNode,
    id: newId,
    parent,
    children,
    relations,
    link_target: linkTarget,
    html_files: htmlFiles,
    primary_html_file: primary,
    status: "unvisited",
    guidance: plan.mode === "copy" ? null : sourceNode.guidance,
    ...(noteUid ? { note_uid: noteUid } : {}),
    _version: CURRENT_DATA_VERSION,
  });
}

interface TransferSourceFiles {
  readonly html: Map<string, string>;
  readonly extra: Map<string, string>;
  readonly notePackage: NotePackage | null;
}

async function writeStagedNode(
  space: MapOperationPreviewContext["space"],
  operationId: string,
  sourceMapId: string,
  targetMapId: string,
  sourceNodeId: string,
  userId: string,
  externalRefs: TransferPolicy["external_refs"],
  node: KnowledgeNode,
  sourceFiles: TransferSourceFiles,
  mode: TransferMode,
  idMap: ReadonlyMap<string, string>,
): Promise<string> {
  const rel = `${targetMapId}/nodes/${node.id}`;
  const dir = path.join(space.operationsDir, `${operationId}.transfer`, rel);
  await fse.ensureDir(dir);
  await fse.writeJson(path.join(dir, "node.json"), node, { spaces: 2 });
  if (node.node_type === "page:note" && !node.link_target) {
    if (!sourceFiles.notePackage) {
      throw new MapScopeError("INVALID_REQUEST", `笔记节点缺少可复制的正文资源：${sourceNodeId}`, {
        nodeId: sourceNodeId,
      });
    }
    try {
      const rewritten = remapNotePackageLinks(sourceFiles.notePackage, idMap, {
        rewriteUrl: (url) => remapTransferHtmlUrls(url, new Map(idMap), {
          userId,
          sourceMapId,
          targetMapId,
          sourceNodeId,
          externalRefs,
        }, "note.md"),
      });
      await writeNotePackageToDirectory(rewritten.notePackage, dir);
    } catch (error) {
      throw new MapScopeError(
        "INVALID_REQUEST",
        `笔记副本写入失败：${sourceNodeId}（${error instanceof Error ? error.message : String(error)}）`,
        { nodeId: sourceNodeId },
      );
    }
  }
  for (const [filename, content] of sourceFiles.html) {
    await fse.writeFile(
      path.join(dir, filename),
      remapTransferHtmlUrls(content, new Map(idMap), {
        userId,
        sourceMapId,
        targetMapId,
        sourceNodeId,
        externalRefs,
      }, filename),
      "utf-8",
    );
  }
  if (mode === "move") {
    for (const [filename, content] of sourceFiles.extra) {
      const remapped = filename === "mastery.json"
        ? remapMasteryJsonIds(content, idMap, externalRefs)
        : remapExtraJsonIds(content, new Map(idMap), filename);
      await fse.writeFile(path.join(dir, filename), remapped, "utf-8");
    }
  }
  return `operations/${operationId}.transfer/${rel}`;
}

async function readSourceFiles(
  scope: MapScope,
  node: MapStructureNode,
): Promise<TransferSourceFiles> {
  const html = await readNodeHtml(scope, node);
  const extra = new Map<string, string>();
  for (const filename of ["mastery.json", "wrongbook.json", "quiz-evaluation.json"]) {
    try {
      extra.set(filename, await fse.readFile(path.join(nodeDirOf(scope, node.id), filename), "utf-8"));
    } catch {
      // 无个人记录
    }
  }
  const notePackage = isRealNoteStructure(node)
    ? await collectTransferNotePackage(scope, node)
    : null;
  return { html, extra, notePackage };
}

function replaceMapRoot(
  map: MapRoot,
  add: readonly { id: string; label: string; index?: number }[],
  removeIds: readonly string[],
): MapRoot {
  const remove = new Set(removeIds);
  const children = map.children.filter((child) => !remove.has(child.id));
  const orderedAdd = add.some((item) => item.index !== undefined)
    ? [...add].sort((left, right) =>
        (left.index ?? Number.MAX_SAFE_INTEGER) - (right.index ?? Number.MAX_SAFE_INTEGER),
      )
    : add;
  for (const item of orderedAdd) {
    if (children.some((child) => child.id === item.id)) continue;
    const child = { id: item.id, label: item.label, ref: `nodes/${item.id}/node.json` };
    if (item.index === undefined) children.push(child);
    else children.splice(Math.min(item.index, children.length), 0, child);
  }
  return { ...map, children };
}

function addIdsToParentNode(
  parent: KnowledgeNode,
  addIds: readonly string[],
  removeIds: readonly string[],
): KnowledgeNode {
  const remove = new Set(removeIds);
  const children = parent.children.filter((id) => !remove.has(id));
  for (const id of addIds) if (!children.includes(id)) children.push(id);
  return { ...parent, children };
}

function restoreIndexedChildren(
  parent: KnowledgeNode,
  additions: readonly { id: string; index: number | null }[],
): KnowledgeNode {
  const children = [...parent.children];
  for (const item of [...additions].sort((left, right) =>
    (left.index ?? Number.MAX_SAFE_INTEGER) - (right.index ?? Number.MAX_SAFE_INTEGER),
  )) {
    if (children.includes(item.id)) continue;
    if (item.index === null) children.push(item.id);
    else children.splice(Math.min(item.index, children.length), 0, item.id);
  }
  return { ...parent, children };
}

function mapRootJson(map: MapRoot): string {
  return JSON.stringify(map, null, 2);
}

function nodeJson(node: KnowledgeNode): string {
  return JSON.stringify(node, null, 2);
}

/**
 * 把多个根按它们在源图里的父节点分组。
 * 不同父的根必须各自摘除 / 挂回，不能只看 roots[0] 的父。
 * 父节点本身也在本次移动的子树内时，父目录会被整体删除，无需改索引。
 */
function groupRootsByParent(
  snapshot: MapStructureSnapshot,
  roots: readonly string[],
  subtreeIdSet: ReadonlySet<string>,
): { rootLevel: string[]; byParent: Map<string, string[]> } {
  const rootLevel: string[] = [];
  const byParent = new Map<string, string[]>();
  for (const rootId of roots) {
    const parent = findParentId(snapshot.nodes, rootId);
    if (parent && subtreeIdSet.has(parent)) continue;
    if (!parent) {
      rootLevel.push(rootId);
    } else {
      const group = byParent.get(parent) ?? [];
      group.push(rootId);
      byParent.set(parent, group);
    }
  }
  return { rootLevel, byParent };
}

/** 反向 ID 映射：目标副本 ID → 源图原 ID。撤销恢复节点内容时使用。 */
function reverseIdMap(pairs: UndoPlan["objectPairs"]): Map<string, string> {
  return new Map(pairs.map((pair) => [pair.targetId, pair.sourceId]));
}

/**
 * 把目标副本目录反向改写回源图原貌。
 * 副本里的 node.json 是 targetNodeOf() 产出的（新 ID / 目标父 / 改写过的引用），
 * HTML 与 extra JSON 里的链接/ID 也指向目标图；撤销必须一并还原，
 * 否则恢复出来的节点 id 与目录名不一致、页面链接指向另一张图。
 */
async function restoreCopiedNodeDir(
  stagedDir: string,
  pair: UndoPlan["objectPairs"][number],
  isRoot: boolean,
  reverse: ReadonlyMap<string, string>,
  sourceMapId: string,
  targetMapId: string,
  userId: string,
): Promise<void> {
  const nodePath = path.join(stagedDir, "node.json");
  const copied = KnowledgeNodeSchema.parse(await fse.readJson(nodePath));
  const mapped = (id: string): string => reverse.get(id) ?? id;
  const restored = KnowledgeNodeSchema.parse({
    ...copied,
    id: pair.sourceId,
    parent: isRoot
      ? pair.sourceParentId ?? undefined
      : copied.parent
        ? mapped(copied.parent)
        : undefined,
    children: copied.children.map(mapped),
    relations: copied.relations.map(mapped),
    link_target: copied.link_target ? mapped(copied.link_target) : null,
  });
  await fse.writeFile(nodePath, nodeJson(restored), "utf-8");

  for (const filename of restored.html_files) {
    const htmlPath = path.join(stagedDir, filename);
    if (!(await fse.pathExists(htmlPath))) continue;
    const html = await fse.readFile(htmlPath, "utf-8");
    await fse.writeFile(
      htmlPath,
      remapTransferHtmlUrls(html, reverse, {
        userId,
        sourceMapId: targetMapId,
        targetMapId: sourceMapId,
        sourceNodeId: pair.targetId,
        externalRefs: "drop",
      }, filename),
      "utf-8",
    );
  }
  for (const filename of ["mastery.json", "wrongbook.json", "quiz-evaluation.json"]) {
    const extraPath = path.join(stagedDir, filename);
    if (!(await fse.pathExists(extraPath))) continue;
    const raw = await fse.readFile(extraPath, "utf-8");
    await fse.writeFile(extraPath, remapExtraJsonIds(raw, new Map(reverse), filename), "utf-8");
  }
}

/** 生成 copy/move 的双图文件变更（目标先写、源后删）。 */
export async function buildTransferChanges(
  context: MapOperationPreviewContext,
  preview: MapOperationPreview,
  mode: TransferMode,
): Promise<readonly PublishChange[]> {
  const { source, target } = requireScopes(context);
  const plan = await buildPlan(context, mode);
  const order = (preview.handler_input as { order?: string[] }).order ?? plan.subtreeIds;
  const parentId = context.parentId ?? "root";
  const rootSet = new Set(plan.roots);
  const changes: PublishChange[] = [];

  for (const sourceId of order) {
    const node = plan.source.nodes[sourceId];
    if (!node) continue;
    const targetNode = targetNodeOf(node, sourceId, plan, parentId, rootSet);
    const files = await readSourceFiles(source, node);
    if (mode === "move") {
      await fse.copy(
        nodeDirOf(source, sourceId),
        moveSourceBackupDirOf(context.space, preview.operation_id, sourceId),
        { overwrite: true },
      );
    }
    const stagedRel = await writeStagedNode(
      context.space,
      preview.operation_id,
      source.mapId,
      target.mapId,
      sourceId,
      context.userId,
      plan.policy.external_refs,
      targetNode,
      files,
      mode,
      plan.idMap,
    );
    changes.push({
      kind: "create-dir",
      target: `maps/${target.mapId}/nodes/${targetNode.id}`,
      stagedDir: stagedRel,
      requireAbsent: true,
    });
  }

  const rootTargetAdds = plan.roots
    .map((id) => {
      const targetId = plan.idMap.get(id);
      return targetId ? { id: targetId, label: plan.source.nodes[id]?.label ?? targetId } : null;
    })
    .filter((item): item is { id: string; label: string } => item !== null);
  const rootTargetIds = rootTargetAdds.map((item) => item.id);

  if (parentId === "root") {
    const mapPath = mapJsonOf(target);
    const map = plan.target.map;
    const next = replaceMapRoot(map, rootTargetAdds, []);
    changes.push({
      kind: "replace-file",
      target: `maps/${target.mapId}/map.json`,
      content: mapRootJson(next),
      expectedDigest: await digestOfFile(mapPath),
    });
  } else {
    const parent = plan.target.nodes[parentId];
    if (!parent) {
      throw new MapScopeError("TARGET_UNAVAILABLE", `目标父节点不存在：${parentId}`, { parentId });
    }
    const next = addIdsToParentNode(parent, rootTargetIds, []);
    changes.push({
      kind: "replace-file",
      target: `maps/${target.mapId}/nodes/${parentId}/node.json`,
      content: nodeJson(next),
      expectedDigest: await digestOfFile(path.join(nodeDirOf(target, parentId), "node.json")),
    });
  }

  if (mode === "move") {
    // 多个根可能分属不同父节点；必须逐个父摘除，否则未被处理的父会留下悬空 children。
    const grouped = groupRootsByParent(plan.source, plan.roots, new Set(plan.subtreeIds));
    if (grouped.rootLevel.length > 0) {
      const next = replaceMapRoot(plan.source.map, [], grouped.rootLevel);
      changes.push({
        kind: "replace-file",
        target: `maps/${source.mapId}/map.json`,
        content: mapRootJson(next),
        expectedDigest: await digestOfFile(mapJsonOf(source)),
      });
    }
    for (const [parentId, ids] of grouped.byParent) {
      const parent = plan.source.nodes[parentId];
      if (!parent) continue;
      changes.push({
        kind: "replace-file",
        target: `maps/${source.mapId}/nodes/${parentId}/node.json`,
        content: nodeJson(addIdsToParentNode(parent, [], ids)),
        expectedDigest: await digestOfFile(path.join(nodeDirOf(source, parentId), "node.json")),
      });
    }
    for (const id of plan.subtreeIds) {
      changes.push({
        kind: "remove-dir",
        target: `maps/${source.mapId}/nodes/${id}`,
      });
    }
  }

  return changes;
}

// ---------------------------------------------------------------------------
// F07/F08 撤销
// ---------------------------------------------------------------------------

function operationInput(operation: MapOperation): { original_operation_id?: string } {
  return (operation.request_digest ? {} : {}) as { original_operation_id?: string };
}

export interface UndoPlan {
  readonly original: MapOperation;
  readonly mode: "copy-undo" | "move-undo";
  readonly sourceScope: MapScope;
  readonly targetScope: MapScope;
  readonly source: MapStructureSnapshot;
  readonly target: MapStructureSnapshot;
  readonly sourceHead: string | null;
  readonly targetHead: string | null;
  readonly objectPairs: readonly {
    sourceId: string;
    targetId: string;
    sourceParentId: string | null;
    sourceParentIndex: number | null;
  }[];
  /**
   * P2-1：快照非 recorded 时是否已通过内容级比对验证安全。
   * copy-undo（副本 vs 源逐对比较）可验证；move-undo 无源基线，恒 false。
   */
  readonly contentVerified: boolean;
}

async function readUndoCandidate(
  context: MapOperationPreviewContext,
  mode: "copy-undo" | "move-undo",
): Promise<UndoPlan> {
  const input = context.input as { original_operation_id?: unknown };
  if (typeof input.original_operation_id !== "string") {
    throw new MapScopeError("INVALID_REQUEST", "original_operation_id 必填");
  }
  const original = await readOperation(context.space, input.original_operation_id);
  if (!original) {
    throw new MapScopeError("OPERATION_NOT_FOUND", `操作记录不存在：${input.original_operation_id}`, {
      operationId: input.original_operation_id,
    });
  }
  const expectedType = mode === "copy-undo" ? "copy" : "move";
  if (original.type !== expectedType || original.status !== "completed") {
    throw new MapScopeError("OPERATION_CONFLICT", "只能撤销已完成的对应操作", {
      operationId: original.operation_id,
    });
  }
  const { source, target } = requireScopes(context);
  if (original.source_map_id !== source.mapId || original.target_map_id !== target.mapId) {
    throw new MapScopeError("OPERATION_CONFLICT", "撤销的源/目标图与原操作不一致");
  }
  // 快照变更检查优先级最高：它说明两图自原操作后已被改动，任何自动撤销都不安全。
  // 放在副本存在校验之前，避免用「副本已不存在」掩盖真正的 REVERT_BLOCKED。
  const sourceHead = await headOf(context.space, source.mapId);
  const targetHead = await headOf(context.space, target.mapId);
  assertUnchanged(original, "source", sourceHead);
  assertUnchanged(original, "target", targetHead);
  const sourceSnapshot = await readMapStructure(source);
  const targetSnapshot = await readMapStructure(target);
  // P2-1：快照非 recorded（无 Git / 提交失败）时，copy-undo 做内容级比对
  //（副本 == 源，走快照语义），不一致直接 REVERT_BLOCKED，不再只告警。
  // 语义复刻 git-head 门：两侧任一改过都拦。move-undo 无源基线可比，保持告警。
  // 位置在缺失检查之前：内容不一致是更强的危险信号（删改过的副本丢数据），
  // 优先报 REVERT_BLOCKED；目标整个缺失的对子在比对内跳过，仍由缺失检查报 CONFLICT。
  let contentVerified = false;
  if (
    mode === "copy-undo" &&
    (original.source_snapshot?.status !== "recorded" ||
      original.target_snapshot?.status !== "recorded")
  ) {
    const { findCopyContentDivergences } = await import("./undo-content-compare.js");
    const originalPreview = await readOperationPreview(context.space, original.operation_id);
    const originalPolicy = normalizePolicy(
      (originalPreview?.handler_input as { policy?: Partial<TransferPolicy> } | undefined)?.policy,
    );
    const divergences = await findCopyContentDivergences(
      context.space.mapsDir,
      source.mapId,
      target.mapId,
      original.objects,
      sourceSnapshot.nodes,
      targetSnapshot.nodes,
      { userId: context.userId, externalRefs: originalPolicy.external_refs },
    );
    if (divergences.length > 0) {
      const shown = divergences
        .slice(0, 3)
        .map((d) => `${d.targetId}（${d.reason}）`)
        .join("；");
      throw new MapScopeError(
        "REVERT_BLOCKED",
        `副本内容与源不一致（${divergences.length} 个），不能自动撤销：${shown}`,
        { operationId: original.operation_id },
      );
    }
    contentVerified = true;
  }
  const objectPairs = original.objects.map((object) => ({
    sourceId: object.source_id,
    targetId: object.target_id,
    sourceParentId: object.source_parent_id ?? null,
    sourceParentIndex: object.source_parent_index ?? null,
  }));
  // fail-closed：副本必须全部仍在目标图。否则说明该操作已撤销、副本被外部删除，
  // 继续发布会把「删掉不存在的目录」误报成功，甚至误删后来新建的同名节点。
  const missing = objectPairs.filter((pair) => !targetSnapshot.nodes[pair.targetId]);
  if (missing.length > 0) {
    throw new MapScopeError(
      "OPERATION_CONFLICT",
      `副本已不存在（${missing.length} 个），该操作可能已撤销或被外部修改`,
      { operationId: original.operation_id, missing: missing.map((pair) => pair.targetId).join("、") },
    );
  }
  return {
    original,
    mode,
    sourceScope: source,
    targetScope: target,
    source: sourceSnapshot,
    target: targetSnapshot,
    sourceHead,
    targetHead,
    objectPairs,
    contentVerified,
  };
}

async function headOf(space: MapOperationPreviewContext["space"], mapId: string): Promise<string | null> {
  const { GitStateService } = await import("../git-state-service.js");
  try {
    const head = await new GitStateService(space.mapsDir).getHeadCommit(mapId);
    return head.fullHash;
  } catch {
    return null;
  }
}

function assertUnchanged(
  original: MapOperation,
  side: "source" | "target",
  currentHead: string | null,
): void {
  const snapshot = side === "source" ? original.source_snapshot : original.target_snapshot;
  if (snapshot?.status === "recorded" && snapshot.commit && currentHead !== snapshot.commit) {
    throw new MapScopeError(
      "REVERT_BLOCKED",
      `${side === "source" ? "源图" : "目标图"}在原操作后有新提交，不能自动撤销`,
      { operationId: original.operation_id, side },
    );
  }
}

/** 撤销预览：校验两图快照，生成反向影响。 */
export async function buildUndoPreview(
  context: MapOperationPreviewContext,
  mode: "copy-undo" | "move-undo",
): Promise<MapOperationPreviewDraft> {
  const plan = await readUndoCandidate(context, mode);
  const { sourceHead, targetHead } = plan;

  // R04：撤销恢复源节点 + 删除目标副本，两侧运行中批次相交都拦（03 §F08.5）。
  // 快照门（readUndoCandidate 内）先行：数据已变走 REVERT_BLOCKED，本门只拦“在跑任务”。
  const undoSourceIds = plan.objectPairs.map((pair) => pair.sourceId);
  const undoTargetIds = plan.objectPairs.map((pair) => pair.targetId);
  const undoSourceHits = await findIntersectingBatches(
    context.space,
    plan.sourceScope.mapId,
    undoSourceIds,
  );
  if (undoSourceHits.length > 0) {
    throw new MapScopeError(
      "BATCH_INTERSECT",
      batchBlockedMessage(undoSourceHits, "源图"),
      { batchIds: undoSourceHits.map((hit) => hit.batchId).join("、") },
    );
  }
  const undoTargetHits = await findIntersectingBatches(
    context.space,
    plan.targetScope.mapId,
    undoTargetIds,
  );
  if (undoTargetHits.length > 0) {
    throw new MapScopeError(
      "BATCH_INTERSECT",
      batchBlockedMessage(undoTargetHits, "目标图"),
      { batchIds: undoTargetHits.map((hit) => hit.batchId).join("、") },
    );
  }

  const effects: MapPreviewEffect[] = [
    {
      kind: "remove",
      label: mode === "copy-undo" ? `删除 ${plan.objectPairs.length} 个副本节点` : `从目标图移回 ${plan.objectPairs.length} 个节点`,
      count: plan.objectPairs.length,
      details: [],
    },
  ];
  if (mode === "move-undo") {
    effects.push({
      kind: "create",
      label: `源图恢复 ${plan.objectPairs.length} 个原 ID`,
      count: plan.objectPairs.length,
      details: [],
    });
  }
  return {
    summary:
      mode === "copy-undo"
        ? `撤销复制：删除「${plan.targetScope.entry.name}」中的副本`
        : `撤销移入：把节点从「${plan.targetScope.entry.name}」移回「${plan.sourceScope.entry.name}」`,
    effects,
    facts: [
      { key: "original.operation", digest: plan.original.operation_id },
      { key: "source.head", digest: sourceHead ?? "none" },
      { key: "target.head", digest: targetHead ?? "none" },
    ],
    warnings:
      // P2-1：内容已验证安全的不再告警；git 双 recorded 由 assertUnchanged 兜底；
      // 其余（move-undo 无基线）保留告警。
      plan.contentVerified ||
      (plan.original.source_snapshot?.status === "recorded" &&
        plan.original.target_snapshot?.status === "recorded")
        ? []
        : ["原操作快照未全部记录；撤销前请确认两图内容"],
    handler_input: { original_operation_id: plan.original.operation_id },
    objects: plan.objectPairs.map((pair) => ({
      source_id: pair.sourceId,
      target_id: pair.targetId,
      pages: {},
    })),
  };
}

async function buildUndoChangesFrom(
  context: MapOperationPreviewContext,
  preview: MapOperationPreview,
  plan: UndoPlan,
): Promise<PublishChange[]> {
  const changes: PublishChange[] = [];
  const sourceMapId = plan.sourceScope.mapId;
  const targetMapId = plan.targetScope.mapId;
  const sourceIdSet = new Set(plan.objectPairs.map((pair) => pair.sourceId));
  const targetIdSet = new Set(plan.objectPairs.map((pair) => pair.targetId));
  const reverse = reverseIdMap(plan.objectPairs);

  // 只有父不在本次恢复集合里的节点才需要挂回外部索引（其余随父目录一起回来）。
  const sourceRootPairs = plan.objectPairs.filter(
    (pair) => !pair.sourceParentId || !sourceIdSet.has(pair.sourceParentId),
  );

  if (plan.mode === "move-undo") {
    for (const pair of plan.objectPairs) {
      const srcDir = nodeDirOf(plan.targetScope, pair.targetId);
      const rel = `${sourceMapId}/nodes/${pair.sourceId}`;
      const staged = path.join(context.space.operationsDir, `${preview.operation_id}.transfer`, rel);
      const sourceBackup = moveSourceBackupDirOf(context.space, plan.original.operation_id, pair.sourceId);
      await fse.remove(staged);
      if (await fse.pathExists(sourceBackup)) {
        await fse.copy(sourceBackup, staged);
      } else {
        await fse.copy(srcDir, staged);
        await restoreCopiedNodeDir(
          staged,
          pair,
          sourceRootPairs.includes(pair),
          reverse,
          sourceMapId,
          targetMapId,
          context.userId,
        );
      }
      changes.push({
        kind: "create-dir",
        target: `maps/${sourceMapId}/nodes/${pair.sourceId}`,
        stagedDir: `operations/${preview.operation_id}.transfer/${rel}`,
        requireAbsent: true,
      });
    }

    // 按原父分组挂回：不同父的根不能全部挂到 roots[0] 的父下面。
    const rootLevelAdds: { id: string; label: string; index?: number }[] = [];
    const byParent = new Map<string, { id: string; index: number | null }[]>();
    for (const pair of sourceRootPairs) {
      const label = plan.target.nodes[pair.targetId]?.label ?? pair.sourceId;
      if (!pair.sourceParentId) {
        rootLevelAdds.push({ id: pair.sourceId, label, index: pair.sourceParentIndex ?? undefined });
      } else {
        const group = byParent.get(pair.sourceParentId) ?? [];
        group.push({ id: pair.sourceId, index: pair.sourceParentIndex });
        byParent.set(pair.sourceParentId, group);
      }
    }
    if (rootLevelAdds.length > 0) {
      changes.push({
        kind: "replace-file",
        target: `maps/${sourceMapId}/map.json`,
        content: mapRootJson(replaceMapRoot(plan.source.map, rootLevelAdds, [])),
        expectedDigest: await digestOfFile(mapJsonOf(plan.sourceScope)),
      });
    }
    for (const [parentId, ids] of byParent) {
      const parent = plan.source.nodes[parentId];
      if (!parent) continue;
      changes.push({
        kind: "replace-file",
        target: `maps/${sourceMapId}/nodes/${parentId}/node.json`,
        content: nodeJson(restoreIndexedChildren(parent, ids)),
        expectedDigest: await digestOfFile(path.join(nodeDirOf(plan.sourceScope, parentId), "node.json")),
      });
    }
  }

  // 目标侧同样按父分组摘除副本（副本内部子节点无需单独改索引）。
  const targetGrouped = groupRootsByParent(
    plan.target,
    plan.objectPairs.map((pair) => pair.targetId),
    targetIdSet,
  );
  if (targetGrouped.rootLevel.length > 0) {
    changes.push({
      kind: "replace-file",
      target: `maps/${targetMapId}/map.json`,
      content: mapRootJson(replaceMapRoot(plan.target.map, [], targetGrouped.rootLevel)),
      expectedDigest: await digestOfFile(mapJsonOf(plan.targetScope)),
    });
  }
  for (const [parentId, ids] of targetGrouped.byParent) {
    const parent = plan.target.nodes[parentId];
    if (!parent) continue;
    changes.push({
      kind: "replace-file",
      target: `maps/${targetMapId}/nodes/${parentId}/node.json`,
      content: nodeJson(addIdsToParentNode(parent, [], ids)),
      expectedDigest: await digestOfFile(path.join(nodeDirOf(plan.targetScope, parentId), "node.json")),
    });
  }

  for (const pair of plan.objectPairs) {
    changes.push({
      kind: "remove-dir",
      target: `maps/${targetMapId}/nodes/${pair.targetId}`,
    });
  }
  if (plan.mode === "move-undo") {
    changes.push({
      kind: "remove-dir",
      target: `operations/${plan.original.operation_id}.transfer`,
    });
  }
  return changes;
}

export async function buildUndoChanges(
  context: MapOperationPreviewContext,
  preview: MapOperationPreview,
  mode: "copy-undo" | "move-undo",
): Promise<readonly PublishChange[]> {
  const plan = await readUndoCandidate(context, mode);
  return buildUndoChangesFrom(context, preview, plan);
}

async function revalidateFrom(
  context: MapOperationPreviewContext,
  preview: MapOperationPreview,
  rebuild: () => Promise<MapOperationPreviewDraft>,
): Promise<readonly MapPreviewDifference[]> {
  try {
    const next = await rebuild();
    const expected = new Map(preview.facts.map((fact) => [fact.key, fact.digest]));
    const differences: MapPreviewDifference[] = [];
    for (const fact of next.facts ?? []) {
      if (!expected.has(fact.key)) continue;
      if (expected.get(fact.key) !== fact.digest) {
        differences.push({
          key: fact.key,
          label: fact.key,
          expected: expected.get(fact.key) ?? "",
          actual: fact.digest,
        });
      }
    }
    return differences;
  } catch (err) {
    if (err instanceof MapScopeError && (err.code === "REVERT_BLOCKED" || err.code === "TARGET_UNAVAILABLE")) {
      return [{ key: "op", label: "操作状态", expected: "可撤销", actual: err.message }];
    }
    throw err;
  }
}

function undoFactsFromPreview(preview: MapOperationPreview): MapPreviewFact[] {
  return preview.facts.map((fact) => ({ key: fact.key, digest: fact.digest }));
}

// ---------------------------------------------------------------------------
// Handler 注册
// ---------------------------------------------------------------------------

const TransferInputSchema = z.object({
  roots: z.array(z.string().min(1)).min(1),
  policy: z
    .object({
      external_refs: z.enum(["keep", "drop"]).optional(),
      dangling_link: z.enum(["keep", "null"]).optional(),
    })
    .optional(),
});

const UndoInputSchema = z.object({
  original_operation_id: z.string().min(1),
});

export function ensureTransferHandlers(): void {
  const registerCopyMove = (mode: TransferMode): void => {
    if (getMapOperationHandler(mode)) return;
    registerMapOperationHandler({
      type: mode,
      input: TransferInputSchema,
      buildPreview: (context) => buildTransferPreview(context, mode),
      revalidate: (context, preview) =>
        revalidateFrom(context, preview, () => buildTransferPreview(context, mode)),
      buildChanges: (context, preview) => buildTransferChanges(context, preview, mode),
    });
  };

  const registerUndo = (type: "copy-undo" | "move-undo"): void => {
    if (getMapOperationHandler(type)) return;
    registerMapOperationHandler({
      type,
      input: UndoInputSchema,
      buildPreview: (context) => buildUndoPreview(context, type),
      revalidate: (context, preview) =>
        revalidateFrom(context, preview, () => buildUndoPreview(context, type)),
      buildChanges: (context, preview) => buildUndoChanges(context, preview, type),
    });
  };

  registerCopyMove("copy");
  registerCopyMove("move");
  registerUndo("copy-undo");
  registerUndo("move-undo");
}
