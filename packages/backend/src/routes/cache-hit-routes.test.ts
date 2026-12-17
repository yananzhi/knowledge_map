/**
 * cache-hit-routes.test.ts — M7 Phase C（T8/T14）：debug 端点。
 *
 * - 403 无 token / 400 非法 userId
 * - 单会话：汇总 + agents + turns 三件套
 * - 全量列表：sessions[] + unattributed_files（legacy 直属文件计数）
 * - TITLE-1/2：列表行带会话标题（index 有标题→标题；无标题/_no-session/index 缺失→null）
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import Fastify from "fastify";
import { MapService } from "../services/map-service.js";
import { debugRoutes } from "./debug-routes.js";
import { appendTraceLog } from "../agents/trace.js";
import { removeDirWithRetry } from "../_test-utils.js";

const TOKEN = "test-cache-hit-token";
const TEST_DIR = path.join(process.cwd(), `data-test-m7-t8-${process.pid}-${Date.now()}`);
const USER = "u1";
const SESSION = "s_t8";

function buildServer() {
  const app = Fastify();
  void app.decorate("mapService", new MapService(TEST_DIR));
  void app.register(debugRoutes, { token: TOKEN, dataDir: TEST_DIR });
  return app;
}

async function seed() {
  const fin = (cr: number | null, it: number | null, extra?: Record<string, unknown>) => ({
    event: "step_finish", usage_cache_read: cr, usage_input_total: it,
    usage_cache_source: "v2-flat", usage_output: 5,
    assembly_prefix_hash: "p1", ...extra,
  });
  await appendTraceLog(TEST_DIR, USER, "t_1",
    fin(60, 100, { turn_trace_id: "t_1", turn: 1 }),
    { agentId: SESSION, kind: "main", sessionId: SESSION, parentAgentId: null });
  await appendTraceLog(TEST_DIR, USER, "t_1",
    fin(30, 50, { turn_trace_id: "t_1", turn: 1 }),
    { agentId: "ag_task-1", kind: "subagent", sessionId: SESSION, parentAgentId: SESSION });
  // 一个 legacy 旧文件（无 header，进 unattributed 计数，不进汇总）
  await fse.ensureDir(path.join(TEST_DIR, USER, "traces"));
  await fse.writeFile(
    path.join(TEST_DIR, USER, "traces", "t_old.jsonl"),
    `${JSON.stringify({ event: "step_finish", usage_cache_read: 1, usage_input_total: 2 })}\n`,
  );
}

describe("M7-T8/T14：GET /api/debug/cache-hit", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("无 token → 403；非法 userId → 400", async () => {
    await seed();
    const app = buildServer();
    const noToken = await app.inject({ method: "GET", url: `/api/debug/cache-hit?userId=${USER}&sessionId=${SESSION}` });
    assert.equal(noToken.statusCode, 403);
    const badUser = await app.inject({ method: "GET", url: `/api/debug/cache-hit?userId=../evil&sessionId=${SESSION}&token=${TOKEN}` });
    assert.equal(badUser.statusCode, 400);
    await app.close();
  });

  it("单会话：汇总 + agents + turns 三件套（子节点在内，legacy 不混入）", async () => {
    await seed();
    const app = buildServer();
    const res = await app.inject({ method: "GET", url: `/api/debug/cache-hit?userId=${USER}&sessionId=${SESSION}&token=${TOKEN}` });
    assert.equal(res.statusCode, 200);
    const body = res.json() as Record<string, unknown>;
    assert.equal(body["session_id"], SESSION);
    const totals = body["totals"] as Record<string, unknown>;
    assert.equal(totals["requests"], 2);
    assert.equal(totals["cacheRead"], 90); // legacy 的 1 不得混入
    const agents = body["agents"] as Array<Record<string, unknown>>;
    assert.equal(agents.length, 2);
    assert.ok(agents.some((a) => a["parent_agent_id"] === SESSION));
    assert.equal(body["hitRate"], 90 / 150);
    await app.close();
  });

  it("全量列表：sessions[] + unattributed_files ≥ 1", async () => {
    await seed();
    const app = buildServer();
    const res = await app.inject({ method: "GET", url: `/api/debug/cache-hit?userId=${USER}&token=${TOKEN}` });
    assert.equal(res.statusCode, 200);
    const body = res.json() as Record<string, unknown>;
    const sessions = body["sessions"] as Array<Record<string, unknown>>;
    assert.ok(sessions.some((s) => s["session_id"] === SESSION));
    assert.ok((body["unattributed_files"] as number) >= 1);
    await app.close();
  });

  it("TITLE-1：index 有标题→标题；无标题/_no-session→null", async () => {
    await seed();
    const { ChatService } = await import("../services/chat-service.js");
    const chat = new ChatService(TEST_DIR);
    const titled = await chat.createSession(USER, { title: "勾股定理学习" });
    await appendTraceLog(TEST_DIR, USER, "t_title",
      { event: "step_finish", usage_cache_read: 5, usage_input_total: 10, usage_cache_source: "v2-flat", turn_trace_id: "t_title", turn: 1 },
      { agentId: titled.id, kind: "main", sessionId: titled.id, parentAgentId: null });
    const app = buildServer();
    const res = await app.inject({ method: "GET", url: `/api/debug/cache-hit?userId=${USER}&token=${TOKEN}` });
    assert.equal(res.statusCode, 200);
    const sessions = (res.json() as Record<string, unknown>)["sessions"] as Array<Record<string, unknown>>;
    const hit = sessions.find((s) => s["session_id"] === titled.id);
    assert.ok(hit, "有标题会话应在列表中");
    assert.equal(hit["title"], "勾股定理学习");
    const untitled = sessions.find((s) => s["session_id"] === SESSION);
    assert.ok(untitled, "seed 会话（index 无记录）应在列表中");
    assert.equal(untitled["title"], null);
    await app.close();
  });

  it("TITLE-2：只有派生文件、index 无此会话→200 且 title null", async () => {
    await seed();
    const app = buildServer();
    // SESSION 在 index 中无记录（seed 只写 trace），列表仍 200 且 title 为 null（不 404）
    const res = await app.inject({ method: "GET", url: `/api/debug/cache-hit?userId=${USER}&token=${TOKEN}` });
    assert.equal(res.statusCode, 200);
    const sessions = (res.json() as Record<string, unknown>)["sessions"] as Array<Record<string, unknown>>;
    const hit = sessions.find((s) => s["session_id"] === SESSION);
    assert.ok(hit);
    assert.equal(hit["title"], null);
    await app.close();
  });
});
