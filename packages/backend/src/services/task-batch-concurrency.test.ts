/**
 * task-batch-concurrency.test.ts — TaskBatch 跨实例并发写复现测试（B-fix TDD 先红）。
 *
 * 事故：batch-68480_ab7lkk.json torn write（position 3216 拼接缝）。
 * 约束：docs/架构/TaskBatch并发与状态机设计.md §8。
 *
 * - 4 个不同 TaskBatchService 实例（模拟 orchestrator/工具/prebuild/cancel 各持一把的现状）
 *   并发 read-modify-write 同一 batch 文件；
 * - 写者每次把轮转到的 task attempt+1（丢更新检测：终值必须 = 总次数）；
 * - 探测器并发裸读原始文件 JSON.parse（torn 检测：零 parse 错误）。
 * 修前必红其一（torn 或丢更新）；修后 3 遍全绿才算过。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { TaskBatchService } from "./task-batch-service.js";
import { CURRENT_TASK_BATCH_VERSION, type TaskBatch } from "@knowledge-world/shared";
import { removeDirWithRetry } from "../_test-utils.js";

const TEST_DIR = path.join(process.cwd(), `data-test-batch-conc-${process.pid}-${Date.now()}`);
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
    userRequest: "并发复现",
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

describe("TaskBatch cross-instance concurrent write", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await new TaskBatchService(TEST_DIR).writeBatch(USER_ID, concBatch());
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("多实例交错写：文件永远可 parse + attempt 计数不丢", async () => {
    const batchPath = path.join(TEST_DIR, USER_ID, "tasks", `${BATCH_ID}.json`);
    let tornReads = 0;
    let ioExhausted = 0;
    let stopProbe = false;

    // 探测器：裸读原始字节（绕过 service，模拟 debug 面板/外部读），torn 即计数。
    // 轮询间隔 5ms（生产 debug 轮询秒级；setImmediate tight loop 在 Windows 上自己就会制造 EPERM 假阳性）。
    //
    // Windows 假阳性修正：读侧遭遇 EPERM/EBUSY/EACCES/ENOENT 是瞬时占锁（写侧 rename
    // 中途/杀软扫描），重试即愈，绝不能计为 torn——torn（JSON 半截）是确定性的，
    // 重试多少次都 parse 失败。旧实现把任何读错都计 torn，高负载下随机红。
    const TRANSIENT_READ_CODES = new Set(["EPERM", "EBUSY", "EACCES", "ENOENT"]);
    async function probeOnce(): Promise<"ok" | "torn" | "io-exhausted"> {
      let lastErr: unknown = null;
      for (let attempt = 0; attempt < 10; attempt++) {
        let raw: string;
        try {
          raw = await fse.readFile(batchPath, "utf-8");
        } catch (err) {
          if (TRANSIENT_READ_CODES.has((err as NodeJS.ErrnoException).code ?? "")) {
            lastErr = err;
            await new Promise((r) => setTimeout(r, 10));
            continue;
          }
          throw err;
        }
        try {
          JSON.parse(raw);
          return "ok";
        } catch {
          return "torn";
        }
      }
      throw lastErr instanceof Error ? lastErr : new Error(`probe IO 重试耗尽: ${String(lastErr)}`);
    }
    const prober = (async () => {
      while (!stopProbe) {
        try {
          const verdict = await probeOnce();
          if (verdict === "torn") {
            tornReads++;
            if (tornReads <= 2) {
              const raw = await fse.readFile(batchPath, "utf-8").catch(() => "<unreadable>");
              console.log(`TORN SAMPLE len=${raw.length} tail=${JSON.stringify(raw.slice(-120))}`);
            }
          }
        } catch (err) {
          // 瞬时 IO 重试 10 次（100ms）仍失败：记数不断言吞掉，单独成项红。
          ioExhausted++;
          if (ioExhausted <= 2) {
            console.log(`PROBE IO EXHAUSTED err=${String(err).slice(0, 160)}`);
          }
        }
        await new Promise((r) => setTimeout(r, 5));
      }
    })();

    // 4 个不同实例并发 read-modify-write（每个 op 把轮转 task attempt+1）
    let opSeq = 0;
    const writer = async (wi: number) => {
      const service = new TaskBatchService(TEST_DIR);
      for (let k = 0; k < OPS_PER_WRITER; k++) {
        const n = (opSeq + wi * OPS_PER_WRITER + k) % TASK_COUNT;
        const taskId = `task-${n}`;
        await service.withBatchWrite(USER_ID, BATCH_ID, async () => {
          const batch = await service.readBatch(USER_ID, BATCH_ID);
          // 加宽竞态窗口（模拟慢改；修后锁串行化，此行无害）
          await new Promise((r) => setImmediate(r));
          batch.tasks[taskId] = { ...batch.tasks[taskId], attempt: batch.tasks[taskId].attempt + 1 };
          await service.writeBatch(USER_ID, batch);
        });
      }
    };
    opSeq = 0;
    let writerError: unknown = null;
    try {
      await Promise.all([writer(0), writer(1), writer(2), writer(3)]);
    } catch (err) {
      writerError = err;
    } finally {
      stopProbe = true;
    }
    await prober;
    assert.equal(writerError, null, `写者抛错（含 torn 读）: ${writerError instanceof Error ? JSON.stringify({ code: (writerError as { code?: unknown }).code, syscall: (writerError as { syscall?: unknown }).syscall, message: writerError.message.slice(0, 300) }) : String(writerError)}`);

    assert.equal(tornReads, 0, `torn read ${tornReads} 次（原子写缺失）`);
    assert.equal(ioExhausted, 0, `probe 瞬时 IO 重试耗尽 ${ioExhausted} 次（机器被极端挤占或真故障，见 PROBE IO 日志）`);
    const final = await new TaskBatchService(TEST_DIR).readBatch(USER_ID, BATCH_ID);
    const total = Object.values(final.tasks).reduce((s, t) => s + t.attempt, 0);
    assert.equal(total, WRITERS * OPS_PER_WRITER, `丢更新：期望 ${WRITERS * OPS_PER_WRITER}，实际 ${total}`);
  });
});
