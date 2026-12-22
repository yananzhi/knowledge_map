import type { Transport } from "../transport.js";
import { defaultTransport } from "./transport.js";
import type { FullMapData } from "./types.js";
import { isTempNodeId, tryDeriveSemanticId, TEMP_NODE_ID_PREFIX, resolveIdConflicts } from "@knowledge-world/shared";

// ---------------------------------------------------------------------------
// Map
// ---------------------------------------------------------------------------

export async function apiGetMap(userId: string, transport: Transport = defaultTransport()): Promise<FullMapData> {
  return transport.request("map:readFull", { _url: `/api/map/${userId}`, userId }) as Promise<FullMapData>;
}

/** 读取指定地图（显式地图地址，不受当前地图上下文影响）。 */
export async function apiGetMapExplicit(
  userId: string,
  mapId: string,
  transport: Transport = defaultTransport(),
): Promise<FullMapData> {
  return transport.request("map:readFullExplicit", {
    _url: `/api/users/${encodeURIComponent(userId)}/maps/${encodeURIComponent(mapId)}/map`,
    userId,
    mapId,
  }) as Promise<FullMapData>;
}

/** Lightweight content-revision poll. Returns the in-memory counter only. */
export async function apiGetMapRevision(userId: string, transport: Transport = defaultTransport()): Promise<number> {
  const res = await transport.request("map:readRevision", { _url: `/api/map/${userId}/revision`, userId }) as { revision: number };
  return res.revision;
}

export interface BatchDeleteResponse {
  ok: boolean;
  deleted_count: number;
  explicit_count: number;
  cascade_count: number;
  commit_hash: string | null;
}

export interface MoveNodeResponse {
  ok: boolean;
  moved_node_id: string;
  old_parent_id?: string;
  new_parent_id: string;
}

export async function apiMoveNode(
  userId: string,
  nodeId: string,
  newParentId: string,
  transport: Transport = defaultTransport(),
  expectedRevision?: number,
): Promise<MoveNodeResponse> {
  const params: Record<string, unknown> = {
    _url: `/api/map/${userId}/nodes/${nodeId}/move`,
    _method: "POST",
    userId,
    new_parent_id: newParentId,
  };
  if (expectedRevision !== undefined) params.expected_revision = expectedRevision;
  return transport.request("map:moveNode", params) as Promise<MoveNodeResponse>;
}

export interface CloneNodeResponse {
  ok: boolean;
  id_map: Record<string, string>;
  cloned_count: number;
  html_count: number;
}

export async function apiCloneNode(
  userId: string,
  nodeId: string,
  targetParentId: string,
  transport: Transport = defaultTransport(),
  expectedRevision?: number,
): Promise<CloneNodeResponse> {
  const params: Record<string, unknown> = {
    _url: `/api/map/${userId}/nodes/${nodeId}/clone`,
    _method: "POST",
    userId,
    target_parent_id: targetParentId,
  };
  if (expectedRevision !== undefined) params.expected_revision = expectedRevision;
  return transport.request("map:cloneNode", params) as Promise<CloneNodeResponse>;
}

export async function apiUpdateNodeStatus(
  userId: string,
  nodeId: string,
  status: string,
  transport: Transport = defaultTransport(),
): Promise<{ ok: boolean }> {
  return transport.request("map:updateNodeStatus", {
    _url: `/api/map/${userId}/nodes/${nodeId}`,
    _method: "PUT",
    userId,
    status,
  }) as Promise<{ ok: boolean }>;
}

export async function apiBatchDeleteNodes(
  userId: string,
  nodeIds: string[],
  transport: Transport = defaultTransport(),
  expectedRevision?: number,
  force?: boolean | string[],
): Promise<BatchDeleteResponse> {
  const params: Record<string, unknown> = {
    _url: `/api/map/${userId}/nodes/batch-delete`,
    _method: "POST",
    userId,
    node_ids: nodeIds,
  };
  if (expectedRevision !== undefined) params.expected_revision = expectedRevision;
  if (force === true || Array.isArray(force)) params.force = force;
  return transport.request("map:batchDelete", params) as Promise<BatchDeleteResponse>;
}

export interface TrashEntryView {
  id: string;
  label: string;
  deleted_at: string;
}

