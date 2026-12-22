import type { FastifyInstance } from "fastify";
import fse from "fs-extra";
import path from "node:path";
import { isValidNodeId, isValidUserId } from "../agents/path-guard.js";
import { requestDataDir, requestMapService, scopedRoute } from "./request-scope.js";

export async function quizRoutes(app: FastifyInstance): Promise<void> {
  scopedRoute(app, "post", "/api/quiz-result/:userId", async (req, reply) => {
    const { userId } = req.params as { userId: string };
    const { node_id, score, detail } = (req.body ?? {}) as {
      node_id: string;
      score: number;
      detail?: string;
    };

    if (!node_id || !isValidNodeId(node_id)) {
      req.log.warn({ userId, node_id }, "quiz: POST /api/quiz-result/:userId — invalid node_id");
      return reply.code(400).send({ error: "node_id is required and must be valid format" });
    }

    if (typeof score !== "number" || score < 0 || score > 100) {
      req.log.warn({ userId, node_id, score }, "quiz: POST /api/quiz-result/:userId — invalid score");
      return reply.code(400).send({ error: "score must be a number between 0 and 100" });
    }

    const dataDir = requestDataDir(req);
    const actionsDir = path.join(dataDir, userId);
    const actionsPath = path.join(actionsDir, "actions.jsonl");

    const record = {
      ts: new Date().toISOString(),
      node_id,
      action: "quiz_result",
      score,
      detail,
    };

    try {
      await requestMapService(req).withWriteLock(userId, async () => {
        await fse.ensureDir(actionsDir);
        await fse.appendFile(actionsPath, JSON.stringify(record) + "\n", "utf-8");
      }, "quiz-result");
    } catch (err) {
      req.log.error({ userId, node_id, err }, "quiz: failed to write actions.jsonl");
      return reply.code(500).send({ error: "Failed to record quiz result" });
    }

    return { ok: true, recorded: { node_id, score } };
  });

  // --- GET quiz-evaluation ---

  scopedRoute(app, "get", "/api/quiz-evaluation/:userId/:nodeId", async (req, reply) => {
    const { userId, nodeId } = req.params as { userId: string; nodeId: string };

    if (!isValidUserId(userId)) {
      req.log.warn({ userId }, "quiz: GET /api/quiz-evaluation/:userId/:nodeId — invalid userId");
      return reply.code(400).send({ error: "Invalid userId" });
    }
    if (!isValidNodeId(nodeId)) {
      req.log.warn({ userId, nodeId }, "quiz: GET /api/quiz-evaluation/:userId/:nodeId — invalid nodeId");
      return reply.code(400).send({ error: "Invalid nodeId" });
    }

    try {
      const evaluation = await requestMapService(req).readQuizEvaluation(userId, nodeId);
      if (!evaluation) {
        return reply.code(404).send({ error: "Quiz evaluation not found" });
      }
      return evaluation;
    } catch (err) {
      req.log.error({ userId, nodeId, err }, "quiz: GET /api/quiz-evaluation failed");
      return reply.code(500).send({ error: "Internal server error" });
    }
  });
}
