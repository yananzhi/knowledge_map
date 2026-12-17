import type { FastifyInstance, FastifyRequest } from "fastify";
import { HasReferrersError } from "../services/map-service.js";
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
  const checkRevision = (
    req: FastifyRequest,
    userId: string,
    expectedRevision: unknown,
  ): { conflict: true; current: number } | null => {
    if (expectedRevision === undefined || expectedRevision === null) return null;
    const expected = typeof expectedRevision === "number" ? expectedRevision : Number(expectedRevision);
    if (!Number.isFinite(expected)) return null;
    const current = requestMapService(req).getRevision(userId);
    if (current !== expected) {
      logWarn("map: optimistic revision conflict", { userId, expected, current });
      return { conflict: true, current };
    }
    return null;
  };

  scopedRoute(app, "get", "/api/map/:userId", async (req, reply) => {
    const { userId } = req.params as { userId: string };
    try {
      const data = await requestMapService(req).readFullMap(userId);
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
      const stats = await requestMapService(req).getStats(userId);
      return stats;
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
    };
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
    try {
      await mapService.addNode(userId, body.parentId, node);
      mapService.bumpRevision(userId);
      return { ok: true };
    } catch (err) {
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
        const conflict = checkRevision(req, userId, body.expected_revision);
        if (conflict) {
          return reply.code(409).send({ error: "revision_conflict", current_revision: conflict.current });
        }
        await gitStateService.autoCommitIfAvailable(userId, `pre-rename-label: ${nodeId}`);
        await mapService.renameNodeLabel(userId, nodeId, body.label);
        mapService.bumpRevision(userId);
        return { ok: true };
      }
      if (body.status) {
        const updated = await mapService.updateNodeStatus(userId, nodeId, body.status as "unvisited" | "mastered" | "need_review");
        mapService.bumpRevision(userId);
        return updated;
      }
      return { ok: true };
    } catch (err) {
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

    const conflict = checkRevision(req, userId, body.expected_revision);
    if (conflict) {
      return reply.code(409).send({ error: "revision_conflict", current_revision: conflict.current });
    }

    try {
      const commitInfo = await gitStateService.autoCommitIfAvailable(userId, `pre-rename-id: ${nodeId} → ${body.new_id}`);
      const result = await mapService.renameNodeId(userId, nodeId, body.new_id, body.new_label);
      mapService.bumpRevision(userId);
      // 改名联动：学习计划里存的是旧 id 直链，重写为新 id（best-effort，不阻塞改名响应；
      // UI 临时节点转正与任何未来的 rename-id 调用都走这里，LLM/界面两条入口通吃）
      try {
        await new LearningPlanService(mapService).remapNodeIds(userId, { [nodeId]: body.new_id });
      } catch (remapErr) {
        logWarn("map: rename-id remap plan links failed", {
          userId,
          err: remapErr instanceof Error ? remapErr.message : String(remapErr),
        });
      }
      return { ok: true, ...result, commit_hash: commitInfo?.hash ?? null };
    } catch (err) {
      req.log.error({ userId, nodeId, new_id: body.new_id, err }, "map: POST rename-id failed");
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

    const conflict = checkRevision(req, userId, body.expected_revision);
    if (conflict) {
      return reply.code(409).send({ error: "revision_conflict", current_revision: conflict.current });
    }

    try {
      // Git commit before deletion — snapshot so nodes can be restored
      const commitInfo = await gitStateService.autoCommitIfAvailable(userId, `pre-batch-delete: snapshot before deleting ${body.node_ids.length} nodes`);

      const result = await mapService.batchPermanentDelete(userId, body.node_ids, "rest-edit", {
        force: body.force === true ? true : Array.isArray(body.force) ? body.force : undefined,
      });
      mapService.bumpRevision(userId);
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

    const conflict = checkRevision(req, userId, body.expected_revision);
    if (conflict) {
      return reply.code(409).send({ error: "revision_conflict", current_revision: conflict.current });
    }

    try {
      // Git commit before move — snapshot so tree can be restored
      const commitInfo = await gitStateService.autoCommitIfAvailable(userId, `pre-move: 移动 ${nodeId} → ${body.new_parent_id}`);
      const result = await mapService.moveNode(userId, nodeId, body.new_parent_id, "rest-edit");
      mapService.bumpRevision(userId);
      return { ok: true, moved_node_id: nodeId, ...result, new_parent_id: body.new_parent_id, commit_hash: commitInfo?.hash ?? null };
    } catch (err) {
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
    const body = req.body as { target_parent_id?: string; expected_revision?: unknown };

    if (!body.target_parent_id) {
      req.log.warn({ userId, nodeId, body }, "map: POST clone validation failed: target_parent_id missing");
      return reply.code(400).send({ error: "target_parent_id is required" });
    }

    const conflict = checkRevision(req, userId, body.expected_revision);
    if (conflict) {
      return reply.code(409).send({ error: "revision_conflict", current_revision: conflict.current });
    }

    try {
      // Git commit before clone — snapshot so tree can be restored
      const commitInfo = await gitStateService.autoCommitIfAvailable(userId, `pre-clone: 复制 ${nodeId} → ${body.target_parent_id}`);
      const result = await mapService.cloneSubtree(userId, nodeId, body.target_parent_id, "rest-edit");
      mapService.bumpRevision(userId);
      return { ok: true, ...result, commit_hash: commitInfo?.hash ?? null };
    } catch (err) {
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
    const body = req.body as { target_id?: string; label?: string; link_id?: string; expected_revision?: unknown };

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

    const conflict = checkRevision(req, userId, body.expected_revision);
    if (conflict) {
      return reply.code(409).send({ error: "revision_conflict", current_revision: conflict.current });
    }

    try {
      const { linkId } = await mapService.addLinkNode(userId, parentId, {
        id: body.link_id,
        label: body.label.trim(),
        link_target: body.target_id,
      });
      const commitInfo = await gitStateService.autoCommitIfAvailable(userId, `post-create-link: ${linkId} → ${body.target_id}`);
      mapService.bumpRevision(userId);
      return { ok: true, link_id: linkId, commit_hash: commitInfo?.hash ?? null };
    } catch (err) {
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

    const conflict = checkRevision(req, userId, body.expected_revision);
    if (conflict) {
      return reply.code(409).send({ error: "revision_conflict", current_revision: conflict.current });
    }

    try {
      const result = await mapService.deleteNode(userId, nodeId, force === undefined ? undefined : { force });
      const commitInfo = await gitStateService.autoCommitIfAvailable(userId, `post-delete: 删除 ${nodeId}${force ? "（force 连带）" : ""}`);
      mapService.bumpRevision(userId);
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
