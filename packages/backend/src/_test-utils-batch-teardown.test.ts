/**
 * _test-utils-batch-teardown.test.ts — 收尾取消活批次的回归守卫。
 *
 * 背景（2026-10-16 实测）：真机用例断言失败/超时退出时不会取消底层批次，测试进程结束后
 * 批次仍在跑（同一 prebuild 在测试退出后 16 分钟里从 25完成/7运行 涨到 33完成/3运行）。
 * 修复：把「取消非终态批次」放进收尾公共路径（`removeDirWithRetry` → `cancelLiveBatchesInDataDir`）。
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { cancelLiveBatchesInDataDir } from "./_test-utils.js";
import { TaskBatchService } from "./services/task-batch-service.js";
import type { TaskBatch } from "@knowledge-world/shared";

const DIR = path.join(process.cwd(), `data-test-teardown-cancel-${process.pid}-${Date.now()}`);
const USER = "u1";

async function writeBatch(batchId: string, status: TaskBatch["status"], taskStatus: "running" | "completed"): Promise<void> {
  const now = new Date().toISOString();
  const batch: TaskBatch = {
    _version: 1,
    batchId,
    userRequest: "收尾取消测试",
    parentSessionId: "sess-1",
    status,
    concurrency: 1,
    rootTaskId: "root",
    tasks: {
      root: {
        id: "root",
        parentId: null,
        type: "page-gen",
        spec: { type: "page-gen", description: "d", acceptanceCriteria: [], inputs: {} },
        status: taskStatus,
        childIds: [],
        attempt: 0,
        createdAt: now,
      },
    },
    createdAt: now,
    updatedAt: now,
    traceId: "trace-1",
  };
  await new TaskBatchService(DIR).writeBatch(USER, batch);
}

describe("收尾：cancelLiveBatchesInDataDir", () => {
  beforeEach(async () => {
    await fse.remove(DIR);
    await fse.ensureDir(path.join(DIR, USER));
  });
  afterEach(async () => {
    await fse.remove(DIR);
  });

  it("非终态批次 → 取消（批 failed + 非终态任务 failed），并回报 batchId", async () => {
    await writeBatch("batch-running", "running", "running");

    const cancelled = await cancelLiveBatchesInDataDir(DIR);

    assert.deepEqual(cancelled, ["batch-running"], "应回报被取消的 batchId");
    const b = await new TaskBatchService(DIR).readBatch(USER, "batch-running");
    assert.equal(b.status, "failed", "批次应落 failed");
    assert.equal(b.tasks.root.status, "failed", "非终态任务应落 failed");
  });

  it("终态批次不动，也不出现在回报列表", async () => {
    await writeBatch("batch-done", "completed", "completed");

    const cancelled = await cancelLiveBatchesInDataDir(DIR);

    assert.deepEqual(cancelled, [], "终态批次不应被取消");
    const b = await new TaskBatchService(DIR).readBatch(USER, "batch-done");
    assert.equal(b.status, "completed", "终态批次状态不应被改写");
  });

  it("目录不存在 → 不抛异常、返回空数组（收尾不得因缺目录失败）", async () => {
    const cancelled = await cancelLiveBatchesInDataDir(path.join(DIR, "not-exist"));
    assert.deepEqual(cancelled, []);
  });
});
