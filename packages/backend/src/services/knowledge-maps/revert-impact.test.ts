import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { RevertImpact } from "@knowledge-world/shared";
import {
  checkRevertImpacts,
  clearRevertImpactCheckersForTest,
  hasBlockingRevertImpact,
  registerRevertImpactChecker,
  type RevertImpactContext,
} from "./revert-impact.js";

const context: RevertImpactContext = {
  dataRoot: "D:/data",
  userId: "default",
  mapId: "map-math",
  targetCommit: "aaa1111",
  headCommit: "bbb2222",
  changedFiles: ["nodes/function/node.json"],
};

function impact(code: string, blocking: boolean): RevertImpact {
  return { code, message: code, blocking, operation_id: null, paths: [] };
}

describe("knowledge-maps/revert-impact (I05.2)", () => {
  beforeEach(() => {
    clearRevertImpactCheckersForTest();
  });

  it("没有注册检查器 → 空影响", async () => {
    const result = await checkRevertImpacts(context);
    assert.deepEqual(result.impacts, []);
    assert.deepEqual(result.warnings, []);
    assert.equal(hasBlockingRevertImpact(result), false);
  });

  it("非阻断影响 → 原样返回，不阻断", async () => {
    registerRevertImpactChecker(() => [impact("reference-detached", false)]);
    const result = await checkRevertImpacts(context);
    assert.equal(result.impacts.length, 1);
    assert.equal(result.impacts[0]?.code, "reference-detached");
    assert.equal(hasBlockingRevertImpact(result), false);
  });

  it("阻断影响 → hasBlockingRevertImpact true", async () => {
    registerRevertImpactChecker(() => [impact("moved-object", true)]);
    const result = await checkRevertImpacts(context);
    assert.equal(hasBlockingRevertImpact(result), true);
  });

  it("检查器抛错 → fail-closed，生成 blocking checker-error", async () => {
    registerRevertImpactChecker(() => {
      throw new Error("boom");
    });
    const result = await checkRevertImpacts(context);
    assert.equal(result.impacts.length, 1);
    assert.equal(result.impacts[0]?.code, "checker-error");
    assert.equal(result.impacts[0]?.blocking, true);
    assert.match(result.warnings[0] ?? "", /boom/);
    assert.equal(hasBlockingRevertImpact(result), true);
  });

  it("多个检查器按注册顺序聚合", async () => {
    registerRevertImpactChecker(async () => [impact("first", false)]);
    registerRevertImpactChecker(async () => [impact("second", true)]);
    const result = await checkRevertImpacts(context);
    assert.deepEqual(result.impacts.map((item) => item.code), ["first", "second"]);
  });

  it("注销后不再生效", async () => {
    registerRevertImpactChecker(() => [impact("blocked", true)]);
    clearRevertImpactCheckersForTest();
    const result = await checkRevertImpacts(context);
    assert.deepEqual(result.impacts, []);
  });
});
