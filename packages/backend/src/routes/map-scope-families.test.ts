import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import Fastify, { type FastifyInstance } from "fastify";
import fse from "fs-extra";
import path from "node:path";
import { removeDirWithRetry } from "../_test-utils.js";
import { MapService } from "../services/map-service.js";
import { TaskBatchService } from "../services/task-batch-service.js";
import { LearningPlanService } from "../services/learning-plan-service.js";
import { registerMapScopeHook, rewriteExplicitMapRequest } from "./request-scope.js";
import { searchRoutes } from "./search-routes.js";
import { learningPlanRoutes } from "./learning-plan-routes.js";
import { mcpPageRoutes } from "./mcp-page-routes.js";
import { quizRoutes } from "./quiz.js";
import { batchQueryRoutes } from "./batch-query-routes.js";
import type { TaskBatch, TaskNode } from "@knowledge-world/shared";
import {
  FIXTURE_MAP_A,
  FIXTURE_MAP_B,
  FIXTURE_PAGE_A,
  FIXTURE_PAGE_B,
  createTwoMapsV1,
} from "../test-cases/_fixtures/multi-map/fixtures.js";
import { resolveDataSpace, resolveLayout } from "../services/knowledge-maps/paths.js";

/**
 * map-scope-families.test.ts — R03：搜索/计划/MCP/测验/任务五家族的地图作用域。
 *
 * 每个家族断三件事：显式地址 A 与 B 隔离、旧地址（无地图参数）只定位兼容图 A。
 * 测试数据复用 two-maps 种子（A/B 同名 function 节点 + 不同指纹页）。
 * chat/历史/map/页面四家族已由 map-scope(-chat/-history).test.ts 覆盖，不在此重复。
 */

const TEST_DIR = path.join(process.cwd(), "data-test-multi-map-scope-families");
const USER = "default";
const MCP_TOKEN = "test-mcp-token-r03";

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false, rewriteUrl: rewriteExplicitMapRequest });
  await registerMapScopeHook(app, TEST_DIR);
  app.decorate("mapService", new MapService(TEST_DIR));
  await app.register(searchRoutes);
  await app.register(learningPlanRoutes);
  await app.register(mcpPageRoutes, { token: MCP_TOKEN });
  await app.register(quizRoutes);
  await app.register(batchQueryRoutes);
  await app.ready();
  return app;
}

function explicit(mapId: string, rest: string): string {
  return `/api/users/${USER}/maps/${mapId}/${rest}`;
}

function makeBatch(batchId: string, userRequest: string): TaskBatch {
  const now = new Date().toISOString();
  const task: TaskNode = {
    id: "root",
    parentId: null,
    type: "page-gen",
    spec: { type: "page-gen", description: "t", acceptanceCriteria: [], inputs: {} },
    status: "completed",
    childIds: [],
    attempt: 1,
    createdAt: now,
    startedAt: now,
    completedAt: now,
  };
  return {
    _version: 1,
    batchId,
    userRequest,
    parentSessionId: "s1",
    status: "completed",
    concurrency: 2,
    rootTaskId: "root",
    tasks: { root: task },
    createdAt: now,
    updatedAt: now,
    traceId: `t_${batchId}`,
  };
}

