import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import Fastify from "fastify";
import { MapService } from "../services/map-service.js";
import { ConfigService } from "../services/config-service.js";
import { TurnRegistry } from "../services/debug/turn-registry.js";
import { turnRegistry as sharedTurnRegistry } from "../services/debug/turn-registry.js";
import { TaskBatchService } from "../services/task-batch-service.js";
import { ReviewLogService } from "../services/review-log-service.js";
import type { TaskBatch } from "@knowledge-world/shared";
import { CURRENT_DATA_VERSION } from "@knowledge-world/shared";
import { CURRENT_FORMAT_VERSION } from "../services/share-migrators.js";
import { debugRoutes } from "./debug-routes.js";
import { BROWSER_HINTS } from "../agents/visual-review/browser-availability.js";
import { removeDirWithRetry } from "../_test-utils.js";
import { registerMapScopeHook, rewriteExplicitMapRequest } from "./request-scope.js";
import {
  FIXTURE_MAP_A,
  createTwoMapsV1,
} from "../test-cases/_fixtures/multi-map/fixtures.js";

const TOKEN = "test-debug-token-xyz";

function buildServer(dataDir = "./data-test-debug-routes") {
  const app = Fastify();
  // Register debug routes with the real dependencies the route expects.
  void app.decorate("mapService", new MapService(dataDir));
  void app.register(debugRoutes, { token: TOKEN, dataDir });
  return app;
}

/** 构造一个合法的 TaskBatch fixture（含 root + 2 子任务，一个 completed 一个 pending）。 */
function makeBatchFixture(batchId: string, traceId: string): TaskBatch {
  const now = new Date().toISOString();
  return {
    _version: 1,
    batchId,
    userRequest: "生成 2 个数学页面",
    parentSessionId: "s_20260101_000000",
    status: "running",
    concurrency: 2,
    rootTaskId: "root",
    createdAt: now,
    updatedAt: now,
    traceId,
    tasks: {
      root: {
        id: "root",
        parentId: null,
        type: "page-gen",
        spec: { type: "page-gen", description: "批次根占位", acceptanceCriteria: [], inputs: {} },
        status: "running",
        childIds: ["task-1", "task-2"],
        attempt: 0,
        createdAt: now,
      },
      "task-1": {
        id: "task-1",
        parentId: "root",
        type: "explore",
        spec: { type: "explore", description: "探索节点 A", acceptanceCriteria: [], inputs: { nodeId: "math-fraction" } },
        status: "completed",
        childIds: [],
        attempt: 1,
        createdAt: now,
        startedAt: now,
        completedAt: now,
        result: {
          status: "completed",
          report: "找到目标 line 5-10, id=anim-test，可在此插入动画",
          artifacts: { updatedNodeIds: [], files: [] },
          metrics: { steps: 3, durationMs: 1200 },
        },
      },
      "task-2": {
        id: "task-2",
        parentId: "root",
        type: "page-gen",
        spec: { type: "page-gen", description: "生成页面 B", acceptanceCriteria: [], inputs: { nodeId: "math-fraction" } },
        status: "pending",
        childIds: [],
        attempt: 0,
        createdAt: now,
      },
    },
  };
}

