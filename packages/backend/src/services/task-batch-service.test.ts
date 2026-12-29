/**
 * task-batch-service.test.ts — TaskBatchService 读写 + resume 扫描单测（S5）。
 *
 * 用临时目录 + removeDirWithRetry，覆盖：readBatch/writeBatch round-trip +
 * listBatches + updateTaskStatus + scanForResume（running→interrupted/pending派发/
 * completed跳过/failed不重派）+ schema 校验拒绝非法 + 不可读批次跳过。
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { TaskBatchService } from "./task-batch-service.js";
import { CURRENT_TASK_BATCH_VERSION, type TaskBatch } from "@knowledge-world/shared";
import { removeDirWithRetry } from "../_test-utils.js";

const TEST_DIR = path.join(process.cwd(), `data-test-task-batch-${process.pid}-${Date.now()}`);
const USER_ID = "u1";

function minBatch(batchId: string, overrides: Partial<TaskBatch> = {}): TaskBatch {
  return {
    _version: CURRENT_TASK_BATCH_VERSION,
    batchId,
    userRequest: "生成 3 个页面",
    parentSessionId: "sess-1",
    status: "running",
    concurrency: 2,
    rootTaskId: "task-1",
    tasks: {
      "task-1": {
        id: "task-1",
        parentId: null,
        type: "explore",
        spec: { type: "explore", description: "d", acceptanceCriteria: [], inputs: {} },
        status: "pending",
        childIds: [],
        attempt: 0,
        createdAt: "2026-07-27T00:00:00.000Z",
      },
    },
    createdAt: "2026-07-27T00:00:00.000Z",
    updatedAt: "2026-07-27T00:00:00.000Z",
    traceId: "t-1",
    ...overrides,
  } as TaskBatch;
}

describe("TaskBatchService (S5)", () => {
  let service: TaskBatchService;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    service = new TaskBatchService(TEST_DIR);
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("writeBatch + readBatch round-trip", async () => {
    const batch = minBatch("b1");
    await service.writeBatch(USER_ID, batch);
    const read = await service.readBatch(USER_ID, "b1");
    assert.equal(read.batchId, "b1");
    assert.equal(read.tasks["task-1"].type, "explore");
    // writeBatch 更新 updatedAt（覆盖为新 ISO 字符串）
    assert.ok(typeof read.updatedAt === "string" && read.updatedAt.length > 0);
    assert.ok(!Number.isNaN(Date.parse(read.updatedAt)), "updatedAt 应是合法 ISO 时间");
    // _version 保留
    assert.equal(read._version, CURRENT_TASK_BATCH_VERSION);
  });

  it("读取 v1 后升级到 v2，写回后交接状态可持久化", async () => {
    const legacy = { ...minBatch("b-legacy"), _version: 1 };
    const dir = path.join(TEST_DIR, USER_ID, "tasks");
    await fse.ensureDir(dir);
    await fse.writeJson(path.join(dir, "b-legacy.json"), legacy);
    const batch = await service.readBatch(USER_ID, "b-legacy");
    assert.equal(batch._version, 2);
    assert.equal((await fse.readJson(path.join(dir, "b-legacy.json")))._version, 1);
    batch.tasks["task-1"] = {
      ...batch.tasks["task-1"], type: "main-agent",
      spec: { ...batch.tasks["task-1"].spec, type: "main-agent" },
      handoff: { operationId: "b-legacy/task-1", state: "running", attemptId: "a1" },
    };
    await service.writeBatch(USER_ID, batch);
    const restored = await service.readBatch(USER_ID, "b-legacy");
    assert.deepEqual(restored.tasks["task-1"].handoff, batch.tasks["task-1"].handoff);
    assert.equal((await fse.readJson(path.join(dir, "b-legacy.json")))._version, 2);
  });

  it("未知未来版本被拒绝且原文件不被覆盖", async () => {
    const dir = path.join(TEST_DIR, USER_ID, "tasks");
    const file = path.join(dir, "b-future.json");
    await fse.ensureDir(dir);
    const future = { ...minBatch("b-future"), _version: 999, future: "preserve" };
    await fse.writeJson(file, future);
    await assert.rejects(() => service.readBatch(USER_ID, "b-future"));
    assert.deepEqual(await fse.readJson(file), future);
  });

  it("重启扫描不得把执行中的主 Agent 交接自动重派", async () => {
    const batch = minBatch("b-handoff");
    batch.tasks["task-1"] = {
      ...batch.tasks["task-1"], type: "main-agent", status: "running",
      spec: { ...batch.tasks["task-1"].spec, type: "main-agent" },
      handoff: { operationId: "b-handoff/task-1", state: "running", attemptId: "attempt-1" },
    };
    await service.writeBatch(USER_ID, batch);
    const scan = await service.scanForResume(USER_ID);
    assert.ok(!scan[0].tasksToResume.includes("task-1"));
    const task = (await service.readBatch(USER_ID, "b-handoff")).tasks["task-1"];
    assert.equal(task.status, "suspended");
    assert.equal(task.handoff?.state, "uncertain");
    await service.scanForResume(USER_ID);
    assert.equal((await service.readBatch(USER_ID, "b-handoff")).tasks["task-1"].handoff?.state, "uncertain");
  });

  it("重启扫描保留交接的退避截止时间与等待用户状态", async () => {
    const batch = minBatch("b-waiting");
    const base = batch.tasks["task-1"];
    batch.tasks["task-1"] = { ...base, type: "main-agent", status: "suspended", spec: { ...base.spec, type: "main-agent" },
      handoff: { operationId: "b-waiting/task-1", state: "retry_wait", attemptId: "a1", nextAttemptAt: "2099-01-01T00:00:00.000Z" } };
    batch.tasks.confirm = { ...base, id: "confirm", type: "main-agent", status: "suspended", spec: { ...base.spec, type: "main-agent" },
      handoff: { operationId: "b-waiting/confirm", state: "needs_user", reason: "等待确认" } };
    await service.writeBatch(USER_ID, batch);
    await service.scanForResume(USER_ID);
    const restored = await service.readBatch(USER_ID, "b-waiting");
    assert.equal(restored.tasks["task-1"].handoff?.nextAttemptAt, "2099-01-01T00:00:00.000Z");
    assert.equal(restored.tasks["task-1"].status, "suspended");
    assert.equal(restored.tasks.confirm.handoff?.state, "needs_user");
  });

  it("writeBatch 校验 _version（非法版本拒绝）", async () => {
    const bad = minBatch("b2", { _version: 99 as never });
    await assert.rejects(() => service.writeBatch(USER_ID, bad));
  });

  it("readBatch 不存在 → 抛错", async () => {
    await assert.rejects(
      () => service.readBatch(USER_ID, "nonexistent"),
      /TaskBatch 不存在/,
    );
  });

  it("readBatch 对从未写过的缺失批次快速失败（不白等读重试预算）", async () => {
    const started = Date.now();
    await assert.rejects(
      () => service.readBatch(USER_ID, "never-written-batch"),
      /TaskBatch 不存在/,
    );
    assert.ok(Date.now() - started < 500, "无近期写入活动时 ENOENT 不得进入重试等待");
  });

  it("readBatch 在写入窗口的瞬时 ENOENT 上重试并恢复（近期写入活动闸门）", async () => {
    const batchId = "b-window";
    await service.writeBatch(USER_ID, minBatch(batchId));
    const file = path.join(TEST_DIR, USER_ID, "tasks", `${batchId}.json`);
    await fse.remove(file); // 模拟 rename 窗口：刚写过，短暂读不到
    const restore = setTimeout(() => {
      void service.writeBatch(USER_ID, minBatch(batchId)).catch(() => undefined);
    }, 80);
    try {
      const read = await service.readBatch(USER_ID, batchId);
      assert.equal(read.batchId, batchId);
    } finally {
      clearTimeout(restore);
    }
  });

  it("listBatches 列出所有批次（不读内容）", async () => {
    await service.writeBatch(USER_ID, minBatch("b1"));
    await service.writeBatch(USER_ID, minBatch("b2"));
    const list = await service.listBatches(USER_ID);
    assert.deepEqual(list.sort(), ["b1", "b2"]);
  });

  it("listBatches 空目录 → []", async () => {
    const list = await service.listBatches(USER_ID);
    assert.deepEqual(list, []);
  });

  it("C4-G0: listBatches 排除 *.prebuild.json sidecar（非批次文件）", async () => {
    await service.writeBatch(USER_ID, minBatch("b1"));
    const tasksDir = path.join(TEST_DIR, USER_ID, "tasks");
    await fse.writeJson(path.join(tasksDir, "b1.prebuild.json"), { plan_id: "p", scope: "full", slots: [] });
    const list = await service.listBatches(USER_ID);
    assert.deepEqual(list, ["b1"], "sidecar 不得冒充 batch id");
  });

  it("updateTaskStatus 读-改-写", async () => {
    await service.writeBatch(USER_ID, minBatch("b1"));
    const updated = await service.updateTaskStatus(USER_ID, "b1", "task-1", "completed", {
      completedAt: "2026-07-27T00:01:00.000Z",
      result: {
        status: "completed",
        report: "done",
        artifacts: { updatedNodeIds: [], files: [] },
        metrics: { steps: 1, durationMs: 100 },
      },
    });
    assert.equal(updated.tasks["task-1"].status, "completed");
    assert.equal(updated.tasks["task-1"].result?.report, "done");
    // 落盘验证
    const read = await service.readBatch(USER_ID, "b1");
    assert.equal(read.tasks["task-1"].status, "completed");
  });

  it("updateTaskStatus 不存在 task → 抛错", async () => {
    await service.writeBatch(USER_ID, minBatch("b1"));
    await assert.rejects(
      () => service.updateTaskStatus(USER_ID, "b1", "no-such-task", "completed"),
      /Task 不存在/,
    );
  });

  it("scanForResume：running→interrupted + pending 派发 + completed 跳过", async () => {
    await service.writeBatch(USER_ID, minBatch("b1", {
      status: "running",
      tasks: {
        "t-running": { id: "t-running", parentId: null, type: "review", spec: { type: "review", description: "d", acceptanceCriteria: [], inputs: {} }, status: "running", childIds: [], attempt: 0, createdAt: "2026-07-27T00:00:00.000Z" },
        "t-pending": { id: "t-pending", parentId: null, type: "review", spec: { type: "review", description: "d", acceptanceCriteria: [], inputs: {} }, status: "pending", childIds: [], attempt: 0, createdAt: "2026-07-27T00:00:00.000Z" },
        "t-done": { id: "t-done", parentId: null, type: "review", spec: { type: "review", description: "d", acceptanceCriteria: [], inputs: {} }, status: "completed", childIds: [], attempt: 0, createdAt: "2026-07-27T00:00:00.000Z", result: { status: "completed", report: "ok", artifacts: { updatedNodeIds: [], files: [] }, metrics: { steps: 1, durationMs: 10 } } },
      } as TaskBatch["tasks"],
    }));

    const results = await service.scanForResume(USER_ID);
    assert.equal(results.length, 1);
    assert.equal(results[0].batchId, "b1");
    assert.deepEqual(results[0].tasksToResume.sort(), ["t-pending", "t-running"]);

    // 落盘验证：running→interrupted
    const read = await service.readBatch(USER_ID, "b1");
    assert.equal(read.tasks["t-running"].status, "interrupted");
    assert.equal(read.tasks["t-pending"].status, "pending"); // pending 不变
    assert.equal(read.tasks["t-done"].status, "completed"); // completed 不变
  });

  it("scanForResume：suspended→interrupted", async () => {
    await service.writeBatch(USER_ID, minBatch("b1", {
      tasks: {
        "t-susp": { id: "t-susp", parentId: null, type: "explore", spec: { type: "explore", description: "d", acceptanceCriteria: [], inputs: {} }, status: "suspended", childIds: [], attempt: 0, createdAt: "2026-07-27T00:00:00.000Z" },
      } as TaskBatch["tasks"],
    }));
    const results = await service.scanForResume(USER_ID);
    assert.deepEqual(results[0].tasksToResume, ["t-susp"]);
    const read = await service.readBatch(USER_ID, "b1");
    assert.equal(read.tasks["t-susp"].status, "interrupted");
  });

  it("scanForResume：completed 批次跳过", async () => {
    await service.writeBatch(USER_ID, minBatch("b1", { status: "completed" }));
    const results = await service.scanForResume(USER_ID);
    assert.equal(results.length, 0);
  });

  it("scanForResume：failed/interrupted 节点不重派", async () => {
    await service.writeBatch(USER_ID, minBatch("b1", {
      tasks: {
        "t-failed": { id: "t-failed", parentId: null, type: "explore", spec: { type: "explore", description: "d", acceptanceCriteria: [], inputs: {} }, status: "failed", childIds: [], attempt: 1, createdAt: "2026-07-27T00:00:00.000Z" },
        "t-interrupted": { id: "t-interrupted", parentId: null, type: "explore", spec: { type: "explore", description: "d", acceptanceCriteria: [], inputs: {} }, status: "interrupted", childIds: [], attempt: 1, createdAt: "2026-07-27T00:00:00.000Z" },
      } as TaskBatch["tasks"],
    }));
    const results = await service.scanForResume(USER_ID);
    // failed/interrupted 不在 tasksToResume 里
    assert.equal(results[0].tasksToResume.length, 0);
  });

  it("scanForResume：不可读批次跳过不阻断", async () => {
    // 写一个合法批次 + 一个损坏 JSON 文件
    await service.writeBatch(USER_ID, minBatch("b1"));
    const tasksDir = path.join(TEST_DIR, USER_ID, "tasks");
    await fse.writeFile(path.join(tasksDir, "corrupt.json"), "{ broken json");
    const results = await service.scanForResume(USER_ID);
    // 合法批次正常返回，损坏批次跳过
    assert.equal(results.length, 1);
    assert.equal(results[0].batchId, "b1");
  });

  it("M8 S-N1：listBatches 排除 terminal-reported marker（旁路文件不得冒充批次）", async () => {
    await service.writeBatch(USER_ID, minBatch("b1"));
    const tasksDir = path.join(TEST_DIR, USER_ID, "tasks");
    await fse.writeJson(path.join(tasksDir, "b1.terminal-reported.json"), {
      ver: 1, batchId: "b1", channel: "push", reportedAt: new Date().toISOString(),
    });
    assert.deepEqual(await service.listBatches(USER_ID), ["b1"]);
  });

  // -------------------------------------------------------------------------
  // S8a：并发写不丢更新（per-batch 写锁）
  // -------------------------------------------------------------------------

  /** 造一个含 N 个 pending task 的 batch，供并发 updateTaskStatus 用 */
  function batchWithTasks(batchId: string, taskIds: string[]): TaskBatch {
    const tasks: TaskBatch["tasks"] = {};
    for (const id of taskIds) {
      tasks[id] = {
        id, parentId: null, type: "explore",
        spec: { type: "explore", description: "d", acceptanceCriteria: [], inputs: {} },
        status: "pending", childIds: [], attempt: 0,
        createdAt: "2026-07-27T00:00:00.000Z",
      };
    }
    return { ...minBatch(batchId), rootTaskId: taskIds[0] ?? "root", tasks };
  }

  it("S8a T1：并发 updateTaskStatus 改不同 task → 全部生效不丢", async () => {
    const taskIds = ["t1", "t2", "t3", "t4", "t5"];
    await service.writeBatch(USER_ID, batchWithTasks("b-conc", taskIds));

    // 5 个并发 updateTaskStatus，各自改不同 task
    await Promise.all(taskIds.map(id =>
      service.updateTaskStatus(USER_ID, "b-conc", id, "completed", {
        completedAt: "2026-07-27T00:01:00.000Z",
        result: {
          status: "completed", report: `report-${id}`,
          artifacts: { updatedNodeIds: [], files: [] },
          metrics: { steps: 1, durationMs: 10 },
        },
      }),
    ));

    const read = await service.readBatch(USER_ID, "b-conc");
    for (const id of taskIds) {
      assert.equal(read.tasks[id].status, "completed", `${id} 应 completed`);
      assert.equal(read.tasks[id].result?.report, `report-${id}`, `${id} 的 report 应保留`);
    }
  });

  it("S8a T2：并发 updateTaskStatus 改同一 task 不同字段 → 串行无丢失", async () => {
    await service.writeBatch(USER_ID, batchWithTasks("b-same", ["shared"]));

    // 5 个并发都对 shared task 做读-改-写，各自把 attempt +1（基于读到的值）
    let maxInFlight = 0;
    let inFlight = 0;
    await Promise.all(Array.from({ length: 5 }, async (_, i) => {
      return service.withBatchWrite(USER_ID, "b-same", async () => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        const batch = await service.readBatch(USER_ID, "b-same");
        const task = batch.tasks["shared"];
        batch.tasks["shared"] = { ...task, attempt: task.attempt + 1 };
        // 微延迟放大竞态窗口
        await new Promise(r => setTimeout(r, 5));
        await service.writeBatch(USER_ID, batch);
        inFlight--;
      });
    }));

    const read = await service.readBatch(USER_ID, "b-same");
    assert.equal(read.tasks["shared"].attempt, 5, "5 次各 +1 应累计到 5（无丢失）");
    assert.equal(maxInFlight, 1, "同 batch 写应串行（maxInFlight===1）");
  });

  it("S8a T3：withBatchWrite 临界区内 read-modify-write 原子可见", async () => {
    await service.writeBatch(USER_ID, batchWithTasks("b-atom", ["x"]));

    // 两个并发：A 把 x 改 completed，B 在 A 之后读应看到 completed（FIFO）
    let bSawCompleted = false;
    const [a, b] = await Promise.all([
      service.withBatchWrite(USER_ID, "b-atom", async () => {
        const batch = await service.readBatch(USER_ID, "b-atom");
        batch.tasks["x"] = { ...batch.tasks["x"], status: "completed" };
        await new Promise(r => setTimeout(r, 10));
        await service.writeBatch(USER_ID, batch);
      }),
      service.withBatchWrite(USER_ID, "b-atom", async () => {
        const batch = await service.readBatch(USER_ID, "b-atom");
        if (batch.tasks["x"].status === "completed") bSawCompleted = true;
        await service.writeBatch(USER_ID, batch);
      }),
    ]);
    await a; await b;
    assert.equal(bSawCompleted, true, "B（FIFO 后）应看到 A 的 completed 写入");
  });
});
