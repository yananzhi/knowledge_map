/**
 * bfix-isolation-review.test.ts (services) — TaskBatch B-fix 隔离评审 TDD。
 * 覆盖：边界/异常/类型/状态/并发/不一致中与 task-batch-service 相关的怀疑点。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { TaskBatchService } from "./task-batch-service.js";
import { CURRENT_TASK_BATCH_VERSION, type TaskBatch } from "@knowledge-world/shared";
import { removeDirWithRetry } from "../_test-utils.js";

const TEST_DIR = path.join(process.cwd(), `data-test-bfix-svc-${process.pid}-${Date.now()}`);
const USER_ID = "u1";

function minBatch(batchId: string, overrides: Partial<TaskBatch> = {}): TaskBatch {
  return {
    _version: CURRENT_TASK_BATCH_VERSION,
    batchId,
    userRequest: "isolation review",
    parentSessionId: "sess-1",
    status: "running",
    concurrency: 2,
    rootTaskId: "root",
    tasks: {
      root: {
        id: "root",
        parentId: null,
        type: "explore",
        spec: { type: "explore", description: "d", acceptanceCriteria: [], inputs: {} },
        status: "running",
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

describe("bfix isolation (services)", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("SVC-1 边界/类型安全：batchId 含路径穿越应被拒绝（../、/、\\)", async () => {
    const svc = new TaskBatchService(TEST_DIR);
    await assert.rejects(() => svc.writeBatch(USER_ID, minBatch("../evil")), /batchId|traversal|Invalid/i);
    await assert.rejects(() => svc.writeBatch(USER_ID, minBatch("a/b")), /batchId|traversal|Invalid/i);
    await assert.rejects(() => svc.readBatch(USER_ID, "../evil"), /batchId|traversal|Invalid|不存在/i);
  });

  it("SVC-2 并发/边界：lockFor 对同目录不同字符串应归一（trailing sep 共享同一把锁）", async () => {
    const mod = await import("./task-batch-service.js") as unknown as Record<string, unknown>;
    const lockForForTests = mod.__lockForForTests as ((dataDir: string, batchId: string) => unknown) | undefined;
    assert.ok(lockForForTests, "task-batch-service 应导出 __lockForForTests 供隔离评审");
    const a = lockForForTests(TEST_DIR, "batch-x");
    const b = lockForForTests(TEST_DIR + path.sep, "batch-x");
    assert.equal(a, b, "同目录不同字符串应命中同一把锁（需 path.resolve 归一）");
  });

  it("SVC-3 边界/状态：tmp 残留无害 + 下次写覆盖清理 + list 忽略 .tmp", async () => {
    const svc = new TaskBatchService(TEST_DIR);
    await svc.writeBatch(USER_ID, minBatch("batch-tmp"));
    const finalPath = path.join(TEST_DIR, USER_ID, "tasks", "batch-tmp.json");
    const tmpPath = `${finalPath}.tmp`;
    // 模拟崩溃残留：手写垃圾 .tmp
    await fse.writeFile(tmpPath, "{torn", "utf-8");
    const listed = await svc.listBatches(USER_ID);
    assert.ok(!listed.includes("batch-tmp.tmp") && !listed.some((x) => x.endsWith(".tmp")), "listBatches 应忽略 .tmp");
    // 读者仍看到完整版
    const read = await svc.readBatch(USER_ID, "batch-tmp");
    assert.equal(read.batchId, "batch-tmp");
    // 下次写覆盖即清理
    await svc.writeBatch(USER_ID, minBatch("batch-tmp"));
    assert.equal(await fse.pathExists(tmpPath), false, "成功 rename 后 .tmp 不应残留");
  });

  it("SVC-4 并发：同 key 复用同一把锁，不同 batch 互不阻塞（Map 常驻 per spec §3.3）", async () => {
    const mod = await import("./task-batch-service.js") as unknown as Record<string, unknown>;
    const lockForForTests = mod.__lockForForTests as ((dataDir: string, batchId: string) => unknown) | undefined;
    assert.ok(lockForForTests);
    const l1 = lockForForTests(TEST_DIR, "batch-a");
    const l2 = lockForForTests(TEST_DIR, "batch-a");
    const l3 = lockForForTests(TEST_DIR, "batch-b");
    assert.equal(l1, l2, "同 batch 应复用同一把锁");
    assert.notEqual(l1, l3, "不同 batch 应不同锁（并行不互斥）");
  });

  it("SVC-5 并发/边界：scanForResume 全量扫描（20 批次）不应触发 10s 锁超时", async () => {
    const svc = new TaskBatchService(TEST_DIR);
    for (let i = 0; i < 20; i++) {
      await svc.writeBatch(USER_ID, minBatch(`batch-scan-${i}`));
    }
    const results = await svc.scanForResume(USER_ID);
    assert.equal(results.length, 20);
  });

  it("SVC-6 并发：跨实例同 batch 串行（lost update 不丢，呼应 §8 门）", async () => {
    const svc0 = new TaskBatchService(TEST_DIR);
    await svc0.writeBatch(USER_ID, minBatch("batch-ser", {
      tasks: {
        root: {
          id: "root", parentId: null, type: "explore",
          spec: { type: "explore", description: "d", acceptanceCriteria: [], inputs: {} },
          status: "running", childIds: ["t"], attempt: 0, createdAt: "2026-07-27T00:00:00.000Z",
        },
        t: {
          id: "t", parentId: "root", type: "explore",
          spec: { type: "explore", description: "d", acceptanceCriteria: [], inputs: {} },
          status: "pending", childIds: [], attempt: 0, createdAt: "2026-07-27T00:00:00.000Z",
        },
      },
    }));
    const N = 10;
    await Promise.all(Array.from({ length: N }, async () => {
      const svc = new TaskBatchService(TEST_DIR);
      await svc.withBatchWrite(USER_ID, "batch-ser", async () => {
        const b = await svc.readBatch(USER_ID, "batch-ser");
        await new Promise((r) => setImmediate(r));
        b.tasks["t"] = { ...b.tasks["t"], attempt: b.tasks["t"].attempt + 1 };
        await svc.writeBatch(USER_ID, b);
      });
    }));
    const fin = await svc0.readBatch(USER_ID, "batch-ser");
    assert.equal(fin.tasks["t"].attempt, N);
  });

  it("SVC-7 并发/状态：同 dataDir 同 batchId 不同 userId → 不同文件但同锁（过串行安全）", async () => {
    const svc = new TaskBatchService(TEST_DIR);
    await svc.writeBatch("u1", minBatch("batch-shared"));
    await svc.writeBatch("u2", minBatch("batch-shared"));
    const b1 = await svc.readBatch("u1", "batch-shared");
    const b2 = await svc.readBatch("u2", "batch-shared");
    assert.equal(b1.batchId, "batch-shared");
    assert.equal(b2.batchId, "batch-shared");
    // 文件隔离：改 u1 不影响 u2
    await svc.withBatchWrite("u1", "batch-shared", async () => {
      const b = await svc.readBatch("u1", "batch-shared");
      b.userRequest = "u1-modified";
      await svc.writeBatch("u1", b);
    });
    const b2After = await svc.readBatch("u2", "batch-shared");
    assert.equal(b2After.userRequest, "isolation review", "不同 user 同 batchId 文件应隔离");
  });
});