describe("Debug Routes — token guard", () => {
  let app: Awaited<ReturnType<typeof buildServer>>;
  before(async () => {
    app = buildServer();
    await app.ready();
  });
  after(async () => {
    await app.close();
  });

  it("returns 403 when no token is provided", async () => {
    const res = await app.inject({ method: "GET", url: "/api/debug/process" });
    assert.equal(res.statusCode, 403);
  });

  it("returns 403 when token is wrong", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/debug/process?token=wrong",
    });
    assert.equal(res.statusCode, 403);
  });

  it("returns 200 when token matches via query", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/api/debug/process?token=${TOKEN}`,
    });
    assert.equal(res.statusCode, 200);
  });

  it("returns 200 when token matches via x-debug-token header", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/debug/process",
      headers: { "x-debug-token": TOKEN },
    });
    assert.equal(res.statusCode, 200);
  });

  it("returns 403 when DEBUG_TOKEN is unset (guard disabled-closed by default)", async () => {
    const app2 = Fastify();
    void app2.decorate("mapService", new MapService("./data-test-debug-routes-2"));
    void app2.register(debugRoutes, { token: undefined });
    await app2.ready();
    const res = await app2.inject({ method: "GET", url: "/api/debug/process" });
    assert.equal(res.statusCode, 403);
    await app2.close();
  });
});

describe("Debug Routes — process", () => {
  let app: Awaited<ReturnType<typeof buildServer>>;
  before(async () => {
    app = buildServer();
    await app.ready();
  });
  after(async () => {
    await app.close();
  });

  it("returns process info with pid, platform, uptime, build info", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/api/debug/process?token=${TOKEN}`,
    });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.pid, process.pid);
    assert.equal(body.platform, process.platform);
    assert.equal(typeof body.uptimeSec, "number");
    assert.ok(body.uptimeSec >= 0);
    assert.equal(typeof body.cwd, "string");
    assert.equal(typeof body.dataDir, "string");
    assert.equal(typeof body.startedAt, "number");
    assert.equal(typeof body.build.commit, "string");
    assert.equal(typeof body.build.version, "string");
  });

  it("process info exposes browser availability (visual-review precondition)", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/api/debug/process?token=${TOKEN}`,
    });
    assert.equal(res.statusCode, 200);
    const browser = res.json().browser as Record<string, unknown>;

    assert.ok(browser !== undefined, "必须暴露 browser 字段（不可静默隐藏能力缺失）");
    assert.equal(typeof browser.available, "boolean");
    assert.equal(typeof browser.hint, "string");
    assert.ok((browser.hint as string).length > 0, "hint 不能为空");

    if (browser.available === false) {
      if (browser.probing === true) {
        // 未探测完成：是独立的瞬时态，**不得**带 reason（否则落在失败联合之外）
        assert.ok(
          !("reason" in browser),
          "probing 态不得携带 reason —— 它不是失败层之一",
        );
      } else {
        // 两层失败之一：必须给出合法 reason
        assert.equal(typeof browser.reason, "string");
        assert.ok(
          Object.hasOwn(BROWSER_HINTS, browser.reason as string),
          `reason 必须是联合成员，实际 ${String(browser.reason)}`,
        );
      }
    }
  });

  it("process endpoint never blocks on the browser probe (polled every 1.5s)", async () => {
    // 连续请求必须都很快返回——探测只走缓存 + 后台预热，端点本身不做 launch
    const started = Date.now();
    for (let i = 0; i < 3; i++) {
      const res = await app.inject({ method: "GET", url: `/api/debug/process?token=${TOKEN}` });
      assert.equal(res.statusCode, 200);
    }
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 2000, `3 次轮询不应阻塞在浏览器探测上，实际 ${elapsed}ms`);
  });
});

describe("Debug Routes — locks / turns / data-version", () => {
  let app: Awaited<ReturnType<typeof buildServer>>;
  before(async () => {
    app = buildServer();
    await app.ready();
  });
  after(async () => {
    await app.close();
  });

  it("GET /locks returns an array (empty by default)", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/api/debug/locks?token=${TOKEN}`,
    });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.ok(Array.isArray(body.locks));
  });

  it("GET /turns returns the TurnRegistry snapshot", async () => {
    // Seed a turn into the shared singleton the route reads.
    sharedTurnRegistry.startTurn({ traceId: "tr_debugtest", userId: "u", sessionId: "s", userMessage: "hello", lockAcquiredAt: 0 });
    try {
      const res = await app.inject({
        method: "GET",
        url: `/api/debug/turns?token=${TOKEN}`,
      });
      assert.equal(res.statusCode, 200);
      const body = res.json();
      assert.ok(Array.isArray(body.turns));
      const found = body.turns.find((t: { traceId: string }) => t.traceId === "tr_debugtest");
      assert.ok(found, "seeded turn should appear in snapshot");
      assert.equal(found.phase, "waiting_llm");
    } finally {
      sharedTurnRegistry.endTurn("tr_debugtest");
    }
  });

  it("GET /data-version returns current + detected version info", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/api/debug/data-version?token=${TOKEN}`,
    });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.currentDataVersion, CURRENT_DATA_VERSION);
    assert.equal(body.currentFormatVersion, CURRENT_FORMAT_VERSION);
    assert.equal(typeof body.detectedDataVersion, "number");
    assert.equal(typeof body.migrationFailed, "boolean");
  });

  it("GET /turns 返回 recentCompleted（最新在前，最多3个）", async () => {
    // 预置 4 个完成 turn：路由应只透传最新 3 个（cap 语义由单测锁死，此处验透传+排序）。
    const ids = ["tr_rc1", "tr_rc2", "tr_rc3", "tr_rc4"];
    for (const id of ids) {
      sharedTurnRegistry.startTurn({ traceId: id, userId: "u", sessionId: "s", userMessage: id, lockAcquiredAt: 0 });
      sharedTurnRegistry.endTurn(id);
    }
    const res = await app.inject({
      method: "GET",
      url: `/api/debug/turns?token=${TOKEN}`,
    });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.ok(Array.isArray(body.recentCompleted), "应含 recentCompleted 数组");
    assert.ok(body.recentCompleted.length <= 3, "最多保留3个");
    const got = (body.recentCompleted as Array<{ traceId: string }>).map((t) => t.traceId);
    const i2 = got.indexOf("tr_rc2");
    const i3 = got.indexOf("tr_rc3");
    const i4 = got.indexOf("tr_rc4");
    assert.ok(i4 !== -1 && i3 !== -1 && i4 < i3, `最新3个应在前且有序，got: ${got.join(",")}`);
    assert.ok(i2 === -1 || i3 < i2, `第4旧的应被挤出或排后，got: ${got.join(",")}`);
    const finished = body.recentCompleted.map((t: { finishedAt: number }) => t.finishedAt);
    const sorted = [...finished].sort((a, b) => b - a);
    assert.deepEqual(finished, sorted, "应按 finishedAt 倒序");
    for (const t of body.recentCompleted) {
      assert.equal(typeof (t as { traceId: string }).traceId, "string");
      assert.equal(typeof (t as { finishedAt: number }).finishedAt, "number");
    }
  });

  it("GET /turns 条目无密钥类字段（白名单断言）", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/api/debug/turns?token=${TOKEN}`,
    });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    const allowed = new Set([
      "traceId", "userId", "sessionId", "session_title", "userMessagePreview",
      "startedAt", "phase", "roundIndex", "currentToolName", "lastToolDurationMs",
      "lockAcquiredAt", "steps", "phaseTimings", "timeline",
      "elapsedSec", "lockHoldSec", "finishedAt", "aggregate",
    ]);
    const entries = [...(body.turns as unknown[]), ...(body.recentCompleted as unknown[])];
    if (body.lastCompleted) entries.push(body.lastCompleted);
    for (const e of entries) {
      for (const k of Object.keys(e as Record<string, unknown>)) {
        assert.ok(allowed.has(k), `turn 条目含非白名单字段: ${k}`);
      }
    }
    assert.ok(!JSON.stringify(body).includes("api_key"), "不得含 api_key");
  });
});

