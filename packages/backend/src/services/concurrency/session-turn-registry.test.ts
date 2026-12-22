import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { SessionTurnRegistry } from "./session-turn-registry.js";
import { LockAcquireTimeoutError } from "./write-lock.js";

describe("SessionTurnRegistry (stage 4 session placeholder)", () => {
  let registry: SessionTurnRegistry;

  beforeEach(() => {
    registry = new SessionTurnRegistry();
  });

  it("serializes one session FIFO and allows different sessions to run concurrently", async () => {
    const a = await registry.acquire({ userId: "u1", sessionId: "s1" });
    const b = await registry.acquire({ userId: "u1", sessionId: "s2" });
    assert.notEqual(a.key, b.key);
    assert.equal(registry.state("u1", "s1").holder?.turnId, a.turnId);
    assert.equal(registry.state("u1", "s2").holder?.turnId, b.turnId);

    const order: string[] = [];
    let queuedHolder: string | null = null;
    const second = registry.acquire({
      userId: "u1",
      sessionId: "s1",
      onQueued: (holder) => {
        queuedHolder = holder.sessionId;
      },
    });
    const third = registry.acquire({ userId: "u1", sessionId: "s1" });
    second.then(() => order.push("second"));
    third.then(() => order.push("third"));
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(queuedHolder, "s1");
    assert.equal(registry.state("u1", "s1").queueLength, 2);
    assert.deepEqual(order, []);

    a.release();
    const secondLease = await second;
    assert.deepEqual(order, ["second"]);
    assert.equal(registry.state("u1", "s1").holder?.turnId, secondLease.turnId);
    secondLease.release();
    const thirdLease = await third;
    assert.deepEqual(order, ["second", "third"]);
    thirdLease.release();
    assert.equal(registry.state("u1", "s1").holder, null);
    b.release();
  });

  it("aborts a queued waiter without consuming the slot and grants the next waiter", async () => {
    const holder = await registry.acquire({ userId: "u1", sessionId: "s1" });
    const controller = new AbortController();
    const aborted = registry.acquire({
      userId: "u1",
      sessionId: "s1",
      signal: controller.signal,
    });
    const next = registry.acquire({ userId: "u1", sessionId: "s1" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort();
    await assert.rejects(
      aborted,
      (err: unknown) => err instanceof Error && err.name === "AbortError",
    );
    assert.equal(registry.state("u1", "s1").queueLength, 1);
    holder.release();
    const nextLease = await next;
    assert.equal(registry.state("u1", "s1").holder?.turnId, nextLease.turnId);
    nextLease.release();
  });

  it("times out a queued waiter with LockAcquireTimeoutError and holder info", async () => {
    const holder = await registry.acquire({ userId: "u1", sessionId: "s1" });
    await assert.rejects(
      registry.acquire({ userId: "u1", sessionId: "s1", timeoutMs: 25 }),
      (err: unknown) => {
        assert.ok(err instanceof LockAcquireTimeoutError);
        assert.equal(err.holder?.sessionId, "s1");
        assert.ok(err.waitMs >= 0);
        return true;
      },
    );
    assert.equal(registry.state("u1", "s1").queueLength, 0);
    holder.release();
  });

  it("tryClaim is non-blocking and stale release cannot release the new holder", async () => {
    const first = registry.tryClaim("u1", "s1");
    assert.ok(first);
    assert.equal(registry.tryClaim("u1", "s1"), null);
    let queued = false;
    const waiting = registry.acquire({
      userId: "u1",
      sessionId: "s1",
      onQueued: () => {
        queued = true;
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(queued, true);
    first!.release();
    const next = await waiting;
    // Releasing the old (already released) lease must not free the next holder.
    first!.release();
    assert.equal(registry.state("u1", "s1").holder?.turnId, next.turnId);
    next.release();
    assert.equal(registry.state("u1", "s1").holder, null);
  });

  it("keys the placeholder by user and session, so 'default' cannot bypass a real session", async () => {
    const real = await registry.acquire({ userId: "u1", sessionId: "sess-real" });
    const defaultLease = await registry.acquire({ userId: "u1", sessionId: "default" });
    assert.notEqual(real.key, defaultLease.key);
    const otherUser = await registry.acquire({ userId: "u2", sessionId: "sess-real" });
    assert.notEqual(real.key, otherUser.key);
    real.release();
    defaultLease.release();
    otherUser.release();
  });
});
