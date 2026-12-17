/**
 * operation-service.ts — 跨图操作记录的持久化、幂等与查询。
 *
 * 设计约束（I03.3 / §6.1）：
 *   · 每个操作分配唯一 ID，记录发起者、类型、作用范围、状态、对象映射与结果；
 *   · 相同 ID + 相同请求摘要重复到达 → 返回原记录（不重复新增/摘除）；
 *   · 相同 ID + 不同摘要 → `OPERATION_CONFLICT`；
 *   · 记录本身独立版本（`MapOperationFileSchema.version`），与本文件同目录落盘。
 *
 * 落盘位置：`<space>/operations/<operationId>.json`（单图 Git 之外，见设计 §7.2）。
 */

import { randomUUID } from "node:crypto";
import fse from "fs-extra";
import path from "node:path";
import {
  MapOperationFileSchema,
  MapOperationSchema,
  type MapOperation,
  type MapOperationStatus,
  type MapOperationType,
} from "@knowledge-world/shared";
import { atomicRename } from "../concurrency/atomic-rename.js";
import { logWarn } from "../logger.js";
import { MapScopeError } from "./errors.js";
import { isValidOperationId, type DataSpacePaths } from "./paths.js";

export interface CreateOperationInput {
  readonly type: MapOperationType;
  readonly sourceMapId?: string | null;
  readonly targetMapId?: string | null;
  readonly idempotencyKey?: string | null;
  readonly requestDigest?: string | null;
  readonly summary?: string | null;
}

/** 生成服务端风格的操作 ID（`op-<uuid>`，满足 paths.ts 的 OPERATION_ID_RE）。 */
export function generateOperationId(): string {
  return `op-${randomUUID()}`;
}

async function writeOperationFile(space: DataSpacePaths, operation: MapOperation): Promise<void> {
  await fse.ensureDir(space.operationsDir);
  const filePath = space.operationPathOf(operation.operation_id);
  const tmpPath = path.join(
    space.operationsDir,
    `.${operation.operation_id}.tmp-${process.pid}-${Date.now().toString(36)}`,
  );
  const payload = MapOperationFileSchema.parse({ version: 1, operation });
  await fse.writeJson(tmpPath, payload, { spaces: 2 });
  try {
    await atomicRename(tmpPath, filePath);
  } catch (err) {
    await fse.remove(tmpPath).catch(() => undefined);
    throw err;
  }
}

