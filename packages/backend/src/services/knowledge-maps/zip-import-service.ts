/**
 * zip-import-service.ts — F06 ZIP 导入的预览绑定、结果 sidecar 与快照。
 *
 * ZIP 导入仍是单图同步写入（不经过 I03 的双图发布），但预览必须绑定：
 *   包摘要 + 目标地图 + 父节点 + 目标状态摘要 + operationId + token。
 * 导入时重算这些事实；变化要求重新预览；已完成操作直接返回原结果。
 */

import { createHash } from "node:crypto";
import fse from "fs-extra";
import {
  MapOperationPreviewFileSchema,
  PlanForkResultSchema,
  type ImportPreview,
  type MapOperation,
  type MapOperationPreview,
  type MapPreviewEffect,
  type PlanForkResult,
  type PlanImportPreview,
} from "@knowledge-world/shared";
import { MapScopeError } from "./errors.js";
import { readOperation, updateOperation } from "./operation-service.js";
import { createPreviewRecord } from "./preview-service.js";
import { finalizePublish } from "./publish-service.js";
import { recordOperationSnapshotsForChanges, type SnapshotChange } from "./snapshot-service.js";
import type { MapService } from "../map-service.js";
import type { DataSpacePaths } from "./paths.js";

export interface ZipImportPreviewInput {
  readonly space: DataSpacePaths;
  readonly mapId: string;
  readonly mapName: string;
  readonly parentId: string;
  readonly packageDigest: string;
  readonly targetDigest: string;
  readonly idPrefix?: string;
  readonly preview: ImportPreview | PlanImportPreview;
}

export interface ZipImportBinding {
  readonly operationId: string;
  readonly previewToken: string;
  readonly packageDigest: string;
  readonly targetMapId: string;
  readonly parentId: string;
  readonly targetDigest: string;
}