describe("Debug Routes — llm-config redaction", () => {
  let app: Awaited<ReturnType<typeof buildServer>>;
  before(async () => {
    app = buildServer();
    await app.ready();
  });
  after(async () => {
    await app.close();
  });

  it("never returns the full api_key, only a redacted form + a set flag", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/api/debug/llm-config?token=${TOKEN}&userId=default`,
    });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(typeof body.apiKeySet, "boolean");
    assert.equal(typeof body.apiKeyRedacted, "string");
    // Redacted form must never equal a plausible full key.
    assert.ok(!body.apiKeyRedacted.includes("sk-aaaaaaaa"));
    // No raw key field must leak.
    assert.equal(body.api_key, undefined);
    assert.equal(body.apiKey, undefined);
  });
});

describe("Debug Routes — batches (S12a)", () => {
  const DATA_DIR = "./data-test-debug-batches";
  let app: Awaited<ReturnType<typeof buildServer>>;
  const userId = "debugbatch1";

  before(async () => {
    await fse.remove(DATA_DIR);
    app = buildServer(DATA_DIR);
    await app.ready();
  });
  after(async () => {
    await app.close();
    await fse.remove(DATA_DIR);
  });

  it("returns 403 without token", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/api/debug/batches/${userId}`,
    });
    assert.equal(res.statusCode, 403);
  });

  it("returns 400 for invalid userId format", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/api/debug/batches/bad..path?token=${TOKEN}`,
    });
    assert.equal(res.statusCode, 400);
  });

  it("returns empty batches when user has none", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/api/debug/batches/${userId}?token=${TOKEN}`,
    });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.ok(Array.isArray(body.batches));
    assert.equal(body.batches.length, 0);
  });

  it("returns batch summary with simplified task tree + reportSummary", async () => {
    const taskService = new TaskBatchService(DATA_DIR);
    const batch = makeBatchFixture("batch-test1", "t_1234_abc");
    await taskService.writeBatch(userId, batch);

    const res = await app.inject({
      method: "GET",
      url: `/api/debug/batches/${userId}?token=${TOKEN}`,
    });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.batches.length, 1);

    const summary = body.batches[0];
    assert.equal(summary.batchId, "batch-test1");
    assert.equal(summary.status, "running");
    assert.equal(summary.userRequest, "生成 2 个数学页面");
    assert.equal(summary.traceId, "t_1234_abc");
    assert.equal(summary.rootTaskId, "root");
    assert.equal(summary.taskCount, 2); // root 不计入，2 个真正子任务

    // 任务树精简：3 个节点（root + task-1 + task-2）
    assert.equal(summary.tasks.length, 3);
    const task1 = summary.tasks.find((t: { id: string }) => t.id === "task-1");
    assert.ok(task1, "task-1 should be in tree");
    assert.equal(task1.status, "completed");
    assert.equal(task1.label, "探索节点 A");
    assert.equal(task1.attempt, 1);
    // reportSummary 是 result.report 的前 200 字符切片
    assert.equal(task1.reportSummary, "找到目标 line 5-10, id=anim-test，可在此插入动画");
    // 精简：不含 spec 全文
    assert.equal(task1.spec, undefined);
    // 精简：不含 result 全文（只有 reportSummary 摘要）
    assert.equal(task1.result, undefined);
  });

  it("exposes main-agent handoff state and reason in the debug task summary", async () => {
    const taskService = new TaskBatchService(DATA_DIR);
    const batch = makeBatchFixture("batch-debug-handoff", "t_debug_handoff");
    batch._version = 2;
    batch.tasks["main-op"] = {
      id: "main-op", parentId: "root", type: "main-agent",
      spec: { type: "main-agent", description: "删除旧页面", acceptanceCriteria: [], inputs: {} },
      status: "suspended", childIds: [], attempt: 1, createdAt: new Date().toISOString(),
      handoff: { operationId: "batch-debug-handoff/main-op", state: "needs_user", reason: "存在引用，需要确认" },
    };
    batch.tasks.root.childIds.push("main-op");
    await taskService.writeBatch(userId, batch);

    const res = await app.inject({ method: "GET", url: `/api/debug/batches/${userId}?token=${TOKEN}` });
    assert.equal(res.statusCode, 200);
    const summaries = res.json().batches as Array<{ batchId: string; tasks: Array<{ id: string; handoff?: { state: string; reason?: string } }> }>;
    const task = summaries.find((summary) => summary.batchId === "batch-debug-handoff")?.tasks.find((item) => item.id === "main-op");
    assert.equal(task?.handoff?.state, "needs_user");
    assert.match(task?.handoff?.reason ?? "", /需要确认/);
  });

  it("skips unreadable batch files without breaking others", async () => {
    // 写一个合法 batch + 一个非法 batch 文件（手动写坏 JSON）
    const taskService = new TaskBatchService(DATA_DIR);
    await taskService.writeBatch(userId, makeBatchFixture("batch-good", "t_5678_def"));
    const badPath = path.join(DATA_DIR, userId, "tasks", "batch-bad.json");
    await fse.ensureDir(path.dirname(badPath));
    await fse.writeJson(badPath, { not: "a valid batch" });

    const res = await app.inject({
      method: "GET",
      url: `/api/debug/batches/${userId}?token=${TOKEN}`,
    });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    // 坏批次被跳过，好批次仍返回
    const ids = body.batches.map((b: { batchId: string }) => b.batchId);
    assert.ok(ids.includes("batch-good"));
    assert.ok(!ids.includes("batch-bad"));
  });
});

