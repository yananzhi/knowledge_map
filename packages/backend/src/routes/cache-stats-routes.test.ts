/**
 * TC-M7-11 + T13-404：用户态会话缓存端点。
 * - 无 cookie → 401（全局 guard 继承，harness 复刻 auth-routes.test.ts）
 * - 非法 userId → 400；index 无此会话且无派生 → 404；_no-session 豁免 200
 * - 正常 200 且与 debug 端点 totals/hitRate/agents/turns deepEqual（T13 全同构）
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import Fastify from "fastify";
import cors from "@fastify/cors";
import cookie from "@fastify/cookie";
import { config } from "../config.js";
import { isAuthConfigured, validateSessionToken } from "../services/auth-service.js";
import { TestContext } from "../agents/test-context.js";
import { appendTraceLog } from "../agents/trace.js";
import { cacheStatsRoutes } from "./cache-stats-routes.js";
import { debugRoutes } from "./debug-routes.js";

const TEST_DIR = path.join(process.cwd(), "data-test-cache-stats-routes");
const USER = "u1";
const COOKIE = "session_token";
const TOKEN = "tok-11";

function fin(cr: number, it: number, extra: Record<string, unknown> = {}) {
  return {
    event: "step_finish", usage_cache_read: cr, usage_input_total: it,
    usage_cache_source: "v2-flat", ...extra,
  };
}

describe("M7 TC-M7-11：用户态 cache-stats 端点", () => {
  let app: Awaited<ReturnType<typeof Fastify>>;
  let sessionId: string;
  const origUser = config.auth.username;
  const origPass = config.auth.password;

  beforeEach(async () => {
    await fse.remove(TEST_DIR).catch(() => {});
    await fse.ensureDir(TEST_DIR);
    const ctx = new TestContext(TEST_DIR);
    await ctx.initUser(USER, []);
    const created = await ctx.chatService.createSession(USER);
    sessionId = created.id;
    // BUG 复现（签名错位曾导致空转通过）：appendTraceLog 签名是 (dir, user, traceId, record, route)，
    // 此处必须逐行单 record 调用；parity 用例另断言真实数字，空视图无法通过。
    await appendTraceLog(TEST_DIR, USER, "t_11",
      fin(60, 100, { turn_trace_id: "t_11", turn: 1 }),
      { agentId: sessionId, kind: "main", sessionId, parentAgentId: null });

    config.auth.username = "u";
    config.auth.password = "p";
    assert.ok(isAuthConfigured(), "auth harness 生效");

    app = Fastify({ logger: false });
    await app.register(cors, { origin: true });
    await app.register(cookie);
    // 全局 guard 同 app.ts（cookie 会话）
    app.addHook("preHandler", async (req, reply) => {
      if (!isAuthConfigured()) return;
      if (req.url.startsWith("/api/auth/")) return;
      if (req.url.startsWith("/api/debug/")) return;
      const t = req.cookies[COOKIE];
      if (!t || !validateSessionToken(t)) {
        return reply.code(401).send({ error: "Authentication required" });
      }
    });
    await app.register(cacheStatsRoutes, { dataDir: TEST_DIR });
    await app.register(debugRoutes, { token: TOKEN, dataDir: TEST_DIR });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    config.auth.username = origUser;
    config.auth.password = origPass;
    await fse.remove(TEST_DIR).catch(() => {});
  });

  it("无 cookie → 401", async () => {
    const res = await app.inject({
      method: "GET", url: `/api/chat/${USER}/sessions/${sessionId}/cache-stats`,
    });
    assert.equal(res.statusCode, 401);
  });

  it("非法 userId → 400", async () => {
    const { createSessionToken } = await import("../services/auth-service.js");
    const res = await app.inject({
      method: "GET", url: `/api/chat/bad!user/sessions/${sessionId}/cache-stats`,
      cookies: { [COOKIE]: createSessionToken() },
    });
    assert.equal(res.statusCode, 400);
  });

  it("未知会话 → 404；_no-session → 200", async () => {
    const { createSessionToken } = await import("../services/auth-service.js");
    const ck = { [COOKIE]: createSessionToken() };
    const missing = await app.inject({
      method: "GET", url: `/api/chat/${USER}/sessions/s_nope/cache-stats`, cookies: ck,
    });
    assert.equal(missing.statusCode, 404);
    const bucket = await app.inject({
      method: "GET", url: `/api/chat/${USER}/sessions/_no-session/cache-stats`, cookies: ck,
    });
    assert.equal(bucket.statusCode, 200);
  });

  it("正常 200 且与 debug 端点同构一致", async () => {
    const { createSessionToken } = await import("../services/auth-service.js");
    const ck = { [COOKIE]: createSessionToken() };
    const userRes = await app.inject({
      method: "GET", url: `/api/chat/${USER}/sessions/${sessionId}/cache-stats`, cookies: ck,
    });
    assert.equal(userRes.statusCode, 200);
    const dbgRes = await app.inject({
      method: "GET",
      url: `/api/debug/cache-hit?userId=${USER}&sessionId=${sessionId}&token=${TOKEN}`,
    });
    assert.equal(dbgRes.statusCode, 200);
    const u = userRes.json() as Record<string, unknown>;
    const d = dbgRes.json() as Record<string, unknown>;
    for (const k of ["session_id", "totals", "hitRate", "agents", "turns"]) {
      assert.deepEqual(u[k], d[k], `字段 ${k} 与 debug 端点一致`);
    }
    // 非空转：seed 的真实数字必须出现（空视图通不过）
    const totals = u["totals"] as Record<string, unknown>;
    assert.equal(totals["requests"], 1);
    assert.equal(totals["cacheRead"], 60);
    assert.equal(totals["input"], 100);
    assert.equal(u["hitRate"], 0.6);
  });
});
