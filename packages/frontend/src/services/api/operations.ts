/**
 * 跨图操作（I03.4）：预览 / 确认 / 取消。
 *
 * 操作记录与预览都挂在数据空间的 `maps/operations` API 下；
 * source/target 地图由请求体显式给出，不依赖当前地图上下文。
 */

import type {
  MapOperation,
  MapOperationConfirmResponse,
  MapOperationPreview,
  MapOperationList,
  MapOperationView,
} from "@knowledge-world/shared";
import type { Transport } from "../transport.js";
import { defaultTransport } from "./transport.js";

export interface PreviewOperationInput {
  type: "copy" | "move" | "copy-undo" | "move-undo";
  source_map_id?: string | null;
  target_map_id?: string | null;
  parent_id?: string | null;
  input?: Record<string, unknown>;
}

export interface PreviewOperationResponse {
  preview: MapOperationPreview;
  operation: MapOperation;
}

export async function apiPreviewOperation(
  userId: string,
  input: PreviewOperationInput,
  transport: Transport = defaultTransport(),
): Promise<PreviewOperationResponse> {
  return transport.request("maps:operationPreview", {
    _url: `/api/users/${encodeURIComponent(userId)}/maps/operations/preview`,
    _method: "POST",
    ...input,
  }) as Promise<PreviewOperationResponse>;
}

export async function apiConfirmOperation(
  userId: string,
  operationId: string,
  previewToken: string,
  transport: Transport = defaultTransport(),
): Promise<MapOperationConfirmResponse> {
  return transport.request("maps:operationConfirm", {
    _url: `/api/users/${encodeURIComponent(userId)}/maps/operations/${encodeURIComponent(operationId)}/confirm`,
    _method: "POST",
    preview_token: previewToken,
  }) as Promise<MapOperationConfirmResponse>;
}

export async function apiCancelOperation(
  userId: string,
  operationId: string,
  previewToken: string,
  transport: Transport = defaultTransport(),
): Promise<{ operation: MapOperation }> {
  return transport.request("maps:operationCancel", {
    _url: `/api/users/${encodeURIComponent(userId)}/maps/operations/${encodeURIComponent(operationId)}/cancel`,
    _method: "POST",
    preview_token: previewToken,
  }) as Promise<{ operation: MapOperation }>;
}

export interface ListOperationsQuery {
  status?: string;
  type?: string;
  map_id?: string;
  limit?: number;
  offset?: number;
}

/** P2-2b：操作记录列表（地图管理 → 操作记录入口）。 */
export async function apiListOperations(
  userId: string,
  query: ListOperationsQuery = {},
  transport: Transport = defaultTransport(),
): Promise<MapOperationList> {
  const params = new URLSearchParams();
  if (query.status !== undefined) params.set("status", query.status);
  if (query.type !== undefined) params.set("type", query.type);
  if (query.map_id !== undefined) params.set("map_id", query.map_id);
  if (query.limit !== undefined) params.set("limit", String(query.limit));
  if (query.offset !== undefined) params.set("offset", String(query.offset));
  const qs = params.toString();
  return transport.request("maps:operationList", {
    _url: `/api/users/${encodeURIComponent(userId)}/maps/operations${qs ? `?${qs}` : ""}`,
  }) as Promise<MapOperationList>;
}

/** P2-2b：单条操作记录详情（含预览视图）。 */
export async function apiGetOperation(
  userId: string,
  operationId: string,
  transport: Transport = defaultTransport(),
): Promise<MapOperationView> {
  return transport.request("maps:operationGet", {
    _url: `/api/users/${encodeURIComponent(userId)}/maps/operations/${encodeURIComponent(operationId)}`,
  }) as Promise<MapOperationView>;
}

export interface MovedTarget {
  targetMapId: string;
  targetMapName: string | null;
  targetNodeId: string;
  /** 目标文件名（取自对象映射 pages，无映射则沿用源文件名）。 */
  targetFile: string | null;
  operationId: string;
}

/**
 * P2-2c：旧地址找回。查已完成的移入记录里 source 为 (fromMapId, nodeId) 的最新一条，
 * 返回目标位置。链式移动（A→B→C）需逐跳跟随（B 内再点一次即可）。
 */
export async function apiFindMovedTarget(
  userId: string,
  query: { fromMapId: string; nodeId: string; sourceFile?: string },
  transport: Transport = defaultTransport(),
): Promise<MovedTarget | null> {
  const list = await apiListOperations(
    userId,
    { type: "move", status: "completed", map_id: query.fromMapId, limit: 200 },
    transport,
  );
  for (const view of list.operations ?? []) {
    const op = view.operation;
    if (op.source_map_id !== query.fromMapId || !op.target_map_id) continue;
    const hit = op.objects.find((o) => o.source_id === query.nodeId);
    if (!hit) continue;
    const pages = hit.pages ?? {};
    const fileKeys = Object.keys(pages);
    const mapped = query.sourceFile ? pages[query.sourceFile] : undefined;
    const first = fileKeys.length > 0 ? pages[fileKeys[0] as string] : undefined;
    return {
      targetMapId: op.target_map_id,
      targetMapName: view.target_map_name,
      targetNodeId: hit.target_id,
      targetFile: mapped ?? first ?? query.sourceFile ?? null,
      operationId: op.operation_id,
    };
  }
  return null;
}
