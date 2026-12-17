import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { config } from "../config.js";
import { MapService } from "../services/map-service.js";
import { ReplayLogService } from "../services/replay-log-service.js";
import { removeDirWithRetry } from "../_test-utils.js";
import { resolveDataSpace, resolveLayout } from "../services/knowledge-maps/paths.js";
import { registerMapScopeHook, rewriteExplicitMapRequest } from "./request-scope.js";
import { replayRoutes } from "./replay-routes.js";
import {
  FIXTURE_MAP_A,
  createTwoMapsV1,
} from "../test-cases/_fixtures/multi-map/fixtures.js";

/**
 * replay-routes V1 地图范围（P2-3c）。
 *
 * 回放读侧接 I06：显式地址 /api/users/u/maps/m/replay/… 读地图内 replay-log。
 * 只覆盖 GET 读路径；POST replay-step 需真实 LLM，不在此验（与既有 real 覆盖分工）。
 */
const DIR = "./data-test-replay-routes-v1";
const USER = "default";

describe("replay-routes V1 地图范围", () => {
  let prevFlag: boolean;

  before(async () => {
    prevFlag = config.enableReplayApi;
    config.enableReplayApi = true;
    await removeDirWithRetry(DIR);
    await createTwoMapsV1(DIR, USER);
    const space = resolveDataSpace(resolveLayout(DIR), USER);
    await new ReplayLogService(space.mapsDir).appendUserStep(FIXTURE_MAP_A, {
      step_type: "user",
      trace_id: "trace-v1",
      pre_commit_hash: null,
      post_commit_hash: null,
      user_message: "生成函数页面",
      selected_node_id: "function",
      llm_model: "test-model",
      timestamp: new Date().toISOString(),
      tool_call_count: 3,
      updated_nodes: ["function"],
    });
  });

  after(async () => {
    config.enableReplayApi = prevFlag;
    await removeDirWithRetry(DIR);
  });

  async function buildScopedServer() {
    const app = Fastify({ logger: false, rewriteUrl: rewriteExplicitMapRequest });
    await registerMapScopeHook(app, DIR);
    app.decorate("mapService", new MapService(DIR));
    await app.register(replayRoutes);
    await app.ready();
    return app;
  }

  it("显式地址列出地图内步骤", async () => {
    const app = await buildScopedServer();
    try {
      const res = await app.inject({
        method: "GET",
        url: `/api/users/${USER}/maps/${FIXTURE_MAP_A}/replay/steps`,
      });
      assert.equal(res.statusCode, 200);
      const body = res.json() as { steps: Array<{ user_message: string }>; total: number };
      assert.equal(body.total, 1);
      assert.equal(body.steps[0].user_message, "生成函数页面");
    } finally {
      await app.close();
    }
  });

  it("未知地图 → 404 带 code", async () => {
    const app = await buildScopedServer();
    try {
      const res = await app.inject({
        method: "GET",
        url: `/api/users/${USER}/maps/map-nope/replay/steps`,
      });
      assert.equal(res.statusCode, 404);
      assert.ok((res.json() as { code?: string }).code);
    } finally {
      await app.close();
    }
  });
});