describe("routes/map-scope 五家族隔离（R03）", () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await createTwoMapsV1(TEST_DIR);
    app = await buildApp();
  });

  afterEach(async () => {
    await app.close();
    await removeDirWithRetry(TEST_DIR);
  });

  it("搜索：A/B 各见自家指纹，旧地址只见兼容图", async () => {
    const search = async (url: string): Promise<unknown[]> => {
      const res = await app.inject({ method: "GET", url });
      assert.equal(res.statusCode, 200, res.body);
      return res.json() as unknown[];
    };
    // KW_A_FUNCTION 分词含 a，KW_B_FUNCTION 含 b——天然互斥。
    const aHits = await search(`${explicit(FIXTURE_MAP_A, "search/content")}?q=KW_A_FUNCTION`);
    assert.ok(aHits.length > 0, "A 应搜到自家指纹");
    const bMiss = await search(`${explicit(FIXTURE_MAP_B, "search/content")}?q=KW_A_FUNCTION`);
    assert.equal(bMiss.length, 0, "B 不应搜到 A 指纹");
    const bHits = await search(`${explicit(FIXTURE_MAP_B, "search/content")}?q=KW_B_FUNCTION`);
    assert.ok(bHits.length > 0, "B 应搜到自家指纹");
    const legacy = await search(`/api/search/${USER}/content?q=KW_A_FUNCTION`);
    assert.ok(legacy.length > 0, "旧地址应读兼容图（A）");
  });

  it("计划：A/B 列表隔离，旧地址只列兼容图", async () => {
    const plans = new LearningPlanService(new MapService(resolveDataSpace(resolveLayout(TEST_DIR), USER).mapsDir));
    await plans.createPlan(FIXTURE_MAP_A, {
      goal: "学函数",
      goal_concept: "函数",
      overview: { purpose: "测试", status: "pending" },
      prerequisites: [],
      concepts: [],
      applications: [],
      resolvePrerequisitesFromGraph: false,
    });
    await plans.createPlan(FIXTURE_MAP_B, {
      goal: "学旧函数",
      goal_concept: "旧函数",
      overview: { purpose: "测试", status: "pending" },
      prerequisites: [],
      concepts: [],
      applications: [],
      resolvePrerequisitesFromGraph: false,
    });

    const list = async (url: string): Promise<Array<{ goal?: string }>> => {
      const res = await app.inject({ method: "GET", url });
      assert.equal(res.statusCode, 200, res.body);
      return res.json() as Array<{ goal?: string }>;
    };
    const aPlans = await list(explicit(FIXTURE_MAP_A, "learning-plans"));
    const bPlans = await list(explicit(FIXTURE_MAP_B, "learning-plans"));
    assert.ok(aPlans.some((p) => p.goal === "学函数"), "A 应有自家计划");
    assert.ok(!aPlans.some((p) => p.goal === "学旧函数"), "A 不应有 B 计划");
    assert.ok(bPlans.some((p) => p.goal === "学旧函数"), "B 应有自家计划");
    const legacy = await list(`/api/learning-plans/${USER}`);
    assert.ok(legacy.some((p) => p.goal === "学函数"), "旧地址应列兼容图计划");
    assert.ok(!legacy.some((p) => p.goal === "学旧函数"), "旧地址不应列 B 计划");
  });

  it("MCP 页面：A/B 指纹隔离，旧地址读兼容图", async () => {
    const headers = { "x-kw-mcp-token": MCP_TOKEN };
    const read = async (url: string): Promise<string> => {
      const res = await app.inject({ method: "GET", url, headers });
      assert.equal(res.statusCode, 200, res.body);
      return (res.json() as { content: string }).content;
    };
    const aContent = await read(`/api/users/${USER}/maps/${FIXTURE_MAP_A}/mcp/v1/nodes/function/pages/intro.html`);
    const bContent = await read(`/api/users/${USER}/maps/${FIXTURE_MAP_B}/mcp/v1/nodes/function/pages/intro.html`);
    assert.ok(aContent.includes(FIXTURE_PAGE_A), "MCP 应读到 A 指纹");
    assert.ok(bContent.includes(FIXTURE_PAGE_B), "MCP 应读到 B 指纹");
    const legacy = await read(`/api/mcp/v1/nodes/${USER}/function/pages/intro.html`);
    assert.ok(legacy.includes(FIXTURE_PAGE_A), "MCP 旧地址应读兼容图");
  });

  it("MCP 旧参数写隔离：写 B 不影响 A", async () => {
    const headers = { "content-type": "application/json", "x-kw-mcp-token": MCP_TOKEN };
    const res = await app.inject({
      method: "PUT",
      url: `/api/users/${USER}/maps/${FIXTURE_MAP_B}/mcp/v1/nodes/function/pages/own.html`,
      headers,
      payload: { content: "<h1>MCP-WROTE-B</h1>" },
    });
    assert.equal(res.statusCode, 200, res.body);
    const space = resolveDataSpace(resolveLayout(TEST_DIR), USER);
    const bPage = await fse.readFile(
      path.join(space.mapDirOf(FIXTURE_MAP_B), "nodes", "function", "own.html"),
      "utf-8",
    );
    assert.ok(bPage.includes("MCP-WROTE-B"), "B 页应被 MCP 写入");
    const aPage = await fse.readFile(
      path.join(space.mapDirOf(FIXTURE_MAP_A), "nodes", "function", "intro.html"),
      "utf-8",
    );
    assert.ok(aPage.includes(FIXTURE_PAGE_A), "A 页不应被 B 的 MCP 写入影响");
  });

  it("测验：A/B 事件各自落盘，旧地址落兼容图", async () => {
    const post = async (url: string, score: number): Promise<void> => {
      const res = await app.inject({
        method: "POST",
        url,
        payload: { node_id: "function", score },
      });
      assert.equal(res.statusCode, 200, res.body);
    };
    await post(`/api/users/${USER}/maps/${FIXTURE_MAP_A}/quiz-result`, 90);
    await post(`/api/users/${USER}/maps/${FIXTURE_MAP_B}/quiz-result`, 40);
    await post(`/api/quiz-result/${USER}`, 70);
    const space = resolveDataSpace(resolveLayout(TEST_DIR), USER);
    const readScores = async (mapId: string): Promise<number[]> => {
      const raw = await fse.readFile(path.join(space.mapDirOf(mapId), "actions.jsonl"), "utf-8");
      return raw
        .split("\n")
        .filter((line) => line.trim().length > 0)
        .map((line) => (JSON.parse(line) as { score: number }).score);
    };
    assert.deepEqual(await readScores(FIXTURE_MAP_A), [90, 70]);
    assert.deepEqual(await readScores(FIXTURE_MAP_B), [40]);
  });

  it("任务批次：A/B 列表隔离，旧地址只列兼容图", async () => {
    const service = new TaskBatchService(resolveDataSpace(resolveLayout(TEST_DIR), USER).mapsDir);
    await service.writeBatch(FIXTURE_MAP_A, makeBatch("batch-scope-a-0001", "A 的批量"));
    await service.writeBatch(FIXTURE_MAP_B, makeBatch("batch-scope-b-0001", "B 的批量"));

    const list = async (url: string): Promise<Array<{ batch_id?: string }>> => {
      const res = await app.inject({ method: "GET", url });
      assert.equal(res.statusCode, 200, res.body);
      return (res.json() as { batches: Array<{ batch_id?: string }> }).batches;
    };
    const aRows = await list(explicit(FIXTURE_MAP_A, "batches"));
    const bRows = await list(explicit(FIXTURE_MAP_B, "batches"));
    assert.ok(aRows.some((r) => r.batch_id === "batch-scope-a-0001"), "A 应列自家批次");
    assert.ok(!aRows.some((r) => r.batch_id === "batch-scope-b-0001"), "A 不应列 B 批次");
    assert.ok(bRows.some((r) => r.batch_id === "batch-scope-b-0001"), "B 应列自家批次");
    const legacy = await list(`/api/batches/${USER}`);
    assert.ok(legacy.some((r) => r.batch_id === "batch-scope-a-0001"), "旧地址应列兼容图批次");
  });
});
