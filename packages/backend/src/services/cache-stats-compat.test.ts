/**
 * cache-stats-compat.test.ts — M7 TC-M7-COMPAT（后端部分）。
 *
 * 旧格式 seed `traces/{traceId}.jsonl`（含一行坏 JSON）走新代码全路径：
 * - 新代码不抛错；旧 `/api/traces/:traceId` 仍 200 且记录一致
 * - 会话视图计 unattributed（不混入汇总）；`rebuildSessionStats` 跳过 legacy
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import Fastify from "fastify";
import { MapService } from "./map-service.js";
import { traceRoutes } from "../routes/trace-routes.js";
import { debugRoutes } from "../routes/debug-routes.js";
import { rebuildSessionStats } from "./cache-stats-service.js";
import { removeDirWithRetry } from "../_test-utils.js";

const TEST_DIR = path.join(process.cwd(), `data-test-m7-compat-${process.pid}-${Date.now()}`);
const USER = "u1";
const TOKEN = "test-compat-token";
const LEGACY_TRACE = "t_1700000000000_olddata";

async function seedLegacy() {
  const dir = path.join(TEST_DIR, USER, "traces");
  await fse.ensureDir(dir);
  const lines = [
    JSON.stringify({ ts: "2025-01-01T00:00:00.000Z", trace_id: LEGACY_TRACE, event: "step_finish", usage_cache_read: 60, usage_input_total: 100, usage_cache_source: "v2-flat" }),
    "this line is broken json",
    JSON.stringify({ ts: "2025-01-01T00:00:01.000Z", trace_id: LEGACY_TRACE, event: "step_finish", usage_cache_read: 30, usage_input_total: 50, usage_cache_source: "v2-flat" }),
  ];
  await fse.writeFile(path.join(dir, `${LEGACY_TRACE}.jsonl`), `${lines.join("\n")}\n`);
}

describe("M7 TC-M7-COMPAT（后端部分）", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("旧路由 200 且记录一致（坏行跳过不 500）", async () => {
    await seedLegacy();
    const app = Fastify();
    app.decorate("mapService", new MapService(TEST_DIR));
    void app.register(traceRoutes);
    const res = await app.inject({ method: "GET", url: `/api/traces/${USER}/${LEGACY_TRACE}` });
    assert.equal(res.statusCode, 200);
    const body = res.json() as { traceId: string; records: Array<Record<string, unknown>> };
    assert.equal(body.traceId, LEGACY_TRACE);
    assert.equal(body.records.length, 2);
    assert.equal(body.records[0]["usage_cache_read"], 60);
    await app.close();
  });

  it("列表计 unattributed_files ≥ 1；重建跳过 legacy（新会话汇总为 0）", async () => {
    await seedLegacy();
    const app = Fastify();
    void app.decorate("mapService", new MapService(TEST_DIR));
    void app.register(debugRoutes, { token: TOKEN, dataDir: TEST_DIR });
    const res = await app.inject({ method: "GET", url: `/api/debug/cache-hit?userId=${USER}&token=${TOKEN}` });
    assert.equal(res.statusCode, 200);
    const body = res.json() as { unattributed_files: number; sessions: unknown[] };
    assert.ok(body.unattributed_files >= 1);
    await app.close();
    // 重建不抛错，且 legacy 的数字不进任何新会话汇总
    const view = await rebuildSessionStats(TEST_DIR, USER, "s_newsession");
    assert.equal(view.totals.requests, 0);
    assert.equal(view.hitRate, null);
  });
});
