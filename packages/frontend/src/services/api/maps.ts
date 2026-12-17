/**
 * 地图清单 / 生命周期 API（I07 前端入口）。
 *
 * 共享设置类请求不走这里；这些地址本身就是显式数据空间地址，
 * 不能被 `map-scope` 的旧地址改写影响（它们以 `/api/users/` 开头，天然跳过）。
 */

import type { Transport } from "../transport.js";
import { defaultTransport } from "./transport.js";
import type { MapMigrationStatus, MapSummary } from "@knowledge-world/shared";

export interface MapCatalogResponse {
  layout: "v0" | "v1" | "absent";
  maps: MapSummary[];
  compat_map_id: string | null;
  migration: MapMigrationStatus | null;
}

export interface MapMutationResponse {
  map: MapSummary;
  operation_id?: string;
}

export async function apiListMaps(
  userId: string,
  transport: Transport = defaultTransport(),
): Promise<MapCatalogResponse> {
  return transport.request("maps:list", {
    _url: `/api/users/${encodeURIComponent(userId)}/maps`,
  }) as Promise<MapCatalogResponse>;
}

export async function apiCreateMap(
  userId: string,
  name: string,
  transport: Transport = defaultTransport(),
): Promise<MapMutationResponse> {
  return transport.request("maps:create", {
    _url: `/api/users/${encodeURIComponent(userId)}/maps`,
    _method: "POST",
    name,
  }) as Promise<MapMutationResponse>;
}

export async function apiRenameMap(
  userId: string,
  mapId: string,
  name: string,
  transport: Transport = defaultTransport(),
): Promise<MapMutationResponse> {
  return transport.request("maps:rename", {
    _url: `/api/users/${encodeURIComponent(userId)}/maps/${encodeURIComponent(mapId)}`,
    _method: "PATCH",
    name,
  }) as Promise<MapMutationResponse>;
}

export async function apiArchiveMap(
  userId: string,
  mapId: string,
  transport: Transport = defaultTransport(),
): Promise<MapMutationResponse> {
  return transport.request("maps:archive", {
    _url: `/api/users/${encodeURIComponent(userId)}/maps/${encodeURIComponent(mapId)}/archive`,
    _method: "POST",
  }) as Promise<MapMutationResponse>;
}

export async function apiRestoreMap(
  userId: string,
  mapId: string,
  name?: string,
  transport: Transport = defaultTransport(),
): Promise<MapMutationResponse> {
  return transport.request("maps:restore", {
    _url: `/api/users/${encodeURIComponent(userId)}/maps/${encodeURIComponent(mapId)}/restore`,
    _method: "POST",
    ...(name !== undefined ? { name } : {}),
  }) as Promise<MapMutationResponse>;
}

export interface MapMigrationResponse {
  layout: "v0" | "v1" | "absent";
  migration: MapMigrationStatus | null;
}

export async function apiGetMapMigration(
  userId: string,
  transport: Transport = defaultTransport(),
): Promise<MapMigrationResponse> {
  return transport.request("maps:migration", {
    _url: `/api/users/${encodeURIComponent(userId)}/maps/migration`,
  }) as Promise<MapMigrationResponse>;
}

export async function apiRetryMapMigration(
  userId: string,
  transport: Transport = defaultTransport(),
): Promise<MapMigrationResponse> {
  return transport.request("maps:migrationRetry", {
    _url: `/api/users/${encodeURIComponent(userId)}/maps/migration/retry`,
    _method: "POST",
  }) as Promise<MapMigrationResponse>;
}

export interface LegacyImportCandidate {
  path: string;
  name: string;
}

export interface LegacyImportPreview {
  source_dir: string;
  candidates: LegacyImportCandidate[];
  requires_selection: boolean;
  map_name: string | null;
  root_label: string | null;
  business_version: number | null;
  node_count: number;
  page_count: number;
  html_count: number;
  session_count: number;
  task_count: number;
  has_git: boolean;
  skipped_shared_entries: string[];
  unknown_entries: string[];
}

export interface LegacyImportResponse {
  map: MapSummary;
  operation_id: string;
  node_count: number;
  source_dir: string;
}

export async function apiPreviewLegacyImport(
  userId: string,
  sourceDir: string,
  transport: Transport = defaultTransport(),
): Promise<LegacyImportPreview> {
  const res = (await transport.request("maps:importPreview", {
    _url: `/api/users/${encodeURIComponent(userId)}/maps/import/preview`,
    _method: "POST",
    source_dir: sourceDir,
  })) as { preview: LegacyImportPreview };
  return res.preview;
}

export async function apiImportLegacyMap(
  userId: string,
  sourceDir: string,
  name?: string,
  transport: Transport = defaultTransport(),
): Promise<LegacyImportResponse> {
  return transport.request("maps:import", {
    _url: `/api/users/${encodeURIComponent(userId)}/maps/import`,
    _method: "POST",
    source_dir: sourceDir,
    ...(name !== undefined ? { name } : {}),
  }) as Promise<LegacyImportResponse>;
}
