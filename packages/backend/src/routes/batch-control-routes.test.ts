/**
 * batch-control-routes.test.ts — 批次控制端点测试（S12b）。
 *
 * 覆盖：
 * - token guard（无 token 403 / 错 token 403 / DEBUG_TOKEN 未设 403）
 * - 参数校验（非法 userId/batchId/taskId 400）
 * - pause/resume/step：设 control flag（找不到运行中批次 404）
 * - rerun：把 completed 改回 pending（清 result/时间戳，attempt+1）+ 找不到 task 400 +
 *   非 completed/failed 状态 400 + 批次未运行时返回 warning
 */

import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import Fastify from "fastify";
import { TaskBatchService } from "../services/task-batch-service.js";
import type { TaskBatch } from "@knowledge-world/shared";
import { batchControlRoutes } from "./batch-control-routes.js";
import {
  createBatchControl,
  deleteBatchControl,
  __clearBatchControlRegistryForTests,
} from "../agents/orchestrator/batch-control.js";

const TOKEN = "test-batch-control-token-xyz";
const DATA_DIR = "./data-test-batch-control-routes";

function buildServer() {
  const app = Fastify();
  void app.register(batchControlRoutes, { token: TOKEN, dataDir: DATA_DIR });
  return app;
}

/** 造一个含 completed 子任务的 batch fixture，用于 rerun 测试。 */
function makeBatchFixture(batchId: string): TaskBatch {
  const now = new Date().toISOString();
  return {
    _version: 1,
    batchId,
    userRequest: "测试批次",
    parentSessionId: "s_test",
    status: "running",
    concurrency: 1,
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
        childIds: ["task-done", "task-pending"],
        attempt: 0,
        createdAt: now,
      },
      "task-done": {
        id: "task-done",
        parentId: "root",
        type: "explore",
        spec: { type: "explore", description: "已完成", acceptanceCriteria: [], inputs: { nodeId: "n1" } },
        status: "completed",
        childIds: [],
        attempt: 1,
        createdAt: now,
        startedAt: now,
        completedAt: now,
        result: {
          status: "completed",
          report: "探索报告",
          artifacts: { updatedNodeIds: [], files: [] },
          metrics: { steps: 2, durationMs: 500 },
        },
      },
      "task-pending": {
        id: "task-pending",
        parentId: "root",
        type: "explore",
        spec: { type: "explore", description: "待跑", acceptanceCriteria: [], inputs: { nodeId: "n2" } },
        status: "pending",
        childIds: [],
        attempt: 0,
        createdAt: now,
      },
    },
  };
}

describe("Batch Control Routes — token guard (S12b)", () => {
  let app: Awaited<ReturnType<typeof buildServer>>;
  before(async () => {
    await fse.remove(DATA_DIR);
    app = buildServer();
    await app.ready();
  });
  after(async () => {
    await app.close();
    await fse.remove(DATA_DIR);
  });

  it("无 token 返回 403", async () => {
    const res = await app.inject({ method: "POST", url: "/api/debug/batch-control/u1/batch-test/pause" });
    assert.equal(res.statusCode, 403);
  });

  it("错 token 返回 403", async () => {
    const res = await app.inject({ method: "POST", url: "/api/debug/batch-control/u1/batch-test/pause?token=wrong" });
    assert.equal(res.statusCode, 403);
  });

  it("DEBUG_TOKEN 未设时 403（默认关闭）", async () => {
    const app2 = Fastify();
    void app2.register(batchControlRoutes, { token: undefined });
    await app2.ready();
    const res = await app2.inject({ method: "POST", url: "/api/debug/batch-control/u1/batch-test/pause" });
    assert.equal(res.statusCode, 403);
    await app2.close();
  });
});

describe("Batch Control Routes — 参数校验 (S12b)", () => {
  let app: Awaited<ReturnType<typeof buildServer>>;
  before(async () => {
    await fse.remove(DATA_DIR);
    app = buildServer();
    await app.ready();
  });
  after(async () => {
    await app.close();
    await fse.remove(DATA_DIR);
  });

  it("非法 userId 返回 400", async () => {
    const res = await app.inject({ method: "POST", url: `/api/debug/batch-control/bad..path/batch-test/pause?token=${TOKEN}` });
    assert.equal(res.statusCode, 400);
  });

  it("非法 batchId 返回 400", async () => {
    const res = await app.inject({ method: "POST", url: `/api/debug/batch-control/u1/bad..batch/pause?token=${TOKEN}` });
    assert.equal(res.statusCode, 400);
  });

  it("非法 taskId 返回 400（rerun）", async () => {
    const res = await app.inject({ method: "POST", url: `/api/debug/batch-control/u1/batch-test/rerun/bad..task?token=${TOKEN}` });
    assert.equal(res.statusCode, 400);
  });
});

