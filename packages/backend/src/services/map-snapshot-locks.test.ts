import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../_test-utils.js";
import assert from "node:assert/strict";
import path from "node:path";
import { MapService } from "./map-service.js";

const TEST_DIR = path.join(process.cwd(), "data-test-map-snapshot-locks");

describe("MapService.snapshotLocks", () => {
  let service: MapService;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    service = new MapService(TEST_DIR);
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("returns an empty array when no locks have ever been taken", () => {
    assert.deepEqual(service.snapshotLocks(), []);
  });

  it("reports a held lock with holder session and an empty queue", async () => {
    // Hold the lock open: resolve `release` only after the assertion.
    let release!: () => void;
    const holdOpen = new Promise<void>((res) => { release = res; });
    const holding = service.withWriteLock("user1", async () => {
      await holdOpen;
    }, "sess_holder");
    // Yield once so the lock is acquired before we snapshot.
    await Promise.resolve();
    await Promise.resolve();

    const snap = service.snapshotLocks();
    assert.equal(snap.length, 1);
    assert.equal(snap[0].userId, "user1");
    assert.equal(snap[0].holding, true);
    assert.equal(snap[0].holderSessionId, "sess_holder");
    assert.equal(snap[0].queueLength, 0);
    assert.equal(typeof snap[0].acquiredAt, "number");

    release();
    await holding;
  });

  it("reports queue length while a second caller waits behind the holder", async () => {
    let release!: () => void;
    const holdOpen = new Promise<void>((res) => { release = res; });
    const holding = service.withWriteLock("user2", async () => {
      await holdOpen;
    }, "sess_holder");
    await Promise.resolve();
    await Promise.resolve();

    // Second caller blocks on the same user's lock — never resolves until release.
    const waiting = service.withWriteLock("user2", async () => {
      /* reaches here only after holder releases */
    }, "sess_waiter");
    await Promise.resolve();
    await Promise.resolve();

    const snap = service.snapshotLocks().find((entry) => entry.userId === "user2");
    assert.ok(snap);
    assert.equal(snap.holding, true);
    assert.equal(snap.holderSessionId, "sess_holder");
    assert.equal(snap.queueLength, 1);

    release();
    await holding;
    await waiting;
  });

  it("returns a defensive copy (mutating result does not affect the registry)", async () => {
    let release!: () => void;
    const holdOpen = new Promise<void>((res) => { release = res; });
    const holding = service.withWriteLock("user3", async () => {
      await holdOpen;
    }, "sess_holder");
    await Promise.resolve();
    await Promise.resolve();

    const snap = service.snapshotLocks().find((entry) => entry.userId === "user3");
    assert.ok(snap);
    snap.holding = false;
    snap.holderSessionId = "tampered";
    const snap2 = service.snapshotLocks().find((entry) => entry.userId === "user3");
    assert.ok(snap2);
    assert.equal(snap2.holding, true);
    assert.equal(snap2.holderSessionId, "sess_holder");

    release();
    await holding;
  });
});