export async function apiGetTrash(
  userId: string,
  transport: Transport = defaultTransport(),
): Promise<{ entries: TrashEntryView[] }> {
  return transport.request("map:getTrash", {
    _url: `/api/map/${encodeURIComponent(userId)}/trash`,
    userId,
  }) as Promise<{ entries: TrashEntryView[] }>;
}

export async function apiRestoreNode(
  userId: string,
  nodeId: string,
  expectedRevision?: number,
  transport: Transport = defaultTransport(),
): Promise<{ ok: boolean; restored: boolean; skipped: string[] }> {
  const params: Record<string, unknown> = {
    _url: `/api/map/${encodeURIComponent(userId)}/nodes/${encodeURIComponent(nodeId)}/restore`,
    _method: "POST",
    userId,
    node_id: nodeId,
  };
  if (expectedRevision !== undefined) params.expected_revision = expectedRevision;
  return transport.request("map:restoreNode", params) as Promise<{
    ok: boolean;
    restored: boolean;
    skipped: string[];
  }>;
}

/** 软链接引用者（删除真节点被拒时后端随 409 返回，供二次确认弹窗列出）。 */
export interface LinkReferrer {
  linkId: string;
  parentId: string;
  parentLabel: string;
  linkLabel: string;
}

/** 409 HAS_REFERRERS 的还原结果：引用清单 + 服务端 revision 基线（force 重试时带回做乐观锁）。 */
export interface HasReferrersInfo {
  referrers: LinkReferrer[];
  revision?: number;
}

/** 从 transport 错误中还原 409 HAS_REFERRERS（http-transport 把状态码和 body 拼进 Error message）。
 *  命中返回引用者 + revision；否则返回 null（调用方走通用报错）。 */
export function parseHasReferrersError(err: unknown): HasReferrersInfo | null {
  const msg = err instanceof Error ? err.message : String(err);
  const m = msg.match(/Request failed: 409 ([\s\S]*)$/);
  if (!m) return null;
  try {
    const body = JSON.parse(m[1]) as { code?: string; referrers?: LinkReferrer[]; revision?: number };
    if (body.code === "HAS_REFERRERS" && Array.isArray(body.referrers)) {
      return { referrers: body.referrers, revision: typeof body.revision === "number" ? body.revision : undefined };
    }
    return null;
  } catch {
    return null;
  }
}

export interface CreateLinkResponse {
  ok: boolean;
  link_id: string;
  commit_hash: string | null;
}

/** 新建软链接（前置引用）：parentId 下挂一个指向 targetId 的快捷方式。 */
export async function apiCreateLink(
  userId: string,
  parentId: string,
  opts: { targetId: string; label: string; linkId?: string },
  transport: Transport = defaultTransport(),
  expectedRevision?: number,
): Promise<CreateLinkResponse> {
  const params: Record<string, unknown> = {
    _url: `/api/map/${userId}/nodes/${parentId}/link`,
    _method: "POST",
    userId,
    target_id: opts.targetId,
    label: opts.label,
  };
  if (opts.linkId !== undefined) params.link_id = opts.linkId;
  if (expectedRevision !== undefined) params.expected_revision = expectedRevision;
  return transport.request("map:createLink", params) as Promise<CreateLinkResponse>;
}

export interface DeleteNodeResponse {
  ok: boolean;
  trashed: string[];
  commit_hash: string | null;
}

/** 删除单个节点（进回收站）。删 link 只删自身；删有引用的真节点默认 409（用 parseHasReferrersError 还原），force:true 连带删除引用。 */
export async function apiDeleteNode(
  userId: string,
  nodeId: string,
  transport: Transport = defaultTransport(),
  opts?: { force?: boolean | string[]; expectedRevision?: number },
): Promise<DeleteNodeResponse> {
  const forceParam = opts?.force === true ? "?force=true" : "";
  const params: Record<string, unknown> = {
    _url: `/api/map/${userId}/nodes/${nodeId}${forceParam}`,
    _method: "DELETE",
    userId,
  };
  // 名单制 force 走 body（数组放不进 query 语义）；true 走 ?force=true
  if (Array.isArray(opts?.force)) params.force = opts.force;
  if (opts?.expectedRevision !== undefined) params.expected_revision = opts.expectedRevision;
  return transport.request("map:deleteNode", params) as Promise<DeleteNodeResponse>;
}

