/**
 * Multi-map catalog schemas — the data-space level registry that sits beside
 * the existing per-map data.
 *
 * 布局（V1，见 plan/多知识地图/设计讨论稿.md §7.1）：
 *
 *   DATA_DIR/
 *     _knowledge-maps/
 *       <userId>/
 *         catalog.json                     ← 本文件定义
 *         settings/                        ← 共享设置（config.json / skills / dependency-graph）
 *         maps/<mapId>/                    ← 单图数据（map.json / nodes / sessions / .git …）
 *         operations/<operationId>.json    ← 跨图操作记录
 *
 * 三个版本各自独立：
 *   · 存储布局 `LAYOUT_VERSION`（本文件）—— 与货物格式无关；
 *   · 业务数据 `CURRENT_DATA_VERSION`（schemas/map.ts）—— map.json/node.json 字段；
 *   · ZIP 包 `CURRENT_FORMAT_VERSION`（backend share-migrators）—— 交换包裹格式。
 *
 * 约束（见设计 §2.2 / §5 / §6）：
 *   · 地图 ID 由应用分配，永不复用；格式与节点 ID 同族（每段首字符为字母）。
 *   · 同一数据空间内地图名称判重（比较时按 trim 后的精确文本）。
 *   · 兼容图 ID 在首次布局迁移时写定，之后不随用户改名/建图变化——旧客户端
 *     只带 userId 的请求永远落到这张图。
 */

import { z } from "zod";

/** 存储布局版本。V0 = 旧布局（DATA_DIR/<userId>/），V1 = 多图布局（本文）。 */
export const LAYOUT_VERSION = 1;

/** 布局根目录名（DATA_DIR 下的固定子目录）。 */
export const KNOWLEDGE_MAPS_DIR = "_knowledge-maps";

/** 迁移中断留下的暂存区名前缀（与正式目录同级，便于恢复与清理）。 */
export const LAYOUT_STAGING_PREFIX = "_knowledge-maps.staging-";

/** 布局迁移状态目录（DATA_DIR 下，独立于正式布局，失败时也能留下记录）。 */
export const LAYOUT_MIGRATIONS_DIR = "_knowledge-maps.migrations";

/**
 * 地图 ID 格式：`map-` 前缀 + 小写字母开头、可含数字的分段。
 * 与 `NODE_ID_RE` 同族（每段首字符必须是字母），但固定 `map-` 前缀，
 * 保证「地图 ID 与节点 ID 不会在同一字符串里混淆」。
 */
export const MAP_ID_RE = /^map-[a-z][a-z0-9]*(-[a-z][a-z0-9]*)*$/;

export function isValidMapId(id: string): boolean {
  return MAP_ID_RE.test(id);
}

/** 地图在清单中的状态。归档后保留目录、ID、记录与历史，但不接受写入与新入口。 */
export const MapStatusSchema = z.enum(["active", "archived"]);

export type MapStatus = z.infer<typeof MapStatusSchema>;

/**
 * 清单中的一个地图登记项。
 *
 * `legacy` 标记由旧布局接管生成的兼容图（原图）。目前同一数据空间只允许一张
 * 兼容图（设计 §7.2「一次迁移只出现一张兼容图」）。
 */
export const MapCatalogEntrySchema = z.object({
  id: z.string().regex(MAP_ID_RE),
  /** 用户可见的地图名（选择器、历史标题）。同一数据空间内唯一。 */
  name: z.string().min(1).max(120),
  /** 根节点显示标题。创建初期与 name 相同，之后可在图内单独编辑。 */
  root_label: z.string().min(1).max(200).optional(),
  status: MapStatusSchema.default("active"),
  /** 是否为 V0→V1 迁移接管的兼容图（旧客户端 userId-only 请求的落点）。 */
  legacy: z.boolean().default(false),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
  archived_at: z.string().datetime().nullable().default(null),
});

export type MapCatalogEntry = z.infer<typeof MapCatalogEntrySchema>;

/**
 * 数据空间的地图清单（`catalog.json`）。
 *
 * `compat_map_id` 一旦写定不再变化（即使兼容图被改名/归档）。旧客户端只带
 * `userId` 的请求按它解析；归档时旧入口暂停，恢复后继续可用。
 */
export const MapCatalogSchema = z.object({
  layout_version: z.literal(LAYOUT_VERSION),
  data_space: z.string().min(1),
  compat_map_id: z.string().regex(MAP_ID_RE).nullable().default(null),
  maps: z.array(MapCatalogEntrySchema).default([]),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
});

