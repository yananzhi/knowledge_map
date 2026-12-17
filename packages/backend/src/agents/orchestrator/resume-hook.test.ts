/**
 * resume-hook.test.ts — resumeAllBatches 入口健壮性单测（S10b）。
 *
 * 不直接 import server-main.ts / index.ts（入口文件顶层 await createApp + listen，
 * import 即触发监听，无法单测）。改为测 resumeAllBatches 本身的遍历 + 隔离 + 快速返回
 * 语义——这是 app.ready hook `void resumeAllBatches(...)` fire-and-forget 的内部保证。
 *
 * 验证（T3）：
 * - 遍历 data/ 下所有含 tasks/ 子目录的用户，无 tasks/ 的跳过
 * - 单用户失败（无 LLM api_key）logWarn 跳过不抛，不影响其他用户
 * - 调用快速返回（fire-and-forget：无 api_key 立即跳过，不长时间阻塞 app.ready）
 *
 * 不 mock 核心业务逻辑（resumeUserBatches 真跑），只控制数据目录边界
 * （造无 api_key 的用户 → resumeUserBatches 在 api_key guard 处 return，不调 LLM）。
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { resumeAllBatches } from "./resume.js";
import { TaskBatchService } from "../../services/task-batch-service.js";
import { removeDirWithRetry } from "../../_test-utils.js";
import { CURRENT_TASK_BATCH_VERSION } from "@knowledge-world/shared";
import type { TaskBatch } from "@knowledge-world/shared";

const TEST_DIR = path.join(process.cwd(), `data-test-resume-hook-${process.pid}-${Date.now()}`);

/** 造一个含 interrupted batch 的用户 tasks 目录（无 config.json → 无 api_key → resumeUserBatches 跳过） */
async function writeUserWithInterruptedBatch(userId: string): Promise<void> {
  const tasksDir = path.join(TEST_DIR, userId, "tasks");
  await fse.ensureDir(tasksDir);
  const now = new Date().toISOString();
  const batch: TaskBatch = {
    _version: CURRENT_TASK_BATCH_VERSION,
    batchId: `batch-${userId}`,
    userRequest: "test",
    parentSessionId: "sess",
    status: "running",
    concurrency: 1,
    rootTaskId: "root",
    tasks: {
      root: {
        id: "root", parentId: null, type: "explore",
        spec: { type: "explore", description: "test", acceptanceCriteria: [], inputs: {} },
        status: "running", childIds: ["t1"], attempt: 0, createdAt: now,
      },
      t1: {
        id: "t1", parentId: "root", type: "explore",
        spec: { type: "explore", description: "test", acceptanceCriteria: [], inputs: { nodeId: "n" } },
        status: "running", childIds: [], attempt: 0, createdAt: now, startedAt: now,
      },
    },
    createdAt: now, updatedAt: now, traceId: "t",
  };
  const taskService = new TaskBatchService(TEST_DIR);
  await taskService.writeBatch(userId, batch);
}

/** 造一个无 tasks/ 子目录的用户（应被 resumeAllBatches 跳过） */
async function writeUserWithoutTasks(userId: string): Promise<void> {
  await fse.ensureDir(path.join(TEST_DIR, userId, "config.json").replace("config.json", ""));
  await fse.writeJson(path.join(TEST_DIR, userId, "config.json"), {});
}

describe("resumeAllBatches (S10b hook 健壮性)", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("T3: 遍历含 tasks/ 的用户 + 跳过无 tasks/ 的用户 + 无 api_key 不抛不阻塞", async () => {
    // u1/u2 有 interrupted batch 但无 config（无 api_key，resumeUserBatches logWarn 跳过）
    await writeUserWithInterruptedBatch("u1");
    await writeUserWithInterruptedBatch("u2");
    // u3 无 tasks 目录（应被跳过）
    await writeUserWithoutTasks("u3");
    // u4 连目录都不算（放个文件确保 readdir 过滤 isDirectory）
    await fse.writeFile(path.join(TEST_DIR, "stray-file.txt"), "not a user dir");

    // resumeAllBatches 应：
    // 1. 遍历 u1/u2（含 tasks/），u3 无 tasks 跳过，stray-file 非目录跳过
    // 2. u1/u2 无 api_key → resumeUserBatches logWarn 跳过（不调 LLM）
    // 3. 全程不抛（fire-and-forget 语义的内部保证）
    // 4. 快速返回（无 api_key 立即跳过，不等 LLM）
    const start = Date.now();
    await assert.doesNotReject(
      resumeAllBatches(TEST_DIR),
      "resumeAllBatches 不应抛（fire-and-forget 内部 try/catch 兜底）",
    );
    const elapsed = Date.now() - start;

    // 无 api_key 不派发，但仍扫描并记录中断状态，后续配置恢复时可继续。
    const taskService = new TaskBatchService(TEST_DIR);
    const u1Batch = await taskService.readBatch("u1", "batch-u1");
    assert.equal(u1Batch.status, "running", "u1 无 api_key 应被跳过，batch 保持 running");
    assert.equal(u1Batch.tasks["t1"].status, "interrupted", "u1 t1 应记录为已中断");

    // 快速返回：无 LLM 调用，应在很短时间内完成（fire-and-forget 不阻塞语义）
    // 给宽松上限（fs 操作 + readdir），主要验证不长时间阻塞
    assert.ok(
      elapsed < 5000,
      `resumeAllBatches 应快速返回（无 api_key 跳过），实际 ${elapsed}ms`,
    );
  });
});