export function sha256Buffer(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

function digestJson(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/** 目标地图 + 父节点的状态摘要；父节点不存在抛 TARGET_UNAVAILABLE。 */
export async function targetStateDigest(
  mapService: MapService,
  mapId: string,
  parentId: string,
): Promise<string> {
  const map = await mapService.readMap(mapId);
  if (parentId === "root") {
    return digestJson({ children: map.children, parent: null });
  }
  let parent;
  try {
    parent = await mapService.readNode(mapId, parentId);
  } catch {
    throw new MapScopeError("TARGET_UNAVAILABLE", `目标父节点不存在：${parentId}`, { parentId });
  }
  return digestJson({
    children: map.children,
    parent: {
      id: parent.id,
      label: parent.label,
      children: parent.children,
      link_target: parent.link_target,
    },
  });
}

function factDigest(preview: MapOperationPreview, key: string): string | null {
  return preview.facts.find((fact) => fact.key === key)?.digest ?? null;
}

/** `id_prefix` 事实值：空前缀与“没传”等价，都用 `-`；有前缀时加 `p:` 前缀避免与字面值撞车。 */
function prefixFact(idPrefix: string | undefined): string {
  return idPrefix ? `p:${idPrefix}` : "-";
}

/** 创建 ZIP 导入预览并落操作记录；返回 operationId/token 供导入回传。 */
export async function createZipImportPreview(
  input: ZipImportPreviewInput,
): Promise<{ operation: MapOperation; preview: MapOperationPreview }> {
  const p = input.preview;
  const effects: MapPreviewEffect[] = [
    { kind: "create", label: `导入 ${p.node_count} 个节点`, count: p.node_count, details: [] },
    { kind: "create", label: `导入 ${p.html_count} 个页面`, count: p.html_count, details: [] },
  ];
  if ((p.note_count ?? 0) > 0) {
    effects.push({
      kind: "create",
      label: `导入 ${p.note_count} 篇笔记`,
      count: p.note_count ?? 0,
      details: [],
    });
  }
  if ((p.note_asset_count ?? 0) > 0) {
    effects.push({
      kind: "create",
      label: `包含 ${p.note_asset_count} 张笔记图片`,
      count: p.note_asset_count ?? 0,
      details: [],
    });
  }
  if ((p.ignored_personal_files ?? 0) > 0) {
    effects.push({
      kind: "warning" as const,
      label: `忽略 ${p.ignored_personal_files} 个个人学习记录文件`,
      count: p.ignored_personal_files ?? 0,
      details: [],
    });
  }
  const objects = Object.entries(p.proposed_id_map).map(([sourceId, targetId]) => ({
    source_id: sourceId,
    target_id: targetId,
    pages: {},
  }));
  const warnings: string[] = [];
  if ((p.external_refs ?? []).length > 0) {
    warnings.push(`包外引用 ${p.external_refs?.length ?? 0} 个：${(p.external_refs ?? []).join("、")}`);
  }
  if ((p.missing_note_assets ?? 0) > 0) {
    warnings.push(`笔记保留缺失图片引用 ${p.missing_note_assets ?? 0} 个`);
  }
  if ((p.external_note_images ?? 0) > 0) {
    warnings.push(`笔记含外链图片 ${p.external_note_images ?? 0} 个（不随包备份）`);
  }
  const summaryNotes = (p.note_count ?? 0) > 0 ? `、${p.note_count} 篇笔记` : "";

  return createPreviewRecord(input.space, {
    type: "zip-import",
    sourceMapId: null,
    targetMapId: input.mapId,
    parentId: input.parentId,
    summary: `导入 ${p.node_count} 个节点、${p.html_count} 个页面${summaryNotes}到「${input.mapName}」`,
    effects,
    facts: [
      { key: "package.digest", digest: input.packageDigest },
      { key: "target.map", digest: input.mapId },
      { key: "target.parent", digest: input.targetDigest },
      // 编号前缀决定预览承诺的最终 ID；导入换前缀必须重新预览，否则预览撒谎。
      { key: "request.id_prefix", digest: prefixFact(input.idPrefix) },
    ],
    warnings,
    handlerInput: { id_prefix: input.idPrefix ?? null },
    objects,
  });
}

export async function readZipImportPreview(
  space: DataSpacePaths,
  operationId: string,
): Promise<MapOperationPreview | null> {
  try {
    const raw = await fse.readJson(space.operationPreviewPathOf(operationId));
    const parsed = MapOperationPreviewFileSchema.safeParse(raw);
    return parsed.success ? parsed.data.preview : null;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/**
 * 导入前校验绑定。返回 operation 与 preview；事实变化抛 PREVIEW_STALE，
 * 令牌/过期错误由 preview-service 的错误码复用。
 */
export async function verifyZipImportBinding(
  input: {
    readonly space: DataSpacePaths;
    readonly operationId: string;
    readonly previewToken: string;
    readonly mapId: string;
    readonly parentId: string;
    readonly packageDigest: string;
    readonly targetDigest: string;
    readonly idPrefix?: string;
  },
): Promise<{ operation: MapOperation; preview: MapOperationPreview }> {
  const operation = await readOperation(input.space, input.operationId);
  if (!operation) {
    throw new MapScopeError("OPERATION_NOT_FOUND", `操作记录不存在：${input.operationId}`, {
      operationId: input.operationId,
    });
  }
  if (operation.type !== "zip-import") {
    throw new MapScopeError("OPERATION_CONFLICT", "操作类型不是 ZIP 导入", {
      operationId: input.operationId,
    });
  }
  const preview = await readZipImportPreview(input.space, input.operationId);
  if (!preview) {
    throw new MapScopeError("PREVIEW_NOT_FOUND", "预览不存在或已被清理，请重新预览", {
      operationId: input.operationId,
    });
  }
  if (preview.preview_token !== input.previewToken) {
    throw new MapScopeError("PREVIEW_NOT_FOUND", "预览令牌不匹配或预览已失效", {
      operationId: input.operationId,
    });
  }
  // 已完成的操作直接返回原结果；目标地图此时必然已变化，不能再按预览事实判 stale。
  if (operation.status === "completed") return { operation, preview };
  if (Date.parse(preview.expires_at) <= Date.now()) {
    throw new MapScopeError("PREVIEW_EXPIRED", "预览已过期，请重新预览", {
      operationId: input.operationId,
    });
  }
  if (preview.target_map_id !== input.mapId || preview.parent_id !== input.parentId) {
    throw new MapScopeError("PREVIEW_STALE", "目标地图或父节点已变化，请重新预览", {
      operationId: input.operationId,
    });
  }
  const expectedPackage = factDigest(preview, "package.digest");
  if (expectedPackage !== input.packageDigest) {
    throw new MapScopeError("PREVIEW_STALE", "ZIP 内容已变化，请重新预览", {
      operationId: input.operationId,
    });
  }
  const expectedTarget = factDigest(preview, "target.parent");
  if (expectedTarget !== input.targetDigest) {
    throw new MapScopeError("PREVIEW_STALE", "目标父节点或地图已变化，请重新预览", {
      operationId: input.operationId,
    });
  }
  // 旧记录没有该事实（digest=null）时按“未绑定”放行，保持旧操作可重试。
  const expectedPrefix = factDigest(preview, "request.id_prefix");
  if (expectedPrefix !== null && expectedPrefix !== prefixFact(input.idPrefix)) {
    throw new MapScopeError("PREVIEW_STALE", "ID 前缀已变化，请重新预览", {
      operationId: input.operationId,
    });
  }
  return { operation, preview };
}

export interface ZipImportResultRecord {
  readonly result: PlanForkResult;
  readonly commitHash: string | null;
  readonly postCommitHash: string | null;
}

/**
 * 读结果 sidecar。文件缺失返回 null；内容不可解析抛 `OPERATION_CONFLICT`
 * （与 operation-service 的“坏记录不静默当成功”一致，避免把坏数据当导入结果返回）。
 */
export async function readZipImportResult(
  space: DataSpacePaths,
  operationId: string,
): Promise<ZipImportResultRecord | null> {
  let raw: unknown;
  try {
    raw = await fse.readJson(space.operationResultPathOf(operationId));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  const record = raw as { result?: unknown; commit_hash?: unknown; post_commit_hash?: unknown };
  const parsed = PlanForkResultSchema.safeParse(record?.result);
  if (!parsed.success) {
    throw new MapScopeError("OPERATION_CONFLICT", "操作结果记录损坏", { operationId });
  }
  return {
    result: parsed.data,
    commitHash: typeof record.commit_hash === "string" ? record.commit_hash : null,
    postCommitHash: typeof record.post_commit_hash === "string" ? record.post_commit_hash : null,
  };
}

async function writeZipImportResult(
  space: DataSpacePaths,
  operationId: string,
  record: ZipImportResultRecord,
): Promise<void> {
  await fse.writeJson(
    space.operationResultPathOf(operationId),
    {
      version: 1,
      result: record.result,
      commit_hash: record.commitHash,
      post_commit_hash: record.postCommitHash,
    },
    { spaces: 2 },
  );
}

/** 由导入结果推导需要记录快照的路径（节点目录 + map.json + 父节点）。 */
export function changesForImportResult(
  mapId: string,
  parentId: string,
  result: PlanForkResult,
): SnapshotChange[] {
  const changes: SnapshotChange[] = [];
  for (const targetId of Object.values(result.id_map)) {
    changes.push({ kind: "create-dir", target: `maps/${mapId}/nodes/${targetId}` });
  }
  if (result.container_id) {
    changes.push({ kind: "create-dir", target: `maps/${mapId}/nodes/${result.container_id}` });
  }
  changes.push({ kind: "replace-file", target: `maps/${mapId}/map.json` });
  if (parentId !== "root") {
    changes.push({ kind: "replace-file", target: `maps/${mapId}/nodes/${parentId}/node.json` });
  }
  return changes;
}

/** 导入成功后的收尾：操作 completed + 结果 sidecar + 图级快照（失败不反转成功）。 */
export async function finalizeZipImport(
  space: DataSpacePaths,
  input: {
    readonly operationId: string;
    readonly mapId: string;
    readonly parentId: string;
    readonly summary: string;
    readonly result: PlanForkResult;
    readonly commitHash?: string | null;
    readonly postCommitHash?: string | null;
  },
): Promise<void> {
  const objects = Object.entries(input.result.id_map).map(([sourceId, targetId]) => ({
    source_id: sourceId,
    target_id: targetId,
    pages: {},
  }));
  await finalizePublish(space, input.operationId, {
    summary: input.summary,
    objects,
    targetCommit: input.postCommitHash ?? null,
  });
  await writeZipImportResult(space, input.operationId, {
    result: input.result,
    commitHash: input.commitHash ?? null,
    postCommitHash: input.postCommitHash ?? null,
  });
  try {
    await recordOperationSnapshotsForChanges(
      space,
      input.operationId,
      changesForImportResult(input.mapId, input.parentId, input.result),
    );
  } catch {
    // 内容已导入；快照失败只留在操作记录的 pending/unavailable 状态里。
  }
}

/** 导入失败且已回滚：操作退回 prepared，保留预览供用户修正后重试。 */
export async function resetZipImportAfterRollback(
  space: DataSpacePaths,
  operationId: string,
  message: string,
): Promise<void> {
  await updateOperation(space, operationId, { status: "prepared", error: message });
}