/** 读一条操作记录；不存在返回 null。损坏文件抛 `OPERATION_NOT_FOUND` 以外不掩盖。 */
export async function readOperation(
  space: DataSpacePaths,
  operationId: string,
): Promise<MapOperation | null> {
  if (!isValidOperationId(operationId)) {
    throw new MapScopeError("INVALID_REQUEST", `非法 operationId：${operationId}`, { operationId });
  }
  const filePath = space.operationPathOf(operationId);
  let raw: unknown;
  try {
    raw = await fse.readJson(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    logWarn("operation-service: 读取操作记录失败", { operationId, filePath });
    throw err;
  }
  const parsed = MapOperationFileSchema.safeParse(raw);
  if (!parsed.success) {
    logWarn("operation-service: 操作记录不可解析", { operationId, filePath });
    throw new MapScopeError("OPERATION_NOT_FOUND", `操作记录损坏：${operationId}`, { operationId });
  }
  return parsed.data.operation;
}

/** 列出数据空间内的全部操作记录（按创建时间倒序）。损坏文件跳过并记录。 */
export async function listOperations(space: DataSpacePaths): Promise<MapOperation[]> {
  let entries: string[];
  try {
    entries = await fse.readdir(space.operationsDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  const operations: MapOperation[] = [];
  for (const name of entries) {
    if (!name.endsWith(".json")) continue;
    const operationId = name.slice(0, -".json".length);
    if (!isValidOperationId(operationId)) continue;
    try {
      const op = await readOperation(space, operationId);
      if (op) operations.push(op);
    } catch {
      // readOperation 已记录日志；列举时跳过损坏项，不阻断地图管理页。
    }
  }
  operations.sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0));
  return operations;
}

export interface OperationQuery {
  readonly status?: MapOperationStatus;
  readonly type?: MapOperationType;
  /** 匹配源图或目标图。 */
  readonly mapId?: string;
  readonly limit: number;
  readonly offset: number;
}

export interface OperationQueryResult {
  readonly items: readonly MapOperation[];
  readonly total: number;
}

/** 按状态/类型/地图过滤并分页（创建时间倒序）。 */
export async function queryOperations(
  space: DataSpacePaths,
  query: OperationQuery,
): Promise<OperationQueryResult> {
  const all = await listOperations(space);
  const filtered = all.filter((op) => {
    if (query.status !== undefined && op.status !== query.status) return false;
    if (query.type !== undefined && op.type !== query.type) return false;
    if (
      query.mapId !== undefined &&
      op.source_map_id !== query.mapId &&
      op.target_map_id !== query.mapId
    ) {
      return false;
    }
    return true;
  });
  return {
    items: filtered.slice(query.offset, query.offset + query.limit),
    total: filtered.length,
  };
}

/**
 * 创建（或幂等返回）一条操作记录。
 *
 * 幂等语义：同 `idempotencyKey` 且摘要一致 → 返回原记录；摘要不同 → 冲突。
 * 未提供 idempotencyKey 时按 operationId 去重（调用方需先查）。
 */
export async function createOperation(
  space: DataSpacePaths,
  input: CreateOperationInput,
): Promise<{ operation: MapOperation; created: boolean }> {
  if (input.idempotencyKey) {
    const existing = await findByKey(space, input.idempotencyKey);
    if (existing) {
      if (
        input.requestDigest !== undefined &&
        input.requestDigest !== null &&
        existing.request_digest !== null &&
        existing.request_digest !== input.requestDigest
      ) {
        throw new MapScopeError(
          "OPERATION_CONFLICT",
          `相同幂等键的请求摘要不同：${input.idempotencyKey}`,
          { idempotencyKey: input.idempotencyKey },
        );
      }
      return { operation: existing, created: false };
    }
  }

  const now = new Date().toISOString();
  const operation = MapOperationSchema.parse({
    operation_id: generateOperationId(),
    type: input.type,
    status: "prepared",
    idempotency_key: input.idempotencyKey ?? null,
    request_digest: input.requestDigest ?? null,
    source_map_id: input.sourceMapId ?? null,
    target_map_id: input.targetMapId ?? null,
    objects: [],
    source_commit: null,
    target_commit: null,
    summary: input.summary ?? null,
    error: null,
    created_at: now,
    updated_at: now,
  });
  await writeOperationFile(space, operation);
  return { operation, created: true };
}

async function findByKey(
  space: DataSpacePaths,
  idempotencyKey: string,
): Promise<MapOperation | null> {
  const all = await listOperations(space);
  return all.find((op) => op.idempotency_key === idempotencyKey) ?? null;
}

/** 更新操作记录（浅合并）。返回更新后的记录。 */
export async function updateOperation(
  space: DataSpacePaths,
  operationId: string,
  patch: Partial<Omit<MapOperation, "operation_id" | "created_at" | "type">> & {
    readonly status?: MapOperationStatus;
  },
): Promise<MapOperation> {
  const existing = await readOperation(space, operationId);
  if (!existing) {
    throw new MapScopeError("OPERATION_NOT_FOUND", `操作记录不存在：${operationId}`, { operationId });
  }
  const next = MapOperationSchema.parse({
    ...existing,
    ...patch,
    operation_id: existing.operation_id,
    type: existing.type,
    created_at: existing.created_at,
    updated_at: new Date().toISOString(),
  });
  await writeOperationFile(space, next);
  return next;
}

/**
 * 启动恢复入口：找出所有未走到终态的记录。
 * 调用方据 `status` 决定回滚（prepared）或续做（committing）。
 */
export async function listPendingOperations(space: DataSpacePaths): Promise<MapOperation[]> {
  const all = await listOperations(space);
  return all.filter((op) => op.status === "prepared" || op.status === "committing");
}
