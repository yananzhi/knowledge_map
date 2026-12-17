import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runRealCaseAndSaveOnPass, getUserDir, assertHasHtmlInTree } from "./_helpers.js";
import { SkipCaseError, type RealMode } from "./_helpers.js";

import { findEvent } from "../agents/sse-helpers.js";

describe("14-add-geometry-summary (real)", () => {
  it("real: 14-add-geometry-summary", async (t) => {
    const realMode = (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode;
    try {
      await runRealCaseAndSaveOnPass("14-add-geometry-summary", { realMode }, async (result) => {
      const userDir = getUserDir(result);
      const events = result.steps[0].sseEvents;

      const { htmlFile } = await assertHasHtmlInTree(userDir, "math-geometry");
      assert.ok(htmlFile, "Expected HTML file in math-geometry or its descendants");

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
