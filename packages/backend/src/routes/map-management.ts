/**
 * map-management.ts — 地图清单与生命周期 HTTP 入口（F02/F03 服务端部分）。
 *
 * 路由只做三件事：解析/校验请求、调用 knowledge-maps 服务、把业务错误映射成
 * HTTP 状态。路径拼装、锁顺序、原子发布全部在服务层。
 *
 * 地址约定（I06）：
 *   GET    /api/users/:userId/maps                     清单 + 布局/迁移状态
 *   POST   /api/users/:userId/maps                     建图（I03 发布目录后登记）
 *   GET    /api/users/:userId/maps/migration           迁移状态（F01）
 *   POST   /api/users/:userId/maps/migration/retry     重试迁移（F01）
 *   GET    /api/users/:userId/maps/:mapId              地图摘要
 *   PATCH  /api/users/:userId/maps/:mapId              改名（只改显示名）
 *   POST   /api/users/:userId/maps/:mapId/archive      归档
 *   POST   /api/users/:userId/maps/:mapId/restore      恢复
 *
 * 旧客户端只带 userId 的请求（/api/map/:userId/...）不在本文件，由 I06 的兼容
 * 入口解析到 `catalog.compat_map_id`。
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import fse from "fs-extra";
import path from "node:path";
import { z } from "zod";
import {
  MAP_ID_RE,
  MapOperationCancelRequestSchema,
  MapOperationConfirmRequestSchema,
  MapOperationPreviewRequestSchema,
  MapOperationStatusSchema,
  MapOperationTypeSchema,
  CURRENT_DATA_VERSION,
  MapRootSchema,
  type MapOperation,
  type MapOperationPreview,
  type MapOperationView,
  type MapRoot,
} from "@knowledge-world/shared";
import { MapScopeError, httpStatusForMapError } from "../services/knowledge-maps/errors.js";
import {
  archiveMap,
  listMapSummaries,
  readCatalog,
  readCatalogOrThrow,
  registerMap,
  renameMap,
  requireMapEntry,
  restoreMap,
  toMapSummary,
  updateCatalog,
} from "../services/knowledge-maps/catalog-service.js";
import {
  createOperation,
  generateOperationId,
  queryOperations,
  readOperation,
} from "../services/knowledge-maps/operation-service.js";
import {
  cancelPublish,
  commitPublish,
  finalizePublish,
} from "../services/knowledge-maps/publish-service.js";
import {
  cancelOperationPreview,
  confirmOperationPreview,
  createOperationPreview,
  readOperationPreview,
  toOperationPreviewView,
} from "../services/knowledge-maps/preview-service.js";
import {
  detectUserLayout,
  migrateUserLayout,
  readMigrationStatus,
} from "../services/knowledge-maps/layout-migration.js";
import {
  importLegacyMap,
  previewLegacyImport,
} from "../services/knowledge-maps/legacy-import.js";
import {
  resolveLayout,
  type DataLayout,
  type DataSpacePaths,
} from "../services/knowledge-maps/paths.js";
import { isValidUserId } from "../agents/path-guard.js";

export interface MapManagementOptions {
  readonly dataDir: string;
}

const NameBodySchema = z.object({ name: z.string().min(1).max(120) });
const RestoreBodySchema = z.object({ name: z.string().min(1).max(120).optional() });
const ImportLegacyBodySchema = z.object({
  source_dir: z.string().min(1),
  name: z.string().min(1).max(120).optional(),
});
const OperationListQuerySchema = z.object({
  status: MapOperationStatusSchema.optional(),
  type: MapOperationTypeSchema.optional(),
  map_id: z.string().regex(MAP_ID_RE).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

async function buildOperationView(
  space: DataSpacePaths,
  operation: MapOperation,
  catalog: { readonly maps: readonly { readonly id: string; readonly name: string }[] },
): Promise<MapOperationView> {
  let preview: MapOperationPreview | null = null;
  try {
    preview = await readOperationPreview(space, operation.operation_id);
  } catch {
    // 单条预览损坏不应让整个操作列表 404；详情仍可按操作记录打开。
    preview = null;
  }
  const nameOf = (mapId: string | null): string | null => {
    if (mapId === null) return null;
    return catalog.maps.find((m) => m.id === mapId)?.name ?? null;
  };
  return {
    operation,
    source_map_name: nameOf(operation.source_map_id),
    target_map_name: nameOf(operation.target_map_id),
    has_preview: preview !== null,
    preview: preview === null ? null : toOperationPreviewView(preview),
  };
}

function sendBusinessError(
  req: FastifyRequest,
  reply: FastifyReply,
  err: unknown,
  context: Record<string, unknown>,
  fallback: string,
): FastifyReply {
  if (err instanceof MapScopeError) {
    req.log.warn(
      { ...context, code: err.code, details: err.details },
      "map-management: business error",
    );
    return reply.code(httpStatusForMapError(err.code)).send({
      error: err.message,
      code: err.code,
    });
  }
  req.log.error({ ...context, err }, "map-management: unexpected error");
  return reply.code(500).send({ error: fallback });
}

function assertUser(req: FastifyRequest, reply: FastifyReply, userId: string): boolean {
  if (isValidUserId(userId)) return true;
  req.log.warn({ userId }, "map-management: invalid userId");
  reply.code(400).send({ error: "invalid userId", code: "INVALID_REQUEST" });
  return false;
}

/** 新图初始内容：只含根与空目录（F02.1「用 MapRootSchema 初始化 root 和真实空目录」）。 */
function initialMapRoot(name: string): MapRoot {
  return MapRootSchema.parse({
    id: "root",
    label: name,
    _version: CURRENT_DATA_VERSION,
    _migration_failed: false,
    children: [],
  });
}

