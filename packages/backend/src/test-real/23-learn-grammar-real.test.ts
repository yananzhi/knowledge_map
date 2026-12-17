import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runRealCaseAndSaveOnPass, getUserDir, assertNewChildNode } from "./_helpers.js";
import { SkipCaseError, type RealMode } from "./_helpers.js";
import { assertJsonFileFields } from "../test-cases/_runner/matchers.js";
import { findEvent } from "../agents/sse-helpers.js";

describe("23-learn-grammar (real)", () => {
  it("real: 23-learn-grammar", async (t) => {
    const realMode = (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode;
    try {
      await runRealCaseAndSaveOnPass("23-learn-grammar", { realMode }, async (result) => {
      const userDir = getUserDir(result);
      const events = result.steps[0].sseEvents;

      const nodeId = await assertNewChildNode(userDir, "chinese");
      await assertJsonFileFields(userDir, `nodes/${nodeId}/node.json`, {
        parent: "chinese",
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
