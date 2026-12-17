import type { FastifyInstance } from "fastify";
import { AdvanceActionSchema, LearningPlanStatus } from "@knowledge-world/shared";
import type { LearningPlanStatus as PlanStatus } from "@knowledge-world/shared";
import { isValidUserId } from "../agents/path-guard.js";
import { LearningPlanService } from "../services/learning-plan-service.js";
import { markMapScoped, requestMapService } from "./request-scope.js";

/**
 * Learning Plan HTTP routes (09 增量 6, docs/profile/05-前端设计.md §4).
 *
 * 双模式：HTTP 路由（server 模式）+ Electron fork 模式共用 createApp，此文件同时服务两端。
 * 语义：GET 列表（缺省进行中四态，?status= 逗号分隔过滤）、GET 详情、POST advance 手动推进。
 *
 * LearningPlanService 挂 MapService 之上，通过 app.decorate 共享实例，
 * 与 profile.ts 取 app.mapService 的模式一致。
 *
 * 错误分类：userId 非法 / zod 失败 / 状态机冲突 → 400；
 * plan 或子实体未命中 → 404；fs/内部错误 → 500。
 */

/** 服务抛错中可归为 400 的状态机/推进语义冲突关键词（"not found" 已先行归 404） */
const BAD_REQUEST_MARKERS = [
  "illegal transition",
  "progress actions are locked",
  "is skipped",
  "no pending task",
  "not a plan transition",
] as const;

export async function learningPlanRoutes(app: FastifyInstance): Promise<void> {
  markMapScoped(app);

  // --- GET /api/learning-plans/:userId — 进行中计划列表摘要 ---

  app.get<{ Params: { userId: string }; Querystring: { status?: string | string[] } }>(
    "/api/learning-plans/:userId",
    async (req, reply) => {
      const { userId } = req.params;
      const learningPlanService = new LearningPlanService(requestMapService(req));
      if (!isValidUserId(userId)) {
        req.log.warn({ userId }, "learning-plan: GET list — invalid userId");
        return reply.code(400).send({ error: "Invalid userId" });
      }

      // querystring 解析器对重复键（?status=a&status=b）给出数组而非字符串——归一化后再 split
      const statusParam = Array.isArray(req.query.status) ? req.query.status.join(",") : req.query.status;
      let status: PlanStatus[] | undefined;
      if (statusParam !== undefined) {
        const raw = statusParam
          .split(",")
          .map((s) => s.trim())
          .filter((s) => s.length > 0);
        const valid = raw.length > 0 && raw.every((s) => (LearningPlanStatus.options as readonly string[]).includes(s));
        if (!valid) {
          req.log.warn({ userId, status: req.query.status }, "learning-plan: GET list — invalid status filter");
          return reply.code(400).send({ error: "Invalid status filter" });
        }
        status = raw as PlanStatus[];
      }

      try {
        const summaries = await learningPlanService.listPlans(userId, { ...(status ? { status } : {}) });
        return summaries;
      } catch (err) {
        req.log.error({ userId, err }, "learning-plan: GET list failed");
        return reply.code(500).send({ error: err instanceof Error ? err.message : "Internal server error" });
      }
    },
  );

  // --- GET /api/learning-plans/:userId/:planId — 计划详情 ---

  app.get<{ Params: { userId: string; planId: string } }>(
    "/api/learning-plans/:userId/:planId",
    async (req, reply) => {
      const { userId, planId } = req.params;
      const learningPlanService = new LearningPlanService(requestMapService(req));
      if (!isValidUserId(userId)) {
        req.log.warn({ userId }, "learning-plan: GET detail — invalid userId");
        return reply.code(400).send({ error: "Invalid userId" });
      }

      try {
        const plan = await learningPlanService.getPlan(userId, planId);
        if (!plan) {
          req.log.warn({ userId, planId }, "learning-plan: GET detail — plan not found");
          return reply.code(404).send({ error: `Plan not found: ${planId}` });
        }
        // 读时语义解析：条目↔节点的链接是语义关系，不依赖 Agent 回填；
        // 在返回前解析（不落盘），面板直接按 node_id 渲染直链。
        return learningPlanService.resolvePlanLinks(userId, plan);
      } catch (err) {
        req.log.error({ userId, planId, err }, "learning-plan: GET detail failed");
        return reply.code(500).send({ error: err instanceof Error ? err.message : "Internal server error" });
      }
    },
  );

  // --- POST /api/learning-plans/:userId/:planId/advance — 手动推进 ---

  app.post<{ Params: { userId: string; planId: string }; Body: Record<string, unknown> }>(
    "/api/learning-plans/:userId/:planId/advance",
    async (req, reply) => {
      const { userId, planId } = req.params;
      const learningPlanService = new LearningPlanService(requestMapService(req));
      if (!isValidUserId(userId)) {
        req.log.warn({ userId }, "learning-plan: POST advance — invalid userId");
        return reply.code(400).send({ error: "Invalid userId" });
      }

      const action = AdvanceActionSchema.safeParse((req.body ?? {}).action);
      if (!action.success) {
        req.log.warn(
          { userId, planId, body: req.body, issues: action.error.issues },
          "learning-plan: POST advance — invalid action",
        );
        return reply.code(400).send({ error: "Invalid advance action" });
      }

      try {
        const result = await learningPlanService.advancePlan(userId, planId, action.data);
        return result;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (message.includes("not found")) {
          req.log.warn({ userId, planId }, `learning-plan: POST advance — ${message}`);
          return reply.code(404).send({ error: message });
        }
        if (BAD_REQUEST_MARKERS.some((m) => message.includes(m))) {
          req.log.warn({ userId, planId }, `learning-plan: POST advance — ${message}`);
          return reply.code(400).send({ error: message });
        }
        req.log.error({ userId, planId, err }, "learning-plan: POST advance failed");
        return reply.code(500).send({ error: "Internal server error" });
      }
    },
  );
}