export type MapCatalog = z.infer<typeof MapCatalogSchema>;

/** 对外返回的地图摘要（清单 + 必要计数，不含内部路径）。 */
export const MapSummarySchema = z.object({
  id: z.string().regex(MAP_ID_RE),
  name: z.string(),
  root_label: z.string().nullable(),
  status: MapStatusSchema,
  legacy: z.boolean(),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
  archived_at: z.string().datetime().nullable(),
  is_compat: z.boolean(),
});

export type MapSummary = z.infer<typeof MapSummarySchema>;

// --- 布局迁移状态 ---

/**
 * V0→V1 布局迁移状态。迁移在**暂存副本**上执行，原目录始终保留；
 * 发布成功后才在 `DATA_DIR/_knowledge-maps.migrations/<userId>.json` 留下 completed。
 *
 * 失败不一定意味着旧布局不可用：迁移失败时旧布局仍按原方式服务，
 * 状态里的 `error` 供 F01 地图管理页展示与重试。
 */
export const MapMigrationStatusSchema = z.object({
  version: z.literal(1),
  user_id: z.string().min(1),
  status: z.enum(["completed", "failed"]),
  from_layout: z.literal(0),
  to_layout: z.literal(1),
  /** 兼容图 ID（迁移成功后由清单 compat_map_id 固化）。 */
  legacy_map_id: z.string().regex(MAP_ID_RE).nullable().default(null),
  /** 迁移前业务数据版本（map.json `_version`，缺失按 V1）。 */
  business_from_version: z.number().int().min(1).nullable().default(null),
  business_to_version: z.number().int().min(1).nullable().default(null),
  /** 迁移前存在 `_migration_failed` 标记（旧版迁移遗留）。 */
  had_failure_flag: z.boolean().default(false),
  /** 原目录中未能识别归属的文件/目录（已原样保留在地图目录内）。 */
  unknown_entries: z.array(z.string()).default([]),
  error: z.string().nullable().default(null),
  started_at: z.string().datetime(),
  finished_at: z.string().datetime().nullable().default(null),
});

export type MapMigrationStatus = z.infer<typeof MapMigrationStatusSchema>;

// --- 跨图操作记录 ---

/** 操作类型。首版：复制、移入、ZIP 导入、旧目录接入；撤销是反向记录的类型。 */
export const MapOperationTypeSchema = z.enum([
  "create-map",
  "copy",
  "move",
  "zip-import",
  "directory-import",
  "move-undo",
  "copy-undo",
]);

export type MapOperationType = z.infer<typeof MapOperationTypeSchema>;

/**
 * 操作状态机（设计 §6.1）：
 *
 *   prepared   已校验并把变更写入暂存，尚未提交发布决定
 *   committing 已持久化发布决定，正在应用两图变更（崩溃后从此态恢复）
 *   completed  两端结果已核对，对外可见
 *   cancelled  发布决定前取消/失败，源与目标已回到原样
 *   failed     发布决定后无法完成且不可自动恢复（需人工处理，保留恢复材料）
 *
 * 客户端只需区分「进行中 / 完成 / 失败」，但记录必须保留细粒度状态，
 * 以便重启后判断该回滚还是该续做。
 */
export const MapOperationStatusSchema = z.enum([
  "prepared",
  "committing",
  "completed",
  "cancelled",
  "failed",
]);

export type MapOperationStatus = z.infer<typeof MapOperationStatusSchema>;

/** 一个对象在源/目标之间的映射。pages 记录页面文件名映射（同 ID 迁移时通常恒等）。 */
export const MapOperationObjectMapSchema = z.object({
  source_id: z.string(),
  target_id: z.string(),
  /** 页面文件名映射（源文件名 → 目标文件名）。缺省表示无页面或恒等。 */
  pages: z.record(z.string(), z.string()).default({}),
  /** 源对象在原图中的父节点（跨图撤销还原用；普通操作可缺省）。 */
  source_parent_id: z.string().nullable().optional(),
  /** Original sibling position for restoring a moved node in order. */
  source_parent_index: z.number().int().nonnegative().optional(),
});

export type MapOperationObjectMap = z.infer<typeof MapOperationObjectMapSchema>;

/**
 * 图级 Git 快照状态（I05.2）。
 *
 *   recorded    已记录到该图 Git（无改动时 commit 可为 null）
 *   pending     内容已发布但 Git 不可用/提交失败，待补记
 *   unavailable 明确无法记录（例如目标目录不是 Git 仓库且不允许自动初始化）
 */