describe("Debug Routes — reviews ledger (P3)", () => {
  const DATA_DIR = "./data-test-debug-reviews";
  let app: Awaited<ReturnType<typeof buildServer>>;
  const userId = "debugreview1";

  before(async () => {
    await fse.remove(DATA_DIR);
    app = buildServer(DATA_DIR);
    await app.ready();
  });
  after(async () => {
    await app.close();
    await fse.remove(DATA_DIR);
  });

  it("returns 403 without token", async () => {
    const res = await app.inject({ method: "GET", url: `/api/debug/reviews/${userId}` });
    assert.equal(res.statusCode, 403);
  });

  it("returns 400 for invalid userId format", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/api/debug/reviews/bad..path?token=${TOKEN}`,
    });
    assert.equal(res.statusCode, 400);
  });

  it("returns zero stats + empty recent when user has none", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/api/debug/reviews/${userId}?token=${TOKEN}`,
    });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.stats.total, 0);
    assert.deepEqual(body.recent, []);
  });

  it("returns stats + recent rows after ledger writes (+limit honored)", async () => {
    const svc = new ReviewLogService(DATA_DIR);
    const base = {
      ts: "2026-10-11T00:00:00.000Z", traceId: "t-1", sessionId: "s-1",
      filename: "n.html", skill: "review-v2", focus: "all", problem: "p",
      issuesFound: 0, editsApplied: 0, steps: 2, durationMs: 1000,
      llmMs: 900, toolMs: 100, maxConnectMs: 100,
      inputChars: 1000, toolResultChars: 500, mode: "auto", trigger: "review_page",
      model: "m", protocol: "openai", rawLogRef: "r", traceRef: "t",
    } as const;
    await svc.appendReview(userId, { ...base, nodeId: "n1", verdict: "passed" });
    await svc.appendReview(userId, { ...base, nodeId: "n2", verdict: "issues-fixed" });

    const res = await app.inject({
      method: "GET",
      url: `/api/debug/reviews/${userId}?token=${TOKEN}`,
    });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.stats.total, 2);
    assert.equal(body.recent.length, 2);
    assert.equal(body.recent[1].nodeId, "n2");

    const limited = await app.inject({
      method: "GET",
      url: `/api/debug/reviews/${userId}?token=${TOKEN}&limit=1`,
    });
    assert.equal(limited.statusCode, 200);
    assert.equal(limited.json().recent.length, 1);
  });
});

