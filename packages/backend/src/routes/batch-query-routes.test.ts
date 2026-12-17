/**
 * batch-query-routes.test.ts — 只读批次进度查询端点测试（A 项 TDD 先行）。
 *
 * Skill 路径后台 Job 与聊天 SSE 生命周期脱钩（turn 结束即关流），前端面板
 * 靠轮询此端点拿真相。覆盖：
 * - 正常 batch → 200，含计数 + 每任务状态（root 占位除外）
 * - 状态映射：suspended→pending、interrupted→failed（面板只有四态）
 * - planning 批次 → status=running（面板无 planning 态）
 * - 非法 userId/batchId → 400；不存在 → 404
 */

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import fse from "fs-extra";
import { TaskBatchService } from "../services/task-batch-service.js";
import { CURRENT_TASK_BATCH_VERSION, type TaskBatch } from "@knowledge-world/shared";
import { batchQueryRoutes } from "./batch-query-routes.js";

const DATA_DIR = "./data-test-batch-query-routes";
const USER = "u1";
const BATCH_ID = "batch-testquery01";

function buildServer() {
  const app = Fastify();
  void app.register(batchQueryRoutes, { dataDir: DATA_DIR });
  return app;
}

/** 造一个混合状态 batch（含 root 占位 + suspended/interrupted 边缘态）。 */
function makeBatchFixture(): TaskBatch {
  const now = new Date().toISOString();
  return {
    _version: 1,
    batchId: BATCH_ID,
    userRequest: "生成 3 个数学页面",
    parentSessionId: "s_test",
    status: "running",
    concurrency: 2,
    rootTaskId: "root",
    createdAt: now,
    updatedAt: now,
    traceId: "t_test_abc",
    tasks: {
      root: {
        id: "root",
        parentId: null,
        type: "page-gen",
        spec: { type: "page-gen", description: "根", acceptanceCriteria: [], inputs: {} },
        status: "running",
        childIds: ["task-done", "task-run", "task-susp", "task-intr"],
        attempt: 0,
        createdAt: now,
      },
      "task-done": {
        id: "task-done",
        parentId: "root",
        type: "page-gen",
        spec: { type: "page-gen", description: "分数页", acceptanceCriteria: [], inputs: {} },
        status: "completed",
        childIds: [],
        attempt: 1,
        createdAt: now,
        startedAt: now,
        completedAt: now,
        result: {
          status: "completed",
          report: "分数页已建好",
          artifacts: { updatedNodeIds: ["math-fraction"], files: [] },
          metrics: { steps: 3, durationMs: 100 },
        },
      },
      "task-run": {
        id: "task-run",
        parentId: "root",
        type: "page-gen",
        spec: { type: "page-gen", description: "小数页", acceptanceCriteria: [], inputs: {} },
        status: "running",
        childIds: [],
        attempt: 1,
        createdAt: now,
        startedAt: now,
      },
      "task-susp": {
        id: "task-susp",
        parentId: "root",
        type: "page-gen",
        spec: { type: "page-gen", description: "挂起页", acceptanceCriteria: [], inputs: {} },
        status: "suspended",
        childIds: [],
        attempt: 0,
        createdAt: now,
      },
      "task-intr": {
        id: "task-intr",
        parentId: "root",
        type: "page-gen",
        spec: { type: "page-gen", description: "中断页", acceptanceCriteria: [], inputs: {} },
        status: "interrupted",
        childIds: [],
        attempt: 1,
        createdAt: now,
        startedAt: now,
        completedAt: now,
      },
    },
  };
}

