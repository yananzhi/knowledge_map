import { describe, it, afterEach } from "node:test";
import assert from "node:assert";
import {
  Semaphore,
  createConcurrencyLimitedFetch,
  getLlmLimiter,
  resetLlmLimiterForTesting,
} from "./llm-concurrency.js";
import { guardConfig } from "../../agents/guard-config.js";

describe("Semaphore", () => {
  it("max=1 serializes: each task fully completes before the next starts", async () => {
    const sem = new Semaphore(1);
    const order: string[] = [];
    const task = async (id: string) => {
      order.push(`start ${id}`);
      await new Promise<void>(r => setTimeout(r, 10));
      order.push(`end ${id}`);
    };
    await Promise.all([
      sem.runExclusive(() => task("a")),
      sem.runExclusive(() => task("b")),
      sem.runExclusive(() => task("c")),
    ]);
    assert.deepEqual(order, [
      "start a", "end a",
      "start b", "end b",
      "start c", "end c",
    ]);
  });

  it("max=2 allows two concurrent but no more", async () => {
    const sem = new Semaphore(2);
    let active = 0;
    let maxObserved = 0;
    const task = async () => {
      active++;
      maxObserved = Math.max(maxObserved, active);
      await new Promise<void>(r => setTimeout(r, 20));
      active--;
    };
    await Promise.all([
      sem.runExclusive(task),
      sem.runExclusive(task),
      sem.runExclusive(task),
      sem.runExclusive(task),
    ]);
    assert.equal(maxObserved, 2, `max concurrent should be 2, got ${maxObserved}`);
  });

  it("releases slot when task throws, so next task is not blocked", async () => {
    const sem = new Semaphore(1);
    await assert.rejects(
      () => sem.runExclusive(async () => { throw new Error("boom"); }),
      /boom/,
    );
    let ran = false;
    await sem.runExclusive(async () => { ran = true; });
    assert.ok(ran, "next task should run after the failed one released the slot");
  });

  it("rejects max < 1", () => {
    assert.throws(() => new Semaphore(0), /must be >= 1/);
  });
});

describe("createConcurrencyLimitedFetch", () => {
  it("limits concurrent fetch calls to the semaphore's max", async () => {
    const sem = new Semaphore(1);
    let active = 0;
    let maxObserved = 0;
    const inner = async () => {
      active++;
      maxObserved = Math.max(maxObserved, active);
      await new Promise<void>(r => setTimeout(r, 10));
      active--;
      return new Response("ok");
    };
    const limited = createConcurrencyLimitedFetch(inner as unknown as typeof fetch, sem);
    await Promise.all([
      limited("u1", {}),
      limited("u2", {}),
      limited("u3", {}),
    ]);
    assert.equal(maxObserved, 1, `max concurrent fetch should be 1, got ${maxObserved}`);
  });
});

describe("getLlmLimiter", () => {
  afterEach(() => resetLlmLimiterForTesting());

  it("initializes from guardConfig.agentFlow.maxParallelLlmCalls", () => {
    const limiter = getLlmLimiter();
    assert.equal(
      limiter.maxConcurrency,
      guardConfig.agentFlow.maxParallelLlmCalls,
      "limiter max should match guard config",
    );
  });

  it("default config has maxParallelLlmCalls >= 1 (serial by default)", () => {
    assert.ok(
      guardConfig.agentFlow.maxParallelLlmCalls >= 1,
      "maxParallelLlmCalls must be configured and >= 1",
    );
  });
});
