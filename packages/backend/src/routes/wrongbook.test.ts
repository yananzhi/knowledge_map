import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../_test-utils.js";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import Fastify from "fastify";
import cors from "@fastify/cors";
import { wrongbookRoutes } from "./wrongbook.js";
import { MapService } from "../services/map-service.js";

const TEST_DIR = path.join(process.cwd(), "data-test-wrongbook-api");

describe("Wrongbook API", () => {
  let app: Fastify.FastifyInstance;
  let mapService: MapService;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);

    app = Fastify();
    app.register(cors, { origin: true });
    const testMapService = new MapService(TEST_DIR);
    app.decorate("mapService", testMapService);
    await app.register(wrongbookRoutes);
    await app.ready();

    mapService = new MapService(TEST_DIR);
  });

  afterEach(async () => {
    await app.close();
    await removeDirWithRetry(TEST_DIR);
  });

  describe("GET /api/wrongbook/:userId/:nodeId", () => {
    it("returns 404 when wrongbook not found", async () => {
      const res = await app.inject({
        method: "GET",
        url: "/api/wrongbook/testuser/math-wrongbook",
      });

      assert.equal(res.statusCode, 404);
    });

    it("returns wrongbook data with correct_count enrichment", async () => {
      // Set up a user with a wrongbook node
      await mapService.initUser("testuser", [{ id: "math", label: "数学" }]);

      // Add two children to math so it can host a wrongbook
      await mapService.addNode("testuser", "math", {
        id: "math-fraction",
        label: "分数",
        parent: "math",
        status: "unvisited",
        children: [],
        relations: [],
        level: "general",
        tags: [],
      });
      await mapService.addNode("testuser", "math", {
        id: "math-algebra",
        label: "代数",
        parent: "math",
        status: "unvisited",
        children: [],
        relations: [],
        level: "general",
        tags: [],
      });

      // Add a quiz node under math-fraction with correct_count data
      await mapService.addNode("testuser", "math-fraction", {
        id: "math-fraction-quiz",
        label: "分数测验",
        parent: "math-fraction",
        status: "unvisited",
        children: [],
        node_type: "page:quiz",
        html_files: ["fraction-quiz.html"],
        relations: [],
        level: "general",
        tags: [],
      });

      // Write quiz-evaluation.json with correct_count for "通分"
      await mapService.writeQuizEvaluation("testuser", "math-fraction-quiz", {
        _version: 1,
        parent_node_id: "math-fraction",
        html_file: "fraction-quiz.html",
        evaluation: {
          score: 50,
          correct_ratio: "1/2",
          summary: "通分需要加强",
          question_results: [
            {
              question_ref: "Q1",
              user_answer: "1/3",
              is_correct: false,
              correct_answer: "3/6",
              analysis: "未正确通分",
              concepts: ["通分"],
              partial_score: 0,
              correct_count: 0,
              wrong_count: 1,
            },
            {
              question_ref: "Q2",
              user_answer: "3/6",
              is_correct: true,
              correct_answer: "3/6",
              analysis: "正确",
              concepts: ["通分"],
              partial_score: 1,
              correct_count: 2,
              wrong_count: 0,
            },
          ],
          weak_points: [],
          strong_points: [],
        },
        submitted_answers: {},
        taken_at: "2026-06-05T14:30:00Z",
        attempt_count: 1,
      });

      const wrongbookId = await mapService.createWrongbookNode("testuser", "math");

      // Write some wrongbook data
      await mapService.writeWrongbook("testuser", wrongbookId, {
        _version: 1,
        parent_node_id: "math",
        entries: [{
          entry_id: "wq-1",
          concept_category: "分数",
          concept: "通分",
          wrong_records: [{
            exam_node_id: "math-fraction-quiz",
            question_ref: "Q1",
            user_answer: "1/3",
            correct_answer: "3/6",
            analysis: "未正确通分",
            wrong_at: "2026-06-05T14:30:00Z",
          }],
          wrong_count: 1,
          first_wrong_at: "2026-06-05T14:30:00Z",
          last_wrong_at: "2026-06-05T14:30:00Z",
          last_reviewed_at: null,
          status: "active",
          source_exam_nodes: ["math-fraction-quiz"],
        }],
      });

      const res = await app.inject({
        method: "GET",
        url: `/api/wrongbook/testuser/${wrongbookId}`,
      });

      assert.equal(res.statusCode, 200);
      const body = res.json();
      assert.equal(body.parent_node_id, "math");
      assert.equal(body.entries.length, 1);
      assert.equal(body.entries[0].concept, "通分");
      // correct_count is dynamically computed from descendant quiz evaluations
      // Q1 correct_count=0, Q2 correct_count=2 → total correct_count=2
      assert.equal(body.entries[0].correct_count, 2);
    });

    it("rejects invalid nodeId", async () => {
      const res = await app.inject({
        method: "GET",
        url: "/api/wrongbook/testuser/invalid node!",
      });

      assert.equal(res.statusCode, 400);
    });
  });

  describe("GET /api/wrongbook/:userId/by-knowledge/:knowledgeNodeId", () => {
    it("returns 404 when no wrongbook exists for knowledge node", async () => {
      await mapService.initUser("testuser", [{ id: "math", label: "数学" }]);

      const res = await app.inject({
        method: "GET",
        url: "/api/wrongbook/testuser/by-knowledge/math",
      });

      assert.equal(res.statusCode, 404);
    });

    it("finds wrongbook via ancestor chain lookup", async () => {
      await mapService.initUser("testuser", [{ id: "math", label: "数学" }]);

      // Build: math -> math-fraction
      await mapService.addNode("testuser", "math", {
        id: "math-fraction",
        label: "分数",
        parent: "math",
        status: "unvisited",
        children: [],
        relations: [],
        level: "general",
        tags: [],
      });
      await mapService.addNode("testuser", "math", {
        id: "math-algebra",
        label: "代数",
        parent: "math",
        status: "unvisited",
        children: [],
        relations: [],
        level: "general",
        tags: [],
      });

      // Create wrongbook at math level
      const wrongbookId = await mapService.createWrongbookNode("testuser", "math");

      // Write data
      await mapService.writeWrongbook("testuser", wrongbookId, {
        _version: 1,
        parent_node_id: "math",
        entries: [],
      });

      // Search from math-fraction should find the wrongbook at math
      const res = await app.inject({
        method: "GET",
        url: "/api/wrongbook/testuser/by-knowledge/math-fraction",
      });

      assert.equal(res.statusCode, 200);
      const body = res.json();
      assert.equal(body.wrongbook_node_id, "math-wrongbook");
      assert.equal(body.parent_node_id, "math");
    });

    it("rejects invalid knowledgeNodeId", async () => {
      const res = await app.inject({
        method: "GET",
        url: "/api/wrongbook/testuser/by-knowledge/invalid node!",
      });

      assert.equal(res.statusCode, 400);
    });
  });
});
