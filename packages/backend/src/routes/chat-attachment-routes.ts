import type { FastifyInstance } from "fastify";
import { config } from "../config.js";
import { readImageBytes } from "../services/attachment-service.js";
import { markMapScoped, requestDataDir, scopedOr } from "./request-scope.js";

/**
 * 聊天图片附件回显 — GET /api/chat/:userId/attachments/:attachmentId
 * （2026-09-28 chat images）。
 *
 * 历史消息只存图片元信息；前端渲染会话历史时按 id 取字节。
 * 鉴权走全局 userId guard（与其他 chat 路由一致）；id 格式非法或文件缺失 → 404。
 */
export function registerChatAttachmentRoutes(app: FastifyInstance): void {
  markMapScoped(app);
  app.get("/api/chat/:userId/attachments/:attachmentId", async (req, reply) => {
    const { userId, attachmentId } = req.params as { userId: string; attachmentId: string };
    const found = await readImageBytes(scopedOr(req, config.dataDir, requestDataDir), userId, attachmentId);
    if (!found) {
      req.log.warn({ userId, attachmentId }, "chat: GET /api/chat/:userId/attachments/:attachmentId — not found");
      return reply.code(404).send({ error: "attachment not found" });
    }
    const buf = Buffer.from(found.data);
    return reply
      .header("Content-Type", found.mediaType)
      .header("Content-Length", buf.length)
      .header("Cache-Control", "private, max-age=31536000, immutable")
      .send(buf);
  });
}
