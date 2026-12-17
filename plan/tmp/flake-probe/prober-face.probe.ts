/**
 * prober-face.probe.ts — 临时诊断探针（面 A / 面 B 分类打点）。
 *
 * 目的：区分 task-batch-concurrency 的两个潜在 flake 面——
 *   面 A：writer 侧 rename EPERM（实测观测到的红面）
 *   面 B：prober 裸读自身抛 EPERM/ENOENT → 被计入 tornReads → test:113 假阳性
 * 负载与断言方向与原测试一致，额外按 err.name:err.code 分类统计，并始终打印 PROBE_SUMMARY。
 *
 * 运行方式（**必须先拷进 backend 包内**，否则裸 specifier `@knowledge-world/shared` 从
 * 仓库根的 node_modules 链接解析会报 ERR_PACKAGE_PATH_NOT_EXPORTED）：
 *   cp plan/tmp/flake-probe/prober-face.probe.ts packages/backend/src/services/
 *   cd packages/backend
 *   node --import tsx --test src/services/prober-face.probe.ts
 *   # 放大：用 plan/tmp/flake-probe/repro.mjs --file src/services/prober-face.probe.ts --copies 10 --rounds 3
 *   # 跑完记得删除包内副本（.probe.ts 不在 *.test.ts glob 内，不会被套件误跑）
 *
 * 2026-09-15 实测（修复后代码，10 份并发 × 3 轮 = 30 个进程，约 4000 次探测读）：
 *   proberErrCodes 全为 {}、tornReads 全 0、probeOk 126~153/进程 → **面 B 零暴露**。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { TaskBatchService } from "./task-batch-service.js";
import { CURRENT_TASK_BATCH_VERSION, type TaskBatch } from "@knowledge-world/shared";
import { removeDirWithRetry } from "../_test-utils.js";

const TEST_DIR = path.join(process.cwd(), `data-test-batch-probe-${process.pid}-${Date.now()}`);
const USER_ID = "u1";
const BATCH_ID = "batch-conc";
const TASK_COUNT = 20;
const WRITERS = 4;
const OPS_PER_WRITER = 50;

function concBatch(): TaskBatch {
  const tasks: TaskBatch["tasks"] = {};
  for (let i = 0; i < TASK_COUNT; i++) {
    const id = `task-${i}`;
    tasks[id] = {
      id, parentId: null, type: "explore",
      spec: { type: "explore", description: "d", acceptanceCriteria: [], inputs: {} },
      status: "pending", childIds: [], attempt: 0,
      createdAt: "2026-07-27T00:00:00.000Z",
    };
  }
  return {
    _version: CURRENT_TASK_BATCH_VERSION,
    batchId: BATCH_ID,
    userRequest: "concurrency probe",
    parentSessionId: "sess-1",
    status: "running",
    concurrency: 2,
    rootTaskId: "task-0",
    tasks,
    createdAt: "2026-07-27T00:00:00.000Z",
    updatedAt: "2026-07-27T00:00:00.000Z",
    traceId: "t-1",
  } as TaskBatch;
}

describe("PROBE task-batch concurrency", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await new TaskBatchService(TEST_DIR).writeBatch(USER_ID, concBatch());
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("PROBE: prober/writer error code census", async () => {
    const batchPath = path.join(TEST_DIR, USER_ID, "tasks", `${BATCH_ID}.json`);
    const proberErrCodes: Record<string, number> = {};
    const writerErrCodes: Record<string, number> = {};
    let tornReads = 0;
    let stopProbe = false;
    let probeOk = 0;

    const prober = (async () => {
      while (!stopProbe) {
        try {
          JSON.parse(await fse.readFile(batchPath, "utf-8"));
          probeOk++;
        } catch (err) {
          const e = err as NodeJS.ErrnoException;
          const key = `${e.name}:${e.code ?? "-"}`;
          proberErrCodes[key] = (proberErrCodes[key] ?? 0) + 1;
          tornReads++;
        }
        await new Promise((r) => setTimeout(r, 5));
      }
    })();

    const writer = async (wi: number) => {
      const service = new TaskBatchService(TEST_DIR);
      for (let k = 0; k < OPS_PER_WRITER; k++) {
        const n = (wi * OPS_PER_WRITER + k) % TASK_COUNT;
        const taskId = `task-${n}`;
        try {
          await service.withBatchWrite(USER_ID, BATCH_ID, async () => {
            const batch = await service.readBatch(USER_ID, BATCH_ID);
            await new Promise((r) => setImmediate(r));
            batch.tasks[taskId] = { ...batch.tasks[taskId], attempt: batch.tasks[taskId].attempt + 1 };
            await service.writeBatch(USER_ID, batch);
          });
        } catch (err) {
          const e = err as NodeJS.ErrnoException;
          const key = `${e.name}:${e.code ?? "-"}`;
          writerErrCodes[key] = (writerErrCodes[key] ?? 0) + 1;
          throw err;
        }
      }
    };
    let writerError: unknown = null;
    const startedAt = Date.now();
    try {
      await Promise.all([writer(0), writer(1), writer(2), writer(3)]);
    } catch (err) {
      writerError = err;
    } finally {
      stopProbe = true;
    }
    await prober;
    console.log(`PROBE_SUMMARY ${JSON.stringify({
      pid: process.pid,
      wallMs: Date.now() - startedAt,
      writerFailed: writerError !== null,
      writerErrCodes,
      tornReads,
      proberErrCodes,
      probeOk,
    })}`);
    if (writerError === null) {
      assert.equal(tornReads, 0, `torn read ${tornReads} times`);
    }
  });
});
