/**
 * 应用层中止通道 — WriteLock 排队中 abort（特性：排队等写锁的 turn 也能被
 * 显式 abort 立即停止，不等超时也不等当前 holder 完成）。
 *
 * 对应 plan/tmp/2026-08-12-chat-abort-application-channel.md：
 *   W1 排队中 signal abort → 立即 reject AbortError、队列无残留（G3）
 *   W2 获取锁后 signal abort 不影响 fn、listener 清理
 *   W3 signal 与 timeout 并存，先到先生效、无泄漏
 *   W4 abort 后 holder 释放不 promote 已出队项（下一个 waiter 正常排队）
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import { WriteLock } from "./write-lock.js";
import assert from "node:assert/strict";

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

describe("WriteLock — withWriteLockTimed 支持 AbortSignal（排队中中止）", () => {
  let lock: WriteLock;
  let releaseGate: (() => void) | null = null;
  let holderP: Promise<unknown>;

  beforeEach(() => {
    lock = new WriteLock();
  });

  afterEach(() => {
    releaseGate?.();
    releaseGate = null;
  });

  /** 持锁直到 releaseGate() 被调用。返回 holder promise。 */
  function holdLock(userId: string, gate: Promise<void>): Promise<unknown> {
    return lock.withWriteLock(userId, async () => { await gate; return "holder-done"; });
  }

  it("W1: 排队中 abort → 立即 reject AbortError，队列无残留，锁释放后干净", async () => {
    let release: (() => void) | null = null;
    const gate = new Promise<void>((r) => { release = r; });
    releaseGate = release;
    holderP = holdLock("u1", gate);

    // holder 已持锁 → 下面的调用排队
    const controller = new AbortController();
    const waiterP = lock.withWriteLockTimed("u1", async () => "acquired", {
      timeoutMs: 5_000,
      signal: controller.signal,
    });

    // 等排队生效（write-lock 的 onWait 是同步的，但为稳妥让出一个宏任务）
    await new Promise<void>((r) => setTimeout(r, 50));
    assert.equal(lock.snapshotLocks()[0].queueLength, 1, "应有一个排队者");

    const t0 = Date.now();
    controller.abort();
    await assert.rejects(waiterP, isAbortError, "排队中 abort 应立即 reject AbortError");

    // 快速失败：远小于 5s 超时
    assert.ok(Date.now() - t0 < 2000, "abort 应立即生效，不应等超时");

    // 队列无残留：abort 已把 waiter 出队
    assert.equal(lock.snapshotLocks()[0].queueLength, 0, "abort 后队列应为空");

    // 释放 holder → 锁应 free，不残留死 waiter
    release!();
    await holderP;
    assert.equal(lock.snapshotLocks()[0].holding, false, "holder 释放后锁应 free");
  });

  it("W2: 排队中 abort 后，新排队者正常获取锁（队列机制未破坏）", async () => {
    let release: (() => void) | null = null;
    const gate = new Promise<void>((r) => { release = r; });
    releaseGate = release;
    holderP = holdLock("u1", gate);

    const controller = new AbortController();
    const waiterP = lock.withWriteLockTimed("u1", async () => "acquired", {
      signal: controller.signal,
    });
    await new Promise<void>((r) => setTimeout(r, 50));

    // 获取锁前 abort → 出队 reject
    controller.abort();
    await assert.rejects(waiterP, isAbortError);

    // 新排队者正常获取锁（验证队列机制没有被破坏）
    const second = lock.withWriteLockTimed("u1", async () => "second", {});
    await new Promise<void>((r) => setTimeout(r, 30));
    release!();
    await holderP;
    assert.equal(await second, "second", "第二个排队者应正常拿到锁并执行 fn");
  });

  it("W2b: 已在执行 fn 时 abort signal → fn 正常完成、无异常", async () => {
    let release: (() => void) | null = null;
    const gate = new Promise<void>((r) => { release = r; });
    releaseGate = release;
    holderP = holdLock("u1", gate);

    const controller = new AbortController();
    // signal 传给排队者，但等它拿到锁（gate 释放）后立刻 abort
    const waiterP = lock.withWriteLockTimed("u1", async () => {
      await new Promise<void>((r) => setTimeout(r, 30));
      return "fn-done";
    }, { signal: controller.signal });

    await new Promise<void>((r) => setTimeout(r, 30));
    release!();
    await holderP;
    // 锁已释放，waiter 即将拿到锁。稍等让它进入 fn，然后 abort。
    await new Promise<void>((r) => setTimeout(r, 30));
    controller.abort();
    assert.equal(await waiterP, "fn-done", "fn 内部不应被 abort 中断（listener 已清理）");
  });

  it("W3a: signal 与 timeout 并存，signal 先到 → 快速 reject AbortError", async () => {
    let release: (() => void) | null = null;
    const gate = new Promise<void>((r) => { release = r; });
    releaseGate = release;
    holderP = holdLock("u1", gate);

    const controller = new AbortController();
    const t0 = Date.now();
    const waiterP = lock.withWriteLockTimed("u1", async () => "x", {
      timeoutMs: 5_000,
      signal: controller.signal,
    });
    await new Promise<void>((r) => setTimeout(r, 50));
    controller.abort();
    await assert.rejects(waiterP, isAbortError);
    assert.ok(Date.now() - t0 < 2000, "signal 先到应先生效");
  });

  it("W3b: signal 与 timeout 并存，timeout 先到 → LockAcquireTimeoutError（回归）", async () => {
    let release: (() => void) | null = null;
    const gate = new Promise<void>((r) => { release = r; });
    releaseGate = release;
    holderP = holdLock("u1", gate);

    const controller = new AbortController();
    const t0 = Date.now();
    const waiterP = lock.withWriteLockTimed("u1", async () => "x", {
      timeoutMs: 200,
      signal: controller.signal,
    });
    await assert.rejects(
      waiterP,
      (err: unknown) => err instanceof Error && err.name === "LockAcquireTimeoutError",
      "timeout 先到应走 LockAcquireTimeoutError",
    );
    assert.ok(Date.now() - t0 >= 150, "应等 timeout 生效");
    // signal 之后触发也不该影响（waiter 已出队）
    controller.abort();
  });

  it("W4: 多个排队者，abort 中间一个 → 其他 waiter 顺序不受影响", async () => {
    let release: (() => void) | null = null;
    const gate = new Promise<void>((r) => { release = r; });
    releaseGate = release;
    holderP = holdLock("u1", gate);

    const abortedCtrl = new AbortController();
    // 排队顺序：waiterA（将被 abort）→ waiterB → waiterC
    const waiterA = lock.withWriteLockTimed("u1", async () => "A", { timeoutMs: 5_000, signal: abortedCtrl.signal });
    const waiterB = lock.withWriteLockTimed("u1", async () => "B", { timeoutMs: 5_000 });
    const waiterC = lock.withWriteLockTimed("u1", async () => "C", { timeoutMs: 5_000 });

    await new Promise<void>((r) => setTimeout(r, 50));
    assert.equal(lock.snapshotLocks()[0].queueLength, 3);
    abortedCtrl.abort();
    await assert.rejects(waiterA, isAbortError);

    // A 出队后队列剩 2，且顺序保持 B → C
    assert.equal(lock.snapshotLocks()[0].queueLength, 2);

    release!();
    await holderP;
    const results: Array<string | Error> = [];
    waiterB.then((v) => results.push(v)).catch((e) => results.push(e));
    waiterC.then((v) => results.push(v)).catch((e) => results.push(e));
    await Promise.allSettled([waiterB, waiterC]);
    // B、C 都正常执行
    assert.equal(await waiterB, "B");
    assert.equal(await waiterC, "C");
    assert.deepEqual(results, ["B", "C"]);
  });

  it("W5: 锁被占用 + 已 aborted 的 signal 传入 → 立即拒绝，不排队", async () => {
    let release: (() => void) | null = null;
    const gate = new Promise<void>((r) => { release = r; });
    releaseGate = release;
    holderP = holdLock("u1", gate);

    const controller = new AbortController();
    controller.abort();
    const waiterP = lock.withWriteLockTimed("u1", async () => "x", { signal: controller.signal });
    await assert.rejects(waiterP, isAbortError, "已 aborted 的 signal 应立即使排队者拒绝");
    assert.equal(lock.snapshotLocks()[0].queueLength, 0, "不应留下排队者");
  });

  it("W6: 锁空闲 + 已 aborted 的 signal → 立即 reject AbortError，fn 不执行（快路径不得忽略 signal）", async () => {
    const controller = new AbortController();
    controller.abort();
    let fnRan = false;
    const p = lock.withWriteLockTimed("u1", async () => { fnRan = true; return "x"; }, { signal: controller.signal });
    await assert.rejects(p, isAbortError, "锁空闲但 signal 已 aborted 也应立即拒绝");
    assert.equal(fnRan, false, "fn 不应被执行（abort 生效时不应拿锁跑 preCommit/agent）");
    assert.equal(lock.snapshotLocks()[0]?.holding ?? false, false, "锁不应被占用");
  });
});