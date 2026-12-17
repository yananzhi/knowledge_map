import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../_test-utils.js";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import Fastify from "fastify";
import cors from "@fastify/cors";
import { quizRoutes } from "./quiz.js";
import { MapService } from "../services/map-service.js";

const TEST_DIR = path.join(process.cwd(), "data-test-quiz-api");

describe("Quiz Result API", () => {
  let app: Fastify.FastifyInstance;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);

    app = Fastify();
    app.register(cors, { origin: true });
    // Provide a shared MapService instance for the route
    const testMapService = new MapService(TEST_DIR);
    app.decorate("mapService", testMapService);
    await app.register(quizRoutes);
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    await removeDirWithRetry(TEST_DIR);
  });

  it("POST /api/quiz-result/:userId records quiz result", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/quiz-result/testuser",
      payload: { node_id: "math-fraction", score: 85 },
    });

    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.ok, true);
    assert.equal(body.recorded.node_id, "math-fraction");
    assert.equal(body.recorded.score, 85);
  });

  it("POST /api/quiz-result writes to actions.jsonl", async () => {
    await app.inject({
      method: "POST",
      url: "/api/quiz-result/testuser",
      payload: { node_id: "math-fraction", score: 90, detail: "完成练习" },
    });

    const actionsPath = path.join(TEST_DIR, "testuser", "actions.jsonl");
    assert.ok(await fse.pathExists(actionsPath), "actions.jsonl should exist");

    const content = await fse.readFile(actionsPath, "utf-8");
    const records = content.trim().split("\n").filter(Boolean).map(JSON.parse);
    assert.equal(records.length, 1);
    assert.equal(records[0].action, "quiz_result");
    assert.equal(records[0].node_id, "math-fraction");
    assert.equal(records[0].score, 90);
    assert.equal(records[0].detail, "完成练习");
  });

  it("POST /api/quiz-result rejects invalid node_id", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/quiz-result/testuser",
      payload: { node_id: "", score: 85 },
    });

    assert.equal(res.statusCode, 400);
  });

  it("POST /api/quiz-result rejects invalid score", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/quiz-result/testuser",
      payload: { node_id: "math-fraction", score: 150 },
    });

    assert.equal(res.statusCode, 400);
  });

  it("POST /api/quiz-result appends multiple records", async () => {
    await app.inject({
      method: "POST",
      url: "/api/quiz-result/testuser",
      payload: { node_id: "math-fraction", score: 70 },
    });
    await app.inject({
      method: "POST",
      url: "/api/quiz-result/testuser",
      payload: { node_id: "math-addition", score: 95 },
    });

    const actionsPath = path.join(TEST_DIR, "testuser", "actions.jsonl");
    const content = await fse.readFile(actionsPath, "utf-8");
    const records = content.trim().split("\n").filter(Boolean).map(JSON.parse);
    assert.equal(records.length, 2);
    assert.equal(records[0].node_id, "math-fraction");
    assert.equal(records[1].node_id, "math-addition");
  });
});

describe("Quiz Evaluation GET API", () => {
  let app: Fastify.FastifyInstance;
  let mapService: MapService;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);

    app = Fastify();
    app.register(cors, { origin: true });
    const testMapService = new MapService(TEST_DIR);
    app.decorate("mapService", testMapService);
    await app.register(quizRoutes);
    await app.ready();

    mapService = new MapService(TEST_DIR);
  });

  afterEach(async () => {
    await app.close();
    await removeDirWithRetry(TEST_DIR);
  });

  it("GET /api/quiz-evaluation/:userId/:nodeId returns 404 when not found", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/quiz-evaluation/testuser/math-quiz",
    });

    assert.equal(res.statusCode, 404);
  });

  it("GET /api/quiz-evaluation/:userId/:nodeId returns evaluation data", async () => {
    // Set up a user with a quiz node and write evaluation data
    await mapService.initUser("testuser", [{ id: "math", label: "数学" }]);
    await mapService.addNode("testuser", "math", {
      id: "math-quiz",
      label: "数学测验",
      parent: "math",
      status: "unvisited",
      children: [],
      node_type: "page:quiz",
      html_files: [],
      relations: [],
      tags: [],
    });

    await mapService.writeQuizEvaluation("testuser", "math-quiz", {
      _version: 1,
      parent_node_id: "math",
      html_file: "quiz.html",
      evaluation: {
        score: 75,
        correct_ratio: "3/4",
        summary: "表现不错",
        question_results: [{
          question_ref: "Q1",
          user_answer: "B",
          is_correct: true,
          correct_answer: "B",
          analysis: "正确",
          concepts: ["通分"],
          partial_score: 1,
          correct_count: 1,
          wrong_count: 0,
        }],
        weak_points: [],
        strong_points: [],
      },
      submitted_answers: { Q1: "B" },
      taken_at: "2026-06-05T14:30:00Z",
      attempt_count: 1,
    });

    const res = await app.inject({
      method: "GET",
      url: "/api/quiz-evaluation/testuser/math-quiz",
    });

    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.parent_node_id, "math");
    assert.equal(body.evaluation.score, 75);
    assert.equal(body.attempt_count, 1);
  });

  it("GET /api/quiz-evaluation/:userId/:nodeId rejects invalid nodeId", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/quiz-evaluation/testuser/invalid node!",
    });

    assert.equal(res.statusCode, 400);
  });
});
