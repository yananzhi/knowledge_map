import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  LockManager,
  assertHeld,
  currentTxContext,
  type LockRequest,
  type TxContext,
} from "./lock-manager.js";
import { makeLockKey, toScopeKey } from "./scope-key.js";
import { DynamicLockError, MapBusyError } from "./errors.js";

const gateA = makeLockKey("gate", "map-a", "");
const gateB = makeLockKey("gate", "map-b", "");
const idA = makeLockKey("identity", "map-a", "node-x");
const fileA = makeLockKey("file", "map-a", "node.json");

function req(key: ReturnType<typeof makeLockKey>, mode: "shared" | "exclusive"): LockRequest {
  return { key, mode };
}

describe("T10 hierarchical lock manager", () => {
  it("allows concurrent shared holders and blocks exclusive until all release", async () => {
    const lm = new LockManager();
    let active = 0;
    let maxActive = 0;
    let exclusiveStarted = false;
    const order: string[] = [];

    await Promise.all([
      lm.withLocks([req(gateA, "shared")], {}, async () => {
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise((r) => setTimeout(r, 25));
        active--;
        order.push("shared1");
      }),
      lm.withLocks([req(gateA, "shared")], {}, async () => {
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise((r) => setTimeout(r, 25));
        active--;
        order.push("shared2");
      }),
      lm.withLocks([req(gateA, "exclusive")], {}, async () => {
        exclusiveStarted = true;
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise((r) => setTimeout(r, 5));
        active--;
        order.push("exclusive");
      }),
    ]);
    assert.equal(maxActive, 2, "two shared holders should overlap");
    assert.equal(exclusiveStarted, true);
    assert.equal(order.at(-1), "exclusive");
  });

  it("gives a queued exclusive writer priority over later shared requests", async () => {
    const lm = new LockManager();
    const order: string[] = [];
    let releaseHolder!: () => void;
    const holderReady = new Promise<void>((resolve) => {
      releaseHolder = resolve;
    });

    const holder = lm.withLocks([req(gateA, "shared")], { label: "holder" }, async () => {
      order.push("holder-start");
      await holderReady;
      order.push("holder-end");
    });

    let exclusiveQueued!: () => void;
    const exclusiveArrived = new Promise<void>((resolve) => {
      exclusiveQueued = resolve;
    });
    const exclusive = lm.withLocks([req(gateA, "exclusive")], { label: "exclusive" }, async () => {
      order.push("exclusive");
      exclusiveQueued();
      await new Promise((r) => setTimeout(r, 20));
    });

    await new Promise((r) => setTimeout(r, 10));
    const shared = lm.withLocks([req(gateA, "shared")], { label: "shared" }, async () => {
      order.push("shared");
    });

    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(order, ["holder-start"]);
    releaseHolder();
    await Promise.all([holder, exclusive, shared]);
    await exclusiveArrived;
    assert.deepEqual(order, ["holder-start", "holder-end", "exclusive", "shared"]);
    assert.equal(lm.snapshot().length, 0);
  });

  it("acquires multiple keys in global level order regardless of request order", async () => {
    const lm = new LockManager();
    const acquired: string[] = [];
    const first = lm.withLocks([req(gateA, "exclusive"), req(idA, "exclusive")], {}, async (ctx) => {
      acquired.push(...ctx.held.keys());
      await new Promise((r) => setTimeout(r, 10));
    });
    const second = lm.withLocks([req(idA, "shared"), req(gateA, "shared")], {}, async (ctx) => {
      acquired.push(...ctx.held.keys());
    });
    await Promise.all([first, second]);
    assert.equal(acquired.length, 4);
    // gate < identity; identity holder must never be acquired before gate in the first tx.
    assert.ok(acquired[0]!.startsWith("gate"));
    assert.ok(acquired[1]!.startsWith("identity"));
  });

  it("rejects with MAP_BUSY on deadline timeout and removes the waiter", async () => {
    const lm = new LockManager();
    let release!: () => void;
    const ready = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holder = lm.withLocks([req(gateA, "exclusive")], {}, async () => {
      await ready;
    });
    await new Promise((r) => setTimeout(r, 5));

    const started = Date.now();
    await assert.rejects(
      () => lm.withLocks([req(gateA, "exclusive")], { timeoutMs: 40 }, async () => undefined),
      (err: unknown) => {
        assert.ok(err instanceof MapBusyError);
        assert.equal(err.code, "MAP_BUSY");
        assert.equal(err.reason, "queue_timeout");
        assert.equal(err.retryable, true);
        return true;
      },
    );
    assert.ok(Date.now() - started >= 30);
    assert.equal(lm.snapshot()[0]?.waiting.length, 0);

    release();
    await holder;
    const after = await lm.withLocks([req(gateA, "exclusive")], { timeoutMs: 100 }, async () => "acquired");
    assert.equal(after, "acquired");
  });

  it("abort while queued removes waiter and releases earlier acquired keys", async () => {
    const lm = new LockManager();
    let release!: () => void;
    const ready = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holder = lm.withLocks([req(gateB, "exclusive")], {}, async () => {
      await ready;
    });
    await new Promise((r) => setTimeout(r, 5));

    const controller = new AbortController();
    let entered = false;
    const waiter = lm.withLocks(
      [req(gateA, "exclusive"), req(gateB, "exclusive")],
      { signal: controller.signal, timeoutMs: 5_000 },
      async () => {
        entered = true;
      },
    );
    // Let it acquire gateA and park on gateB.
    await new Promise((r) => setTimeout(r, 15));
    controller.abort();
    await assert.rejects(() => waiter, (err: unknown) => {
      assert.ok(err instanceof MapBusyError);
      assert.equal(err.reason, "aborted");
      return true;
    });
    assert.equal(entered, false);
    // gateA must have been released even though gateB was never acquired.
    const got = await lm.withLocks([req(gateA, "exclusive")], { timeoutMs: 100 }, async () => "ok");
    assert.equal(got, "ok");
    release();
    await holder;
  });

  it("rejects undeclared nested locks and dead-context reuse", async () => {
    const lm = new LockManager();
    let deadCallbackError: unknown = null;

    await lm.withLocks([req(gateA, "shared")], {}, async (ctx) => {
      // Declared key/mode is allowed reentrantly.
      const value = await lm.withLocks([req(gateA, "shared")], {}, async () => "nested-ok");
      assert.equal(value, "nested-ok");
      // Shared -> exclusive upgrade is forbidden.
      await assert.rejects(
        () => lm.withLocks([req(gateA, "exclusive")], {}, async () => undefined),
        (err: unknown) => err instanceof DynamicLockError,
      );
      // Dynamic (undeclared) key is forbidden.
      await assert.rejects(
        () => lm.withLocks([req(fileA, "shared")], {}, async () => undefined),
        (err: unknown) => err instanceof DynamicLockError,
      );
      assertHeld([gateA], "shared");
      assert.equal(currentTxContext()?.txId, ctx.txId);

      // Background resource created inside the tx outlives the callback: must be rejected.
      void new Promise<void>((resolve) => {
        setTimeout(() => {
          try {
            assertHeld([gateA], "shared");
          } catch (err) {
            deadCallbackError = err;
          }
          resolve();
        }, 30);
      });
    });

    await new Promise((r) => setTimeout(r, 60));
    assert.ok(deadCallbackError, "background callback should observe dead context");
    assert.ok(deadCallbackError instanceof Error);
    assert.match(String((deadCallbackError as { code?: string }).code), /TX_CONTEXT_DEAD/);
  });

  it("treats case/separator aliases as the same lock scope", async () => {
    const lm = new LockManager();
    const physical = toScopeKey("C:\\Data\\Maps\\MapA");
    const alias = toScopeKey("c:/data/maps/mapa");
    const key1 = makeLockKey("gate", physical, "");
    const key2 = makeLockKey("gate", alias, "");
    assert.equal(physical, alias);

    let release!: () => void;
    const ready = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holder = lm.withLocks([req(key1, "exclusive")], {}, async () => {
      await ready;
    });
    let aliasEntered = false;
    const blocked = lm.withLocks([req(key2, "shared")], {}, async () => {
      aliasEntered = true;
    });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(aliasEntered, false, "alias must be blocked by the canonical key");
    release();
    await Promise.all([holder, blocked]);
    assert.equal(aliasEntered, true);
  });

  it("records trace entries with wait/hold stats", async () => {
    const lm = new LockManager();
    let release!: () => void;
    const ready = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holder = lm.withLocks([req(gateA, "exclusive")], { label: "h" }, async () => {
      await ready;
    });
    const waited = lm.withLocks([req(gateA, "exclusive")], { label: "w" }, async () => undefined);
    await new Promise((r) => setTimeout(r, 10));
    release();
    await Promise.all([holder, waited]);
    const trace = lm.snapshotTrace();
    assert.ok(trace.some((t) => t.label === "w" && t.waitMs >= 5 && t.outcome === "ok"));
  });
});
