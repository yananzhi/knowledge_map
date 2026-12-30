import type { FastifyPluginCallback, FastifyReply, FastifyRequest } from "fastify";
import { ZodError } from "zod";
import { isValidUserId } from "../agents/path-guard.js";
import {
  NoteOutlineNoteUidSchema,
  NoteOutlineStatePutBodySchema,
} from "@knowledge-world/shared";
import { NoteOutlineStateService } from "../services/note-outline-state-service.js";

export interface NoteOutlineStateRoutesOptions {
  /** 测试可注入独立 service（默认每次注册插件创建新实例 = 后端进程内存）。 */
  service?: NoteOutlineStateService;
}

/**
 * 笔记大纲折叠状态端点（后端内存，不落盘）：
 * GET /api/note-outline-state/:userId/:noteUid → { collapsedKeys }
 * PUT /api/note-outline-state/:userId/:noteUid → { collapsedKeys }
 */
export const noteOutlineStateRoutes: FastifyPluginCallback<NoteOutlineStateRoutesOptions> = (
  app,
  opts,
  done,
) => {
  const service = opts.service ?? new NoteOutlineStateService();

  function parseTarget(req: FastifyRequest, reply: FastifyReply) {
    const params = req.params as { userId?: string; noteUid?: string };
    const userId = params.userId ?? "";
    const noteUid = params.noteUid ?? "";
    if (!isValidUserId(userId)) {
      req.log.warn({ userId }, "note-outline-state: invalid userId");
      reply.code(400).send({ error: "Invalid userId" });
      return null;
    }
    if (!NoteOutlineNoteUidSchema.safeParse(noteUid).success) {
      req.log.warn({ userId, noteUid }, "note-outline-state: invalid noteUid");
      reply.code(400).send({ error: "Invalid noteUid" });
      return null;
    }
    return { userId, noteUid };
  }

  app.get<{ Params: { userId: string; noteUid: string } }>(
    "/api/note-outline-state/:userId/:noteUid",
    async (req, reply) => {
      const target = parseTarget(req, reply);
      if (!target) return reply;
      try {
        return service.get(target.userId, target.noteUid);
      } catch (err) {
        req.log.error({ ...target, err }, "note-outline-state: GET failed");
        return reply.code(500).send({ error: "Failed to read outline state" });
      }
    },
  );

  app.put<{ Params: { userId: string; noteUid: string } }>(
    "/api/note-outline-state/:userId/:noteUid",
    async (req, reply) => {
      const target = parseTarget(req, reply);
      if (!target) return reply;
      let parsed: ReturnType<typeof NoteOutlineStatePutBodySchema.parse>;
      try {
        parsed = NoteOutlineStatePutBodySchema.parse(req.body ?? {});
      } catch (err) {
        const issues = err instanceof ZodError ? err.issues : undefined;
        req.log.warn({ ...target, issues, err }, "note-outline-state: PUT validation failed");
        return reply.code(400).send({ error: "Invalid outline state body" });
      }
      try {
        return service.put(target.userId, target.noteUid, parsed);
      } catch (err) {
        req.log.error({ ...target, err }, "note-outline-state: PUT failed");
        return reply.code(500).send({ error: "Failed to write outline state" });
      }
    },
  );

  done();
};