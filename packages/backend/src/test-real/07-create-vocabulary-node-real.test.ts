import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runRealCaseAndSaveOnPass, getUserDir, assertNewChildNode } from "./_helpers.js";
import { SkipCaseError, type RealMode } from "./_helpers.js";
import { assertFileExists, assertJsonFileFields } from "../test-cases/_runner/matchers.js";
import { findEvent } from "../agents/sse-helpers.js";

describe("07-create-vocabulary-node (real)", () => {
  it("real: 07-create-vocabulary-node", async (t) => {
    const realMode = (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode;
    try {
      await runRealCaseAndSaveOnPass("07-create-vocabulary-node", { realMode }, async (result) => {
      const userDir = getUserDir(result);
      const events = result.steps[0].sseEvents;

      const newChildId = await assertNewChildNode(userDir, "english");
      await assertFileExists(userDir, `nodes/${newChildId}/node.json`);
      await assertJsonFileFields(userDir, `nodes/${newChildId}/node.json`, {
        parent: "english",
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
