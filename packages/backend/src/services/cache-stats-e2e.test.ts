/**
 * cache-stats-e2e.test.ts — M7 TC-M7-E2E（后端部分）+ TC-M7-10。
 *
 * 说明：不走 runRealCase（回放只覆盖 run1/run2，后台 planner/sub 仍要真 LLM），
 * 走 executeAgentFlow 直驱 + 三 mock（main/planner/sub，usage 显式）。
 * 用户态端点一致性是 Phase D 的事，本阶段只断言 debug 端点。
 *
 * - TC-M7-E2E 后端：批量（planner + 3 explore 子 agent + 主 turn）+ 1 普通 turn：
 *   cache-stats/<session>.json 存在；totals = 节点和；agents ≥ 4 且父链正确；
 *   turns = 2；hitRate ∈ [0,1] 且 cache_rows > 0；debug 端点同值
 * - TC-M7-10：含 skillBatch 的 mock 单 turn → debug 端点 1 行汇总 + ≥2 节点
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import Fastify from "fastify";
import { createMockModel } from "../agents/mock-llm.js";
import { executeAgentFlow } from "../agents/agent-flow.js";
import { TestContext } from "../agents/test-context.js";
import { MapService } from "./map-service.js";
import { ChatService } from "./chat-service.js";
import { TaskBatchService } from "./task-batch-service.js";
import { queryBatchJob } from "../agents/orchestrator/background-batch.js";
import { rebuildSessionStats, statsFilePath } from "./cache-stats-service.js";
import { MapService as MapServiceForRoute } from "./map-service.js";
import { debugRoutes } from "../routes/debug-routes.js";
import { removeDirWithRetry } from "../_test-utils.js";

const TEST_DIR = path.join(process.cwd(), `data-test-m7-e2e-${process.pid}-${Date.now()}`);
const USER = "u1";
const TOKEN = "test-e2e-token";

function llmConfig() {
  return {
    protocol: "openai", provider: "mock", model: "mock-model",
    api_key: "test-key", base_url: "http://localhost",
  };
}

function mainBatchModel() {
  return createMockModel({
    multiRound: [
      { toolCalls: [{ toolName: "activate_skill", args: { skill: "batch", reason: "批量" } }] },
      { text: "正在启动批量" },
      { toolCalls: [{ toolName: "start_batch", args: { user_request: "批量探索" } }] },
      { text: "批量已在后台完成" },
    ],
  });
}

function plannerModel() {
  const spec = (taskId: string, nodeId: string) => ({
    toolCalls: [{ toolName: "write_subtask_spec", args: {
      taskId, type: "explore", description: `探索${nodeId}`,
      acceptanceCriteria: [], parentId: "root", inputs: { nodeId },
    } }],
    usage: { inputTokens: 300, outputTokens: 50, cacheReadTokens: 100 },
  });
  return createMockModel({
    multiRound: [
      // S12 起 Plan 先调 B2 分类器（本文件批次全带快照，首轮恒为分类轮；返回 [] 表无追补）
      { text: "[]" },
      spec("task-1", "node-a"),
      spec("task-2", "node-b"),
      spec("task-3", "node-c"),
      { toolCalls: [{ toolName: "dispatch_pending", args: {} }] },
      { text: "done" },
    ],
    subsequentResponse: { toolCalls: [{ toolName: "finalize_batch", args: { summary: "ok" } }] },
  });
}

function subModel() {
  return createMockModel({
    text: "report",
    usage: { inputTokens: 200, outputTokens: 40, cacheReadTokens: 150 },
  });
}

async function runBatchTurn() {
  for await (const _e of executeAgentFlow({
    userId: USER, userMessage: "批量探索三个节点", dataDir: TEST_DIR,
    llmConfig: llmConfig() as never, modelOverride: mainBatchModel() as never,
    skillBatch: {
      plannerModelOverride: plannerModel() as never,
      subAgentModelOverride: subModel() as never,
      // M8 测试隔离：关后台通知（生产恒开），防 marker/消息污染 batches 断言。
      skipTerminalFollowup: true,
      skipMilestones: true,
    },
  })) { /* consume */ }
  const batches = await new TaskBatchService(TEST_DIR).listBatches(USER);
  assert.equal(batches.length, 1);
  let summary = await queryBatchJob(USER, TEST_DIR, batches[0]);
  for (let i = 0; i < 150 && summary.status !== "completed" && summary.status !== "failed"; i++) {
    await new Promise((r) => setTimeout(r, 100));
    summary = await queryBatchJob(USER, TEST_DIR, batches[0]);
  }
  assert.equal(summary.status, "completed");
}

