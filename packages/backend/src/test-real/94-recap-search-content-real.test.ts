import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runRealCaseAndSaveOnPass, getUserDir, assertFinalWorkspace } from "./_helpers.js";
import { SkipCaseError, type RealMode } from "./_helpers.js";
import { findEvent } from "../agents/sse-helpers.js";

const FRACTION_HTML =
  "<html><head><title>分数</title></head><body><h1>分数入门</h1><p>分数运算入门：先学通分与约分，再做加减法。</p></body></html>";
const DECIMAL_HTML =
  "<html><head><title>小数</title></head><body><p>小数与分数互化：遇到分数先通分，约分到最简再比较大小。</p></body></html>";

describe("94-recap-search-content (real)", () => {
  it("real: 总结讲过通分的内容 → search_content 定位两页并汇总", async (t) => {
    const realMode = (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode;
    try {
      await runRealCaseAndSaveOnPass("94-recap-search-content", { realMode, strictToolResults: true }, async (result) => {
        const events = result.steps[0].sseEvents;
        // 路由证明：recap 被激活（activate_skill 非静默，tool_call_end 可见）。
        // search_content 本身 silent（无 tool_call_start/end），运行时无直接可观测面；
        // 它的执行由两处联合锁定：① strictToolResults 回放逐轮比对工具执行结果
        // （录制里含 search_content 返回的两页 matches，换路径即分歧抛错）；
        // ② 下方 aiText 接地断言（两页要点必须出现在最终汇总里）。
        const calledNames = result.steps[0].toolCalls.map((c) => c.tool_name);
        assert.ok(calledNames.includes("activate_skill"), `应激活 Skill，实际调用: ${calledNames.join(",")}`);

        // 最终汇总应覆盖两页要点（模糊断言：两页标题/要点词出现）
        const aiText = result.steps[0].aiText;
        assert.ok(aiText.includes("通分"), "汇总应提到通分");
        assert.ok(aiText.includes("分数") && aiText.includes("小数"), `汇总应覆盖分数、小数两页，实际尾部: ${aiText.slice(-300)}`);

        const doneEvent = findEvent(events, "done");
        assert.ok(doneEvent, "Should have done event");

        // 只读 turn：种子文件 byte-identical，无新增节点文件
        // （present 须含 initUser 默认学科 + 种子节点全部文件；sessions/traces 等挥发物默认忽略）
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
            "nodes/math-fraction/math-fraction.html",
            "nodes/math-decimal/node.json",
            "nodes/math-decimal/mastery.json",
            "nodes/math-decimal/math-decimal.html",
          ],
          identical: {
            "nodes/math-fraction/math-fraction.html": FRACTION_HTML,
            "nodes/math-decimal/math-decimal.html": DECIMAL_HTML,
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
