import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ToolCallLimiter, MAX_TOOL_CALLS } from "./tool-call-limiter.js";

describe("ToolCallLimiter", () => {
  it("allows calls up to the limit", () => {
    const limiter = new ToolCallLimiter(5);
    for (let i = 0; i < 5; i++) {
      const result = limiter.check();
      assert.equal(result.allowed, true, `Call ${i + 1} should be allowed`);
    }
  });

  it("blocks calls exceeding the limit", () => {
    const limiter = new ToolCallLimiter(3);
    limiter.check(); // 1
    limiter.check(); // 2
    limiter.check(); // 3
    const result = limiter.check(); // 4 — exceeds limit
    assert.equal(result.allowed, false);
    assert.ok(result.reason?.includes("3"), "Reason should mention the limit");
    assert.ok(result.reason?.includes("上限"), "Reason should mention limit");
  });

  it("uses MAX_TOOL_CALLS default when no limit specified", () => {
    const limiter = new ToolCallLimiter();
    assert.equal(limiter.maxLimit, MAX_TOOL_CALLS);
    assert.equal(limiter.maxLimit, 50);

    // Allow exactly MAX_TOOL_CALLS calls
    for (let i = 0; i < MAX_TOOL_CALLS; i++) {
      const result = limiter.check();
      assert.equal(result.allowed, true, `Call ${i + 1} should be allowed`);
    }
    // The next call should be blocked
    const result = limiter.check();
    assert.equal(result.allowed, false);
  });

  it("tracks current count correctly", () => {
    const limiter = new ToolCallLimiter(10);
    assert.equal(limiter.currentCount, 0);
    limiter.check();
    assert.equal(limiter.currentCount, 1);
    limiter.check();
    assert.equal(limiter.currentCount, 2);
  });

  it("count continues incrementing even after limit is exceeded", () => {
    const limiter = new ToolCallLimiter(2);
    limiter.check(); // 1
    limiter.check(); // 2
    limiter.check(); // 3 — blocked but still counts
    assert.equal(limiter.currentCount, 3);
  });

  it("reset clears the counter", () => {
    const limiter = new ToolCallLimiter(2);
    limiter.check();
    limiter.check();
    limiter.check(); // blocked
    assert.equal(limiter.currentCount, 3);

    limiter.reset();
    assert.equal(limiter.currentCount, 0);

    // After reset, calls should be allowed again
    const result = limiter.check();
    assert.equal(result.allowed, true);
    assert.equal(limiter.currentCount, 1);
  });

  it("limit of 1 allows exactly one call", () => {
    const limiter = new ToolCallLimiter(1);
    const first = limiter.check();
    assert.equal(first.allowed, true);
    const second = limiter.check();
    assert.equal(second.allowed, false);
  });
});