async function setup() {
  const ctx = new TestContext(TEST_DIR);
  await ctx.initUser(USER, [{ id: "math", label: "数学" }]);
  // 建活跃会话：否则 turn 无会话归属（主文件回落 ag_<traceId>，E2E 归属断言无意义）
  const index = await ctx.chatService.readIndex(USER);
  if (!index.active_session_id) {
    await ctx.chatService.createSession(USER);
  }
  const mapService = new MapService(TEST_DIR);
  for (const n of ["node-a", "node-b", "node-c"]) {
    await mapService.addNode(USER, "math", { id: n, label: n });
    await mapService.addHtmlFile(USER, n, `${n}.html`,
      `<!DOCTYPE html><html><head><title>T</title></head><body><div id="a"></div></body></html>`);
  }
}

describe("M7 TC-M7-E2E（后端部分）", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("批量 + 普通 turn → 派生文件、节点和、父链、2 轮、命中率、端点一致", async () => {
    await setup();
    await runBatchTurn();
    // 第 2 个普通 turn（同会话）
    for await (const _e of executeAgentFlow({
      userId: USER, userMessage: "你好", dataDir: TEST_DIR,
      llmConfig: llmConfig() as never,
      modelOverride: createMockModel({ text: "你好呀" }) as never,
    })) { /* consume */ }
    const sessionId = (await new ChatService(TEST_DIR).readIndex(USER)).active_session_id!;
    assert.ok(sessionId);

    const view = await rebuildSessionStats(TEST_DIR, USER, sessionId);
    assert.ok(await fse.pathExists(statsFilePath(TEST_DIR, USER, sessionId)));
    // agents ≥ 4（主 + 3 子）且父链正确
    assert.ok(view.agents.length >= 4, `agents=${view.agents.length} 应≥4`);
    const subs = view.agents.filter((a) => a.parent_agent_id === sessionId);
    assert.equal(subs.length, 3);
    // totals = 各节点之和
    const sum = (k: "requests" | "cacheRead" | "input") =>
      view.agents.reduce((n, a) => n + (a[k] as number), 0);
    assert.equal(view.totals.requests, sum("requests"));
    assert.equal(view.totals.cacheRead, sum("cacheRead"));
    assert.equal(view.totals.input, sum("input"));
    // turns = 2；hitRate ∈ [0,1] 且 cache_rows > 0
    assert.equal(view.turns.length, 2);
    assert.ok(view.totals.cache_rows > 0);
    assert.ok(view.hitRate !== null && view.hitRate >= 0 && view.hitRate <= 1);

    // debug 端点同值
    const app = Fastify();
    void app.decorate("mapService", new MapServiceForRoute(TEST_DIR));
    void app.register(debugRoutes, { token: TOKEN, dataDir: TEST_DIR });
    const res = await app.inject({ method: "GET", url: `/api/debug/cache-hit?userId=${USER}&sessionId=${sessionId}&token=${TOKEN}` });
    assert.equal(res.statusCode, 200);
    const body = res.json() as { totals: Record<string, unknown>; hitRate: number };
    assert.deepEqual(body.totals, view.totals);
    assert.equal(body.hitRate, view.hitRate);
    await app.close();
  });

  it("TC-M7-10：含 skillBatch 的 mock 单 turn → 汇总 1 行 + ≥2 节点", async () => {
    await setup();
    await runBatchTurn();
    const sessionId = (await new ChatService(TEST_DIR).readIndex(USER)).active_session_id!;
    const app = Fastify();
    void app.decorate("mapService", new MapServiceForRoute(TEST_DIR));
    void app.register(debugRoutes, { token: TOKEN, dataDir: TEST_DIR });
    const res = await app.inject({ method: "GET", url: `/api/debug/cache-hit?userId=${USER}&sessionId=${sessionId}&token=${TOKEN}` });
    assert.equal(res.statusCode, 200);
    const body = res.json() as { totals: Record<string, unknown>; agents: unknown[] };
    assert.ok((body.totals["requests"] as number) > 0);
    assert.ok(body.agents.length >= 2);
    await app.close();
  });
});
