import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runRealCaseAndSaveOnPass, getUserDir, assertNewChildNode, assertNewChildWithHtml, assertFinalWorkspace } from "./_helpers.js";
import { SkipCaseError, type RealMode } from "./_helpers.js";
import { assertJsonFileFields } from "../test-cases/_runner/matchers.js";
import { findEvent } from "../agents/sse-helpers.js";

describe("20-learn-essay (real)", () => {
  it("real: 20-learn-essay", async (t) => {
    const realMode = (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode;
    try {
      // P0-2：断言包进回调——全过才写盘，方差失败不覆盖录制（本用例即方差重灾区）。
      // P1-6：strictToolResults——回放执行结果与录制不一致直接抛。
      await runRealCaseAndSaveOnPass("20-learn-essay", { realMode, strictToolResults: true }, async (result) => {
        const userDir = getUserDir(result);
        const events = result.steps[0].sseEvents;

        const { nodeId, htmlFile } = await assertNewChildWithHtml(userDir, "chinese");
        await assertJsonFileFields(userDir, `nodes/${nodeId}/node.json`, {
          parent: "chinese",
          status: "*not-null",
        });

        const doneEvent = findEvent(events, "done");
        assert.ok(doneEvent, "Should have done event");

        // P1-7：workspace 终态声明（同 02：完整树 + byte-identical，未声明即红）。
        await assertFinalWorkspace(getUserDir(result), {
          present: [
            "map.json",
            "nodes/_inbox.json",
            "nodes/_orphan.json",
            "nodes/_trash.json",
            "nodes/math/node.json",
            "nodes/math/mastery.json",
            "nodes/chinese/node.json",
            "nodes/chinese/mastery.json",
            "nodes/english/node.json",
            "nodes/english/mastery.json",
            "nodes/science/node.json",
            "nodes/science/mastery.json",
            "nodes/general/node.json",
            "nodes/general/mastery.json",
            "nodes/chinese-zuowen/node.json",
            "nodes/chinese-zuowen/mastery.json",
            "nodes/chinese-zuowen-intro/node.json",
            "nodes/chinese-zuowen-intro/mastery.json",
            "nodes/chinese-zuowen-intro/zuowen-rumen.html",
          ],
          identical: {
            "nodes/chinese-zuowen/node.json": `{
  "id": "chinese-zuowen",
  "label": "作文",
  "parent": "chinese",
  "children": [
    "chinese-zuowen-intro"
  ],
  "level": "general",
  "tags": [],
  "status": "unvisited",
  "relations": [],
  "node_type": "knowledge",
  "html_files": [],
  "guidance": null,
  "primary_html_file": null,
  "link_target": null,
  "_version": 15
}
`,
          },
        });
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
