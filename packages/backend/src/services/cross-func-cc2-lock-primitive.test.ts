/**
 * 交叉功能测试 CC2 — withWriteLockTimed 锁原语：超时 / 入队 / holder 记录
 *
 * 守护不变式：方案 B 的并发控制原语必须正确实现「等待期超时放弃」，且：
 *   1. 超时放弃者从不持锁（不脏写），且不影响其他等待者获取锁。
 *   2. 队列 FIFO：多个等待者按到达顺序依次获得锁，无重叠。
 *   3. getLockHolder 在持锁期间记录 holderId，释放后清除。
 *   4. 超时抛 LockAcquireTimeoutError，携带 userId / waitMs / holder 信息。
 *   5. 持有期无超时：抢到锁后 fn 跑多久都不被中断。
 *
 * 这是纯原语测试（不涉及 chat/git/route），直接验证 MapService 锁内部。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../_test-utils.js";
import assert from "node:assert/strict";
import path from "node:path";
import { MapService, LockAcquireTimeoutError } from "./map-service.js";

const TEST_DIR = path.join(process.cwd(), "data-test", "cross-func-cc2-lock-primitive");

describe("CC2 withWriteLockTimed primitive", () => {
  let service: MapService;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    service = new MapService(TEST_DIR);
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("timed-out waiter never held the lock and does not corrupt serialization", async () => {
    await service.initUser("user1", [{ id: "math", label: "数学" }]);

    let holderRelease: (() => void) | null = null;
    const holderDone = new Promise<void>((r) => { holderRelease = r; });

    const intervals: { start: number; end: number; id: number }[] = [];

    // Holder: grabs lock, holds until we release it, then records interval.
    const holderP = service.withWriteLock("user1", async () => {
      const start = Date.now();
      await holderDone;
      const end = Date.now();
      intervals.push({ start, end, id: 0 });
    });

    // Waiter A: 50ms timeout — should time out because holder still holds.
    const aStart = Date.now();
    const aResult = service.withWriteLockTimed("user1", async () => {
      intervals.push({ start: Date.now(), end: Date.now(), id: 1 });
    }, { timeoutMs: 50, holderId: "session-A" });
    await assert.rejects(aResult, (err: unknown) => {
      assert.ok(err instanceof LockAcquireTimeoutError, "should be LockAcquireTimeoutError");
      assert.equal(err.userId, "user1");
      assert.equal(err.waitMs, 50);
      return true;
    });
    const aElapsed = Date.now() - aStart;
    assert.ok(aElapsed >= 45 && aElapsed < 500, `A should time out near 50ms, got ${aElapsed}ms`);

    // Waiter B: no timeout — should block until holder releases, then acquire.
    const bP = service.withWriteLock("user1", async () => {
      intervals.push({ start: Date.now(), end: Date.now(), id: 2 });
    });

    // A timed out and never held the lock. Release holder — B should then run.
    holderRelease!();
    await Promise.all([holderP, bP]);

    // Only holder(0) and B(2) ever ran — A(1) never acquired.
    const ids = intervals.map(i => i.id).sort();
    assert.deepEqual(ids, [0, 2], "A (timed-out) never ran its fn");
  });

  it("FIFO queue: multiple waiters acquire in arrival order, no overlap", async () => {
    await service.initUser("user1", [{ id: "math", label: "数学" }]);

    const order: number[] = [];
    let releaseHolder: (() => void) | null = null;
    const holderGate = new Promise<void>((r) => { releaseHolder = r; });

    // Holder holds until gate opens.
    const holderP = service.withWriteLock("user1", async () => {
      await holderGate;
      order.push(0);
    });

    // Three waiters arrive in order 1, 2, 3, each records when it runs.
    const run = (id: number) => service.withWriteLockTimed("user1", async () => {
      order.push(id);
      await new Promise<void>((r) => setTimeout(r, 15));
    }, { timeoutMs: 2000, holderId: `s-${id}` });

    const ps = [run(1), run(2), run(3)];
    await new Promise<void>((r) => setTimeout(r, 20)); // ensure all enqueued
    releaseHolder!();
    await Promise.all([holderP, ...ps]);

    assert.deepEqual(order, [0, 1, 2, 3], "waiters must acquire in FIFO order");
  });

  it("getLockHolder reflects current holder during hold, null when free", async () => {
    await service.initUser("user1", [{ id: "math", label: "数学" }]);

    assert.equal(service.getLockHolder("user1"), null, "no holder when free");

    let release: (() => void) | null = null;
    const gate = new Promise<void>((r) => { release = r; });

    const holderP = service.withWriteLockTimed("user1", async () => {
      const h = service.getLockHolder("user1");
      assert.ok(h, "holder recorded during hold");
      assert.equal(h!.sessionId, "session-X");
      assert.equal(h!.acquiredAt <= Date.now(), true);
      await gate;
    }, { timeoutMs: 5000, holderId: "session-X" });

    await new Promise<void>((r) => setTimeout(r, 10));
    const mid = service.getLockHolder("user1");
    assert.equal(mid?.sessionId, "session-X", "holder visible from outside during hold");

    release!();
    await holderP;

    assert.equal(service.getLockHolder("user1"), null, "holder cleared after release");
  });

  it("acquired lock has no execution timeout — long fn runs to completion", async () => {
    await service.initUser("user1", [{ id: "math", label: "数学" }]);

    // Short wait timeout, but once acquired, fn sleeps 200ms (well past timeout).
    // If execution were also time-bounded, this would throw. It must succeed.
    const result = await service.withWriteLockTimed("user1", async () => {
      await new Promise<void>((r) => setTimeout(r, 200));
      return "done";
    }, { timeoutMs: 30, holderId: "s-long" });
    assert.equal(result, "done");
  });

  it("reentrant nested call runs without re-acquiring (no self-deadlock)", async () => {
    await service.initUser("user1", [{ id: "math", label: "数学" }]);

    const result = await service.withWriteLock("user1", async () => {
      // Nested call from same async context — must run directly, not enqueue.
      return service.withWriteLock("user1", async () => "nested-ok");
    });
    assert.equal(result, "nested-ok");
  });
});
