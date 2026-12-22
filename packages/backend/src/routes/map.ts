import type { FastifyInstance } from "fastify";
import fse from "fs-extra";
import path from "node:path";
import { HasReferrersError, MapNotInitializedError, RevisionConflictError } from "../services/map-service.js";
import { writeJsonAtomic } from "../services/concurrency/fs-atomic.js";
import {
  hashIdempotencyRequest,
  IdempotencyKeyReusedError,
  idempotencyReceiptPath,
  readIdempotencyReceipt,
  type IdempotencyReceipt,
} from "../services/idempotency-receipts.js";
import { LearningPlanService } from "../services/learning-plan-service.js";
import { ConfigService } from "../services/config-service.js";
import { CURRENT_DATA_VERSION, getNodeFallback, type GuidanceWord } from "@knowledge-world/shared";
import { generateNodeGuidance, type NodeGuidanceInput } from "../agents/generate-node-guidance.js";
import { isValidUserId } from "../agents/path-guard.js";
import { NODE_ID_RE } from "../services/node-id-utils.js";
import { logInfo, logWarn } from "../services/logger.js";
import {
  requestDataDir,
  requestGitService,
  requestMapService,
  requestSharedSettingsTarget,
  scopedRoute,
} from "./request-scope.js";

export async function mapRoutes(app: FastifyInstance): Promise<void> {
  // Optimistic-revision checks moved into MapService.withRevisionedWrite so
  // the check, the write and the revision bump share one exclusive gate
  // critical section (design §3.3/T07). Omitted/undefined/non-numeric
  // expected_revision still skips the check for backward compatibility.
  const sendRevisionConflict = (
    reply: { code: (status: number) => { send: (body: unknown) => unknown } },
    err: RevisionConflictError,
  ) => reply.code(409).send({ error: "revision_conflict", current_revision: err.currentRevision });

  /** Optimistic-concurrency check for destructive REST edits (scheme B).
   *  If the client sends `expected_revision` (the revision it read when it last
   *  loaded the map), verify it still matches the current in-memory revision.
   *  A mismatch means another operation (chat turn, other edit, git revert)
   *  changed the tree between the client's read and this submission — refuse
   *  with 409 so the client refreshes instead of operating on a stale tree
   *  (e.g. deleting/moving a node whose parentage has changed).
   *
   *  Returns an error string if the check fails (caller sends 409), or null if
   *  the operation may proceed. Omitted/undefined expected_revision skips the
   *  check (backward-compatible with clients that don't send it). */
  scopedRoute(app, "get", "/api/map/:userId", async (req, reply) => {
    const { userId } = req.params as { userId: string };
    try {
      const mapService = requestMapService(req);
      let data: Awaited<ReturnType<typeof mapService.readFullMap>>;
      try {
        data = await mapService.readFullMap(userId);
      } catch (err) {
        if (!(err instanceof MapNotInitializedError)) throw err;
        await mapService.ensureUserInitialized(userId);
        data = await mapService.readFullMap(userId);
      }
      reply.header("Cache-Control", "no-cache, no-store, must-revalidate");
      return data;
    } catch (err) {
      req.log.error({ userId, err }, "map: GET /api/map/:userId failed");
      return reply.code(500).send({ error: "Failed to read map" });
    }
  });

  scopedRoute(app, "get", "/api/map/:userId/stats", async (req, reply) => {
    const { userId } = req.params as { userId: string };

    if (!isValidUserId(userId)) {
      req.log.warn({ userId }, "map: GET /api/map/:userId/stats validation failed: invalid userId");
      return reply.code(400).send({ error: "Invalid userId" });
    }

    try {
      const mapService = requestMapService(req);
      try {
        return await mapService.getStats(userId);
      } catch (err) {
        if (!(err instanceof MapNotInitializedError)) throw err;
        await mapService.ensureUserInitialized(userId);
        return await mapService.getStats(userId);
      }
    } catch (err) {
      req.log.error({ userId, err }, "map: GET /api/map/:userId/stats failed");
      return reply.code(500).send({ error: "Failed to compute stats" });
    }
  });

  // Lightweight content-revision endpoint for frontend sync polling.
  // Returns the in-memory counter only (no disk read); bumped at logical
  // operation boundaries (chat turn end, direct REST writes, share import).
  scopedRoute(app, "get", "/api/map/:userId/revision", async (req, reply) => {
    const { userId } = req.params as { userId: string };
    if (!isValidUserId(userId)) {
      req.log.warn({ userId }, "map: GET /api/map/:userId/revision validation failed: invalid userId");
      return reply.code(400).send({ error: "Invalid userId" });
    }
    try {
      return { revision: requestMapService(req).getRevision(userId) };
    } catch (err) {
      req.log.error({ userId, err }, "map: GET /api/map/:userId/revision failed");
      return reply.code(500).send({ error: "Failed to read revision" });
    }
  });

  scopedRoute(app, "post", "/api/map/:userId/nodes", async (req, reply) => {
    const { userId } = req.params as { userId: string };
    const mapService = requestMapService(req);
    const body = req.body as {
      parentId: string;
      node: { id: string; label: string; parent?: string; status?: string };
      expected_revision?: unknown;
      idempotency_key?: unknown;
    };
    const rawIdempotencyKey =
      body.idempotency_key ??
      (typeof req.headers["idempotency-key"] === "string"
        ? req.headers["idempotency-key"]
        : undefined);
    let idempotencyKey: string | undefined;
    if (rawIdempotencyKey !== undefined) {
      if (
        typeof rawIdempotencyKey !== "string" ||
        rawIdempotencyKey.length === 0 ||
        rawIdempotencyKey.length > 256
      ) {
        req.log.warn({ userId, idempotencyKey: rawIdempotencyKey }, "map: POST nodes invalid idempotency_key");
        return reply.code(400).send({ error: "invalid idempotency_key" });
      }
      idempotencyKey = rawIdempotencyKey;
    }
    const node = {
      id: body.node.id,
      label: body.node.label,
      // If the caller didn't specify parent explicitly, derive it from parentId
      // (root-level nodes have parent === undefined). Without this, a manually-inserted
      // child node would have parent===undefined and be misclassified as root-level by
      // renameNodeId / moveNode relink logic.
      parent: body.node.parent ?? (body.parentId === "root" ? undefined : body.parentId),
      status: (body.node.status as "unvisited" | "mastered" | "need_review") ?? "unvisited",
      children: [] as string[],
      relations: [] as string[],
      level: "general" as const,
      tags: [] as string[],
      node_type: "knowledge" as const,
      html_files: [] as string[],
      guidance: null as null,
      _version: CURRENT_DATA_VERSION,
    };
    const receiptFile = idempotencyKey
      ? idempotencyReceiptPath(requestDataDir(req), "rest-add-node", userId, idempotencyKey)
      : null;
    const requestHash = idempotencyKey
      ? hashIdempotencyRequest({
          parentId: body.parentId,
          node: {
            id: node.id,
            label: node.label,
            parent: node.parent ?? null,
            status: node.status,
          },
          expected_revision: body.expected_revision ?? null,
        })
      : "";
    const receiptFor = (): IdempotencyReceipt<{ ok: true }> => ({
      version: 1,
      namespace: "rest-add-node",
      userId,
      idempotencyKey: idempotencyKey!,
      requestHash,
      response: { ok: true },
      createdAt: new Date().toISOString(),
    });
    const replayOrConflict = (receipt: IdempotencyReceipt<{ ok: true }>): { ok: true } => {
      if (receipt.requestHash !== requestHash) throw new IdempotencyKeyReusedError();
      return receipt.response;
    };
    const parseExpected = (): number | null => {
      if (body.expected_revision === undefined || body.expected_revision === null) return null;
      const parsed =
        typeof body.expected_revision === "number"
          ? body.expected_revision
          : Number(body.expected_revision);
      return Number.isFinite(parsed) ? parsed : null;
    };
    try {
      if (idempotencyKey && receiptFile) {
        const existingBeforeLock = await readIdempotencyReceipt<{ ok: true }>(receiptFile, {
          namespace: "rest-add-node",
          userId,
          idempotencyKey,
        });
        if (existingBeforeLock) return replayOrConflict(existingBeforeLock);

        let replayed: { ok: true } | null = null;
        await mapService.withWriteLock(
          userId,
          async () => {
            const existing = await readIdempotencyReceipt<{ ok: true }>(receiptFile, {
              namespace: "rest-add-node",
              userId,
              idempotencyKey,
            });
            if (existing) {
              replayed = replayOrConflict(existing);
              return;
            }
            const expected = parseExpected();
            if (expected !== null) {
              const current = mapService.getRevision(userId);
              if (current !== expected) {
                throw new RevisionConflictError(current, expected);
              }
            }
            await mapService.addNode(userId, body.parentId, node, {
              extraWrites: [
                {
                  path: receiptFile,
                  content: JSON.stringify(receiptFor(), null, 2),
                },
              ],
            });
            mapService.bumpRevision(userId);
          },
          "rest-add-node-idempotent",
        );
        return replayed ?? { ok: true };
      }

      await mapService.withRevisionedWrite(
        userId,
        { expectedRevision: body.expected_revision, holderId: "rest-add-node" },
        async () => {
          await mapService.addNode(userId, body.parentId, node);
        },
      );
      return { ok: true };
    } catch (err) {
      if (err instanceof RevisionConflictError) {
        req.log.warn({ userId, nodeId: body.node.id, err: err.message }, "map: POST nodes revision_conflict");
        return sendRevisionConflict(reply, err);
      }
      if (err instanceof IdempotencyKeyReusedError) {
        req.log.warn({ userId, nodeId: body.node.id, idempotencyKey }, "map: POST nodes idempotency_conflict");
        return reply.code(409).send({ error: "idempotency_conflict", code: "IDEMPOTENCY_KEY_REUSED" });
      }
      req.log.error({ userId, nodeId: body.node.id, parentId: body.parentId, err }, "map: POST /api/map/:userId/nodes failed");
      return reply.code(500).send({ error: "Failed to add node" });
    }
  });

  scopedRoute(app, "put", "/api/map/:userId/nodes/:nodeId", async (req, reply) => {
    const { userId, nodeId } = req.params as { userId: string; nodeId: string };
    const mapService = requestMapService(req);
    const gitStateService = requestGitService(req);
    const body = req.body as { status?: string; label?: string; expected_revision?: unknown };
    try {
      if (body.label !== undefined) {
        // Rename label (display name) without changing id. This is a tree write, so
        // guard with optimistic-revision check + git snapshot like move/clone/delete.
        await mapService.withRevisionedWrite(
          userId,
          { expectedRevision: body.expected_revision, holderId: "rest-edit" },
          async () => {
            await gitStateService.autoCommitIfAvailable(userId, `pre-rename-label: ${nodeId}`);
            await mapService.renameNodeLabel(userId, nodeId, body.label!);
          },
        );
        return { ok: true };
      }
      if (body.status) {
        const updated = await mapService.withRevisionedWrite(
          userId,
          { expectedRevision: body.expected_revision, holderId: "rest-edit" },
          async () => await mapService.updateNodeStatus(userId, nodeId, body.status as "unvisited" | "mastered" | "need_review"),
        );
        return updated;
      }
      return { ok: true };
    } catch (err) {
      if (err instanceof RevisionConflictError) {
        req.log.warn({ userId, nodeId, err: err.message }, "map: PUT node revision_conflict");
        return sendRevisionConflict(reply, err);
      }
      req.log.error({ userId, nodeId, err }, "map: PUT /api/map/:userId/nodes/:nodeId failed");
      const msg = err instanceof Error ? err.message : "Failed to update node";
      if (msg.includes("not found")) return reply.code(404).send({ error: msg });
      return reply.code(500).send({ error: "Failed to update node" });
    }
  });

  // --- Rename node id endpoint (relink) ---
  // Changes a node's id (and optionally its label atomically). Same blast radius as
  // moveNode/cloneSubtree: node dir moved, parent.children / map.json entry / direct
  // children's parent / relations / html-file URLs / wrongbook & quiz references rewritten.
  scopedRoute(app, "post", "/api/map/:userId/nodes/:nodeId/rename-id", async (req, reply) => {
    const { userId, nodeId } = req.params as { userId: string; nodeId: string };
    const mapService = requestMapService(req);
    const gitStateService = requestGitService(req);
    const body = req.body as { new_id?: string; new_label?: string; expected_revision?: unknown };

    if (!body.new_id) {
      req.log.warn({ userId, nodeId, body }, "map: POST rename-id validation failed: new_id missing");
      return reply.code(400).send({ error: "new_id is required" });
    }
    // Validate new_id format BEFORE git snapshot — illegal ids must not trigger a commit.
    if (!NODE_ID_RE.test(body.new_id)) {
      req.log.warn({ userId, nodeId, new_id: body.new_id }, "map: POST rename-id validation failed: illegal new_id");
      return reply.code(400).send({ error: `illegal new_id "${body.new_id}" (must match /^[a-z][a-z0-9]*(-[a-z][a-z0-9]*)*$/)` });
    }
    const newId = body.new_id;

    try {
      const { result, commitInfo } = await mapService.withRevisionedWrite(
        userId,
        { expectedRevision: body.expected_revision, holderId: "rest-edit" },
        async () => {
          const commitInfo = await gitStateService.autoCommitIfAvailable(userId, `pre-rename-id: ${nodeId} → ${newId}`);
          const result = await mapService.renameNodeId(userId, nodeId, newId, body.new_label);
          return { result, commitInfo };
        },
      );
      // 改名联动：学习计划里存的是旧 id 直链，重写为新 id（best-effort，不阻塞改名响应；
      // UI 临时节点转正与任何未来的 rename-id 调用都走这里，LLM/界面两条入口通吃）
      try {
        await new LearningPlanService(mapService).remapNodeIds(userId, { [nodeId]: newId });
      } catch (remapErr) {
        logWarn("map: rename-id remap plan links failed", {
          userId,
          err: remapErr instanceof Error ? remapErr.message : String(remapErr),
        });
      }
      return { ok: true, ...result, commit_hash: commitInfo?.hash ?? null };
    } catch (err) {
      if (err instanceof RevisionConflictError) {
        req.log.warn({ userId, nodeId, err: err.message }, "map: rename-id revision_conflict");
        return sendRevisionConflict(reply, err);
      }
      req.log.error({ userId, nodeId, new_id: newId, err }, "map: POST rename-id failed");
      const msg = err instanceof Error ? err.message : "Rename-id failed";
      if (msg.includes("illegal") || msg.includes("invalid")) return reply.code(400).send({ error: msg });
      if (msg.includes("exists") || msg.includes("conflict")) return reply.code(409).send({ error: msg });
      if (msg.includes("not found")) return reply.code(404).send({ error: msg });
      return reply.code(500).send({ error: msg });
    }
  });

  scopedRoute(app, "post", "/api/map/:userId/nodes/batch-delete", async (req, reply) => {
    const { userId } = req.params as { userId: string };
    const mapService = requestMapService(req);
    const gitStateService = requestGitService(req);
    const body = req.body as { node_ids?: string[]; expected_revision?: unknown; force?: boolean | string[] };

    if (!Array.isArray(body.node_ids) || body.node_ids.length === 0) {
      req.log.warn({ userId, body }, "map: POST batch-delete validation failed: node_ids missing or empty");
      return reply.code(400).send({ error: "node_ids must be a non-empty array" });
    }
    if (body.node_ids.length > 200) {
      req.log.warn({ userId, count: body.node_ids.length }, "map: POST batch-delete validation failed: too many node_ids");
      return reply.code(400).send({ error: "node_ids must not exceed 200 items" });
    }
    const nodeIds = body.node_ids;

    try {
      const { result, commitInfo } = await mapService.withRevisionedWrite(
        userId,
        { expectedRevision: body.expected_revision, holderId: "rest-edit" },
        async () => {
          // Git commit before deletion — snapshot so nodes can be restored
          const commitInfo = await gitStateService.autoCommitIfAvailable(userId, `pre-batch-delete: snapshot before deleting ${nodeIds.length} nodes`);
          const result = await mapService.batchPermanentDelete(userId, nodeIds, "rest-edit", {
            force: body.force === true ? true : Array.isArray(body.force) ? body.force : undefined,
          });
          return { result, commitInfo };
        },
      );
      // 删除联动：清除学习计划中指向已删节点的直链（best-effort，不阻塞删除响应）
      try {
        await new LearningPlanService(mapService).detachNodesFromPlans(userId, result.deletedIds);
      } catch (detachErr) {
        logWarn("map: batch-delete detach plan links failed", {
          userId,
          err: detachErr instanceof Error ? detachErr.message : String(detachErr),
        });
      }
      return { ok: true, ...result, commit_hash: commitInfo?.hash ?? null };
    } catch (err) {
      if (err instanceof RevisionConflictError) {
        req.log.warn({ userId, node_ids: body.node_ids, err: err.message }, "map: batch-delete revision_conflict");
        return sendRevisionConflict(reply, err);
      }
      if (err instanceof HasReferrersError) {
        req.log.warn({ userId, node_ids: body.node_ids, referrers: err.referrers }, "map: POST batch-delete blocked by referrers");
        return reply.code(409).send({
          error: "HAS_REFERRERS",
          code: "HAS_REFERRERS",
          referrers: err.referrers,
          // 乐观锁基线：force 重试时带回 expected_revision，树变了就 409 revision_conflict 重确认
          revision: mapService.getRevision(userId),
        });
      }
      req.log.error({ userId, node_ids: body.node_ids, err }, "map: POST /api/map/:userId/nodes/batch-delete failed");
      return reply.code(500).send({ error: "Failed to batch delete nodes" });
    }
  });

  // --- Move node endpoint ---

  scopedRoute(app, "post", "/api/map/:userId/nodes/:nodeId/move", async (req, reply) => {
    const { userId, nodeId } = req.params as { userId: string; nodeId: string };
    const mapService = requestMapService(req);
    const gitStateService = requestGitService(req);
    const body = req.body as { new_parent_id?: string; expected_revision?: unknown };

    if (!body.new_parent_id) {
      req.log.warn({ userId, nodeId, body }, "map: POST move validation failed: new_parent_id missing");
      return reply.code(400).send({ error: "new_parent_id is required" });
    }
    const newParentId = body.new_parent_id;

    try {
      const { result, commitInfo } = await mapService.withRevisionedWrite(
        userId,
        { expectedRevision: body.expected_revision, holderId: "rest-edit" },
        async () => {
          // Git commit before move — snapshot so tree can be restored
          const commitInfo = await gitStateService.autoCommitIfAvailable(userId, `pre-move: 移动 ${nodeId} → ${newParentId}`);
          const result = await mapService.moveNode(userId, nodeId, newParentId, "rest-edit");
          return { result, commitInfo };
        },
      );
      return { ok: true, moved_node_id: nodeId, ...result, new_parent_id: newParentId, commit_hash: commitInfo?.hash ?? null };
    } catch (err) {
      if (err instanceof RevisionConflictError) {
        req.log.warn({ userId, nodeId, err: err.message }, "map: move revision_conflict");
        return sendRevisionConflict(reply, err);
      }
      req.log.error({ userId, nodeId, new_parent_id: body.new_parent_id, err }, "map: POST move failed");
      const msg = err instanceof Error ? err.message : "Move failed";
      if (msg.includes("cycle")) return reply.code(409).send({ error: msg });
      if (msg.includes("叶子")) return reply.code(400).send({ error: msg });
      if (msg.includes("not found")) return reply.code(404).send({ error: msg });
      return reply.code(500).send({ error: msg });
    }
  });

  // --- Clone node endpoint ---

  scopedRoute(app, "post", "/api/map/:userId/nodes/:nodeId/clone", async (req, reply) => {
    const { userId, nodeId } = req.params as { userId: string; nodeId: string };
    const mapService = requestMapService(req);
    const gitStateService = requestGitService(req);
    const body = req.body as {
      target_parent_id?: string;
      expected_revision?: unknown;
      idempotency_key?: unknown;
    };

    if (!body.target_parent_id) {
      req.log.warn({ userId, nodeId, body }, "map: POST clone validation failed: target_parent_id missing");
      return reply.code(400).send({ error: "target_parent_id is required" });
    }
    const targetParentId = body.target_parent_id;
    const rawIdempotencyKey =
      body.idempotency_key ??
      (typeof req.headers["idempotency-key"] === "string"
        ? req.headers["idempotency-key"]
        : undefined);
    let idempotencyKey: string | undefined;
    if (rawIdempotencyKey !== undefined) {
      if (
        typeof rawIdempotencyKey !== "string" ||
        rawIdempotencyKey.length === 0 ||
        rawIdempotencyKey.length > 256
      ) {
        req.log.warn({ userId, idempotencyKey: rawIdempotencyKey }, "map: POST clone invalid idempotency_key");
        return reply.code(400).send({ error: "invalid idempotency_key" });
      }
      idempotencyKey = rawIdempotencyKey;
    }

    try {
      if (idempotencyKey) {
        const receiptFile = idempotencyReceiptPath(
          requestDataDir(req),
          "rest-clone",
          userId,
          idempotencyKey,
        );
        const requestHash = hashIdempotencyRequest({
          nodeId,
          target_parent_id: targetParentId,
          expected_revision: body.expected_revision ?? null,
        });
        type CloneResponse = {
          ok: true;
          idMap: Record<string, string>;
          clonedCount: number;
          htmlCount: number;
          commit_hash: string | null;
        };
        const receiptFor = (
          result: { idMap: Record<string, string>; clonedCount: number; htmlCount: number },
          commitHash: string | null,
        ): IdempotencyReceipt<CloneResponse> => ({
          version: 1,
          namespace: "rest-clone",
          userId,
          idempotencyKey: idempotencyKey!,
          requestHash,
          response: { ok: true, ...result, commit_hash: commitHash },
          createdAt: new Date().toISOString(),
        });
        const replayOrConflict = (receipt: IdempotencyReceipt<CloneResponse>): CloneResponse => {
          if (receipt.requestHash !== requestHash) throw new IdempotencyKeyReusedError();
          return receipt.response;
        };

        const existingBeforeLock = await readIdempotencyReceipt<CloneResponse>(receiptFile, {
          namespace: "rest-clone",
          userId,
          idempotencyKey,
        });
        if (existingBeforeLock) return replayOrConflict(existingBeforeLock);

        let replayed: CloneResponse | null = null;
        let response: CloneResponse | null = null;
        await mapService.withWriteLock(
          userId,
          async () => {
            const existing = await readIdempotencyReceipt<CloneResponse>(receiptFile, {
              namespace: "rest-clone",
              userId,
              idempotencyKey,
            });
            if (existing) {
              replayed = replayOrConflict(existing);
              return;
            }
            if (body.expected_revision !== undefined && body.expected_revision !== null) {
              const parsed =
                typeof body.expected_revision === "number"
                  ? body.expected_revision
                  : Number(body.expected_revision);
              if (Number.isFinite(parsed)) {
                const current = mapService.getRevision(userId);
                if (current !== parsed) throw new RevisionConflictError(current, parsed);
              }
            }
            // Git commit before clone — snapshot so tree can be restored. The
            // snapshot hash is known before the clone transaction and is stored
            // in the same-transaction receipt.
            const commitInfo = await gitStateService.autoCommitIfAvailable(
              userId,
              `pre-clone: 复制 ${nodeId} → ${targetParentId}`,
            );
            const commitHash = commitInfo?.hash ?? null;
            const result = await mapService.cloneSubtree(
              userId,
              nodeId,
              targetParentId,
              "rest-edit",
              {
                extraWrites: (planned) => [
                  {
                    path: receiptFile,
                    content: JSON.stringify(receiptFor(planned, commitHash), null, 2),
                  },
                ],
              },
            );
            response = { ok: true, ...result, commit_hash: commitHash };
            mapService.bumpRevision(userId);
          },
          "rest-clone-idempotent",
        );
        return replayed ?? response;
      }

      const { result, commitInfo } = await mapService.withRevisionedWrite(
        userId,
        { expectedRevision: body.expected_revision, holderId: "rest-edit" },
        async () => {
          // Git commit before clone — snapshot so tree can be restored
          const commitInfo = await gitStateService.autoCommitIfAvailable(userId, `pre-clone: 复制 ${nodeId} → ${targetParentId}`);
          const result = await mapService.cloneSubtree(userId, nodeId, targetParentId, "rest-edit");
          return { result, commitInfo };
        },
      );
      return { ok: true, ...result, commit_hash: commitInfo?.hash ?? null };
    } catch (err) {
      if (err instanceof RevisionConflictError) {
        req.log.warn({ userId, nodeId, err: err.message }, "map: clone revision_conflict");
        return sendRevisionConflict(reply, err);
      }
      if (err instanceof IdempotencyKeyReusedError) {
        req.log.warn({ userId, nodeId, idempotencyKey }, "map: POST clone idempotency_conflict");
        return reply.code(409).send({ error: "idempotency_conflict", code: "IDEMPOTENCY_KEY_REUSED" });
      }
      req.log.error({ userId, nodeId, target_parent_id: body.target_parent_id, err }, "map: POST clone failed");
      const msg = err instanceof Error ? err.message : "Clone failed";
      if (msg.includes("cycle")) return reply.code(409).send({ error: msg });
      if (msg.includes("叶子")) return reply.code(400).send({ error: msg });
      if (msg.includes("not found")) return reply.code(404).send({ error: msg });
      return reply.code(500).send({ error: msg });
    }
  });

  // --- Soft link endpoints (V15, 见 plan/softlink) ---
  // 快照放在成功之后：所有校验/409/404 路径零写盘、零副作用（单删进 trash 本就可恢复）。

  scopedRoute(app, "post", "/api/map/:userId/nodes/:parentId/link", async (req, reply) => {
    const { userId, parentId } = req.params as { userId: string; parentId: string };
    const mapService = requestMapService(req);
    const gitStateService = requestGitService(req);
    const body = req.body as {
      target_id?: string;
      label?: string;
      link_id?: string;
      expected_revision?: unknown;
      idempotency_key?: unknown;
    };

    if (!body.target_id) {
      req.log.warn({ userId, parentId, body }, "map: POST link validation failed: target_id missing");
      return reply.code(400).send({ error: "target_id is required" });
    }
    if (!body.label?.trim()) {
      req.log.warn({ userId, parentId, body }, "map: POST link validation failed: label missing");
      return reply.code(400).send({ error: "label is required" });
    }
    if (parentId !== "root" && !NODE_ID_RE.test(parentId)) {
      req.log.warn({ userId, parentId }, "map: POST link validation failed: illegal parentId");
      return reply.code(400).send({ error: `illegal parentId "${parentId}"` });
    }
    if (!NODE_ID_RE.test(body.target_id)) {
      req.log.warn({ userId, target_id: body.target_id }, "map: POST link validation failed: illegal target_id");
      return reply.code(400).send({ error: `illegal target_id "${body.target_id}"` });
    }
    if (body.link_id !== undefined && !NODE_ID_RE.test(body.link_id)) {
      req.log.warn({ userId, link_id: body.link_id }, "map: POST link validation failed: illegal link_id");
      return reply.code(400).send({ error: `illegal link_id "${body.link_id}"` });
    }
    const rawIdempotencyKey =
      body.idempotency_key ??
      (typeof req.headers["idempotency-key"] === "string"
        ? req.headers["idempotency-key"]
        : undefined);
    let idempotencyKey: string | undefined;
    if (rawIdempotencyKey !== undefined) {
      if (
        typeof rawIdempotencyKey !== "string" ||
        rawIdempotencyKey.length === 0 ||
        rawIdempotencyKey.length > 256
      ) {
        req.log.warn({ userId, idempotencyKey: rawIdempotencyKey }, "map: POST link invalid idempotency_key");
        return reply.code(400).send({ error: "invalid idempotency_key" });
      }
      idempotencyKey = rawIdempotencyKey;
    }

    try {
      if (idempotencyKey) {
        const receiptFile = idempotencyReceiptPath(
          requestDataDir(req),
          "rest-add-link",
          userId,
          idempotencyKey,
        );
        const requestHash = hashIdempotencyRequest({
          parentId,
          target_id: body.target_id,
          label: body.label!.trim(),
          link_id: body.link_id ?? null,
          expected_revision: body.expected_revision ?? null,
        });
        type LinkResponse = { ok: true; link_id: string; commit_hash: string | null };
        const receiptFor = (linkId: string, commitHash: string | null): IdempotencyReceipt<LinkResponse> => ({
          version: 1,
          namespace: "rest-add-link",
          userId,
          idempotencyKey: idempotencyKey!,
          requestHash,
          response: { ok: true, link_id: linkId, commit_hash: commitHash },
          createdAt: new Date().toISOString(),
        });
        const replayOrConflict = (receipt: IdempotencyReceipt<LinkResponse>): LinkResponse => {
          if (receipt.requestHash !== requestHash) throw new IdempotencyKeyReusedError();
          return receipt.response;
        };

        const existingBeforeLock = await readIdempotencyReceipt<LinkResponse>(receiptFile, {
          namespace: "rest-add-link",
          userId,
          idempotencyKey,
        });
        if (existingBeforeLock) return replayOrConflict(existingBeforeLock);

        let replayed: LinkResponse | null = null;
        let response: LinkResponse | null = null;
        await mapService.withWriteLock(
          userId,
          async () => {
            const existing = await readIdempotencyReceipt<LinkResponse>(receiptFile, {
              namespace: "rest-add-link",
              userId,
              idempotencyKey,
            });
            if (existing) {
              replayed = replayOrConflict(existing);
              return;
            }
            if (body.expected_revision !== undefined && body.expected_revision !== null) {
              const parsed =
                typeof body.expected_revision === "number"
                  ? body.expected_revision
                  : Number(body.expected_revision);
              if (Number.isFinite(parsed)) {
                const current = mapService.getRevision(userId);
                if (current !== parsed) throw new RevisionConflictError(current, parsed);
              }
            }
            let linkId = body.link_id;
            if (!linkId) {
              const base = `${body.target_id}-link`;
              linkId = base;
              let n = 2;
              while (
                await fse.pathExists(
                  path.join(requestDataDir(req), userId, "nodes", linkId),
                )
              ) {
                linkId = `${base}-n${n++}`;
              }
            }
            await mapService.addLinkNode(
              userId,
              parentId,
              {
                id: linkId,
                label: body.label!.trim(),
                link_target: body.target_id!,
              },
              {
                extraWrites: [
                  {
                    path: receiptFile,
                    content: JSON.stringify(receiptFor(linkId, null), null, 2),
                  },
                ],
              },
            );
            const commitInfo = await gitStateService.autoCommitIfAvailable(
              userId,
              `post-create-link: ${linkId} → ${body.target_id}`,
            );
            response = { ok: true, link_id: linkId, commit_hash: commitInfo?.hash ?? null };
            try {
              await writeJsonAtomic(receiptFile, receiptFor(linkId, response.commit_hash));
            } catch (receiptErr) {
              logWarn("map: POST link could not update receipt commit_hash", {
                userId,
                linkId,
                err: receiptErr instanceof Error ? receiptErr.message : String(receiptErr),
              });
            }
            mapService.bumpRevision(userId);
          },
          "rest-add-link-idempotent",
        );
        return replayed ?? response;
      }

      const { linkId, commitInfo } = await mapService.withRevisionedWrite(
        userId,
        { expectedRevision: body.expected_revision, holderId: "rest-edit" },
        async () => {
          const { linkId } = await mapService.addLinkNode(userId, parentId, {
            id: body.link_id,
            label: body.label!.trim(),
            link_target: body.target_id!,
          });
          const commitInfo = await gitStateService.autoCommitIfAvailable(userId, `post-create-link: ${linkId} → ${body.target_id}`);
          return { linkId, commitInfo };
        },
      );
      return { ok: true, link_id: linkId, commit_hash: commitInfo?.hash ?? null };
    } catch (err) {
      if (err instanceof RevisionConflictError) {
        req.log.warn({ userId, parentId, err: err.message }, "map: link revision_conflict");
        return sendRevisionConflict(reply, err);
      }
      if (err instanceof IdempotencyKeyReusedError) {
        req.log.warn({ userId, parentId, idempotencyKey }, "map: POST link idempotency_conflict");
        return reply.code(409).send({ error: "idempotency_conflict", code: "IDEMPOTENCY_KEY_REUSED" });
      }
      req.log.error({ userId, parentId, target_id: body.target_id, err }, "map: POST link failed");
      const msg = err instanceof Error ? err.message : "Create link failed";
      if (msg.includes("不存在")) return reply.code(404).send({ error: msg });
      return reply.code(400).send({ error: msg });
    }
  });

  scopedRoute(app, "delete", "/api/map/:userId/nodes/:nodeId", async (req, reply) => {
    const { userId, nodeId } = req.params as { userId: string; nodeId: string };
    const mapService = requestMapService(req);
    const gitStateService = requestGitService(req);
    const query = req.query as { force?: string };
    const body = (req.body ?? {}) as { force?: boolean | string[]; expected_revision?: unknown };
    // ?force=true 快捷；body.force 可传 true 或确认过的 linkId 数组（名单制防间隙多删）
    const force = query.force === "true" || body.force === true ? true : Array.isArray(body.force) ? body.force : undefined;

    try {
      const { result, commitInfo } = await mapService.withRevisionedWrite(
        userId,
        { expectedRevision: body.expected_revision, holderId: "rest-edit" },
        async () => {
          const result = await mapService.deleteNode(userId, nodeId, force === undefined ? undefined : { force });
          const commitInfo = await gitStateService.autoCommitIfAvailable(userId, `post-delete: 删除 ${nodeId}${force ? "（force 连带）" : ""}`);
          return { result, commitInfo };
        },
      );
      // 删除联动：清除学习计划中指向已删节点的直链（best-effort）
      try {
        await new LearningPlanService(mapService).detachNodesFromPlans(userId, result.trashed);
      } catch (detachErr) {
        logWarn("map: DELETE node detach plan links failed", {
          userId,
          err: detachErr instanceof Error ? detachErr.message : String(detachErr),
        });
      }
      return { ok: true, ...result, commit_hash: commitInfo?.hash ?? null };
    } catch (err) {
      if (err instanceof RevisionConflictError) {
        req.log.warn({ userId, nodeId, err: err.message }, "map: DELETE node revision_conflict");
        return sendRevisionConflict(reply, err);
      }
      if (err instanceof HasReferrersError) {
        req.log.warn({ userId, nodeId, referrers: err.referrers }, "map: DELETE node blocked by referrers");
        return reply.code(409).send({
          error: "HAS_REFERRERS",
          code: "HAS_REFERRERS",
          referrers: err.referrers,
          // 乐观锁基线：force 重试时带回 expected_revision，树变了就 409 revision_conflict 重确认
          revision: mapService.getRevision(userId),
        });
      }
      req.log.error({ userId, nodeId, err }, "map: DELETE /api/map/:userId/nodes/:nodeId failed");
      const msg = err instanceof Error ? err.message : "Delete failed";
      if (msg.includes("不存在")) return reply.code(404).send({ error: msg });
      if (msg.includes("子节点")) return reply.code(400).send({ error: msg });
      return reply.code(500).send({ error: msg });
    }
  });

  // --- Trash listing endpoint ---
  scopedRoute(app, "get", "/api/map/:userId/trash", async (req, reply) => {
    const { userId } = req.params as { userId: string };
    const mapService = requestMapService(req);
    try {
      const trash = await mapService.withStableRead(userId, () => mapService.readTrash(userId));
      return { entries: trash.entries };
    } catch (err) {
      req.log.error({ userId, err }, "map: GET /api/map/:userId/trash failed");
      return reply.code(500).send({ error: err instanceof Error ? err.message : "Read trash failed" });
    }
  });

  // --- Restore node from trash endpoint ---
  scopedRoute(app, "post", "/api/map/:userId/nodes/:nodeId/restore", async (req, reply) => {
    const { userId, nodeId } = req.params as { userId: string; nodeId: string };
    const mapService = requestMapService(req);
    const gitStateService = requestGitService(req);
    const body = (req.body ?? {}) as { expected_revision?: unknown };
    try {
      const { result } = await mapService.withRevisionedWrite(
        userId,
        { expectedRevision: body.expected_revision, holderId: "rest-edit" },
        async () => {
          const result = await mapService.restoreNode(userId, nodeId);
          const commitInfo = await gitStateService.autoCommitIfAvailable(
            userId,
            `post-restore: 恢复 ${nodeId}`,
          );
          return { result, commitInfo };
        },
      );
      if (!result.restored) {
        req.log.warn({ userId, nodeId }, "map: restore node not found in trash");
        return reply.code(404).send({
          error: "NODE_NOT_IN_TRASH",
          code: "NODE_NOT_IN_TRASH",
          restored: false,
          skipped: result.skipped,
        });
      }
      return {
        ok: true,
        node_id: nodeId,
        restored: true,
        skipped: result.skipped,
      };
    } catch (err) {
      if (err instanceof RevisionConflictError) {
        req.log.warn({ userId, nodeId, err: err.message }, "map: restore revision_conflict");
        return sendRevisionConflict(reply, err);
      }
      req.log.error({ userId, nodeId, err }, "map: POST /api/map/:userId/nodes/:nodeId/restore failed");
      const msg = err instanceof Error ? err.message : "Restore failed";
      if (msg.includes("不存在") || msg.includes("not found")) {
        return reply.code(409).send({ error: msg });
      }
      return reply.code(500).send({ error: msg });
    }
  });

  // --- Node guidance endpoint ---

  scopedRoute(app, "get", "/api/nodes/:userId/:nodeId/guidance", async (req, reply) => {
    const { userId, nodeId } = req.params as { userId: string; nodeId: string };
    const mapService = requestMapService(req);

    try {
      const settings = requestSharedSettingsTarget(req);
      const configService = new ConfigService(settings.dataDir);
      const llmConfig = await configService.getEffectiveLLMConfig(settings.dirKey);

      const generateFn = async (input: NodeGuidanceInput) => {
        return generateNodeGuidance(
          llmConfig as any,
          input,
          undefined, // modelOverride
          req.raw.aborted ? AbortSignal.abort() : undefined, // signal
          requestDataDir(req),
          userId,
        );
      };

      const result = await mapService.getOrGenerateGuidance(userId, nodeId, generateFn);

      // Read node label for the response
      const currentNode = await mapService.readNode(userId, nodeId).catch(() => null);

      logInfo("[node-guidance-route] DONE", {
        userId,
        nodeId,
        node_label: currentNode?.label ?? nodeId,
        is_fallback: result.isFallback,
        regenerated: result.regenerated,
        word_count: result.guidance.words.length,
      });

      return {
        words: result.guidance.words,
        is_fallback: result.isFallback,
        generated_at: result.guidance.generated_at,
        generated_for: result.guidance.generated_for,
        needs_regeneration: result.regenerated,
        node_label: currentNode?.label ?? nodeId,
      };
    } catch (err) {
      const currentNode = await mapService.readNode(userId, nodeId).catch(() => null);
      const fallback = getNodeFallback(currentNode?.status ?? "unvisited");

      logWarn("[node-guidance-route] CATCH: returning fallback", {
        userId,
        nodeId,
        error: err instanceof Error ? err.message : String(err),
      });

      return {
        words: fallback,
        is_fallback: true,
        generated_at: new Date().toISOString(),
        generated_for: {
          status: currentNode?.status ?? "unvisited",
          mastery: null,
          last_topic: null,
          child_count: 0,
          child_status_distribution: {},
          weak_concepts: [],
          latest_score: null,
          node_type: "topic",
        },
        needs_regeneration: false,
        node_label: currentNode?.label ?? nodeId,
      };
    }
  });
}