describe("Batch Control Routes — pause/resume/step (S12b)", () => {
  let app: Awaited<ReturnType<typeof buildServer>>;
  const batchId = "batch-ctrl-test";

  beforeEach(async () => {
    __clearBatchControlRegistryForTests();
    await fse.remove(DATA_DIR);
    app = buildServer();
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
    await fse.remove(DATA_DIR);
    __clearBatchControlRegistryForTests();
  });

  it("pause：运行中批次设 paused flag", async () => {
    const ctrl = createBatchControl(batchId);
    assert.equal(ctrl.isPaused(), false);

    const res = await app.inject({ method: "POST", url: `/api/debug/batch-control/u1/${batchId}/pause?token=${TOKEN}` });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().paused, true);
    assert.equal(ctrl.isPaused(), true, "端点应设 paused=true");
  });

  it("resume：清除 paused flag", async () => {
    const ctrl = createBatchControl(batchId);
    ctrl.setPaused(true);

    const res = await app.inject({ method: "POST", url: `/api/debug/batch-control/u1/${batchId}/resume?token=${TOKEN}` });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().paused, false);
    assert.equal(ctrl.isPaused(), false, "端点应清除 paused");
  });

  it("step：暂停态下 stepOnce 设 stepRequested", async () => {
    const ctrl = createBatchControl(batchId);
    ctrl.setPaused(true);

    const res = await app.inject({ method: "POST", url: `/api/debug/batch-control/u1/${batchId}/step?token=${TOKEN}` });
    assert.equal(res.statusCode, 200);
    // stepOnce 后 isPaused 第一次返回 false（消费 stepRequested）
    assert.equal(ctrl.isPaused(), false, "stepOnce 应放行一轮");
    assert.equal(ctrl.isPaused(), true, "放行一轮后回暂停");
  });

  it("pause 找不到运行中批次（无 control）返回 404", async () => {
    // 不创建 control，模拟批次未运行
    const res = await app.inject({ method: "POST", url: `/api/debug/batch-control/u1/batch-notrunning/pause?token=${TOKEN}` });
    assert.equal(res.statusCode, 404);
    assert.ok(res.json().error.includes("未在运行"));
  });

  it("step 找不到运行中批次返回 404", async () => {
    const res = await app.inject({ method: "POST", url: `/api/debug/batch-control/u1/batch-notrunning/step?token=${TOKEN}` });
    assert.equal(res.statusCode, 404);
  });

  it("resume 找不到运行中批次返回 404", async () => {
    const res = await app.inject({ method: "POST", url: `/api/debug/batch-control/u1/batch-notrunning/resume?token=${TOKEN}` });
    assert.equal(res.statusCode, 404);
  });
});

describe("Batch Control Routes — rerun (S12b)", () => {
  let app: Awaited<ReturnType<typeof buildServer>>;
  const userId = "uctrl";
  const batchId = "batch-rerun-test";

  beforeEach(async () => {
    __clearBatchControlRegistryForTests();
    await fse.remove(DATA_DIR);
    // 写一个含 completed 子任务的 batch
    const taskService = new TaskBatchService(DATA_DIR);
    await taskService.writeBatch(userId, makeBatchFixture(batchId));
    app = buildServer();
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
    await fse.remove(DATA_DIR);
    __clearBatchControlRegistryForTests();
  });

  it("rerun：把 completed 节点改回 pending（清 result/时间戳，attempt+1）", async () => {
    const res = await app.inject({ method: "POST", url: `/api/debug/batch-control/${userId}/${batchId}/rerun/task-done?token=${TOKEN}` });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.rerun, true);

    // 读盘验证改盘结果
    const taskService = new TaskBatchService(DATA_DIR);
    const batch = await taskService.readBatch(userId, batchId);
    const task = batch.tasks["task-done"];
    assert.equal(task.status, "pending", "应回 pending");
    assert.equal(task.result, undefined, "旧 result 应被清除");
    assert.equal(task.startedAt, undefined, "startedAt 应被清除");
    assert.equal(task.completedAt, undefined, "completedAt 应被清除");
    assert.equal(task.attempt, 2, "attempt 应 +1（原 1 → 2）");
    assert.equal(batch.status, "running", "批次应标 running");
  });

  it("rerun：批次未运行时返回 warning（control 不存在）", async () => {
    // 不创建 control（批次未运行）
    const res = await app.inject({ method: "POST", url: `/api/debug/batch-control/${userId}/${batchId}/rerun/task-done?token=${TOKEN}` });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.rerun, true);
    assert.ok(body.warning, "应有 warning 字段");
    assert.ok(body.warning.includes("重新触发"), "warning 应提示需重新触发");
  });

  it("rerun：批次运行中时无 warning（control 存在）", async () => {
    createBatchControl(batchId); // 模拟批次运行中
    const res = await app.inject({ method: "POST", url: `/api/debug/batch-control/${userId}/${batchId}/rerun/task-done?token=${TOKEN}` });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.rerun, true);
    assert.equal(body.warning, undefined, "批次运行中不应有 warning");
    deleteBatchControl(batchId);
  });

  it("rerun：task 不存在返回 400", async () => {
    const res = await app.inject({ method: "POST", url: `/api/debug/batch-control/${userId}/${batchId}/rerun/no-such-task?token=${TOKEN}` });
    assert.equal(res.statusCode, 400);
    assert.ok(res.json().error.includes("不存在"));
  });

  it("rerun：非 completed/failed 状态返回 400", async () => {
    // task-pending 是 pending 状态，不可重跑
    const res = await app.inject({ method: "POST", url: `/api/debug/batch-control/${userId}/${batchId}/rerun/task-pending?token=${TOKEN}` });
    assert.equal(res.statusCode, 400);
    assert.ok(res.json().error.includes("仅 completed/failed 可重跑"));
  });

  it("rerun：batch 不存在返回 400（readBatch 抛错）", async () => {
    const res = await app.inject({ method: "POST", url: `/api/debug/batch-control/${userId}/batch-notexist/rerun/task-done?token=${TOKEN}` });
    assert.equal(res.statusCode, 400);
  });
});
