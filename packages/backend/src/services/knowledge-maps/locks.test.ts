import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { withCatalogLock, withMapLock, withMapLocks } from "./locks.js";

const ROOT = "data-test-multi-map-locks";
const USER = "default";

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
}

function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function withDeadline<T>(promise: Promise<T>, ms = 2000): Promise<T> {
  return Promise.race([
    promise,
    sleep(ms).then(() => {
      throw new Error(`deadlock/timeout after ${ms}ms`);
    }),
  ]);
}

describe("knowledge-maps/locks", () => {
  it("同一地图的临界区串行执行", async () => {
    const events: string[] = [];
    const gate = deferred();
    const first = withMapLock(ROOT, USER, "map-a", async () => {
      events.push("a-start");
      await gate.promise;
      events.push("a-end");
    });
    const second = withMapLock(ROOT, USER, "map-a", async () => {
      events.push("b-start");
      events.push("b-end");
    });

    await sleep(20);
    assert.deepEqual(events, ["a-start"], "第二个任务必须等第一个释放");
    gate.resolve();
    await withDeadline(Promise.all([first, second]));
    assert.deepEqual(events, ["a-start", "a-end", "b-start", "b-end"]);
  });

  it("不同地图的锁互不阻塞", async () => {
    const gateA = deferred();
    const acquiredB = deferred();
    const a = withMapLock(ROOT, USER, "map-a", async () => {
      await gateA.promise;
    });
    const b = withMapLock(ROOT, USER, "map-b", async () => {
      acquiredB.resolve();
    });

    await withDeadline(acquiredB.promise, 500);
    gateA.resolve();
    await withDeadline(Promise.all([a, b]));
  });

  it("多地图锁按 ID 排序取得：A→B 与 B→A 不死锁", async () => {
    const order: string[] = [];
    const t1 = withMapLocks(ROOT, USER, ["map-b", "map-a"], async () => {
      order.push("t1");
    });
    const t2 = withMapLocks(ROOT, USER, ["map-a", "map-b"], async () => {
      order.push("t2");
    });

    await withDeadline(Promise.all([t1, t2]));
    assert.deepEqual(order, ["t1", "t2"]);
  });

  it("重复 ID 只取一次锁（不会自锁）", async () => {
    let ran = false;
    await withDeadline(
      withMapLocks(ROOT, USER, ["map-a", "map-a", "map-a"], async () => {
        ran = true;
      }),
      500,
    );
    assert.equal(ran, true);
  });

  it("前一个任务抛错不阻断后续任务", async () => {
    const events: string[] = [];
    const failing = withMapLock(ROOT, USER, "map-fail", async () => {
      events.push("fail");
      throw new Error("boom");
    });
    const next = withMapLock(ROOT, USER, "map-fail", async () => {
      events.push("next");
    });

    await assert.rejects(() => withDeadline(failing), /boom/);
    await withDeadline(next);
    assert.deepEqual(events, ["fail", "next"]);
  });

  it("清单锁按数据空间串行", async () => {
    const log: string[] = [];
    const gate = deferred();
    const first = withCatalogLock(ROOT, async () => {
      log.push("first-start");
      await gate.promise;
      log.push("first-end");
    });
    const second = withCatalogLock(ROOT, async () => {
      log.push("second");
    });
    await sleep(20);
    assert.deepEqual(log, ["first-start"]);
    gate.resolve();
    await withDeadline(Promise.all([first, second]));
    assert.deepEqual(log, ["first-start", "first-end", "second"]);
  });
});
