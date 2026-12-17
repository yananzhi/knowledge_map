import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runRealCaseAndSaveOnPass, getUserDir, assertNewChildNode, assertNewChildWithHtml } from "./_helpers.js";
import { SkipCaseError, type RealMode } from "./_helpers.js";
import { assertJsonFileFields } from "../test-cases/_runner/matchers.js";
import { findEvent } from "../agents/sse-helpers.js";

describe("32-learn-percent-with-page (real)", () => {
  it("real: 32-learn-percent-with-page", async (t) => {
    const realMode = (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode;
    try {
      await runRealCaseAndSaveOnPass("32-learn-percent-with-page", { realMode }, async (result) => {
      const userDir = getUserDir(result);
      const events = result.steps[0].sseEvents;

      const { nodeId, htmlFile } = await assertNewChildWithHtml(userDir, "math");
      await assertJsonFileFields(userDir, `nodes/${nodeId}/node.json`, {
        parent: "math",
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
