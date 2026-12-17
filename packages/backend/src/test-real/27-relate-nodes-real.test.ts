import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runRealCaseAndSaveOnPass, getUserDir, assertNodesRelated } from "./_helpers.js";
import { SkipCaseError, type RealMode } from "./_helpers.js";

import { findEvent } from "../agents/sse-helpers.js";

describe("27-relate-nodes (real)", () => {
  it("real: 27-relate-nodes", async (t) => {
    const realMode = (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode;
    try {
      // 迁移（2026-10-16）：老 runRealCase 不写回 sidecar ⇒ sidecar 永远陈旧。
      await runRealCaseAndSaveOnPass("27-relate-nodes", { realMode }, async (result) => {
        const userDir = getUserDir(result);
        const events = result.steps[0].sseEvents;

        await assertNodesRelated(userDir, "math-fraction", "math-decimal");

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
