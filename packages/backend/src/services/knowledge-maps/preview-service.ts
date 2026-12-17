/**
 * preview-service.ts — 通用“预览 → 确认”协议（I03.4）。
 *
 * 职责：
 *   1. handler 注册表：每个操作类型自己声明输入 schema、预览事实、重校验与变更集合；
 *   2. 预览记录落盘（token / facts / effects / 归一化输入），操作记录保持轻量；
 *   3. 确认时按稳定顺序取得地图锁，重新校验事实；变化返回 differences，要求重新预览；
 *   4. 确认幂等：已完成的操作重复确认返回原结果；committing 状态先续做再完成；
 *   5. 取消只允许在发布决定之前（prepared）。
 *
 * 本服务不决定业务政策；F06/F07/F08 通过注册 handler 复用。
 */

import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import fse from "fs-extra";
import path from "node:path";
import type { z } from "zod";
import {
  MAP_OPERATION_PREVIEW_TTL_MS,
  MapOperationPreviewFileSchema,
  MapOperationPreviewSchema,
  type MapOperation,
  type MapOperationConfirmRequest,
  type MapOperationConfirmResponse,
  type MapOperationObjectMap,
  type MapOperationPreview,
  type MapOperationPreviewRequest,
  type MapOperationPreviewView,
  type MapOperationType,
  type MapPreviewDifference,
  type MapPreviewEffect,
  type MapPreviewFact,
} from "@knowledge-world/shared";
import { atomicRename } from "../concurrency/atomic-rename.js";
import { logWarn } from "../logger.js";
import { MapScopeError } from "./errors.js";
import { withMapLocks } from "./locks.js";
import { resolveMapScope, type MapScope } from "./map-scope.js";
import {
  createOperation,
  readOperation,
  updateOperation,
} from "./operation-service.js";
import {
  cancelPublish,
  commitPublish,
  finalizePublish,
  recoverOperation,
  type PublishChange,
} from "./publish-service.js";
import { recordOperationSnapshotsForChanges } from "./snapshot-service.js";
import {
  resolveDataSpace,
  type DataLayout,
  type DataSpacePaths,
} from "./paths.js";

export interface MapOperationPreviewContext {
  readonly layout: DataLayout;
  readonly space: DataSpacePaths;
  readonly userId: string;
  readonly type: MapOperationType;
  readonly sourceMapId: string | null;
  readonly targetMapId: string | null;
  readonly parentId: string | null;
  readonly input: Readonly<Record<string, unknown>>;
  readonly sourceScope: MapScope | null;
  readonly targetScope: MapScope | null;
}

export interface MapOperationPreviewDraft {
  readonly summary: string;
  readonly effects?: readonly MapPreviewEffect[];
  readonly facts?: readonly MapPreviewFact[];
  readonly warnings?: readonly string[];
  /** 归一化后的重建输入；缺省用 handler 输入 schema 的输出。 */
  readonly handler_input?: Record<string, unknown>;
  readonly objects?: readonly MapOperationObjectMap[];
}

export interface MapOperationHandler {
  readonly type: MapOperationType;
  /** 输入 schema；输出必须是 JSON 对象。 */
  readonly input: z.ZodType<unknown>;
  buildPreview(context: MapOperationPreviewContext): Promise<MapOperationPreviewDraft>;
  /** 确认时在锁内重校验；返回空数组表示事实未变。 */
  revalidate(
    context: MapOperationPreviewContext,
    preview: MapOperationPreview,
  ): Promise<readonly MapPreviewDifference[]>;
  buildChanges(
    context: MapOperationPreviewContext,
    preview: MapOperationPreview,
  ): Promise<readonly PublishChange[]>;
}

const HANDLERS = new Map<MapOperationType, MapOperationHandler>();

/** 注册一个操作类型；重复注册直接拒绝（避免静默覆盖）。 */
export function registerMapOperationHandler(handler: MapOperationHandler): void {
  if (HANDLERS.has(handler.type)) {
    throw new Error(`操作类型已注册 handler：${handler.type}`);
  }
  HANDLERS.set(handler.type, handler);
}

