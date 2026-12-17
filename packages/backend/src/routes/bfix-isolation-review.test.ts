/**
 * bfix-isolation-review.test.ts (routes) — rerun 正则放宽隔离评审 TDD。
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { batchControlRoutes } from "./batch-control-routes.js";

const TOKEN = "bfix-review-token";
const DATA_DIR = "./data-test-bfix-routes";

function buildServer() {
  const app = Fastify();
  void app.register(batchControlRoutes, { token: TOKEN, dataDir: DATA_DIR });
  return app;
}

describe("bfix isolation (routes)", () => {
  let app: Awaited<ReturnType<typeof buildServer>>;
  before(async () => { app = buildServer(); await app.ready(); });
  after(async () => { await app.close(); });

  it("ROUTE-1 边界：rerun 放宽 prebuild-* 应放行格式校验（不再 400 invalid batchId）", async () => {
    // prebuild 格式合法，但批次不存在 → 应走到业务层（TaskBatch 不存在），而非格式层 invalid
    const res = await app.inject({
      method: "POST",
      url: `/api/debug/batch-control/u1/prebuild-abc123-rand12/rerun/task-1?token=${TOKEN}`,
    });
    assert.equal(res.statusCode, 400);
    const body = res.json() as { error: string };
    // 格式已放行，所以错误应是业务错误而非 invalid userId or batchId
    assert.doesNotMatch(body.error, /invalid userId or batchId/);
  });

  it("ROUTE-2 边界/安全：路径穿越（../、/、..）不得放行", async () => {
    for (const evil of ["batch-..", "batch-foo..bar", "prebuild-..", "batch-a/b", "batch-a\\b"]) {
      const res = await app.inject({
        method: "POST",
        url: `/api/debug/batch-control/u1/${encodeURIComponent(evil)}/rerun/task-1?token=${TOKEN}`,
      });
      // 含 / 的会被 Fastify 切分为多段导致 404，也算拦截成功；其余应 400 invalid
      assert.ok(res.statusCode === 400 || res.statusCode === 404, `${evil} 应被拦截，实际 ${res.statusCode}`);
      if (res.statusCode === 400) {
        const body = res.json() as { error: string };
        assert.match(body.error, /invalid/, `${evil} 应报 invalid`);
      }
    }
    // taskId 穿越同样拦截
    const res2 = await app.inject({
      method: "POST",
      url: `/api/debug/batch-control/u1/batch-abc123/rerun/${encodeURIComponent("../evil")}?token=${TOKEN}`,
    });
    assert.ok(res2.statusCode === 400 || res2.statusCode === 404);
  });

  it("ROUTE-3 边界：旧 batch-* 格式不受影响", async () => {
    const res = await app.inject({
      method: "POST",
      url: `/api/debug/batch-control/u1/batch-abc123def456/rerun/task-1?token=${TOKEN}`,
    });
    // 批次不存在 → 业务 400，而非格式 400 invalid
    assert.equal(res.statusCode, 400);
    assert.doesNotMatch((res.json() as { error: string }).error, /invalid userId or batchId/);
  });
});