export const MapSnapshotStateSchema = z.object({
  status: z.enum(["recorded", "pending", "unavailable"]),
  commit: z.string().nullable().default(null),
  /** 待补快照记录的 ID（`<operationId>.snapshot-<mapId>`）；非 pending 时为 null。 */
  pending_id: z.string().nullable().default(null),
  updated_at: z.string().datetime(),
});

export type MapSnapshotState = z.infer<typeof MapSnapshotStateSchema>;

/**
 * 跨图操作记录（`operations/<operationId>.json`）。
 *
 * `idempotency_key` 由客户端在确认预览时生成；相同 key + 相同请求摘要重复到达
 * 返回原记录，key 相同但摘要不同返回冲突（设计 §6.1「重复确认不产生第二份」）。
 */
export const MapOperationSchema = z.object({
  operation_id: z.string().min(1),
  type: MapOperationTypeSchema,
  status: MapOperationStatusSchema,
  /** 同一逻辑请求的重试标识（可为空：仅按 operation_id 去重）。 */
  idempotency_key: z.string().nullable().default(null),
  /** 请求摘要（源范围、目标父节点、对象映射）。相同 operation_id + 不同摘要 = 冲突。 */
  request_digest: z.string().nullable().default(null),
  source_map_id: z.string().regex(MAP_ID_RE).nullable().default(null),
  target_map_id: z.string().regex(MAP_ID_RE).nullable().default(null),
  objects: z.array(MapOperationObjectMapSchema).default([]),
  /** 双方 Git 提交（暂未记录或 Git 不可用时为 null）。 */
  source_commit: z.string().nullable().default(null),
  target_commit: z.string().nullable().default(null),
  /** 双方图级 Git 快照状态（I05.2；旧记录缺失时为 null）。 */
  source_snapshot: MapSnapshotStateSchema.nullable().default(null),
  target_snapshot: MapSnapshotStateSchema.nullable().default(null),
  /** 面向用户的摘要（预览确认过的效果文本）。 */
  summary: z.string().nullable().default(null),
  /** 失败原因（status = failed/cancelled 时有值）。 */
  error: z.string().nullable().default(null),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
});

export type MapOperation = z.infer<typeof MapOperationSchema>;

/** 操作文件的外部包裹（带独立版本，便于将来加字段）。 */
export const MapOperationFileSchema = z.object({
  version: z.literal(1),
  operation: MapOperationSchema,
});

export type MapOperationFile = z.infer<typeof MapOperationFileSchema>;

// --- 业务错误码 ---

/**
 * 可序列化的地图业务错误码。路由层据此映射 HTTP 状态；业务层抛
 * `MapScopeError`（backend/services/knowledge-maps/errors.ts）携带 code。
 */
export const MapErrorCodeSchema = z.enum([
  /** 地图不存在于清单。 */
  "MAP_NOT_FOUND",
  /** 地图已归档：不接受写入、导入、移动目标与普通打开。 */
  "MAP_ARCHIVED",
  /** 布局迁移/恢复进行中，该地图暂不可用。 */
  "MAP_RESTORING",
  /** 同一数据空间内地图名称冲突。 */
  "MAP_NAME_CONFLICT",
  /** 地图 ID 已被占用（含「保留给已移出对象的旧 ID」）。 */
  "MAP_ID_CONFLICT",
  /** 布局版本未知/超前：拒绝写入。 */
  "LAYOUT_UNKNOWN",
  /** 请求与已存操作记录冲突（operation_id 相同但请求摘要不同）。 */
  "OPERATION_CONFLICT",
  "OPERATION_NOT_FOUND",
  /** 预览不存在/已被清理。 */
  "PREVIEW_NOT_FOUND",
  /** 预览已过期，需要重新预览。 */
  "PREVIEW_EXPIRED",
  /** 预览后相关事实已变化，需要重新预览（响应带 differences）。 */
  "PREVIEW_STALE",
  /** 单图回退被已注册的影响检查阻断。 */
  "REVERT_BLOCKED",
  /** 源/目标图有运行中批量任务触及本次操作节点：等完成或停止后重预览。 */
  "BATCH_INTERSECT",
  /** 目标父节点不可用（不存在、只读、软链接、已归档地图）。 */
  "TARGET_UNAVAILABLE",
  /** 不能归档最后一个可用地图。 */
  "LAST_ACTIVE_MAP",
  /** 通用校验失败（非法 ID、非法名称、路径越界）。 */
  "INVALID_REQUEST",
]);

export type MapErrorCode = z.infer<typeof MapErrorCodeSchema>;