export function getMapOperationHandler(type: MapOperationType): MapOperationHandler | null {
  return HANDLERS.get(type) ?? null;
}

/** 仅测试使用：清空注册表，避免跨用例污染。 */
export function clearMapOperationHandlersForTest(): void {
  HANDLERS.clear();
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) out[key] = canonicalize(record[key]);
    return out;
  }
  return value;
}

function digestOf(value: unknown): string {
  return sha256(JSON.stringify(canonicalize(value)));
}

function tokenMatches(expected: string, actual: string): boolean {
  const left = Buffer.from(expected);
  const right = Buffer.from(actual);
  return left.length === right.length && timingSafeEqual(left, right);
}

function asInputRecord(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new MapScopeError("INVALID_REQUEST", "操作输入必须是 JSON 对象");
  }
  return value as Record<string, unknown>;
}

async function resolveOptionalScope(
  layout: DataLayout,
  userId: string,
  mapId: string | null,
): Promise<MapScope | null> {
  if (mapId === null) return null;
  return resolveMapScope(layout, userId, mapId, { requireActive: true });
}

function buildContext(input: {
  layout: DataLayout;
  space: DataSpacePaths;
  userId: string;
  type: MapOperationType;
  sourceMapId: string | null;
  targetMapId: string | null;
  parentId: string | null;
  handlerInput: Readonly<Record<string, unknown>>;
  sourceScope: MapScope | null;
  targetScope: MapScope | null;
}): MapOperationPreviewContext {
  const { handlerInput, ...rest } = input;
  return { ...rest, input: handlerInput };
}

async function writePreviewAtomic(
  space: DataSpacePaths,
  preview: MapOperationPreview,
): Promise<void> {
  await fse.ensureDir(space.operationsDir);
  const target = space.operationPreviewPathOf(preview.operation_id);
  const tmp = `${target}.tmp-${process.pid}-${Date.now().toString(36)}`;
  const payload = MapOperationPreviewFileSchema.parse({ version: 1, preview });
  await fse.writeJson(tmp, payload, { spaces: 2 });
  try {
    await atomicRename(tmp, target);
  } catch (err) {
    await fse.remove(tmp).catch(() => undefined);
    throw err;
  }
}

