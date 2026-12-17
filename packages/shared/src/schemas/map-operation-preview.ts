/**
 * 跨图操作的“预览 → 确认”契约（I03.4）。
 *
 * 预览记录与操作记录分开落盘：
 *   operations/<operationId>.json          ← 轻量操作记录（可列举）
 *   operations/<operationId>.preview.json  ← 本次预览的 facts/effects/令牌
 *
 * 令牌只在创建预览的响应和确认/取消请求里出现；详情 API 不返回。
 */

import { z } from "zod";
import {
  MAP_ID_RE,
  MapOperationObjectMapSchema,
  MapOperationSchema,
  MapOperationTypeSchema,
} from "./map-catalog.js";

export const MAP_OPERATION_PREVIEW_VERSION = 1;

/** 预览令牌默认有效期（30 分钟）。 */
export const MAP_OPERATION_PREVIEW_TTL_MS = 30 * 60 * 1000;

export const MapPreviewEffectKindSchema = z.enum([
  "create",
  "update",
  "remove",
  "move",
  "copy",
  "reference",
  "warning",
]);

export type MapPreviewEffectKind = z.infer<typeof MapPreviewEffectKindSchema>;

/** 用户在预览里看到的一项效果（“复制 8 个节点”“断开 2 条关系”）。 */
export const MapPreviewEffectSchema = z.object({
  kind: MapPreviewEffectKindSchema,
  label: z.string().min(1),
  count: z.number().int().nonnegative().nullable().default(null),
  details: z.array(z.string()).default([]),
});

export type MapPreviewEffect = z.infer<typeof MapPreviewEffectSchema>;

/** 确认时必须仍然成立的事实（由 handler 计算 digest）。 */
export const MapPreviewFactSchema = z.object({
  key: z.string().min(1),
  digest: z.string().min(1),
});

export type MapPreviewFact = z.infer<typeof MapPreviewFactSchema>;

/** 预览后发生变化的具体差别（确认时返回，要求用户重新预览）。 */
export const MapPreviewDifferenceSchema = z.object({
  key: z.string().min(1),
  label: z.string().min(1),
  expected: z.string(),
  actual: z.string(),
});

export type MapPreviewDifference = z.infer<typeof MapPreviewDifferenceSchema>;

export const MapOperationPreviewSchema = z.object({
  version: z.literal(MAP_OPERATION_PREVIEW_VERSION),
  operation_id: z.string().min(1),
  /** 确认/取消的持有凭证；详情 API 不返回。 */
  preview_token: z.string().min(1),
  type: MapOperationTypeSchema,
  source_map_id: z.string().regex(MAP_ID_RE).nullable(),
  target_map_id: z.string().regex(MAP_ID_RE).nullable(),
  parent_id: z.string().nullable(),
  /** 预览请求摘要（绑定类型/源/目标/父节点/归一化输入/effects/facts）。 */
  request_digest: z.string().min(1),
  summary: z.string(),
  effects: z.array(MapPreviewEffectSchema).default([]),
  facts: z.array(MapPreviewFactSchema).default([]),
  warnings: z.array(z.string()).default([]),
  /** handler 保存的重建输入（只含逻辑标识，不含物理路径）。 */
  handler_input: z.record(z.string(), z.unknown()).default({}),
  objects: z.array(MapOperationObjectMapSchema).default([]),
  created_at: z.string().datetime(),
  expires_at: z.string().datetime(),
});

export type MapOperationPreview = z.infer<typeof MapOperationPreviewSchema>;

export const MapOperationPreviewFileSchema = z.object({
  version: z.literal(MAP_OPERATION_PREVIEW_VERSION),
  preview: MapOperationPreviewSchema,
});

export type MapOperationPreviewFile = z.infer<typeof MapOperationPreviewFileSchema>;

/** 详情 API 的预览视图：不含令牌、facts、handler_input。 */
export const MapOperationPreviewViewSchema = z.object({
  operation_id: z.string(),
  type: MapOperationTypeSchema,
  source_map_id: z.string().nullable(),
  target_map_id: z.string().nullable(),
  parent_id: z.string().nullable(),
  summary: z.string(),
  effects: z.array(MapPreviewEffectSchema).default([]),
  warnings: z.array(z.string()).default([]),
  created_at: z.string().datetime(),
  expires_at: z.string().datetime(),
});