/** 参数化 batch 工厂（列表端点用：区分会话 + 状态）。 */
function makeSessionBatch(batchId: string, parentSessionId: string, status: TaskBatch["status"]): TaskBatch {
  const now = new Date().toISOString();
  return {
    _version: 1,
    batchId,
    userRequest: `请求-${batchId}`,
    parentSessionId,
    status,
    concurrency: 2,
    rootTaskId: "root",
    createdAt: now,
    updatedAt: now,
    traceId: `t_${batchId}`,
    tasks: {
      root: {
        id: "root",
        parentId: null,
        type: "page-gen",
        spec: { type: "page-gen", description: "根", acceptanceCriteria: [], inputs: {} },
        status: "running",
        childIds: ["task-1"],
        attempt: 0,
        createdAt: now,
      },
      "task-1": {
        id: "task-1",
        parentId: "root",
        type: "page-gen",
        spec: { type: "page-gen", description: "子任务", acceptanceCriteria: [], inputs: {} },
        status: status === "completed" ? "completed" : "running",
        childIds: [],
        attempt: 1,
        createdAt: now,
        startedAt: now,
      },
    },
  };
}

describe("Batch Query Routes (A)", () => {
  let app: Awaited<ReturnType<typeof buildServer>>;

  before(async () => {
    await fse.remove(DATA_DIR);
    await new TaskBatchService(DATA_DIR).writeBatch(USER, makeBatchFixture());
    app = buildServer();
    await app.ready();
  });

  after(async () => {
    await app.close();
    await fse.remove(DATA_DIR);
  });

  it("正常 batch → 200，计数对、任务树全（除 root 占位）", async () => {
    const res = await app.inject({ method: "GET", url: `/api/batches/${USER}/${BATCH_ID}` });
    assert.equal(res.statusCode, 200);
    const body = res.json() as {
      batchId: string;
      status: string;
      rootRequest: string;
      total: number;
      pending: number;
      running: number;
      completed: number;
      failed: number;
      tasks: Array<{ taskId: string; taskType: string; parentId: string | null; label: string; status: string }>;
    };
    assert.equal(body.batchId, BATCH_ID);
    assert.equal(body.status, "running");
    assert.equal(body.rootRequest, "生成 3 个数学页面");
    // root 占位不计入面板口径；计数按映射后四态（suspended→pending、interrupted→failed）
    assert.equal(body.total, 4);
    assert.equal(body.completed, 1);
    assert.equal(body.running, 1);
    assert.equal(body.pending, 1);
    assert.equal(body.failed, 1);
    assert.equal(body.tasks.length, 4);
    const ids = body.tasks.map((t) => t.taskId).sort();
    assert.deepEqual(ids, ["task-done", "task-intr", "task-run", "task-susp"]);
    const done = body.tasks.find((t) => t.taskId === "task-done");
    assert.equal(done?.label, "分数页");
    assert.equal(done?.taskType, "page-gen");
    assert.equal(done?.parentId, "root");
  });

  it("边缘态映射：suspended→pending、interrupted→failed", async () => {
    const res = await app.inject({ method: "GET", url: `/api/batches/${USER}/${BATCH_ID}` });
    const body = res.json() as {
      tasks: Array<{ taskId: string; status: string }>;
      pending: number;
      failed: number;
    };
    const byId = Object.fromEntries(body.tasks.map((t) => [t.taskId, t.status]));
    assert.equal(byId["task-susp"], "pending");
    assert.equal(byId["task-intr"], "failed");
    assert.equal(body.pending, 1);
    assert.equal(body.failed, 1);
  });

  it("待确认交接的查询结果包含等待原因", async () => {
    const batch = makeBatchFixture();
    batch._version = CURRENT_TASK_BATCH_VERSION;
    batch.batchId = "batch-handoff-wait";
    batch.tasks["task-susp"] = { ...batch.tasks["task-susp"], type: "main-agent",
      spec: { ...batch.tasks["task-susp"].spec, type: "main-agent" },
      handoff: { operationId: "op", state: "needs_user", reason: "存在引用" } };
    await new TaskBatchService(DATA_DIR).writeBatch(USER, batch);
    const res = await app.inject({ method: "GET", url: `/api/batches/${USER}/${batch.batchId}` });
    const body = res.json() as { tasks: Array<{ taskId: string; status: string; reportSummary?: string }> };
    const task = body.tasks.find((item) => item.taskId === "task-susp");
    assert.equal(task?.status, "pending");
    assert.match(task?.reportSummary ?? "", /等待用户处理.*存在引用/);
  });

  it("非法 userId → 400", async () => {
    const res = await app.inject({ method: "GET", url: `/api/batches/bad..path/${BATCH_ID}` });
    assert.equal(res.statusCode, 400);
  });

  it("非法 batchId → 400", async () => {
    const res = await app.inject({ method: "GET", url: `/api/batches/${USER}/evil` });
    assert.equal(res.statusCode, 400);
  });

  it("不存在的 batch → 404", async () => {
    const res = await app.inject({ method: "GET", url: `/api/batches/${USER}/batch-noexist0001` });
    assert.equal(res.statusCode, 404);
  });

  describe("GET /api/batches/:userId 会话列表（发起会话恢复下拉）", () => {
    const SA = "s_aaa_session";
    const SB = "s_bbb_session";

    interface ListRow {
      batch_id: string;
      status: string;
      root_request: string;
      total: number;
      pending: number;
      running: number;
      completed: number;
      failed: number;
      updated_at: string;
      parent_session_id: string;
    }

    before(async () => {
      const svc = new TaskBatchService(DATA_DIR);
      // 15ms 间隔写盘，让 updatedAt 可区分先后（列表按 updatedAt 倒序）。
      await svc.writeBatch(USER, makeSessionBatch("batch-list-a01", SA, "running"));
      await new Promise((r) => setTimeout(r, 15));
      await svc.writeBatch(USER, makeSessionBatch("batch-list-b01", SB, "running"));
      await new Promise((r) => setTimeout(r, 15));
      await svc.writeBatch(USER, makeSessionBatch("batch-list-c01", SA, "completed"));
    });

    it("无 sessionId → 全量列表（含发起会话 + 面板口径计数）", async () => {
      const res = await app.inject({ method: "GET", url: `/api/batches/${USER}` });
      assert.equal(res.statusCode, 200);
      const body = res.json() as { batches: ListRow[] };
      const byId = Object.fromEntries(body.batches.map((b) => [b.batch_id, b]));
      // 外层 fixture + 本组 3 个
      assert.ok(byId[BATCH_ID], "应含快照端点 fixture");
      for (const id of ["batch-list-a01", "batch-list-b01", "batch-list-c01"]) {
        assert.ok(byId[id], `应含 ${id}`);
      }
      const a = byId["batch-list-a01"];
      assert.equal(a.parent_session_id, SA);
      assert.equal(a.status, "running");
      assert.equal(a.root_request, "请求-batch-list-a01");
      // root 占位不计入；task-1 running
      assert.equal(a.total, 1);
      assert.equal(a.running, 1);
      const c = byId["batch-list-c01"];
      assert.equal(c.status, "completed");
      assert.equal(c.completed, 1);
    });

    it("?sessionId=SA → 只回该会话的，且最新在前", async () => {
      const res = await app.inject({ method: "GET", url: `/api/batches/${USER}?sessionId=${SA}` });
      assert.equal(res.statusCode, 200);
      const body = res.json() as { batches: ListRow[] };
      assert.equal(body.batches.length, 2);
      for (const b of body.batches) assert.equal(b.parent_session_id, SA);
      // c01 后写，排前面
      assert.equal(body.batches[0].batch_id, "batch-list-c01");
      assert.equal(body.batches[1].batch_id, "batch-list-a01");
    });

    it("非法 userId → 400", async () => {
      const res = await app.inject({ method: "GET", url: "/api/batches/bad..path" });
      assert.equal(res.statusCode, 400);
    });

    it("空用户 → 空列表（不 404）", async () => {
      const res = await app.inject({ method: "GET", url: "/api/batches/nobody-here-01" });
      assert.equal(res.statusCode, 200);
      assert.deepEqual(res.json(), { batches: [] });
    });
  });
});
