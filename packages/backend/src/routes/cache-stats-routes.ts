import type { FastifyPluginCallback } from "fastify";
import fse from "fs-extra";
import { config } from "../config.js";
import { isValidUserId } from "../agents/path-guard.js";
import { ChatService } from "../services/chat-service.js";
import {
  markMapScoped,
  requestChatService,
  requestDataDir,
  scopedOr,
} from "./request-scope.js";
import {
  readSessionStats,
  statsFilePath,
  NO_SESSION_BUCKET,
} from "../services/cache-stats-service.js";

export interface CacheStatsRoutesOptions {
  dataDir?: string;
}

/**
 * T13 用户态会话缓存端点（M7 Phase D）。
 * GET /api/chat/:userId/sessions/:sessionId/cache-stats
 * - 鉴权：零代码——挂 /api/chat/* 下，继承 app.ts 全局 cookie guard。
 * - 返回体与 T8 debug 端点全同构（不裁剪；parity 由 TC-M7-11 锁定）。
 * - 404：会话 index 无此 id 且无派生文件（新空会话常见）；_no-session 桶豁免恒 200。
 */
export const cacheStatsRoutes: FastifyPluginCallback<CacheStatsRoutesOptions> = (
  app, opts, done,
) => {
  const dataDir = opts.dataDir ?? config.dataDir;
  const chatService = new ChatService(dataDir);
  if (!opts.dataDir) markMapScoped(app);

  app.get("/api/chat/:userId/sessions/:sessionId/cache-stats", async (req, reply) => {
    const { userId, sessionId } = req.params as { userId: string; sessionId: string };
    const scopedDataDir = scopedOr(req, dataDir, requestDataDir);
    const scopedChatService = scopedOr(req, chatService, requestChatService);
    if (!isValidUserId(userId)) {
      req.log.warn({ userId }, "cache-stats: GET — invalid userId");
      return reply.code(400).send({ error: "Invalid userId" });
    }
    try {
      if (sessionId !== NO_SESSION_BUCKET) {
        const index = await scopedChatService.readIndex(userId);
        const known = index.sessions.some((s) => s.id === sessionId);
        const derivedExists = await fse.pathExists(statsFilePath(scopedDataDir, userId, sessionId));
        if (!known && !derivedExists) {
          return reply.code(404).send({ error: "Session not found" });
        }
      }
      return await readSessionStats(scopedDataDir, userId, sessionId);
    } catch (err) {
      req.log.error({ userId, sessionId, err }, "cache-stats: GET cache-stats failed");
      return reply.code(500).send({ error: "Failed to read cache stats" });
    }
  });

  done();
};
