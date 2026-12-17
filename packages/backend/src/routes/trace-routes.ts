import type { FastifyInstance } from "fastify";
import { readTraceLog } from "../agents/trace.js";
import { isValidUserId, isValidTraceId } from "../agents/path-guard.js";
import { markMapScoped, requestDataDir } from "./request-scope.js";

export async function traceRoutes(app: FastifyInstance): Promise<void> {
  markMapScoped(app);
  // GET /api/traces/:userId/:traceId — read a trace log
  app.get("/api/traces/:userId/:traceId", async (req, reply) => {
    const { userId, traceId } = req.params as { userId: string; traceId: string };

    if (!isValidUserId(userId)) {
      req.log.warn({ userId }, "trace: GET — invalid userId");
      return reply.code(400).send({ error: "Invalid userId" });
    }

    if (!isValidTraceId(traceId)) {
      req.log.warn({ userId, traceId }, "trace: GET — invalid traceId");
      return reply.code(400).send({ error: "Invalid traceId" });
    }

    try {
      const records = await readTraceLog(requestDataDir(req), userId, traceId);

      if (records.length === 0) {
        return reply.code(404).send({ error: "Trace not found" });
      }

      return { traceId, records };
    } catch (err) {
      req.log.error({ userId, traceId, err }, "trace: GET /api/traces/:userId/:traceId failed");
      return reply.code(500).send({ error: "Failed to read trace" });
    }
  });
}
