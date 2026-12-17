import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { LoopBreaker } from "./loop-breaker.js";

describe("LoopBreaker", () => {
  it("allows first call to a tool", () => {
    const lb = new LoopBreaker();
    const result = lb.check("update_map", { action: "create_node", node_id: "math-fraction" });
    assert.equal(result.allowed, true);
  });

  it("blocks third call with identical args (maxIdenticalCalls=2)", () => {
    const lb = new LoopBreaker();
    const args = { action: "create_node", node_id: "math-fraction" };
    lb.check("update_map", args);
    lb.check("update_map", args);
    const result = lb.check("update_map", args);
    assert.equal(result.allowed, false);
    assert.ok(result.reason?.includes("重复"));
  });

  it("allows different args to same tool", () => {
    const lb = new LoopBreaker();
    lb.check("update_map", { action: "create_node", node_id: "math-fraction" });
    const result = lb.check("update_map", { action: "create_node", node_id: "math-addition" });
    assert.equal(result.allowed, true);
  });

  it("resets consecutive counter on different tool", () => {
    const lb = new LoopBreaker();
    lb.check("update_map", { action: "create_node", node_id: "a" });
    lb.check("update_map", { action: "create_node", node_id: "b" });
    // Switch to different tool — should reset consecutive counter
    lb.check("update_node", { node_id: "a", html: "<p>test</p>" });
    // Now update_map consecutive count should be 1 again
    const result = lb.check("update_map", { action: "create_node", node_id: "c" });
    assert.equal(result.allowed, true);
  });

  it("blocks when consecutive same tool exceeds limit", () => {
    const lb = new LoopBreaker({ maxConsecutiveSameTool: 3 });
    lb.check("update_map", { action: "create_node", node_id: "a" });
    lb.check("update_map", { action: "create_node", node_id: "b" });
    lb.check("update_map", { action: "create_node", node_id: "c" });
    const result = lb.check("update_map", { action: "create_node", node_id: "d" });
    assert.equal(result.allowed, false);
    assert.ok(result.reason?.includes("连续调用"));
  });

  it("reset clears all counters", () => {
    const lb = new LoopBreaker();
    lb.check("update_map", { action: "create_node", node_id: "a" });
    lb.reset();
    // After reset, identical call should be allowed again
    const result = lb.check("update_map", { action: "create_node", node_id: "a" });
    assert.equal(result.allowed, true);
  });
});