// ---------------------------------------------------------------------------
// Node creation + rename (manual insert / inline edit)
// ---------------------------------------------------------------------------

export interface AddNodeResponse {
  ok: boolean;
}

/** Generate a temporary node id for a freshly-inserted node (before the user names it).
 *  Uses the `new-node` conventional prefix; conflicts resolved with alphabetic suffixes
 *  (new-node-b, new-node-c, ...) via resolveIdConflicts. */
export function generateTempNodeId(existingIds: Set<string>): string {
  return resolveIdConflicts([TEMP_NODE_ID_PREFIX], existingIds).get(TEMP_NODE_ID_PREFIX)!;
}

/** Create a child node under `parentId`. The caller picks the id (a temp id from
 *  generateTempNodeId for manual inserts, or a semantic id for agent/seed creation). */
export async function apiAddNode(
  userId: string,
  parentId: string,
  node: { id: string; label: string },
  transport: Transport = defaultTransport(),
): Promise<AddNodeResponse> {
  return transport.request("map:addNode", {
    _url: `/api/map/${userId}/nodes`,
    _method: "POST",
    userId,
    parentId,
    node,
  }) as Promise<AddNodeResponse>;
}

export interface RenameNodeResponse {
  ok: boolean;
  old_id?: string;
  new_id?: string;
  commit_hash?: string | null;
}

/** Rename a node's label (and, when the node still has a temp id, derive a semantic id
 *  from the new label and relink the node to it). The decision is made here so callers
 *  just pass (nodeId, newLabel) — the id is changed iff the node is a temp id AND the
 *  label sanitizes to a legal node id.
 *
 *  Returns the resulting node id (may equal the input when the id is unchanged). */
export async function apiRenameNode(
  userId: string,
  nodeId: string,
  newLabel: string,
  existingIds: Set<string>,
  transport: Transport = defaultTransport(),
  expectedRevision?: number,
): Promise<RenameNodeResponse & { nodeId: string }> {
  const isTemp = isTempNodeId(nodeId);
  const derivedNewId = isTemp ? tryDeriveSemanticId(newLabel, existingIds) : null;

  if (derivedNewId) {
    // Relink: change id (+ label atomically) in one server call.
    const params: Record<string, unknown> = {
      _url: `/api/map/${userId}/nodes/${nodeId}/rename-id`,
      _method: "POST",
      userId,
      new_id: derivedNewId,
      new_label: newLabel,
    };
    if (expectedRevision !== undefined) params.expected_revision = expectedRevision;
    const res = (await transport.request("map:renameNodeId", params)) as RenameNodeResponse;
    return { ...res, nodeId: derivedNewId };
  }

  // Label-only rename (semantic id stays; or temp id whose label can't derive a legal id).
  const params: Record<string, unknown> = {
    _url: `/api/map/${userId}/nodes/${nodeId}`,
    _method: "PUT",
    userId,
    label: newLabel,
  };
  if (expectedRevision !== undefined) params.expected_revision = expectedRevision;
  const res = (await transport.request("map:renameLabel", params)) as RenameNodeResponse;
  return { ...res, nodeId };
}

export interface ImportHtmlResponse {
  ok: boolean;
  html_file: string;
}

/**
 * 导入单文件 HTML 到指定空节点（儿童游戏 HTML 导入）。
 * 文件名由服务端统一派生为 {nodeId}.html，客户端只需传正文。
 * 两端统一走 HttpTransport（server 走相对 URL，经 Vite 代理；desktop 走
 * http://localhost:3001 直连 fork 出的 backend），无需 IPC。
 */
export async function apiImportNodeHtml(
  userId: string,
  nodeId: string,
  content: string,
  transport: Transport = defaultTransport(),
): Promise<ImportHtmlResponse> {
  return transport.request("map:importHtml", {
    _url: `/api/map/${userId}/nodes/${nodeId}/import-html`,
    _method: "POST",
    userId,
    content,
  }) as Promise<ImportHtmlResponse>;
}