/** 读取预览记录；不存在返回 null，损坏按 PREVIEW_NOT_FOUND。 */
export async function readOperationPreview(
  space: DataSpacePaths,
  operationId: string,
): Promise<MapOperationPreview | null> {
  const file = space.operationPreviewPathOf(operationId);
  let raw: unknown;
  try {
    raw = await fse.readJson(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    if (err instanceof SyntaxError) {
      // JSON 语法损坏与 schema 不匹配同等处理：都按「预览不可用」上报。
      logWarn("preview-service: 预览记录 JSON 损坏", { operationId, file });
      throw new MapScopeError("PREVIEW_NOT_FOUND", `预览记录损坏：${operationId}`, { operationId });
    }
    throw err;
  }
  const parsed = MapOperationPreviewFileSchema.safeParse(raw);
  if (!parsed.success) {
    logWarn("preview-service: 预览记录不可解析", { operationId, file });
    throw new MapScopeError("PREVIEW_NOT_FOUND", `预览记录损坏：${operationId}`, { operationId });
  }
  return parsed.data.preview;
}

/** 详情视图：去掉 token / facts / handler_input。 */
export function toOperationPreviewView(preview: MapOperationPreview): MapOperationPreviewView {
  return {
    operation_id: preview.operation_id,
    type: preview.type,
    source_map_id: preview.source_map_id,
    target_map_id: preview.target_map_id,
    parent_id: preview.parent_id,
    summary: preview.summary,
    effects: preview.effects,
    warnings: preview.warnings,
    created_at: preview.created_at,
    expires_at: preview.expires_at,
  };
}

export interface CreatePreviewRecordInput {
  readonly type: MapOperationType;
  readonly sourceMapId: string | null;
  readonly targetMapId: string | null;
  readonly parentId: string | null;
  readonly summary: string;
  readonly effects: readonly MapPreviewEffect[];
  readonly facts: readonly MapPreviewFact[];
  readonly warnings?: readonly string[];
  readonly handlerInput?: Record<string, unknown>;
  readonly objects?: readonly MapOperationObjectMap[];
}

/**
 * 直接落一条预览记录（不做 handler 分发/锁）。
 *
 * 给 ZIP 导入这类“路由自己已完成解析”的操作复用；调用方负责在读取一致状态后调用。
 * 通用 handler 路径仍走 `createOperationPreview`。
 */
export async function createPreviewRecord(
  space: DataSpacePaths,
  input: CreatePreviewRecordInput,
): Promise<{ preview: MapOperationPreview; operation: MapOperation }> {
  const effects = [...input.effects];
  const facts = [...input.facts];
  const warnings = [...(input.warnings ?? [])];
  const objects = [...(input.objects ?? [])];
  const handlerInput = input.handlerInput ?? {};
  const requestDigest = digestOf({
    type: input.type,
    source_map_id: input.sourceMapId,
    target_map_id: input.targetMapId,
    parent_id: input.parentId,
    input: handlerInput,
    summary: input.summary,
    effects,
    facts,
    objects,
  });

  const { operation } = await createOperation(space, {
    type: input.type,
    sourceMapId: input.sourceMapId,
    targetMapId: input.targetMapId,
    requestDigest,
    summary: input.summary,
  });

  const now = Date.now();
  const preview = MapOperationPreviewSchema.parse({
    version: 1,
    operation_id: operation.operation_id,
    preview_token: randomUUID(),
    type: input.type,
    source_map_id: input.sourceMapId,
    target_map_id: input.targetMapId,
    parent_id: input.parentId,
    request_digest: requestDigest,
    summary: input.summary,
    effects,
    facts,
    warnings,
    handler_input: handlerInput,
    objects,
    created_at: new Date(now).toISOString(),
    expires_at: new Date(now + MAP_OPERATION_PREVIEW_TTL_MS).toISOString(),
  });

  try {
    await writePreviewAtomic(space, preview);
  } catch (err) {
    await updateOperation(space, operation.operation_id, {
      status: "failed",
      error: "预览落盘失败",
    }).catch(() => undefined);
    throw err;
  }

  return { preview, operation };
}

export interface StalePreviewSweepResult {
  readonly removedPreviews: number;
  readonly cancelledOperations: number;
}

/**
 * P2-3a：清理过期/残留预览文件。
 *
 * 逐条判定（单条失败只记日志，不阻断整批）：
 *   · 预览文件损坏或操作记录缺失（孤儿）→ 删文件；
 *   · 操作已终态（completed/cancelled/failed）但预览残留（崩溃路径）→ 删文件；
 *   · committing → 绝不动（在途）；
 *   · prepared + 已过期 → cancelExpiredPrepared 时取消操作（error 注明）并删文件，
 *     否则跳过（留给启动清理）。
 * 有效 prepared 保持不动。
 */
export async function cleanupStalePreviews(
  space: DataSpacePaths,
  opts: { now?: number; cancelExpiredPrepared?: boolean } = {},
): Promise<StalePreviewSweepResult> {
  const now = opts.now ?? Date.now();
  let removedPreviews = 0;
  let cancelledOperations = 0;
  let entries: string[];
  try {
    entries = await fse.readdir(space.operationsDir);
  } catch {
    return { removedPreviews: 0, cancelledOperations: 0 };
  }
  for (const entry of entries) {
    if (!entry.endsWith(".preview.json")) continue;
    const operationId = entry.slice(0, -".preview.json".length);
    try {
      const raw = await fse.readJson(path.join(space.operationsDir, entry));
      const parsed = MapOperationPreviewFileSchema.safeParse(raw);
      const operation = await readOperation(space, operationId).catch(() => null);
      if (!parsed.success || !operation) {
        await fse.remove(space.operationPreviewPathOf(operationId)).catch(() => undefined);
        removedPreviews++;
        continue;
      }
      if (operation.status !== "prepared" && operation.status !== "committing") {
        await fse.remove(space.operationPreviewPathOf(operationId)).catch(() => undefined);
        removedPreviews++;
        continue;
      }
      if (operation.status !== "prepared") continue;
      if (Date.parse(parsed.data.preview.expires_at) > now) continue;
      if (!opts.cancelExpiredPrepared) continue;
      await updateOperation(space, operationId, {
        status: "cancelled",
        error: "预览已过期，启动清理",
      }).catch(() => undefined);
      cancelledOperations++;
      await fse.remove(space.operationPreviewPathOf(operationId)).catch(() => undefined);
      removedPreviews++;
    } catch (err) {
      logWarn("preview-service: 清理预览文件失败（跳过）", {
        operationId,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return { removedPreviews, cancelledOperations };
}

/**
 * 创建预览：在涉及地图的锁内读取一致状态、生成 facts/effects，落盘预览与操作记录。
 */
export async function createOperationPreview(
  layout: DataLayout,
  userId: string,
  request: MapOperationPreviewRequest,
): Promise<{ preview: MapOperationPreview; operation: MapOperation }> {
  const handler = getMapOperationHandler(request.type);
  if (!handler) {
    throw new MapScopeError("INVALID_REQUEST", `操作类型暂不支持预览：${request.type}`, {
      type: request.type,
    });
  }

  const parsedInput = handler.input.safeParse(request.input ?? {});
  if (!parsedInput.success) {
    throw new MapScopeError("INVALID_REQUEST", `操作输入不合法：${parsedInput.error.message}`, {
      type: request.type,
    });
  }
  const handlerInput = asInputRecord(parsedInput.data);
  const space = resolveDataSpace(layout, userId);
  // P2-3a 惰性清理：每次新建预览顺手清同空间过期项（不 cancel prepared，
  // 只删残留/孤儿；失败静默，保证不阻断本次预览）。
  void cleanupStalePreviews(space, {}).catch(() => undefined);
  const sourceMapId = request.source_map_id ?? null;
  const targetMapId = request.target_map_id ?? null;
  const parentId = request.parent_id ?? null;
  const mapIds = [sourceMapId, targetMapId].filter((id): id is string => id !== null);

  return withMapLocks(layout.dataRoot, userId, mapIds, async () => {
    const sourceScope = await resolveOptionalScope(layout, userId, sourceMapId);
    const targetScope = await resolveOptionalScope(layout, userId, targetMapId);
    const context = buildContext({
      layout,
      space,
      userId,
      type: request.type,
      sourceMapId,
      targetMapId,
      parentId,
      handlerInput,
      sourceScope,
      targetScope,
    });

    const draft = await handler.buildPreview(context);
    return createPreviewRecord(space, {
      type: request.type,
      sourceMapId,
      targetMapId,
      parentId,
      summary: draft.summary,
      effects: draft.effects ?? [],
      facts: draft.facts ?? [],
      warnings: draft.warnings ?? [],
      handlerInput: draft.handler_input ?? handlerInput,
      objects: draft.objects ?? [],
    });
  });
}

function assertToken(preview: MapOperationPreview, token: string): void {
  if (!tokenMatches(preview.preview_token, token)) {
    throw new MapScopeError("PREVIEW_NOT_FOUND", "预览令牌不匹配或预览已失效", {
      operationId: preview.operation_id,
    });
  }
}

function assertNotExpired(preview: MapOperationPreview): void {
  if (Date.parse(preview.expires_at) <= Date.now()) {
    throw new MapScopeError("PREVIEW_EXPIRED", "预览已过期，请重新预览", {
      operationId: preview.operation_id,
    });
  }
}

/**
 * 确认预览。
 *
 * 返回 `stale` 时操作仍是 prepared，用户可重新预览；返回 `committing` 时
 * 发布已开始但尚未完成，客户端应轮询操作记录。
 */
export async function confirmOperationPreview(
  layout: DataLayout,
  userId: string,
  operationId: string,
  request: MapOperationConfirmRequest,
): Promise<MapOperationConfirmResponse> {
  const space = resolveDataSpace(layout, userId);
  const operation = await readOperation(space, operationId);
  if (!operation) {
    throw new MapScopeError("OPERATION_NOT_FOUND", `操作记录不存在：${operationId}`, { operationId });
  }

  if (operation.status === "completed") {
    if (
      request.request_digest !== undefined &&
      operation.request_digest !== null &&
      request.request_digest !== operation.request_digest
    ) {
      throw new MapScopeError("OPERATION_CONFLICT", "操作已完成，但请求摘要不一致", {
        operationId,
      });
    }
    return { status: "completed", operation, differences: [] };
  }

  const preview = await readOperationPreview(space, operationId);
  if (!preview) {
    throw new MapScopeError("PREVIEW_NOT_FOUND", "预览不存在或已被清理，请重新预览", {
      operationId,
    });
  }
  assertToken(preview, request.preview_token);
  assertNotExpired(preview);
  if (
    request.request_digest !== undefined &&
    request.request_digest !== preview.request_digest
  ) {
    throw new MapScopeError("OPERATION_CONFLICT", "预览摘要不一致，请重新预览", { operationId });
  }

  if (operation.status === "cancelled" || operation.status === "failed") {
    throw new MapScopeError("OPERATION_CONFLICT", `操作已结束（${operation.status}）`, {
      operationId,
    });
  }

  if (operation.status === "committing") {
    await recoverOperation(space, operationId);
    const latest = await readOperation(space, operationId);
    if (!latest) {
      throw new MapScopeError("OPERATION_NOT_FOUND", `操作记录不存在：${operationId}`, {
        operationId,
      });
    }
    if (latest.status === "completed") {
      return { status: "completed", operation: latest, differences: [] };
    }
    if (latest.status !== "committing") {
      // 续做不了（例如 journal 丢失被判 failed）：不能把「需人工核对」改写成 completed。
      throw new MapScopeError("OPERATION_CONFLICT", `操作状态不可确认（${latest.status}）`, {
        operationId,
        status: latest.status,
      });
    }
    await finalizePublish(space, operationId, {
      summary: preview.summary,
      objects: preview.objects,
    });
    const completed = await readOperation(space, operationId);
    if (!completed) {
      throw new MapScopeError("OPERATION_NOT_FOUND", `操作记录不存在：${operationId}`, {
        operationId,
      });
    }
    await fse.remove(space.operationPreviewPathOf(operationId)).catch(() => undefined);
    return { status: "completed", operation: completed, differences: [] };
  }

  const handler = getMapOperationHandler(preview.type);
  if (!handler) {
    throw new MapScopeError("INVALID_REQUEST", `操作类型暂不支持确认：${preview.type}`, {
      type: preview.type,
    });
  }

  const mapIds = [preview.source_map_id, preview.target_map_id].filter(
    (id): id is string => id !== null,
  );

  return withMapLocks(layout.dataRoot, userId, mapIds, async () => {
    const current = await readOperation(space, operationId);
    if (!current) {
      throw new MapScopeError("OPERATION_NOT_FOUND", `操作记录不存在：${operationId}`, {
        operationId,
      });
    }
    if (current.status === "completed") {
      return { status: "completed", operation: current, differences: [] };
    }
    if (current.status !== "prepared") {
      throw new MapScopeError("OPERATION_CONFLICT", `操作状态不可确认（${current.status}）`, {
        operationId,
        status: current.status,
      });
    }

    const sourceScope = await resolveOptionalScope(layout, userId, preview.source_map_id);
    const targetScope = await resolveOptionalScope(layout, userId, preview.target_map_id);
    const context = buildContext({
      layout,
      space,
      userId,
      type: preview.type,
      sourceMapId: preview.source_map_id,
      targetMapId: preview.target_map_id,
      parentId: preview.parent_id,
      handlerInput: preview.handler_input,
      sourceScope,
      targetScope,
    });

    const differences = await handler.revalidate(context, preview);
    if (differences.length > 0) {
      return { status: "stale", operation: current, differences: [...differences] };
    }

    const changes = await handler.buildChanges(context, preview);
    await commitPublish(space, { operationId, changes });
    await finalizePublish(space, operationId, {
      summary: preview.summary,
      objects: preview.objects,
    });
    try {
      await recordOperationSnapshotsForChanges(space, operationId, changes);
    } catch (err) {
      // 内容已发布；快照记录失败不能反过来把操作判失败。
      logWarn("preview-service: 记录图级快照失败（操作保持 completed）", {
        operationId,
        err: err instanceof Error ? err.message : String(err),
      });
    }
    await fse.remove(space.operationPreviewPathOf(operationId)).catch(() => undefined);

    const completed = await readOperation(space, operationId);
    if (!completed) {
      throw new MapScopeError("OPERATION_NOT_FOUND", `操作记录不存在：${operationId}`, {
        operationId,
      });
    }
    return { status: "completed", operation: completed, differences: [] };
  });
}

/** 取消预览：只允许 prepared（发布决定尚未落盘）。 */
export async function cancelOperationPreview(
  layout: DataLayout,
  userId: string,
  operationId: string,
  request: { readonly preview_token: string },
): Promise<MapOperation> {
  const space = resolveDataSpace(layout, userId);
  const operation = await readOperation(space, operationId);
  if (!operation) {
    throw new MapScopeError("OPERATION_NOT_FOUND", `操作记录不存在：${operationId}`, { operationId });
  }
  if (operation.status === "cancelled") return operation;
  if (operation.status === "completed") {
    throw new MapScopeError("OPERATION_CONFLICT", "已完成的操作不能取消", { operationId });
  }
  if (operation.status === "committing") {
    throw new MapScopeError("OPERATION_CONFLICT", "发布已开始，不能取消；请等待完成或核对结果", {
      operationId,
    });
  }
  if (operation.status === "failed") {
    throw new MapScopeError("OPERATION_CONFLICT", "已失败的操作不能取消", { operationId });
  }

  const preview = await readOperationPreview(space, operationId);
  if (!preview) {
    throw new MapScopeError("PREVIEW_NOT_FOUND", "预览不存在或已被清理", { operationId });
  }
  assertToken(preview, request.preview_token);

  // 与确认使用同一组地图锁：取消不能在确认发布的中途插进来。
  const mapIds = [operation.source_map_id, operation.target_map_id].filter(
    (id): id is string => id !== null,
  );
  return withMapLocks(layout.dataRoot, userId, mapIds, async () => {
    const current = await readOperation(space, operationId);
    if (!current) {
      throw new MapScopeError("OPERATION_NOT_FOUND", `操作记录不存在：${operationId}`, {
        operationId,
      });
    }
    if (current.status === "cancelled") return current;
    if (current.status !== "prepared") {
      throw new MapScopeError("OPERATION_CONFLICT", `操作状态不可取消（${current.status}）`, {
        operationId,
        status: current.status,
      });
    }
    await cancelPublish(space, operationId, "用户取消预览");
    await fse.remove(space.operationPreviewPathOf(operationId)).catch(() => undefined);
    const cancelled = await readOperation(space, operationId);
    if (!cancelled) {
      throw new MapScopeError("OPERATION_NOT_FOUND", `操作记录不存在：${operationId}`, {
        operationId,
      });
    }
    return cancelled;
  });
}

/** 供测试/诊断：当前已注册的操作类型。 */
export function listRegisteredOperationTypes(): MapOperationType[] {
  return [...HANDLERS.keys()];
}
