import type { FastifyInstance } from "fastify";
import { isValidNodeId, isValidUserId } from "../agents/path-guard.js";
import { computeConceptCorrectCount } from "../agents/quiz-evaluate.js";
import type { WrongBookEntry } from "@knowledge-world/shared";
import { markMapScoped, requestMapService } from "./request-scope.js";

/** Extended entry type returned by the API, with dynamically computed correct_count */
type WrongBookEntryWithCorrectCount = WrongBookEntry & {
  /** Concept-level cumulative correct count (computed at API time, not persisted) */
  correct_count: number;
};

export async function wrongbookRoutes(app: FastifyInstance): Promise<void> {
  markMapScoped(app);

  // --- GET wrongbook by node ID (with correct_count enrichment) ---

  app.get<{ Params: { userId: string; nodeId: string } }>(
    "/api/wrongbook/:userId/:nodeId",
    async (req, reply) => {
      const { userId, nodeId } = req.params;
      const mapService = requestMapService(req);

      if (!isValidUserId(userId)) {
        req.log.warn({ userId }, "wrongbook: GET /api/wrongbook/:userId/:nodeId — invalid userId");
        return reply.code(400).send({ error: "Invalid userId" });
      }
      if (!isValidNodeId(nodeId)) {
        req.log.warn({ userId, nodeId }, "wrongbook: GET /api/wrongbook/:userId/:nodeId — invalid nodeId");
        return reply.code(400).send({ error: "Invalid nodeId" });
      }

      try {
        const wrongbook = await mapService.readWrongbook(userId, nodeId);
        if (!wrongbook) {
          return reply.code(404).send({ error: "Wrongbook not found" });
        }

        // Enrich each entry with correct_count computed from descendant exam nodes
        const wrongbookNode = await mapService.readNode(userId, nodeId);
        const mountParentId = wrongbookNode.parent ?? nodeId;
        const fullMap = await mapService.readFullMap(userId);

        const enrichedEntries: WrongBookEntryWithCorrectCount[] = [];
        for (const entry of wrongbook.entries) {
          const correctCount = await computeConceptCorrectCount(
            userId, entry.concept, mountParentId, mapService, fullMap,
          );
          enrichedEntries.push({ ...entry, correct_count: correctCount });
        }

        return { ...wrongbook, entries: enrichedEntries };
      } catch (err) {
        req.log.error({ userId, nodeId, err }, "wrongbook: GET /api/wrongbook/:userId/:nodeId failed");
        return reply.code(500).send({ error: "Internal server error" });
      }
    },
  );

  // --- GET wrongbook by knowledge node (ancestor chain lookup) ---

  app.get<{ Params: { userId: string; knowledgeNodeId: string } }>(
    "/api/wrongbook/:userId/by-knowledge/:knowledgeNodeId",
    async (req, reply) => {
      const { userId, knowledgeNodeId } = req.params;
      const mapService = requestMapService(req);

      if (!isValidUserId(userId)) {
        req.log.warn({ userId }, "wrongbook: GET by-knowledge — invalid userId");
        return reply.code(400).send({ error: "Invalid userId" });
      }
      if (!isValidNodeId(knowledgeNodeId)) {
        req.log.warn({ userId, knowledgeNodeId }, "wrongbook: GET by-knowledge — invalid knowledgeNodeId");
        return reply.code(400).send({ error: "Invalid knowledgeNodeId" });
      }

      try {
        const wrongbookNodeId = await mapService.findWrongbookChild(userId, knowledgeNodeId);
        if (!wrongbookNodeId) {
          return reply.code(404).send({ error: "No wrongbook found for this knowledge node" });
        }

        const wrongbook = await mapService.readWrongbook(userId, wrongbookNodeId);
        if (!wrongbook) {
          return reply.code(404).send({ error: "Wrongbook data not found" });
        }

        // Enrich each entry with correct_count computed from descendant exam nodes
        const wrongbookNode = await mapService.readNode(userId, wrongbookNodeId);
        const mountParentId = wrongbookNode.parent ?? knowledgeNodeId;
        const fullMap = await mapService.readFullMap(userId);

        const enrichedEntries: WrongBookEntryWithCorrectCount[] = [];
        for (const entry of wrongbook.entries) {
          const correctCount = await computeConceptCorrectCount(
            userId, entry.concept, mountParentId, mapService, fullMap,
          );
          enrichedEntries.push({ ...entry, correct_count: correctCount });
        }

        return { ...wrongbook, entries: enrichedEntries, wrongbook_node_id: wrongbookNodeId };
      } catch (err) {
        req.log.error({ userId, knowledgeNodeId, err }, "wrongbook: GET by-knowledge failed");
        return reply.code(500).send({ error: "Internal server error" });
      }
    },
  );
}
