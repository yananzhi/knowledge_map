import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  checkReplayDivergence,
  ReplayDivergenceError,
} from "./replay-divergence.js";
import type { ToolResultRecording } from "./recording-model.js";

const OK: ToolResultRecording = {
  toolName: "create_node",
  args: { node_id: "math-fraction" },
  accepted: true,
  result: "success",
};

function input(actual: Partial<ToolResultRecording>[], recorded: Partial<ToolResultRecording>[] | undefined) {
  return {
    stepIndex: 0,
    roundIndex: 1,
    actual: actual as ToolResultRecording[],
    recorded: recorded as ToolResultRecording[] | undefined,
  };
}

describe("checkReplayDivergence (P1-6)", () => {
  it("完全一致 → 无警告、不抛（双模式）", () => {
    assert.deepEqual(checkReplayDivergence(input([OK], [OK]), false), []);
    assert.deepEqual(checkReplayDivergence(input([OK], [OK]), true), []);
  });

  it("无录制轮 → 静默通过（老录制/无 toolResults 的 round）", () => {
    assert.deepEqual(checkReplayDivergence(input([OK], undefined), true), []);
  });

  it("accepted/result 不一致 → 非 strict 警告、strict 抛", () => {
    const bad = { ...OK, accepted: false, result: "rejected" as const };
    const lines = checkReplayDivergence(input([bad], [OK]), false);
    assert.equal(lines.length, 1);
    assert.ok(lines[0].includes("create_node") && lines[0].includes("accepted(success)"));
    assert.throws(
      () => checkReplayDivergence(input([bad], [OK]), true),
      (e: unknown) => e instanceof ReplayDivergenceError,
    );
  });

  it("个数不一致（录制器伪影类）→ 双模式都只 warn、不抛", () => {
    const lines = checkReplayDivergence(input([OK, OK], [OK]), false);
    assert.equal(lines.length, 1);
    assert.ok(lines[0].includes("count mismatch"));
    assert.deepEqual(checkReplayDivergence(input([OK, OK], [OK]), true), lines);
    assert.deepEqual(checkReplayDivergence(input([], [OK]), true).length, 1);
  });

  it("同位工具名不一致（录制器伪影类）→ 双模式都只 warn、不抛", () => {
    const renamed = { ...OK, toolName: "update_node" };
    const lines = checkReplayDivergence(input([renamed], [OK]), false);
    assert.equal(lines.length, 1);
    assert.ok(lines[0].includes("tool name mismatch"));
    assert.deepEqual(checkReplayDivergence(input([renamed], [OK]), true), lines);
  });

  it("参数不一致（录制器伪影类）→ 双模式都只 warn、不抛", () => {
    const reargs = { ...OK, args: { node_id: "other" } };
    assert.equal(checkReplayDivergence(input([reargs], [OK]), false).length, 1);
    assert.equal(checkReplayDivergence(input([reargs], [OK]), true).length, 1);
  });

  it("guard 拒绝形：同名、实际无 args、结果不同 → strict 照抛（P1-6 正案）", () => {
    const rejected = { toolName: "create_node", args: {}, accepted: false, result: "rejected" as const };
    assert.equal(checkReplayDivergence(input([rejected], [OK]), false).length, 1);
    assert.throws(
      () => checkReplayDivergence(input([rejected], [OK]), true),
      (e: unknown) => e instanceof ReplayDivergenceError,
    );
  });

  it("多分歧：非 strict 全收集；strict 只在真分歧（执行结果）上抛", () => {
    const badOutcome = { ...OK, accepted: false, result: "rejected" as const };
    const badName = { ...OK, toolName: "update_node" };
    const lines = checkReplayDivergence(input([badOutcome, badName], [OK, OK]), false);
    assert.equal(lines.length, 2);
    assert.throws(
      () => checkReplayDivergence(input([badOutcome, badName], [OK, OK]), true),
      ReplayDivergenceError,
    );
    // 只有伪影类分歧时 strict 也不抛
    assert.equal(checkReplayDivergence(input([badName], [OK]), true).length, 1);
  });

  it("rejection_reason 不同但 accepted/result 一致 → 不算分歧", () => {
    const r1 = { ...OK, rejection_reason: "a" };
    const r2 = { ...OK, rejection_reason: "b" };
    assert.deepEqual(checkReplayDivergence(input([r1], [r2]), true), []);
  });
});
