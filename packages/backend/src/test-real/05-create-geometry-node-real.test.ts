import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runRealCaseAndSaveOnPass, getUserDir, assertNewChildNode } from "./_helpers.js";
import { SkipCaseError, type RealMode } from "./_helpers.js";
import { assertFileExists, assertJsonFileFields } from "../test-cases/_runner/matchers.js";
import { findEvent } from "../agents/sse-helpers.js";

describe("05-create-geometry-node (real)", () => {
  it("real: 05-create-geometry-node", async (t) => {
    const realMode = (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode;
    try {
      await runRealCaseAndSaveOnPass("05-create-geometry-node", { realMode }, async (result) => {
      const userDir = getUserDir(result);
      const events = result.steps[0].sseEvents;

      const newChildId = await assertNewChildNode(userDir, "math");
      await assertFileExists(userDir, `nodes/${newChildId}/node.json`);
      // node.json 已是 children 单边链接（V2-R2 同例），挂接以父 children 为准，不读 parent 字段
      await assertJsonFileFields(userDir, `nodes/${newChildId}/node.json`, {
        status: "*not-null",
      });

      const doneEvent = findEvent(events, "done");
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
