import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runRealCaseAndSaveOnPass, getUserDir, assertNewChildNode, assertNewChildWithHtml } from "./_helpers.js";
import { SkipCaseError, type RealMode } from "./_helpers.js";
import { assertJsonFileFields } from "../test-cases/_runner/matchers.js";
import { findEvent } from "../agents/sse-helpers.js";

describe("19-learn-tenses (real)", () => {
  it("real: 19-learn-tenses", async (t) => {
    const realMode = (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode;
    try {
      // 迁移（2026-10-16）：老 runRealCase **不写回 sidecar**，导致本用例的 sidecar 永远停在旧版
      // ⇒ 每次 only-cached 必 HeaderDriftError，refresh 刷多少轮都治不了。改 AndSaveOnPass 后
      // 断言全过才写盘，refresh 即可重锚（0 token）。
      await runRealCaseAndSaveOnPass("19-learn-tenses", { realMode }, async (result) => {
        const userDir = getUserDir(result);
        const events = result.steps[0].sseEvents;

        const { nodeId, htmlFile } = await assertNewChildWithHtml(userDir, "english");
        await assertJsonFileFields(userDir, `nodes/${nodeId}/node.json`, {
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