export type MapOperationPreviewView = z.infer<typeof MapOperationPreviewViewSchema>;

export const MapOperationPreviewRequestSchema = z.object({
  type: MapOperationTypeSchema,
  source_map_id: z.string().regex(MAP_ID_RE).nullable().optional(),
  target_map_id: z.string().regex(MAP_ID_RE).nullable().optional(),
  parent_id: z.string().min(1).nullable().optional(),
  input: z.record(z.string(), z.unknown()).optional(),
});

export type MapOperationPreviewRequest = z.infer<typeof MapOperationPreviewRequestSchema>;

export const MapOperationConfirmRequestSchema = z.object({
  preview_token: z.string().min(1),
  /** 可选：客户端回传预览时拿到的摘要，服务端再比一次。 */
  request_digest: z.string().min(1).optional(),
});

export type MapOperationConfirmRequest = z.infer<typeof MapOperationConfirmRequestSchema>;

export const MapOperationCancelRequestSchema = z.object({
  preview_token: z.string().min(1),
});

export type MapOperationCancelRequest = z.infer<typeof MapOperationCancelRequestSchema>;

export const MapOperationConfirmStatusSchema = z.enum(["completed", "committing", "stale"]);

export const MapOperationConfirmResponseSchema = z.object({
  status: MapOperationConfirmStatusSchema,
  operation: MapOperationSchema,
  differences: z.array(MapPreviewDifferenceSchema).default([]),
});

export type MapOperationConfirmResponse = z.infer<typeof MapOperationConfirmResponseSchema>;

export const MapOperationViewSchema = z.object({
  operation: MapOperationSchema,
  source_map_name: z.string().nullable(),
  target_map_name: z.string().nullable(),
  has_preview: z.boolean(),
  preview: MapOperationPreviewViewSchema.nullable(),
});

export type MapOperationView = z.infer<typeof MapOperationViewSchema>;

export const MapOperationListSchema = z.object({
  operations: z.array(MapOperationViewSchema),
  total: z.number().int().nonnegative(),
});

export type MapOperationList = z.infer<typeof MapOperationListSchema>;

/** 单图回退影响（I05.2 的注册表返回；F08 之后接入跨图移动的冲突检查）。 */
export const RevertImpactSchema = z.object({
  code: z.string().min(1),
  message: z.string().min(1),
  blocking: z.boolean(),
  operation_id: z.string().nullable().default(null),
  paths: z.array(z.string()).default([]),
});

export type RevertImpact = z.infer<typeof RevertImpactSchema>;

export const RevertImpactCheckResultSchema = z.object({
  impacts: z.array(RevertImpactSchema),
  warnings: z.array(z.string()).default([]),
});

export type RevertImpactCheckResult = z.infer<typeof RevertImpactCheckResultSchema>;

// --- I05.2 待补快照 ---

export const PendingSnapshotFileSchema = z.object({
  /** 相对地图目录的路径。 */
  path: z.string().min(1),
  /** 捕获时内容的 sha256；删除项为 null。 */
  sha256: z.string().nullable(),
  /** 捕获内容在快照目录里的文件名；删除项为 null。 */
  captured_blob: z.string().nullable(),
  deleted: z.boolean(),
});

export type PendingSnapshotFile = z.infer<typeof PendingSnapshotFileSchema>;

export const PendingSnapshotSkippedSchema = z.object({
  path: z.string().min(1),
  reason: z.string().min(1),
});

export const PendingSnapshotStatusSchema = z.enum(["pending", "recorded", "superseded"]);

/** `operations/<operationId>.snapshot-<mapId>.json` */
export const PendingSnapshotSchema = z.object({
  version: z.literal(1),
  operation_id: z.string().min(1),
  map_id: z.string().regex(MAP_ID_RE),
  message: z.string().min(1),
  parent_commit: z.string().nullable().default(null),
  files: z.array(PendingSnapshotFileSchema).default([]),
  skipped: z.array(PendingSnapshotSkippedSchema).default([]),
  status: PendingSnapshotStatusSchema,
  commit: z.string().nullable().default(null),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
});

export type PendingSnapshot = z.infer<typeof PendingSnapshotSchema>;

