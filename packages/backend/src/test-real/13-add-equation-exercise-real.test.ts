import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runRealCaseAndSaveOnPass, getUserDir, assertHasHtmlInTree } from "./_helpers.js";
import { SkipCaseError, type RealMode } from "./_helpers.js";

import { findEvent } from "../agents/sse-helpers.js";

describe("13-add-equation-exercise (real)", () => {
  it("real: 13-add-equation-exercise", async (t) => {
    const realMode = (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode;
    try {
      await runRealCaseAndSaveOnPass("13-add-equation-exercise", { realMode }, async (result) => {
      const userDir = getUserDir(result);
      const events = result.steps[0].sseEvents;

      const { htmlFile } = await assertHasHtmlInTree(userDir, "math-equation-linear");
      assert.ok(htmlFile, "Expected HTML file in math-equation-linear or its descendants");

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
