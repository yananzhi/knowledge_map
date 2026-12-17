import type { FastifyInstance } from "fastify";
import { ContentSearchService, type SearchMode } from "../services/content-search-service.js";
import { isValidUserId } from "../agents/path-guard.js";
import { requestDataDir, requestMapService, scopedRoute } from "./request-scope.js";

const VALID_MODES: readonly SearchMode[] = ["all", "any", "exact"];

export async function searchRoutes(app: FastifyInstance): Promise<void> {
  // GET /api/search/:userId/content?q=...&mode=all|any|exact
  scopedRoute(app, "get", "/api/search/:userId/content", async (req, reply) => {
    const { userId } = req.params as { userId: string };
    const query = req.query as { q?: string; mode?: string };

    if (!isValidUserId(userId)) {
      req.log.warn({ userId }, "search: invalid userId");
      return reply.code(400).send({ error: "Invalid userId" });
    }

    const q = (query.q ?? "").trim();
    if (!q) {
      req.log.warn({ userId }, "search: missing query param q");
      return reply.code(400).send({ error: "Query parameter 'q' is required" });
    }

    let mode: SearchMode = "all";
    if (query.mode !== undefined) {
      if (!VALID_MODES.includes(query.mode as SearchMode)) {
        req.log.warn({ userId, mode: query.mode }, "search: invalid mode");
        return reply.code(400).send({ error: `Invalid mode, must be one of: ${VALID_MODES.join(", ")}` });
      }
      mode = query.mode as SearchMode;
    }

    try {
      // 在 handler 内实例化：dataDir 随地图范围变化（V1 = <space>/maps）。
      const searchService = new ContentSearchService(requestMapService(req), requestDataDir(req));
      return await searchService.search(userId, q, mode);
    } catch (err) {
      req.log.error({ userId, q, mode, err }, "search: GET /api/search/:userId/content failed");
      return reply.code(500).send({ error: "Search failed" });
    }
  });
}
