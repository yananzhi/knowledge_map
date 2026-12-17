import type { FastifyInstance } from "fastify";
import { ZodError } from "zod";
import { isValidUserId } from "../agents/path-guard.js";
import { ProfileService } from "../services/profile-service.js";
import { markMapScoped, requestMapService } from "./request-scope.js";

/**
 * Profile HTTP routes (v2.3, docs/profile/02-数据模型.md).
 *
 * 双模式：HTTP 路由（server 模式）+ Electron fork 模式共用 createApp，此文件同时服务两端。
 * 语义：GET 读取（depth 投影控制 token）、PATCH 更新 student（用户可编辑字段）、
 * PUT/DELETE override（弱覆盖）。
 *
 * ProfileService 挂 MapService 之上（数据目录同源），通过 app.decorate 共享实例，
 * 与其它路由模块（map/wrongbook）取 app.mapService 的模式一致。
 *
 * 错误分类：Zod 验证失败 → 400；override 目标未命中 → 404；fs/内部错误 → 500。
 */

export async function profileRoutes(app: FastifyInstance): Promise<void> {
  markMapScoped(app);

  // --- GET /api/profile/:userId — 读取画像（depth 投影） ---
  // query: depth=1|2|3（默认 1，L1 常驻最省 token），subject=/topic= 用于 L3 聚焦。
  // B2：首次访问无 profile.json → 内部 reconcile 生成（先有树后有画像）。

  app.get<{ Params: { userId: string }; Querystring: { depth?: string; subject?: string; topic?: string } }>(
    "/api/profile/:userId",
    async (req, reply) => {
      const { userId } = req.params;
      const profileService = new ProfileService(requestMapService(req));
      if (!isValidUserId(userId)) {
        req.log.warn({ userId }, "profile: GET /api/profile/:userId — invalid userId");
        return reply.code(400).send({ error: "Invalid userId" });
      }

      const depthParam = req.query.depth ?? "1";
      const depth = depthParam === "2" ? 2 : depthParam === "3" ? 3 : 1;
      const scope = req.query.subject
        ? { subject: req.query.subject, ...(req.query.topic ? { topic: req.query.topic } : {}) }
        : undefined;

      try {
        const profile = await profileService.getProfile(userId, { depth, scope });
        return profile;
      } catch (err) {
        req.log.error({ userId, depth, scope, err }, "profile: GET /api/profile/:userId failed");
        return reply.code(500).send({ error: err instanceof Error ? err.message : "Internal server error" });
      }
    },
  );

  // --- PATCH /api/profile/:userId/student — 更新用户可编辑字段 ---
  // B5：student 是可查看可修改层；stats / mastery_summary 只读（不进 patch）。

  app.patch<{ Params: { userId: string }; Body: Record<string, unknown> }>(
    "/api/profile/:userId/student",
    async (req, reply) => {
      const { userId } = req.params;
      const profileService = new ProfileService(requestMapService(req));
      if (!isValidUserId(userId)) {
        req.log.warn({ userId }, "profile: PATCH /api/profile/:userId/student — invalid userId");
        return reply.code(400).send({ error: "Invalid userId" });
      }

      try {
        const profile = await profileService.patchStudent(userId, req.body ?? {});
        return profile;
      } catch (err) {
        if (err instanceof ZodError) {
          req.log.warn({ userId, body: req.body, err }, "profile: PATCH student validation failed");
          return reply.code(400).send({ error: "Invalid student patch" });
        }
        req.log.error({ userId, body: req.body, err }, "profile: PATCH student failed");
        return reply.code(500).send({ error: "Internal server error" });
      }
    },
  );

  // --- PUT /api/profile/:userId/override — 设置概念掌握度覆盖 ---
  // B3：非法 mastery / 未命中 override 目标 → 4xx。

  app.put<{ Params: { userId: string }; Body: Record<string, unknown> }>(
    "/api/profile/:userId/override",
    async (req, reply) => {
      const { userId } = req.params;
      const profileService = new ProfileService(requestMapService(req));
      if (!isValidUserId(userId)) {
        req.log.warn({ userId }, "profile: PUT /api/profile/:userId/override — invalid userId");
        return reply.code(400).send({ error: "Invalid userId" });
      }

      const { subject, path: pathArg, mastery, reason, ttlSeconds } = req.body ?? {};
      if (typeof subject !== "string" || typeof pathArg !== "string") {
        req.log.warn({ userId }, "profile: PUT override — subject/path required");
        return reply.code(400).send({ error: "subject and path are required" });
      }

      try {
        const profile = await profileService.setOverride(userId, {
          subject,
          path: pathArg,
          mastery: mastery as "mastered" | "learning" | "weak",
          ...(typeof reason === "string" ? { reason } : {}),
          ...(typeof ttlSeconds === "number" ? { ttlSeconds } : {}),
        });
        return profile;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (err instanceof ZodError) {
          req.log.warn({ userId, subject, path: pathArg, err }, "profile: PUT override validation failed");
          return reply.code(400).send({ error: message });
        }
        if (message.includes("illegal override mastery")) {
          req.log.warn({ userId, subject, path: pathArg }, "profile: PUT override illegal mastery");
          return reply.code(400).send({ error: message });
        }
        if (message.includes("override target not found")) {
          req.log.warn({ userId, subject, path: pathArg }, "profile: PUT override target not found");
          return reply.code(404).send({ error: message });
        }
        req.log.error({ userId, subject, path: pathArg, err }, "profile: PUT override failed");
        return reply.code(500).send({ error: "Internal server error" });
      }
    },
  );

  // --- DELETE /api/profile/:userId/override — 清除覆盖，回派生值 ---

  app.delete<{ Params: { userId: string }; Body: Record<string, unknown> }>(
    "/api/profile/:userId/override",
    async (req, reply) => {
      const { userId } = req.params;
      const profileService = new ProfileService(requestMapService(req));
      if (!isValidUserId(userId)) {
        req.log.warn({ userId }, "profile: DELETE /api/profile/:userId/override — invalid userId");
        return reply.code(400).send({ error: "Invalid userId" });
      }

      const { subject, path: pathArg } = req.body ?? {};
      if (typeof subject !== "string" || typeof pathArg !== "string") {
        req.log.warn({ userId }, "profile: DELETE override — subject/path required");
        return reply.code(400).send({ error: "subject and path are required" });
      }

      try {
        const profile = await profileService.clearOverride(userId, { subject, path: pathArg });
        return profile;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (message.includes("override target not found")) {
          req.log.warn({ userId, subject, path: pathArg }, "profile: DELETE override target not found");
          return reply.code(404).send({ error: message });
        }
        req.log.error({ userId, subject, path: pathArg, err }, "profile: DELETE override failed");
        return reply.code(500).send({ error: "Internal server error" });
      }
    },
  );
}