async function createMapContents(
  space: DataSpacePaths,
  mapId: string,
  name: string,
  operationId: string,
): Promise<void> {
  const stagingRel = `_tmp-create-${operationId}`;
  const stagingAbs = path.join(space.spaceRoot, stagingRel);
  await fse.remove(stagingAbs);
  await fse.ensureDir(path.join(stagingAbs, "nodes"));
  await fse.writeJson(path.join(stagingAbs, "map.json"), initialMapRoot(name), { spaces: 2 });

  await commitPublish(space, {
    operationId,
    changes: [
      {
        kind: "create-dir",
        target: `maps/${mapId}`,
        stagedDir: stagingRel,
        requireAbsent: true,
      },
    ],
  });
  await finalizePublish(space, operationId, { summary: `创建地图「${name}」` });
}

async function removeCatalogEntry(
  layout: DataLayout,
  userId: string,
  mapId: string,
): Promise<void> {
  await updateCatalog(layout, userId, (catalog) => ({
    ...catalog,
    maps: catalog.maps.filter((m) => m.id !== mapId),
  }));
}

export async function mapManagementRoutes(
  app: FastifyInstance,
  options: MapManagementOptions,
): Promise<void> {
  const layout = resolveLayout(options.dataDir);

  // --- 清单 + 布局/迁移状态 ---
  app.get("/api/users/:userId/maps", async (req, reply) => {
    const { userId } = req.params as { userId: string };
    if (!assertUser(req, reply, userId)) return;
    try {
      const layoutState = await detectUserLayout(options.dataDir, userId);
      const store = await readCatalog(layout, userId);
      const migration = await readMigrationStatus(options.dataDir, userId);
      if (!store) {
        return {
          layout: layoutState,
          maps: [],
          compat_map_id: null,
          migration,
        };
      }
      return {
        layout: layoutState,
        maps: listMapSummaries(store),
        compat_map_id: store.catalog.compat_map_id,
        migration,
      };
    } catch (err) {
      return sendBusinessError(req, reply, err, { userId }, "Failed to list maps");
    }
  });

  // --- 建图 ---
  app.post("/api/users/:userId/maps", async (req, reply) => {
    const { userId } = req.params as { userId: string };
    if (!assertUser(req, reply, userId)) return;
    const parsed = NameBodySchema.safeParse(req.body);
    if (!parsed.success) {
      req.log.warn({ userId, issues: parsed.error.issues }, "map-management: create validation failed");
      return reply.code(400).send({ error: "name is required", code: "INVALID_REQUEST" });
    }
    let reserved: { id: string; name: string } | null = null;
    try {
      const { store, entry } = await registerMap(layout, userId, { name: parsed.data.name });
      reserved = { id: entry.id, name: entry.name };
      const { operation } = await createOperation(store.space, {
        type: "create-map",
        targetMapId: entry.id,
        summary: `创建地图「${entry.name}」`,
      });
      await createMapContents(store.space, entry.id, entry.name, operation.operation_id);
      const latest = await readCatalog(layout, userId);
      const created = latest ? requireMapEntry(latest, entry.id) : entry;
      return reply.code(201).send({
        map: toMapSummary(created, latest?.catalog ?? store.catalog),
        operation_id: operation.operation_id,
      });
    } catch (err) {
      // 已登记但目录/发布失败：撤销登记（操作记录保留为 failed/cancelled 供诊断）。
      if (reserved) {
        await removeCatalogEntry(layout, userId, reserved.id).catch((cleanupErr: unknown) => {
          req.log.error(
            { userId, mapId: reserved?.id, err: cleanupErr },
            "map-management: rollback catalog entry failed",
          );
        });
      }
      return sendBusinessError(req, reply, err, { userId, name: parsed.data.name }, "Failed to create map");
    }
  });

  // --- 迁移状态 / 重试（必须注册在 :mapId 之前） ---
  app.get("/api/users/:userId/maps/migration", async (req, reply) => {
    const { userId } = req.params as { userId: string };
    if (!assertUser(req, reply, userId)) return;
    try {
      return {
        layout: await detectUserLayout(options.dataDir, userId),
        migration: await readMigrationStatus(options.dataDir, userId),
      };
    } catch (err) {
      return sendBusinessError(req, reply, err, { userId }, "Failed to read migration status");
    }
  });

  app.post("/api/users/:userId/maps/migration/retry", async (req, reply) => {
    const { userId } = req.params as { userId: string };
    if (!assertUser(req, reply, userId)) return;
    try {
      const result = await migrateUserLayout({ dataRoot: options.dataDir, userId });
      return {
        migrated: result.migrated,
        layout: await detectUserLayout(options.dataDir, userId),
        migration: result.status,
      };
    } catch (err) {
      return sendBusinessError(req, reply, err, { userId }, "Failed to migrate layout");
    }
  });

  // --- 接入已有数据目录（F05；必须注册在 :mapId 之前） ---
  app.post("/api/users/:userId/maps/import/preview", async (req, reply) => {
    const { userId } = req.params as { userId: string };
    if (!assertUser(req, reply, userId)) return;
    const parsed = ImportLegacyBodySchema.safeParse(req.body);
    if (!parsed.success) {
      req.log.warn({ userId, issues: parsed.error.issues }, "map-management: import preview validation failed");
      return reply.code(400).send({ error: "source_dir is required", code: "INVALID_REQUEST" });
    }
    try {
      const preview = await previewLegacyImport(parsed.data.source_dir);
      return { preview };
    } catch (err) {
      return sendBusinessError(
        req,
        reply,
        err,
        { userId, sourceDir: parsed.data.source_dir },
        "Failed to preview legacy directory",
      );
    }
  });

  app.post("/api/users/:userId/maps/import", async (req, reply) => {
    const { userId } = req.params as { userId: string };
    if (!assertUser(req, reply, userId)) return;
    const parsed = ImportLegacyBodySchema.safeParse(req.body);
    if (!parsed.success) {
      req.log.warn({ userId, issues: parsed.error.issues }, "map-management: import validation failed");
      return reply.code(400).send({ error: "source_dir is required", code: "INVALID_REQUEST" });
    }
    try {
      const result = await importLegacyMap({
        dataRoot: options.dataDir,
        userId,
        sourceDir: parsed.data.source_dir,
        ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
      });
      return reply.code(201).send({
        map: result.map,
        operation_id: result.operation_id,
        node_count: result.node_count,
        source_dir: result.source_dir,
      });
    } catch (err) {
      return sendBusinessError(
        req,
        reply,
        err,
        { userId, sourceDir: parsed.data.source_dir, name: parsed.data.name ?? null },
        "Failed to import legacy directory",
      );
    }
  });

  // --- 操作预览 / 确认 / 取消 / 查询（I03.4；必须注册在 :mapId 之前） ---
  app.post("/api/users/:userId/maps/operations/preview", async (req, reply) => {
    const { userId } = req.params as { userId: string };
    if (!assertUser(req, reply, userId)) return;
    const parsed = MapOperationPreviewRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      req.log.warn({ userId, issues: parsed.error.issues }, "map-management: preview validation failed");
      return reply.code(400).send({ error: "invalid preview request", code: "INVALID_REQUEST" });
    }
    try {
      const { preview, operation } = await createOperationPreview(layout, userId, parsed.data);
      return reply.code(201).send({ preview, operation });
    } catch (err) {
      return sendBusinessError(req, reply, err, { userId, type: parsed.data.type }, "Failed to create preview");
    }
  });

  app.post("/api/users/:userId/maps/operations/:operationId/confirm", async (req, reply) => {
    const { userId, operationId } = req.params as { userId: string; operationId: string };
    if (!assertUser(req, reply, userId)) return;
    const parsed = MapOperationConfirmRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      req.log.warn({ userId, operationId, issues: parsed.error.issues }, "map-management: confirm validation failed");
      return reply.code(400).send({ error: "preview_token is required", code: "INVALID_REQUEST" });
    }
    try {
      const result = await confirmOperationPreview(layout, userId, operationId, parsed.data);
      if (result.status === "stale") {
        return reply.code(409).send({
          error: "预览后相关状态已变化，请重新预览",
          code: "PREVIEW_STALE",
          operation: result.operation,
          differences: result.differences,
        });
      }
      return result;
    } catch (err) {
      return sendBusinessError(
        req,
        reply,
        err,
        { userId, operationId },
        "Failed to confirm operation",
      );
    }
  });

  app.post("/api/users/:userId/maps/operations/:operationId/cancel", async (req, reply) => {
    const { userId, operationId } = req.params as { userId: string; operationId: string };
    if (!assertUser(req, reply, userId)) return;
    const parsed = MapOperationCancelRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      req.log.warn({ userId, operationId, issues: parsed.error.issues }, "map-management: cancel validation failed");
      return reply.code(400).send({ error: "preview_token is required", code: "INVALID_REQUEST" });
    }
    try {
      const operation = await cancelOperationPreview(layout, userId, operationId, parsed.data);
      return { operation };
    } catch (err) {
      return sendBusinessError(req, reply, err, { userId, operationId }, "Failed to cancel operation");
    }
  });

  app.get("/api/users/:userId/maps/operations", async (req, reply) => {
    const { userId } = req.params as { userId: string };
    if (!assertUser(req, reply, userId)) return;
    const parsed = OperationListQuerySchema.safeParse(req.query ?? {});
    if (!parsed.success) {
      req.log.warn({ userId, issues: parsed.error.issues }, "map-management: operation query validation failed");
      return reply.code(400).send({ error: "invalid operation query", code: "INVALID_REQUEST" });
    }
    try {
      const store = await readCatalog(layout, userId);
      if (!store) return { operations: [], total: 0 };
      const result = await queryOperations(store.space, {
        ...(parsed.data.status !== undefined ? { status: parsed.data.status } : {}),
        ...(parsed.data.type !== undefined ? { type: parsed.data.type } : {}),
        ...(parsed.data.map_id !== undefined ? { mapId: parsed.data.map_id } : {}),
        limit: parsed.data.limit,
        offset: parsed.data.offset,
      });
      const operations = await Promise.all(
        result.items.map((op) => buildOperationView(store.space, op, store.catalog)),
      );
      return { operations, total: result.total };
    } catch (err) {
      return sendBusinessError(req, reply, err, { userId }, "Failed to list operations");
    }
  });

  app.get("/api/users/:userId/maps/operations/:operationId", async (req, reply) => {
    const { userId, operationId } = req.params as { userId: string; operationId: string };
    if (!assertUser(req, reply, userId)) return;
    try {
      const store = await readCatalogOrThrow(layout, userId);
      const operation = await readOperation(store.space, operationId);
      if (!operation) {
        return reply.code(404).send({ error: `操作记录不存在：${operationId}`, code: "OPERATION_NOT_FOUND" });
      }
      return buildOperationView(store.space, operation, store.catalog);
    } catch (err) {
      return sendBusinessError(req, reply, err, { userId, operationId }, "Failed to read operation");
    }
  });

  // --- 单图摘要 ---
  app.get("/api/users/:userId/maps/:mapId", async (req, reply) => {
    const { userId, mapId } = req.params as { userId: string; mapId: string };
    if (!assertUser(req, reply, userId)) return;
    try {
      const store = await readCatalog(layout, userId);
      if (!store) {
        return reply.code(404).send({ error: "数据空间尚未建立地图清单", code: "MAP_NOT_FOUND" });
      }
      const entry = requireMapEntry(store, mapId);
      return { map: toMapSummary(entry, store.catalog) };
    } catch (err) {
      return sendBusinessError(req, reply, err, { userId, mapId }, "Failed to read map");
    }
  });

  // --- 改名 ---
  app.patch("/api/users/:userId/maps/:mapId", async (req, reply) => {
    const { userId, mapId } = req.params as { userId: string; mapId: string };
    if (!assertUser(req, reply, userId)) return;
    const parsed = NameBodySchema.safeParse(req.body);
    if (!parsed.success) {
      req.log.warn(
        { userId, mapId, issues: parsed.error.issues },
        "map-management: rename validation failed",
      );
      return reply.code(400).send({ error: "name is required", code: "INVALID_REQUEST" });
    }
    try {
      const store = await renameMap(layout, userId, mapId, parsed.data.name);
      const entry = requireMapEntry(store, mapId);
      return { map: toMapSummary(entry, store.catalog) };
    } catch (err) {
      return sendBusinessError(
        req,
        reply,
        err,
        { userId, mapId, name: parsed.data.name },
        "Failed to rename map",
      );
    }
  });

  // --- 归档 ---
  app.post("/api/users/:userId/maps/:mapId/archive", async (req, reply) => {
    const { userId, mapId } = req.params as { userId: string; mapId: string };
    if (!assertUser(req, reply, userId)) return;
    try {
      const store = await archiveMap(layout, userId, mapId);
      const entry = requireMapEntry(store, mapId);
      return { map: toMapSummary(entry, store.catalog) };
    } catch (err) {
      return sendBusinessError(req, reply, err, { userId, mapId }, "Failed to archive map");
    }
  });

  // --- 恢复 ---
  app.post("/api/users/:userId/maps/:mapId/restore", async (req, reply) => {
    const { userId, mapId } = req.params as { userId: string; mapId: string };
    if (!assertUser(req, reply, userId)) return;
    const parsed = RestoreBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      req.log.warn(
        { userId, mapId, issues: parsed.error.issues },
        "map-management: restore validation failed",
      );
      return reply.code(400).send({ error: "invalid name", code: "INVALID_REQUEST" });
    }
    try {
      const store = await restoreMap(layout, userId, mapId, {
        ...(parsed.data.name !== undefined ? { renameTo: parsed.data.name } : {}),
      });
      const entry = requireMapEntry(store, mapId);
      return { map: toMapSummary(entry, store.catalog) };
    } catch (err) {
      return sendBusinessError(
        req,
        reply,
        err,
        { userId, mapId, name: parsed.data.name ?? null },
        "Failed to restore map",
      );
    }
  });
}

/** 供 I03/F02 的调用方构造操作 ID（测试与建图共用同一格式）。 */
export { generateOperationId };