describe("Debug Routes — V1 地图范围（P2-3c）", () => {
  const DIR = "./data-test-debug-routes-v1";
  const USER = "default";

  function buildScopedServer() {
    const scoped = Fastify({ logger: false, rewriteUrl: rewriteExplicitMapRequest });
    return { scoped };
  }

  it("显式地址读地图内批次", async () => {
    await removeDirWithRetry(DIR);
    try {
      await createTwoMapsV1(DIR, USER);
      const { resolveDataSpace, resolveLayout } = await import("../services/knowledge-maps/paths.js");
      const space = resolveDataSpace(resolveLayout(DIR), USER);
      await new TaskBatchService(space.mapsDir).writeBatch(
        FIXTURE_MAP_A,
        makeBatchFixture("batch-v1-1", "trace-v1"),
      );
      const { scoped } = buildScopedServer();
      await registerMapScopeHook(scoped, DIR);
      scoped.decorate("mapService", new MapService(DIR));
      void scoped.register(debugRoutes, { token: TOKEN, dataDir: DIR });
      await scoped.ready();
      const res = await scoped.inject({
        method: "GET",
        url: `/api/users/${USER}/maps/${FIXTURE_MAP_A}/debug/batches?token=${TOKEN}`,
      });
      assert.equal(res.statusCode, 200);
      const body = res.json();
      assert.equal(body.batches.length, 1);
      assert.equal(body.batches[0].batchId, "batch-v1-1");
      await scoped.close();
    } finally {
      await removeDirWithRetry(DIR);
    }
  });

  it("显式地址读地图内审核台账", async () => {
    await removeDirWithRetry(DIR);
    try {
      await createTwoMapsV1(DIR, USER);
      const { resolveDataSpace, resolveLayout } = await import("../services/knowledge-maps/paths.js");
      const space = resolveDataSpace(resolveLayout(DIR), USER);
      await new ReviewLogService(space.mapsDir).appendReview(FIXTURE_MAP_A, {
        ts: "2026-10-11T00:00:00.000Z", traceId: "t-1", sessionId: "s-1",
        nodeId: "n1", filename: "n.html", skill: "review-v2", focus: "all", problem: "p",
        verdict: "passed", issuesFound: 0, editsApplied: 0, steps: 2, durationMs: 1000,
        llmMs: 900, toolMs: 100, maxConnectMs: 100,
        inputChars: 1000, toolResultChars: 500, mode: "auto", trigger: "review_page",
        model: "m", protocol: "openai", rawLogRef: "r", traceRef: "t",
      });
      const { scoped } = buildScopedServer();
      await registerMapScopeHook(scoped, DIR);
      scoped.decorate("mapService", new MapService(DIR));
      void scoped.register(debugRoutes, { token: TOKEN, dataDir: DIR });
      await scoped.ready();
      const res = await scoped.inject({
        method: "GET",
        url: `/api/users/${USER}/maps/${FIXTURE_MAP_A}/debug/reviews?token=${TOKEN}`,
      });
      assert.equal(res.statusCode, 200);
      const body = res.json();
      assert.equal(body.stats.total, 1);
      assert.equal(body.recent[0].nodeId, "n1");
      await scoped.close();
    } finally {
      await removeDirWithRetry(DIR);
    }
  });

  it("未知地图 → 404 带 code", async () => {
    await removeDirWithRetry(DIR);
    try {
      await createTwoMapsV1(DIR, USER);
      const { scoped } = buildScopedServer();
      await registerMapScopeHook(scoped, DIR);
      scoped.decorate("mapService", new MapService(DIR));
      void scoped.register(debugRoutes, { token: TOKEN, dataDir: DIR });
      await scoped.ready();
      const res = await scoped.inject({
        method: "GET",
        url: `/api/users/${USER}/maps/map-nope/debug/batches?token=${TOKEN}`,
      });
      assert.equal(res.statusCode, 404);
      assert.ok((res.json() as { code?: string }).code);
      await scoped.close();
    } finally {
      await removeDirWithRetry(DIR);
    }
  });
});
