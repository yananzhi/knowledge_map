import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runRealCaseAndSaveOnPass, getUserDir, assertNewChildNode } from "./_helpers.js";
import { assertJsonFileFields } from "../test-cases/_runner/matchers.js";
import { findEvent } from "../agents/sse-helpers.js";
import { SkipCaseError } from "./_helpers.js";
import type { RealMode } from "./_helpers.js";

describe("33-quadratic-equation-real (real)", () => {
  it("real: 33-quadratic-equation-real — create node + generate HTML", async (t) => {
    const realMode = (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode;
    try {
      await runRealCaseAndSaveOnPass("33-quadratic-equation-real", { realMode }, async (result) => {
      const userDir = getUserDir(result);

      const newChildId = await assertNewChildNode(userDir, "math");
      await assertJsonFileFields(userDir, `nodes/${newChildId}/node.json`, {
        label: "*not-null",
        parent: "math",
        status: "*not-null",
      });

      const doneEvent = findEvent(result.steps[0].sseEvents, "done");
      assert.ok(doneEvent, "Should have done event");
      });
    } catch (err) {
      if (err instanceof SkipCaseError) {
        t.skip(err.message);
        return;
      }
      throw err;
    }
  });
});
