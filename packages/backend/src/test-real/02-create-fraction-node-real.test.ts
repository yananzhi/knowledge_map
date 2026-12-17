import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runRealCaseAndSaveOnPass, getUserDir, assertNewChildNode, assertFinalWorkspace } from "./_helpers.js";
import { assertFileExists, assertJsonFileFields } from "../test-cases/_runner/matchers.js";
import { findEvent } from "../agents/sse-helpers.js";
import { SkipCaseError, type RealMode } from "./_helpers.js";

describe("02-create-fraction-node (real)", () => {
  it("real: user says 我想学分数", async (t) => {
    const realMode = (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode;
    try {
      // P0-2：断言包进回调——全过才写盘，方差失败不覆盖录制。
      // P1-6：strictToolResults——回放执行结果与录制不一致直接抛。
      await runRealCaseAndSaveOnPass("02-create-fraction-node", { realMode, strictToolResults: true }, async (result) => {
        const events = result.steps[0].sseEvents;
        const userDir = getUserDir(result);

        // Fuzzy assertions — LLM is non-deterministic
        await assertFileExists(userDir, "nodes/math-fraction/node.json");
        await assertJsonFileFields(userDir, "nodes/math-fraction/node.json", {
          id: "math-fraction",
          status: "*not-null",
        });

        const doneEvent = findEvent(events, "done");
        assert.ok(doneEvent, "Should have done event");

        // P1-7：workspace 终态声明——完整文件树（存在 + 不存在 + byte-identical），
        // 未声明的文件即红（抓多建文件/残留等副作用）。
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
            "nodes/math-fraction/node.json",
            "nodes/math-fraction/mastery.json",
            "nodes/math-fraction-intro/node.json",
            "nodes/math-fraction-intro/mastery.json",
            "nodes/math-fraction-intro/math-fraction-intro.html",
          ],
          identical: {
            "nodes/math-fraction/node.json": `{
  "id": "math-fraction",
  "label": "分数",
  "parent": "math",
  "children": [
    "math-fraction-intro"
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
