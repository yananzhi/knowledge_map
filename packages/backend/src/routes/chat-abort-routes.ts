/**
 * 应用层显式中止通道 — POST /api/chat/:userId/abort
 *
 * 前端点「停止生成」时 fire-and-forget 调用本路由：后端按 (userId, sessionId)
 * 在 activeTurnRegistry 里找到 in-flight/排队中的 turn，直接 abort 其
 * AbortController——独立于 TCP 连接存活（HTTP/2、反代、关页面场景全部穿透，
 * 见 plan/tmp/2026-08-12-chat-abort-application-channel.md）。
 *
 * 语义：幂等。命中 → 200 { aborted: true }；未命中（turn 已结束 / 无活跃
 * turn）→ 200 { aborted: false }，不抛错。与 chat 系列路由一致无鉴权。
 */
import type { FastifyInstance } from "fastify";
import { activeTurnRegistry } from "../services/debug/active-turn-registry.js";
import { markMapScoped } from "./request-scope.js";

export function registerChatAbortRoute(app: FastifyInstance): void {
  markMapScoped(app);
  app.post("/api/chat/:userId/abort", async (req, reply) => {
    const { userId } = req.params as { userId: string };
    const body = req.body as { session_id?: unknown };
    if (typeof body?.session_id !== "string" || !body.session_id.trim()) {
      req.log.warn({ userId }, "chat: abort missing session_id");
      return reply.code(400).send({ error: "session_id is required" });
    }
    const sessionId = body.session_id.trim();
    const result = activeTurnRegistry.abortByUserSession(userId, sessionId);
    req.log.info({ userId, sessionId, count: result.count }, "chat: abort request");
    return { aborted: result.count > 0, count: result.count };
  });
}